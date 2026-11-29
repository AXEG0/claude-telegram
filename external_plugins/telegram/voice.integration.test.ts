// A message's file work beside the update loop, the per-sender lane, the
// limit and its reason, and the record of arrivals with its replay at start,
// in the running server. Only Telegram's HTTP, its file host and the
// transcription endpoint are fake (fixtures/telegram-preload.ts).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, CONFLICT, deliver, driveClock, EXIT_MS, start, state, STEP_MS, until, wait, type Server } from './fixtures/harness.ts'
import { TEXT_GAP_MS } from './batch.ts'
import { buttonData, lock } from './buttons.ts'
import { row, session } from './fixtures/session.ts'
import { metaText } from './reply.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const OTHER = { id: 2, is_bot: false, first_name: 'Other', username: 'other' }
// The username getMe gives in the test fixture.
const BOT = 'test_bot'
const dmOf = (u: { id: number }) => ({ id: u.id, type: 'private' })
const seconds = () => Math.floor(Date.now() / 1000)
const HOUR = 60 * 60 * 1000

// The files Telegram holds, by file id: the transcription answers
// "heard: " and the file's text.
const FILES: Record<string, { path: string; text: string }> = {
  v1: { path: 'voice/file_1.oga', text: 'the first note' },
  v2: { path: 'voice/file_2.oga', text: 'the second note' },
  v3: { path: 'voice/file_3.oga', text: 'the third note' },
  p1: { path: 'photos/file_4.jpg', text: 'jpeg bytes' },
  p2: { path: 'photos/file_5.jpg', text: 'more jpeg bytes' },
  a1: { path: 'music/file_6.mp3', text: 'an audio file' },
  n1: { path: 'video_notes/file_7.mp4', text: 'a video note' },
}
const heard = (fileId: string) => `[transcript] heard: ${FILES[fileId]!.text}`

type Update = { update_id: number } & Record<string, unknown>
const message = (update_id: number, from: { id: number }, extra: object, chat: object = dmOf(from), date = seconds()): Update =>
  ({ update_id, message: { message_id: 100 + update_id, date, from, chat, ...extra } })
const text = (id: number, from: { id: number }, t: string, chat?: object) => message(id, from, { text: t }, chat)
const voice = (id: number, from: { id: number }, fileId: string, date?: number) =>
  message(id, from, { voice: { file_id: fileId, file_unique_id: `u-${fileId}`, duration: 3, mime_type: 'audio/ogg', file_size: FILES[fileId]!.text.length } }, undefined, date)
const photo = (id: number, from: { id: number }, fileId: string, date?: number) =>
  message(id, from, { photo: [{ file_id: fileId, file_unique_id: `u-${fileId}`, width: 1, height: 1, file_size: 10 }] }, undefined, date)
const audio = (id: number, from: { id: number }, fileId: string) =>
  message(id, from, { audio: { file_id: fileId, file_unique_id: `u-${fileId}`, duration: 3, mime_type: 'audio/mpeg', file_name: 'song.mp3', file_size: FILES[fileId]!.text.length } })
const videoNote = (id: number, from: { id: number }, fileId: string) =>
  message(id, from, { video_note: { file_id: fileId, file_unique_id: `u-${fileId}`, length: 240, duration: 3, file_size: FILES[fileId]!.text.length } })
const reaction = (id: number, from: { id: number }, message_id: number, emoji: string): Update =>
  ({ update_id: id, message_reaction: { chat: dmOf(from), message_id, user: from, date: seconds(), old_reaction: [], new_reaction: [{ type: 'emoji', emoji }] } })

const PEOPLE = { dmPolicy: 'allowlist', allowFrom: ['1', '2'] }
// The owner's press on a button of a message the record does not hold. grammY's
// update loop waits on a press until it is judged, under the button lock, so
// while the test holds that lock, the poll that would confirm the press's
// round waits too. Let go, the press is answered closed and delivers nothing.
const HELD = buttonData(1, 0)
const heldPress = (update_id: number): Update => ({ update_id, callback_query: {
  id: `cb${update_id}`, chat_instance: 'c', data: HELD, from: OWNER,
  message: { message_id: 90, date: seconds(), chat: dmOf(OWNER), text: 'held', reply_markup: { inline_keyboard: [[{ text: 'Held', callback_data: HELD }]] } },
} })
const holdLoop = (dir: string) => lock(join(dir, 'buttons.lock'))
// Whether no poll has asked past update id, so its round is unconfirmed.
const unconfirmed = (dir: string, id: number) => !calls(dir).some(c => c.method === 'getUpdates' && (c.payload.offset ?? 0) > id)
const startedLine = (dir: string, id: number) => record(dir).some(l => l.line === 'start' && l.update_id === id)

function server(dir: string, rules: object[] = [], env: Record<string, string> = {}): Server {
  return start(dir, fixture.argv, {
    TELEGRAM_STT_OPENAI_KEY: 'test-key',
    TELEGRAM_TEST_FILES: JSON.stringify(FILES),
    TELEGRAM_TEST_RULES: JSON.stringify(rules),
    ...env,
  })
}
const contents = (s: Server) => s.inbound().map(n => n.content)
const called = (dir: string, method: string) => calls(dir).some(c => c.method === method)
const record = (dir: string): any[] => {
  try {
    return readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  } catch {
    return []
  }
}
const doneLine = (dir: string, id: number) => record(dir).find(l => l.line === 'done' && l.update_id === id)
const writeRecord = (dir: string, lines: object[]) =>
  writeFileSync(join(dir, 'arrivals.jsonl'), lines.map(l => `${JSON.stringify(l)}\n`).join(''))
const startLine = (update: Update, sent = Date.now(), arrived = Date.now(), at = arrived) =>
  ({ line: 'start', update_id: update.update_id, sent, arrived, at, update })
// Kills the production server at once, as a crash would.
async function kill(s: Server): Promise<void> {
  process.kill(s.serverPid(), 'SIGKILL')
  await until(() => s.exited(), 4000)
}
const polledBy = (dir: string, s: Server) => calls(dir).some(c => c.method === 'getUpdates' && c.pid === s.serverPid())
// The updates the record holds unfinished: a start line, and no done or
// replayed line after it, whatever result lines they hold. A start line after a
// done or replayed line is a new entry, as a new update with an old id makes.
const unfinished = (dir: string) => {
  const started = new Set<number>()
  const finished = new Set<number>()
  for (const l of record(dir)) {
    if (l.line === 'start') { started.add(l.update_id); finished.delete(l.update_id) }
    if (l.line === 'done' || l.line === 'replayed') finished.add(l.update_id)
  }
  return [...started].filter(id => !finished.has(id))
}
// Each result line the record holds for an update.
const results = (dir: string, id: number) => record(dir).filter(l => l.line === 'result' && l.update_id === id)
// The fake transcription endpoint's calls for one file, by every server.
const transcribed = (dir: string, fileId: string) => calls(dir).filter(c => c.method === 'transcribe' && c.payload.file === FILES[fileId]!.text)
// The file steps a done line lists.
const FILE_STEPS = ['getFile', 'download', 'transcribe']
const fileSteps = (done: { ms: Record<string, number> }) => FILE_STEPS.filter(step => step in done.ms)
// The reaction from the sender of a held note, and the text from another chat,
// sent in one round at `from`: the reaction goes at once, within the clock's
// step, and the text after its batch gap.
async function passedAtOnce(channel: Server, from: number): Promise<void> {
  await until(() => channel.inbound().some(n => n.meta.reaction === '👍'), 2000)
  expect(Date.now() - from).toBeLessThan(2 * STEP_MS)
  await until(() => contents(channel).includes('from another chat'), 2000)
  expect(Date.now() - from).toBeLessThan(TEXT_GAP_MS + 2 * STEP_MS)
}

describe.skipIf(process.platform !== 'linux')('a message\'s file work beside the update loop', () => {
  test('I1 a voice note whose download takes 45 s holds no other chat and no reaction, and its sender\'s text comes after it', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir, [{ method: 'download', holdMs: 45_000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    const t0 = Date.now()
    await wait(5000)
    deliver(dir, [text(2, OTHER, 'from another chat'), reaction(3, OWNER, 500, '👍'), text(4, OWNER, 'after my note')])
    const t5 = Date.now()
    await passedAtOnce(channel, t5)
    await until(() => contents(channel).includes(heard('v1')), 50_000)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(44_000)
    expect(Date.now() - t0).toBeLessThan(46_000)
    await until(() => contents(channel).includes('after my note'), 4000)
    const order = contents(channel)
    expect(order.indexOf(heard('v1'))).toBeLessThan(order.indexOf('after my note'))
    expect(order.filter(c => c === 'after my note')).toHaveLength(1)
    // The record times each step: the download held 45 s.
    await until(() => doneLine(dir, 1) !== undefined, 4000)
    expect(doneLine(dir, 1).ms.download).toBeGreaterThanOrEqual(45_000)
    expect(doneLine(dir, 1).ms.download).toBeLessThan(45_000 + 2 * STEP_MS)
    expect(doneLine(dir, 1).outcome).toBe('transcribed')
    await channel.close()
  }, 60000)

  test('I1b a voice note whose getFile takes 45 s holds no other chat and no reaction, and its sender\'s text comes after it', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir, [{ method: 'getFile', holdMs: 45_000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'getFile'), 4000)
    const t0 = Date.now()
    await wait(5000)
    deliver(dir, [text(2, OTHER, 'from another chat'), reaction(3, OWNER, 500, '👍'), text(4, OWNER, 'after my note')])
    const t5 = Date.now()
    await passedAtOnce(channel, t5)
    await until(() => channel.inbound().some(n => n.meta.message_id === '101'), 50_000)
    expect(contents(channel)).toContain(heard('v1'))
    expect(Date.now() - t0).toBeGreaterThanOrEqual(44_000)
    expect(Date.now() - t0).toBeLessThan(46_000)
    await until(() => contents(channel).includes('after my note'), 4000)
    const order = contents(channel)
    expect(order.indexOf(heard('v1'))).toBeLessThan(order.indexOf('after my note'))
    await channel.close()
  }, 60000)

  test('I2 a note the transcription refuses reaches Claude with the reason, which the record keeps whole across a restart', async () => {
    const dir = state()
    const body = '<html>\n<body class="error">Bad gateway; try again</body>\n</html>'
    const channel = server(dir, [{ method: 'transcribe', error: { error_code: 502, description: 'Bad Gateway' }, body }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => doneLine(dir, 1) !== undefined, 6000)
    const [note] = channel.inbound()
    expect(note.content).toBe('(voice message)')
    expect(note.meta.transcript_error).toBe(metaText(`transcription HTTP 502: ${body}`, 300))
    expect(note.meta.transcript_error).toContain('HTTP 502')
    expect(note.meta.transcript_error).not.toMatch(/[<>"\n]/)
    expect(note.meta.audio_path).toBeDefined()
    expect(note.meta.attachment_file_id).toBe('v1')
    const reason = `transcription HTTP 502: ${body}`
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'untranscribed', reason })
    await channel.close()
    const next = server(dir)
    await next.ready()
    await until(() => polledBy(dir, next), 4000)
    await wait(1000)
    expect(doneLine(dir, 1)?.reason).toBe(reason)
    expect(next.inbound()).toEqual([])
    await next.close()
  }, 30000)

  test('I3 a note in its download when the server is killed reaches the next session transcribed', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 15_000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    await wait(10_000)
    const first = channel.serverPid()
    await kill(channel)
    const confirming = calls(dir).find(c => c.method === 'getUpdates' && c.pid === first && c.payload.offset === 2)
    expect(confirming?.started).toContain(1)
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    expect(contents(next)).toEqual([heard('v1')])
    await next.close()
  }, 30000)

  test('I4 a note whose download finishes while the server shuts down goes to the next session, not the stopping one', async () => {
    const dir = state()
    const env = {
      TELEGRAM_STT_OPENAI_KEY: 'test-key',
      TELEGRAM_TEST_FILES: JSON.stringify(FILES),
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'download', holdMs: 15_000 }, { method: 'editMessageText', has: 'No longer followed', holdMs: 6000 }]),
    }
    const s = await session(env, dir)
    s.begin('a1', 'Long job')
    await s.next(t => row(t, 1).startsWith('1. ⏳'))
    deliver(dir, [voice(2, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    const t0 = Date.now()
    await wait(14_000)
    s.channel.child.stdin.end()
    await until(() => s.channel.exited(), EXIT_MS)
    expect(Date.now() - t0).toBeGreaterThan(15_000)
    expect(contents(s.channel)).toEqual(['subagents test'])
    expect(doneLine(dir, 2)).toBeUndefined()
    // Its work ended once shutdown had begun, so the stopping server kept none
    // of it: the next server does the work.
    expect(results(dir, 2)).toEqual([])
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    expect(contents(next)).toEqual([heard('v1')])
    await next.close()
  }, 40000)

  test('I5 a note the record holds unfinished, which the first poll brings again, reaches Claude once', async () => {
    const dir = state()
    const note = voice(7, OWNER, 'v1')
    writeRecord(dir, [startLine(note)])
    deliver(dir, [note])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length > 0, 6000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1000)
    expect(contents(channel)).toEqual([heard('v1')])
    await channel.close()
  }, 20000)

  test('I6 two voice notes from one sender download side by side and arrive in order', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1'), voice(2, OWNER, 'v2')])
    await until(() => called(dir, 'download'), 4000)
    const t0 = Date.now()
    await until(() => channel.inbound().length === 2, 12_000)
    expect(Date.now() - t0).toBeLessThan(6000)
    expect(contents(channel)).toEqual([heard('v1'), heard('v2')])
    await channel.close()
  }, 30000)

  test('I7 a photo whose download is held lets another chat\'s text through at once', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    deliver(dir, [photo(1, OWNER, 'p1')])
    await until(() => called(dir, 'download'), 4000)
    await wait(1000)
    deliver(dir, [text(2, OTHER, 'meanwhile')])
    const t1 = Date.now()
    await until(() => contents(channel).includes('meanwhile'), 2000)
    expect(Date.now() - t1).toBeLessThan(1000)
    await until(() => channel.inbound().some(n => n.meta.image_path), 8000)
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'photo saved' })
    await channel.close()
  }, 30000)

  test('I8 an edit of a text sent behind a held note comes after the note and the text', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 3000 }])
    await channel.ready()
    deliver(dir, [
      voice(1, OWNER, 'v1'),
      text(2, OWNER, 'deploy to staging'),
      { update_id: 3, edited_message: { message_id: 102, date: seconds(), edit_date: seconds() + 1, from: OWNER, chat: dmOf(OWNER), text: 'deploy to prod' } },
    ])
    await until(() => channel.inbound().length === 3, 10_000)
    expect(contents(channel)).toEqual([heard('v1'), 'deploy to staging', 'deploy to prod'])
    expect(channel.inbound()[2]!.meta.edited).toBe('true')
    await channel.close()
  }, 30000)

  test('I10 the poll heartbeat advances while a download is held', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    const beat = () => JSON.parse(readFileSync(join(dir, 'poll-heartbeat.json'), 'utf8')).at as number
    const first = beat()
    await wait(3000)
    expect(beat()).toBeGreaterThan(first + 2000)
    await channel.close()
  }, 20000)

  test('I11 a press and a typed permission answer from the sender of a held note reach Claude before the note', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'] })
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }], {
      TELEGRAM_ALERT_CHAT: '1',
      TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 100 }),
    })
    await channel.ready()
    await until(() => channel.stderr().includes('polling as '), 6000)
    const sent = (await channel.request('tools/call', { name: 'reply', arguments: { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] } })).result
    const asked = Number(/; buttons on message (\d+)$/.exec(sent.content[0].text)![1])
    const send = calls(dir).find(c => c.method === 'sendMessage' && c.message_id === asked)!
    const markup = typeof send.payload.reply_markup === 'string' ? JSON.parse(send.payload.reply_markup) : send.payload.reply_markup
    const data = markup.inline_keyboard.flat().find((b: { text: string }) => b.text === 'Yes').callback_data
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    deliver(dir, [
      { update_id: 2, callback_query: { id: 'cb1', chat_instance: 'c', data, from: OWNER, message: { message_id: asked, date: seconds(), chat: dmOf(OWNER), text: 'Merge now?', reply_markup: markup } } },
      text(3, OWNER, 'yes abcde'),
    ])
    const answered = () => channel.notifications.some(n => n.method === 'notifications/claude/channel/permission')
    await until(() => answered() && channel.inbound().some(n => n.meta.button === 'Yes'), 2000)
    expect(contents(channel)).not.toContain(heard('v1'))
    await until(() => contents(channel).includes(heard('v1')), 8000)
    await channel.close()
  }, 30000)

  test('I16 with the record unwritable, a held note still arrives transcribed and another chat passes at once', async () => {
    const dir = state(PEOPLE)
    mkdirSync(join(dir, 'arrivals.jsonl'))
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'download'), 4000)
    deliver(dir, [text(2, OTHER, 'meanwhile')])
    const t1 = Date.now()
    await until(() => contents(channel).includes('meanwhile'), 2000)
    expect(Date.now() - t1).toBeLessThan(1000)
    await until(() => contents(channel).includes(heard('v1')), 8000)
    expect(channel.stderr()).toContain('arrivals.jsonl not written')
    expect(channel.stderr()).toContain('arrivals.jsonl not read')
    await channel.close()
  }, 30000)
})

describe.skipIf(process.platform !== 'linux')('the replay of the record at start', () => {
  test('I21 a delivered burst of two texts and a delivered edit are not delivered again by the next server', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [text(1, OWNER, 'first half'), text(2, OWNER, 'second half')])
    await until(() => channel.inbound().length === 1, 4000)
    expect(contents(channel)).toEqual(['first half\nsecond half'])
    deliver(dir, [{ update_id: 3, edited_message: { message_id: 102, date: seconds(), edit_date: seconds() + 1, from: OWNER, chat: dmOf(OWNER), text: 'second half, edited' } }])
    await until(() => channel.inbound().length === 2, 4000)
    expect(contents(channel)[1]).toBe('second half, edited')
    await wait(500)
    await channel.close()
    const next = server(dir)
    await next.ready()
    await until(() => polledBy(dir, next), 4000)
    await wait(1500)
    expect(next.inbound()).toEqual([])
    await next.close()
  }, 20000)

  test('I22 an edit that leaves its text as Claude last got it writes no start line', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [
      text(1, OWNER, 'as it was'),
      { update_id: 2, edited_message: { message_id: 101, date: seconds(), edit_date: seconds() + 1, from: OWNER, chat: dmOf(OWNER), text: 'as it was', entities: [{ type: 'italic', offset: 0, length: 2 }] } },
    ])
    await until(() => channel.inbound().length === 1, 4000)
    await wait(1000)
    expect(contents(channel)).toEqual(['as it was'])
    expect(record(dir).filter(l => l.update_id === 2)).toEqual([])
    expect(unfinished(dir)).toEqual([])
    await channel.close()
  }, 20000)

  test('I12 a replay goes on past an entry whose handling throws, and a poll retry replays nothing again', async () => {
    const dir = state()
    const note = voice(3, OWNER, 'v1')
    writeRecord(dir, [
      startLine(text(1, OWNER, 'from the record')),
      { line: 'start', update_id: 2, sent: Date.now(), arrived: Date.now(), at: Date.now(), update: null },
      startLine(note),
    ])
    const channel = server(dir, [{ method: 'getUpdates', times: 1, error: CONFLICT }, { method: 'download', holdMs: 5000 }])
    await channel.ready()
    await until(() => channel.stderr().includes('409 Conflict'), 4000)
    await until(() => calls(dir).some(c => c.method === 'getUpdates' && !c.refused), 4000)
    deliver(dir, [text(4, OWNER, 'a new text')])
    await until(() => contents(channel).includes('a new text'), 10_000)
    await wait(1000)
    expect(contents(channel)).toEqual(['from the record', heard('v1'), 'a new text'])
    expect(doneLine(dir, 2)?.reason).toContain('replay failed')
    expect(record(dir).filter(l => l.line === 'replayed' && l.update_id === 3)).toEqual([])
    await channel.close()
  }, 30000)

  test('I13 a recorded group message that mentions the bot is delivered on replay', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: true, allowFrom: [] } } })
    const group = { id: -100, type: 'supergroup', title: 'g' }
    const mention = `@${BOT} check this`
    writeRecord(dir, [startLine(message(1, OTHER, { text: mention, entities: [{ type: 'mention', offset: 0, length: BOT.length + 1 }] }, group))])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length > 0, 6000)
    expect(contents(channel)).toEqual([mention])
    await channel.close()
  }, 20000)

  test('I13b a recorded text quoting part of a rich reply, its entry unfinished, reaches the next server once with the words quoted', async () => {
    const dir = state()
    const replied = {
      message_id: 90, date: seconds(), chat: dmOf(OWNER), from: { id: 123, is_bot: true, first_name: 'Test', username: BOT },
      rich_message: { blocks: [{ type: 'paragraph', text: ['Two ways on. ', { type: 'bold', text: 'Roll back first.' }] }] },
    }
    const quote = { text: '', rich_texts: [{ type: 'bold', text: 'Roll back first.' }], position: 13, is_manual: true }
    writeRecord(dir, [startLine(message(1, OWNER, { text: 'why this one?', reply_to_message: replied, quote }))])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length > 0, 6000)
    await until(() => doneLine(dir, 1) !== undefined, 4000)
    await wait(500)
    expect(channel.inbound().map(n => [n.content, n.meta.reply_to_message_id, n.meta.reply_to_user, n.meta.reply_quote])).toEqual([
      ['why this one?', '90', 'this bot', 'Roll back first.'],
    ])
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'delivered' })
    await channel.close()
  }, 20000)

  test('I14 entries over 24 h old are closed, not replayed, while a younger one is, and an old finished id never drops a new update', async () => {
    const dir = state()
    const now = Date.now()
    const at = (ms: number) => Math.floor((now - ms) / 1000)
    const old = voice(1, OWNER, 'v1', at(25 * HOUR))
    const young = voice(2, OWNER, 'v2', at(23 * HOUR))
    const again = voice(3, OWNER, 'v3', at(25 * HOUR))
    const week = text(4, OWNER, 'eight days ago')
    writeRecord(dir, [
      startLine(week, now - 8 * 24 * HOUR),
      { line: 'done', update_id: 4, at: now - 8 * 24 * HOUR, outcome: 'delivered' },
      startLine(old, now - 25 * HOUR, now - 25 * HOUR),
      startLine(young, now - 23 * HOUR, now - 23 * HOUR),
      startLine(again, now - 25 * HOUR, now - 1 * HOUR),
    ])
    deliver(dir, [text(4, OWNER, 'a new update with an old id')])
    const channel = server(dir)
    await channel.ready()
    await until(() => contents(channel).includes('a new update with an old id'), 6000)
    await wait(1000)
    expect(contents(channel)).toEqual([heard('v2'), 'a new update with an old id'])
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'not replayed', reason: 'older than 24 h, the time Telegram keeps an update' })
    expect(doneLine(dir, 3)).toMatchObject({ outcome: 'not replayed' })
    await channel.close()
  }, 20000)

  test('I14b a new update with an old finished id, cut off before its done line, reaches the next session with its own words, never the old entry\'s', async () => {
    const dir = state()
    // An eight-day-old note under update id 4, transcribed and delivered, then
    // a new note Telegram gave the same id, cut off with its start line alone.
    const week = Date.now() - 8 * 24 * HOUR
    writeRecord(dir, [
      startLine(voice(4, OWNER, 'v2', Math.floor(week / 1000)), week, week),
      { line: 'result', update_id: 4, at: week, outcome: 'transcribed', text: 'heard: the second note', path: join(dir, 'inbox', '4-u-v2.ogg'), transcribed_by: 'a-model-from-before' },
      { line: 'done', update_id: 4, at: week, outcome: 'transcribed' },
      startLine(voice(4, OWNER, 'v1')),
    ])
    expect(unfinished(dir)).toEqual([4])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length > 0, 6000)
    await wait(1000)
    expect(contents(channel)).toEqual([heard('v1')])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    expect(results(dir, 4).map(l => l.text)).toEqual(['heard: the second note', 'heard: the first note'])
    expect(unfinished(dir)).toEqual([])
    await channel.close()
  }, 20000)

  test('I14c a new update under the id of an entry left unfinished, or of a result line with no start line, reaches the next session with its own file\'s work, never the other file\'s', async () => {
    const dir = state()
    const inbox = join(dir, 'inbox')
    // Under update ids 4 and 5, an eight-day-old note, transcribed, and an
    // eight-day-old photo, saved, whose hand-on never completed in a server
    // that ran on; under id 6, a result line another note left with no start
    // line before it. Telegram then gave each id to a new message, cut off
    // with its start line alone.
    const week = Date.now() - 8 * 24 * HOUR
    const old = Math.floor(week / 1000)
    const oldShot = join(inbox, '5-u-p2.jpg')
    writeRecord(dir, [
      startLine(voice(4, OWNER, 'v2', old), week, week),
      { line: 'result', update_id: 4, at: week, outcome: 'transcribed', text: 'heard: the second note', path: join(inbox, '4-u-v2.ogg'), transcribed_by: 'a-model-from-before' },
      startLine(photo(5, OWNER, 'p2', old), week, week),
      { line: 'result', update_id: 5, at: week, outcome: 'photo saved', path: oldShot },
      { line: 'result', update_id: 6, at: week, outcome: 'transcribed', text: 'heard: the second note', path: join(inbox, '6-u-v2.ogg'), transcribed_by: 'a-model-from-before' },
      startLine(voice(4, OWNER, 'v1')),
      startLine(photo(5, OWNER, 'p1')),
      startLine(voice(6, OWNER, 'v3')),
    ])
    expect(unfinished(dir)).toEqual([4, 5, 6])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length === 3, 6000)
    await wait(1000)
    expect(contents(channel)).toEqual([heard('v1'), '(photo)', heard('v3')])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    expect(transcribed(dir, 'v3')).toHaveLength(1)
    const shot = channel.inbound()[1]!.meta.image_path
    expect(calls(dir).filter(c => c.method === 'getFile' && c.payload.file_id === 'p1')).toHaveLength(1)
    expect(shot).not.toBe(oldShot)
    expect(shot).toMatch(/-u-p1\.jpg$/)
    expect(existsSync(shot)).toBe(true)
    expect(results(dir, 4).map(l => l.text)).toEqual(['heard: the second note', 'heard: the first note'])
    expect(results(dir, 5).map(l => l.path)).toEqual([oldShot, shot])
    expect(results(dir, 6).map(l => l.text)).toEqual(['heard: the second note', 'heard: the third note'])
    expect(unfinished(dir)).toEqual([])
    await channel.close()
  }, 20000)

  test('I15 a replayed note counts its limit from the replay, not from its first arrival', async () => {
    const dir = state()
    const tenMinutes = 10 * 60 * 1000
    const note = voice(1, OWNER, 'v1', Math.floor((Date.now() - tenMinutes) / 1000))
    writeRecord(dir, [startLine(note, Date.now() - tenMinutes, Date.now() - tenMinutes)])
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    await until(() => channel.inbound().length > 0, 10_000)
    expect(contents(channel)).toEqual([heard('v1')])
    await channel.close()
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('delivery and order across a crash or a shutdown', () => {
  test('I17 a photo in its batch gap at a crash, with the round unconfirmed, arrives once in the next session', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    const release = await holdLoop(dir)
    const round = [photo(1, OWNER, 'p1'), heldPress(2)]
    deliver(dir, round)
    await until(() => results(dir, 1).length > 0, 4000)
    await wait(1)
    expect(unconfirmed(dir, 2)).toBe(true)
    await kill(channel)
    release()
    expect(channel.inbound()).toEqual([])
    deliver(dir, round)
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1500)
    expect(next.inbound().map(n => n.meta.message_id)).toEqual(['101'])
    // The photo saved before the crash, from its result line: no new lookup.
    expect(next.inbound()[0]!.meta.image_path).toBe(results(dir, 1)[0].path)
    expect(existsSync(results(dir, 1)[0].path)).toBe(true)
    expect(calls(dir).filter(c => c.method === 'getFile' && c.pid === next.serverPid())).toEqual([])
    await next.close()
  }, 30000)

  test('I17b a text in its batch gap behind a delivered note at a crash arrives once in the next session, after the note', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 1000 }])
    await channel.ready()
    const release = await holdLoop(dir)
    const round = [voice(1, OWNER, 'v1'), text(2, OWNER, 'right after'), heldPress(3)]
    deliver(dir, round)
    await until(() => contents(channel).includes(heard('v1')), 4000)
    expect(unconfirmed(dir, 3)).toBe(true)
    await kill(channel)
    release()
    expect(contents(channel)).toEqual([heard('v1')])
    deliver(dir, round)
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1500)
    expect(contents(next)).toEqual(['right after'])
    await next.close()
  }, 30000)

  test('I18 a text and a note from one sender, cut by a crash before the confirming poll, arrive in order, each once', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    const release = await holdLoop(dir)
    const round = [text(1, OWNER, 'listen to this'), voice(2, OWNER, 'v1'), heldPress(3)]
    deliver(dir, round)
    await until(() => startedLine(dir, 2), 4000)
    await wait(1000)
    expect(unconfirmed(dir, 3)).toBe(true)
    await kill(channel)
    release()
    expect(channel.inbound()).toEqual([])
    deliver(dir, round)
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length >= 2, 10_000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1500)
    expect(contents(next)).toEqual(['listen to this', heard('v1')])
    await next.close()
  }, 30000)

  test('I18b a text and a note handled after a clean close began arrive in the next session in order, each once', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'download', holdMs: 5000 }])
    await channel.ready()
    const first = channel.serverPid()
    const release = await holdLoop(dir)
    const round = [heldPress(1), text(2, OWNER, 'listen to this'), voice(3, OWNER, 'v1')]
    deliver(dir, round)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1000)
    // The loop waits on the press: the text behind it is not handled yet.
    expect(startedLine(dir, 2)).toBe(false)
    // The text and the note are handled once the close has begun.
    channel.child.stdin.end()
    await until(() => channel.stderr().includes('shutting down'), 4000)
    release()
    await until(() => channel.exited(), EXIT_MS)
    expect(channel.inbound()).toEqual([])
    // No file work starts once shutdown has begun.
    expect(calls(dir).filter(c => c.method === 'getFile' && c.pid === first)).toEqual([])
    // Telegram still holds every update at or above the stopping server's
    // last polled offset.
    const offset = Math.max(...calls(dir).filter(c => c.method === 'getUpdates' && c.pid === first).map(c => c.payload.offset ?? 0))
    expect(offset).toBe(2)
    deliver(dir, round.filter(u => u.update_id >= offset))
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length >= 2, 10_000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1500)
    expect(contents(next)).toEqual(['listen to this', heard('v1')])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    await next.close()
  }, 30000)

  test('I19 a lone text in its batch gap at a crash after the confirming poll arrives in the next session', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [text(1, OWNER, 'only this')])
    const pid = channel.serverPid()
    await until(() => calls(dir).some(c => c.method === 'getUpdates' && c.pid === pid && c.payload.offset === 2), 4000)
    await kill(channel)
    expect(channel.inbound()).toEqual([])
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    await wait(1000)
    expect(contents(next)).toEqual(['only this'])
    await next.close()
  }, 20000)

  test('I20 a lone text in its batch gap when Claude Code has gone arrives once in the next session', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [text(1, OWNER, 'only this')])
    const pid = channel.serverPid()
    await until(() => calls(dir).some(c => c.method === 'getUpdates' && c.pid === pid && c.payload.offset === 2), 4000)
    channel.child.stdout.destroy()
    channel.child.stderr.destroy()
    channel.child.stdin.end()
    await until(() => channel.exited(), EXIT_MS)
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    await wait(1000)
    expect(contents(next)).toEqual(['only this'])
    await next.close()
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('what a file work made, in the record', () => {
  test('I31 a note\'s transcript, a photo\'s saved file and each failure go into the record as a result line between the start and done lines; a text writes none', async () => {
    const dir = state()
    const body = '<html>\n<body class="error">Bad gateway; try again</body>\n</html>'
    const channel = server(dir, [
      { method: 'transcribe', has: FILES.v2!.text, error: { error_code: 502, description: 'Bad Gateway' }, body },
      { method: 'download', has: FILES.p2!.path, error: { error_code: 404, description: 'Not Found' } },
    ])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1'), photo(2, OWNER, 'p1'), voice(3, OWNER, 'v2'), photo(4, OWNER, 'p2'), text(5, OWNER, 'and a text')])
    await until(() => [1, 2, 3, 4, 5].every(id => doneLine(dir, id) !== undefined), 10_000)
    const lines = (id: number) => record(dir).filter(l => l.update_id === id).map(l => l.line)
    for (const id of [1, 2, 3, 4]) expect(lines(id)).toEqual(['start', 'result', 'done'])
    expect(lines(5)).toEqual(['start', 'done'])

    // The transcript: the words the session got, the recording on its tag, in
    // the inbox, and the model the tag names.
    const note = channel.inbound().find(n => n.meta.message_id === '101')!
    const [said] = results(dir, 1)
    expect(note.content).toBe(`[transcript] ${said.text}`)
    expect(said).toEqual({ line: 'result', update_id: 1, at: said.at, outcome: 'transcribed', text: 'heard: the first note', path: note.meta.audio_path, transcribed_by: note.meta.transcribed_by })
    expect(said.path.startsWith(join(dir, 'inbox'))).toBe(true)
    expect(existsSync(said.path)).toBe(true)
    expect(note.meta.transcribed_by).toBe('gpt-transcribe')

    // The saved photo, as its tag names it.
    const shot = channel.inbound().find(n => n.meta.image_path)!
    expect(results(dir, 2)).toEqual([{ line: 'result', update_id: 2, at: results(dir, 2)[0].at, outcome: 'photo saved', path: shot.meta.image_path }])

    // The refused note: its outcome, its whole reason and its saved file.
    const refused = channel.inbound().find(n => n.meta.message_id === '103')!
    const reason = `transcription HTTP 502: ${body}`
    expect(results(dir, 3)).toEqual([{ line: 'result', update_id: 3, at: results(dir, 3)[0].at, outcome: 'untranscribed', reason, path: refused.meta.audio_path }])
    expect(doneLine(dir, 3)).toMatchObject({ outcome: 'untranscribed', reason })

    // The photo whose download failed: its reason, and no path.
    expect(results(dir, 4)).toEqual([{ line: 'result', update_id: 4, at: results(dir, 4)[0].at, outcome: 'photo missing', reason: 'download HTTP 404' }])
    expect(doneLine(dir, 4)).toMatchObject({ outcome: 'photo missing', reason: 'download HTTP 404' })
    await channel.close()
  }, 30000)

  test('I32 a note handed on before the server closed is not handed in again, and the record still holds its words', async () => {
    const dir = state()
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => doneLine(dir, 1) !== undefined, 6000)
    expect(contents(channel)).toEqual([heard('v1')])
    await channel.close()
    const next = server(dir)
    await next.ready()
    await until(() => polledBy(dir, next), 4000)
    await wait(1500)
    expect(next.inbound()).toEqual([])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    expect(results(dir, 1).map(l => l.text)).toEqual(['heard: the first note'])
    await next.close()
  }, 20000)

  // One sender's two notes: the first's lookup held 20 s, the second's work
  // done while it waits in the lane behind the first; the server cut at about
  // 10 s. The next server hands both in, in order, the second from its result
  // line, with no file step.
  async function cutBehindSlowNote(cut: (s: Server) => Promise<void>): Promise<void> {
    const dir = state()
    const channel = server(dir, [{ method: 'getFile', has: 'v1', holdMs: 20_000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1'), voice(2, OWNER, 'v2')])
    await until(() => called(dir, 'getFile'), 4000)
    const t0 = Date.now()
    await until(() => results(dir, 2).length > 0, 6000)
    await wait(Math.max(1, 10_000 - (Date.now() - t0)))
    await cut(channel)
    expect(channel.inbound()).toEqual([])
    expect(results(dir, 2).map(l => l.text)).toEqual(['heard: the second note'])
    expect(results(dir, 1)).toEqual([])
    expect(unfinished(dir)).toEqual([1, 2])
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length === 2, 10_000)
    await wait(1000)
    expect(contents(next)).toEqual([heard('v1'), heard('v2')])
    expect(fileSteps(doneLine(dir, 2))).toEqual([])
    expect(fileSteps(doneLine(dir, 1))).toEqual(FILE_STEPS)
    expect(transcribed(dir, 'v2')).toHaveLength(1)
    expect(results(dir, 2)).toHaveLength(1)
    expect(unfinished(dir)).toEqual([])
    await next.close()
  }

  test('I33 a note transcribed while waiting behind a slower one, when the server is killed, reaches the next session once, from its result line', async () => {
    await cutBehindSlowNote(kill)
  }, 40000)

  test('I33b a note transcribed while waiting behind a slower one, when the server\'s input ends, reaches the next session once, from its result line', async () => {
    await cutBehindSlowNote(async s => {
      s.child.stdin.end()
      await until(() => s.exited(), EXIT_MS)
    })
  }, 40000)

  test('I34 a note whose hand-on never completes, as Claude Code stopped reading, reaches the next session from its result line', async () => {
    const dir = state()
    const channel = server(dir, [{ method: 'transcribe', holdMs: 5000 }])
    await channel.ready()
    deliver(dir, [voice(1, OWNER, 'v1')])
    await until(() => called(dir, 'transcribe'), 4000)
    channel.child.stdout.destroy()
    channel.child.stderr.destroy()
    await until(() => results(dir, 1).length > 0, 8000)
    await wait(1000)
    expect(doneLine(dir, 1)).toBeUndefined()
    expect(unfinished(dir)).toEqual([1])
    channel.child.stdin.end()
    await until(() => channel.exited(), EXIT_MS)
    expect(doneLine(dir, 1)).toBeUndefined()
    const next = server(dir)
    await next.ready()
    await until(() => next.inbound().length > 0, 6000)
    await wait(1000)
    expect(contents(next)).toEqual([heard('v1')])
    expect(fileSteps(doneLine(dir, 1))).toEqual([])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    await next.close()
  }, 30000)

  test('I35 a held transcript and a held photo reach Claude from the record with no file call, even with speech to text off, and the replay writes no result line of its own', async () => {
    const dir = state()
    const inbox = join(dir, 'inbox')
    mkdirSync(inbox)
    const audio = join(inbox, '1-u-v1.ogg')
    const image = join(inbox, '2-u-p1.jpg')
    writeFileSync(audio, FILES.v1!.text)
    writeFileSync(image, FILES.p1!.text)
    const said = { line: 'result', update_id: 1, at: Date.now(), outcome: 'transcribed', text: 'heard: the first note', path: audio, transcribed_by: 'a-model-from-before' }
    const saved = { line: 'result', update_id: 2, at: Date.now(), outcome: 'photo saved', path: image }
    writeRecord(dir, [startLine(voice(1, OWNER, 'v1')), said, startLine(photo(2, OWNER, 'p1')), saved])
    const channel = server(dir, [], { TELEGRAM_STT_OPENAI_KEY: '' })
    await channel.ready()
    await until(() => channel.inbound().length === 2, 6000)
    await wait(1000)
    const [note, shot] = channel.inbound()
    expect(note.content).toBe(heard('v1'))
    expect(note.meta).toMatchObject({ transcribed_by: 'a-model-from-before', audio_path: audio, attachment_kind: 'voice' })
    expect(note.meta.attachment_file_id).toBeUndefined()
    expect(shot.meta.image_path).toBe(image)
    expect(FILE_STEPS.filter(method => called(dir, method))).toEqual([])
    expect(record(dir).filter(l => l.line === 'result')).toEqual([said, saved])
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'transcribed' })
    expect(doneLine(dir, 2)).toMatchObject({ outcome: 'photo saved' })
    expect(fileSteps(doneLine(dir, 1))).toEqual([])
    expect(fileSteps(doneLine(dir, 2))).toEqual([])
    await channel.close()
  }, 20000)

  test('I35b a held transcript of an audio file and of a video note reaches Claude from the record with no file call, even with speech to text off', async () => {
    const dir = state()
    const inbox = join(dir, 'inbox')
    mkdirSync(inbox)
    const song = join(inbox, '1-u-a1.mp3')
    const clip = join(inbox, '2-u-n1.mp4')
    writeFileSync(song, FILES.a1!.text)
    writeFileSync(clip, FILES.n1!.text)
    const heardSong = { line: 'result', update_id: 1, at: Date.now(), outcome: 'transcribed', text: 'heard: an audio file', path: song, transcribed_by: 'a-model-from-before' }
    const heardClip = { line: 'result', update_id: 2, at: Date.now(), outcome: 'transcribed', text: 'heard: a video note', path: clip, transcribed_by: 'a-model-from-before' }
    writeRecord(dir, [startLine(audio(1, OWNER, 'a1')), heardSong, startLine(videoNote(2, OWNER, 'n1')), heardClip])
    const channel = server(dir, [], { TELEGRAM_STT_OPENAI_KEY: '' })
    await channel.ready()
    await until(() => channel.inbound().length === 2, 6000)
    await wait(1000)
    const [fromSong, fromClip] = channel.inbound()
    expect(fromSong.content).toBe(heard('a1'))
    expect(fromSong.meta).toMatchObject({ transcribed_by: 'a-model-from-before', audio_path: song, attachment_kind: 'audio' })
    expect(fromClip.content).toBe(heard('n1'))
    expect(fromClip.meta).toMatchObject({ transcribed_by: 'a-model-from-before', audio_path: clip, attachment_kind: 'video_note' })
    expect(FILE_STEPS.filter(method => called(dir, method))).toEqual([])
    expect(record(dir).filter(l => l.line === 'result')).toEqual([heardSong, heardClip])
    expect(doneLine(dir, 1)).toMatchObject({ outcome: 'transcribed' })
    expect(doneLine(dir, 2)).toMatchObject({ outcome: 'transcribed' })
    await channel.close()
  }, 20000)

  test('I36 a held failure is tried afresh: the replay transcribes the note again', async () => {
    const dir = state()
    const failure = { line: 'result', update_id: 1, at: Date.now(), outcome: 'untranscribed', reason: 'transcription HTTP 502: Bad Gateway', path: join(dir, 'inbox', '1-u-v1.ogg') }
    writeRecord(dir, [startLine(voice(1, OWNER, 'v1')), failure])
    const channel = server(dir)
    await channel.ready()
    await until(() => channel.inbound().length > 0, 6000)
    await wait(1000)
    expect(contents(channel)).toEqual([heard('v1')])
    expect(transcribed(dir, 'v1')).toHaveLength(1)
    expect(results(dir, 1).map(l => l.outcome)).toEqual(['untranscribed', 'transcribed'])
    await channel.close()
  }, 20000)
})
