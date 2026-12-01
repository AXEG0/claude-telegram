// A copy sent again goes only to a sender still admitted, by every path: the
// same notification, or rebuilt from the record. A refusal hands nothing on
// and writes the line that ends that event's wait: a replayed line for a first
// event, a not admitted late line for a late one; and a not admitted late line
// after a keyed one ends the late event's wait. On the driven clock, the access
// file read live; the test plays the plugin's hooks module by calling
// arrivals_taken. Only Telegram's HTTP, its file host and the transcription
// endpoint are fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, STEP_MS, until, wait, type Server } from './fixtures/harness.ts'
import { ABSENT_MS, IDLE_MS } from './taken.ts'

beforeEach(driveClock)
afterEach(cleanup)

const SENDER = { id: 1, is_bot: false, first_name: 'Sender', username: 'sender' }
const OTHER = { id: 2, is_bot: false, first_name: 'Other', username: 'other' }
const DM = { id: 1, type: 'private' }
const GROUP = { id: -100, type: 'supergroup', title: 'g' }
const MINUTE = 60_000
const seconds = () => Math.floor(Date.now() / 1000)
const FILES: Record<string, { path: string; text: string }> = {
  v1: { path: 'voice/file_1.oga', text: 'the first note' },
}
// The secret word each sender's text carries, which no log line may hold.
const WORDS = 'zebra-quartz-refused'

type Update = { update_id: number; message: { message_id: number; date: number } & Record<string, unknown> }
const textIn = (update_id: number, from: typeof SENDER, chat: object, words: string) =>
  ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from, chat, text: words } })
const voice = (update_id: number, date = seconds() - 600): Update => ({
  update_id,
  message: {
    message_id: 100 + update_id, date, from: SENDER, chat: DM,
    voice: { file_id: 'v1', file_unique_id: 'u-v1', duration: 3, mime_type: 'audio/ogg', file_size: FILES.v1!.text.length },
  },
})

const record = (dir: string): any[] => existsSync(join(dir, 'arrivals.jsonl'))
  ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  : []
const linesOf = (dir: string, id: number) => record(dir).filter(l => l.update_id === id)
const writeRecord = (dir: string, lines: object[]) =>
  writeFileSync(join(dir, 'arrivals.jsonl'), lines.map(l => `${JSON.stringify(l)}\n`).join(''))
const setAccess = (dir: string, access: object) => writeFileSync(join(dir, 'access.json'), JSON.stringify(access))
const serverLog = (dir: string) => readdirSync(join(dir, 'logs')).filter(f => f.startsWith('server-')).map(f => readFileSync(join(dir, 'logs', f), 'utf8')).join('')

// A notification's key, as the module reads it from the tag, and as a line
// carries it.
const keyOf = (meta: Record<string, string>) => {
  const k: Record<string, string> = { chat_id: meta.chat_id!, message_id: meta.message_id!, ts: meta.ts! }
  for (const m of ['edited', 'late', 'reaction', 'button']) if (meta[m] !== undefined) k[m] = meta[m]!
  return k
}
const keyArray = (u: Update, late = false) => ['1', String(u.message.message_id), new Date(u.message.date * 1000).toISOString(), null, late ? 'true' : null, null, null]

// The record an earlier server left for a note whose file work ran past its
// hand-on.
const startLine = (u: Update) => ({ line: 'start', update_id: u.update_id, sent: u.message.date * 1000, arrived: Date.now() - 10 * MINUTE, at: Date.now() - 10 * MINUTE, update: u })
const firstDone = (u: Update, until: number) => ({
  line: 'done', update_id: u.update_id, at: Date.now() - 5 * MINUTE, chat_id: '1', message_id: String(u.message.message_id), kind: 'voice',
  ms: { queued: 0, total: 300_000 }, outcome: 'untranscribed', reason: 'getFile: Gateway Timeout', retrying_until: until, key: keyArray(u),
})
const resultLine = (u: Update) => ({ line: 'result', update_id: u.update_id, at: Date.now() - 4 * MINUTE, outcome: 'transcribed', text: `heard: ${WORDS}`, transcribed_by: 'whisper-1' })
const lateLine = (u: Update) => ({
  line: 'late', update_id: u.update_id, at: Date.now() - 3 * MINUTE, chat_id: '1', message_id: String(u.message.message_id), kind: 'voice',
  ms: { total: 420_000 }, outcome: 'transcribed', key: keyArray(u, true),
})
const taken = (u: Update, late = false) => ({ line: 'taken', update_id: u.update_id, at: Date.now() - 2 * MINUTE, key: keyArray(u, late) })

// The server, polling, reading the access file live.
async function server(dir: string, rules: object[] = []): Promise<Server> {
  const s = start(dir, fixture.argv, {
    TELEGRAM_ACCESS_MODE: '',
    TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 500 }),
    TELEGRAM_STT_OPENAI_KEY: 'test-key',
    TELEGRAM_TEST_FILES: JSON.stringify(FILES),
    TELEGRAM_TEST_RULES: JSON.stringify(rules),
  })
  await s.ready()
  await until(() => s.stderr().includes('polling as '), 6000)
  return s
}
// The hooks module's call.
async function report(s: Server, keys: Record<string, string>[], turn: 'running' | 'idle' = 'idle') {
  const r = await s.request('tools/call', { name: 'arrivals_taken', arguments: { keys, turn } })
  expect(r.result?.isError).not.toBe(true)
}
// Another sender's text, handed and reported, so the module's reports are
// shown to work and every later done line carries its key.
async function reportsOn(s: Server, dir: string, update_id: number, turn: 'running' | 'idle' = 'idle') {
  deliver(dir, [textIn(update_id, OTHER, { id: 2, type: 'private' }, 'before')])
  await until(() => s.inbound().some(n => n.content === 'before'), 6000)
  await report(s, [keyOf(s.inbound().find(n => n.content === 'before')!.meta)], turn)
}
// A server started on the record keeps nothing an earlier one handed.
async function keepsNothing(dir: string) {
  const s = await server(dir)
  expect(s.stderr()).not.toContain('an earlier server handed')
  await s.close()
}

// Once the sender is no longer let in, the idle rule's copy of the event the
// session never reported hands nothing on and writes a replayed line after
// the event's keyed done line, and a later server keeps nothing.
async function refusedFirst(s: Server, dir: string, id: number) {
  const handed = s.inbound().length
  expect(linesOf(dir, id).filter(l => l.line === 'done').map(l => Array.isArray(l.key))).toEqual([true])
  await report(s, [])
  await idleCopy(s, id, 'refused')
  expect(s.inbound().length).toBe(handed)
  await until(() => linesOf(dir, id).some(l => l.line === 'replayed'), 2000)
  expect(linesOf(dir, id).map(l => l.line)).toEqual(['start', 'done', 'replayed'])
}
// The idle rule's 30 s and its copy of the event, logged as sent again or, as
// when its sender is refused, as not sent with its reason in place of that
// line; then a second for a copy that went to reach Claude.
async function idleCopy(s: Server, id: number, how: 'sent' | 'refused', why = 'its sender is no longer let in') {
  const sent = new RegExp(`telegram channel: sent again by the idle rule [^\\n]*: update ${id} `)
  const refused = new RegExp(`telegram channel: not sent again by the idle rule: update ${id} chat -?\\d+ message \\d+: ${why}\\n`)
  await wait(IDLE_MS + STEP_MS)
  await until(() => (how === 'sent' ? sent : refused).test(s.stderr()), 2000)
  await wait(1000)
  expect(sent.test(s.stderr())).toBe(how === 'sent')
}

describe.skipIf(process.platform !== 'linux')('a copy sent again goes only to a sender still admitted', () => {
  test('departure 3. a same-notification copy of a text whose sender was taken off allowFrom hands nothing on: the record gains a replayed line after the text\'s keyed done line, the tracker lets it go, no log line holds its words, and a later server keeps nothing', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const s = await server(dir)
    await reportsOn(s, dir, 1)
    deliver(dir, [textIn(2, SENDER, DM, WORDS)])
    await until(() => s.inbound().length === 2, 6000)
    await until(() => linesOf(dir, 2).some(l => l.line === 'done'), 2000)
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await refusedFirst(s, dir, 2)
    // With no call for three minutes, the server lets go every event it
    // still keeps: none.
    await wait(ABSENT_MS + STEP_MS)
    await until(() => s.stderr().includes('the hooks module is absent'), 2000)
    expect(s.stderr()).toContain('let go 0 kept events this server handed')
    expect(s.stderr()).not.toContain(WORDS)
    expect(serverLog(dir)).not.toContain(WORDS)
    await s.close()
    await keepsNothing(dir)
  }, 90000)

  test('departure 3. a same-notification copy of a reaction whose sender was taken off allowFrom hands nothing on, and the record gains a replayed line after its keyed done line', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const s = await server(dir)
    await reportsOn(s, dir, 1)
    deliver(dir, [{ update_id: 2, message_reaction: { chat: DM, message_id: 50, user: SENDER, date: seconds(), old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } }])
    await until(() => s.inbound().some(n => n.meta.reaction !== undefined), 6000)
    await until(() => linesOf(dir, 2).some(l => l.line === 'done'), 2000)
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await refusedFirst(s, dir, 2)
    await s.close()
    await keepsNothing(dir)
  }, 60000)

  test('departure 3. a same-notification copy of a button press whose sender was taken off allowFrom hands nothing on, and the record gains a replayed line after its keyed done line', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const s = await server(dir)
    await reportsOn(s, dir, 1)
    const sent = (await s.request('tools/call', { name: 'reply', arguments: { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] } })).result
    const message = Number(/; buttons on message (\d+)$/.exec(sent.content[0].text)![1])
    const send = calls(dir).find(c => c.method === 'sendMessage' && c.message_id === message)!
    const markup = typeof send.payload.reply_markup === 'string' ? JSON.parse(send.payload.reply_markup) : send.payload.reply_markup
    const data = markup.inline_keyboard.flat().find((b: any) => b.text === 'Yes').callback_data
    deliver(dir, [{ update_id: 2, callback_query: { id: 'cb2', chat_instance: 'c', data, from: SENDER, message: { message_id: message, date: seconds(), chat: DM, text: 'Merge now?', reply_markup: markup } } }])
    await until(() => s.inbound().some(n => n.meta.button !== undefined), 6000)
    await until(() => linesOf(dir, 2).some(l => l.line === 'done'), 2000)
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await refusedFirst(s, dir, 2)
    await s.close()
    await keepsNothing(dir)
  }, 60000)

  for (const [name, access] of [
    ['its sender taken off the group\'s allowFrom', { dmPolicy: 'allowlist', allowFrom: ['2'], groups: { '-100': { requireMention: false, allowFrom: ['3'] } } }],
    ['the DM policy disabled, the group\'s entry unchanged', { dmPolicy: 'disabled', allowFrom: ['2'], groups: { '-100': { requireMention: false, allowFrom: ['1'] } } }],
  ] as const) {
    test(`departure 3. in a group, a same-notification copy of a text with ${name} hands nothing on, and the record gains a replayed line after its keyed done line`, async () => {
      const dir = state({ dmPolicy: 'allowlist', allowFrom: ['2'], groups: { '-100': { requireMention: false, allowFrom: ['1'] } } })
      const s = await server(dir)
      await reportsOn(s, dir, 1)
      deliver(dir, [textIn(2, SENDER, GROUP, WORDS)])
      await until(() => s.inbound().length === 2, 6000)
      await until(() => linesOf(dir, 2).some(l => l.line === 'done'), 2000)
      setAccess(dir, access)
      await refusedFirst(s, dir, 2)
      await s.close()
    }, 60000)
  }

  test('departure 3. in a group, a same-notification copy of a text whose sender is still on the group\'s allowFrom goes again, as the same notification', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['2'], groups: { '-100': { requireMention: false, allowFrom: ['1'] } } })
    const s = await server(dir)
    await reportsOn(s, dir, 1)
    deliver(dir, [textIn(2, SENDER, GROUP, 'still let in')])
    await until(() => s.inbound().length === 2, 6000)
    await report(s, [])
    await idleCopy(s, 2, 'sent')
    expect(s.inbound().map(n => [n.content, n.meta.chat_id, n.meta.user_id])).toEqual([['before', '2', '2'], ['still let in', '-100', '1'], ['still let in', '-100', '1']])
    expect(linesOf(dir, 2).map(l => l.line)).toEqual(['start', 'done', 'done'])
    await s.close()
  }, 60000)

  test('departure 3. a same-notification copy of a note\'s late event, which this server handed and still keeps, hands nothing on once its sender is taken off allowFrom: the record gains a not admitted late line after its keyed one, and a later server keeps nothing', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const slow = { method: 'getFile', has: '"file_id":"v1"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const s = await server(dir, [slow])
    await reportsOn(s, dir, 1, 'running')
    deliver(dir, [voice(2, seconds())])
    // The module's minute calls, a turn running all the while, until the
    // note's late event has come; then its first event is reported.
    for (let n = 0; n < 9 && !s.inbound().some(x => x.meta.late === 'true'); n++) {
      await wait(MINUTE)
      await report(s, [], 'running')
    }
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    await report(s, [keyOf(s.inbound().find(n => n.meta.attachment_kind === 'voice' && n.meta.late === undefined)!.meta)], 'running')
    await until(() => linesOf(dir, 2).some(l => l.line === 'taken'), 2000)
    await until(() => linesOf(dir, 2).some(l => l.line === 'late'), 2000)
    expect(linesOf(dir, 2).filter(l => l.line === 'late').map(l => Array.isArray(l.key))).toEqual([true])
    const handed = s.inbound().length
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await report(s, [])
    await idleCopy(s, 2, 'refused')
    expect(s.inbound().length).toBe(handed)
    await until(() => linesOf(dir, 2).filter(l => l.line === 'late').length === 2, 2000)
    const late = linesOf(dir, 2).filter(l => l.line === 'late')
    expect(late.map(l => [l.outcome === 'not admitted', Array.isArray(l.key)])).toEqual([[false, true], [true, false]])
    await s.close()
    await keepsNothing(dir)
  }, 90000)

  // A third server on the record: it keeps nothing, and after its sign of
  // life and another sender's reported text, sends nothing again.
  async function settled(dir: string, laterId: number) {
    const s = await server(dir)
    expect(s.stderr()).not.toContain('an earlier server handed')
    await report(s, [])
    deliver(dir, [textIn(laterId, OTHER, { id: 2, type: 'private' }, 'later')])
    await until(() => s.inbound().length === 1, 4000)
    await report(s, [keyOf(s.inbound()[0]!.meta)])
    await wait(IDLE_MS + STEP_MS)
    expect(s.inbound().map(n => n.content)).toEqual(['later'])
    await s.close()
  }

  test('departure 3. a note\'s first event rebuilt from the record, its late event already taken, hands nothing on once its sender was taken off allowFrom: the second server writes a replayed line, and a third server keeps nothing and sends nothing after a reported later message', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['2'] })
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE), resultLine(u), lateLine(u), taken(u, true)])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    await idleCopy(s, 1, 'refused')
    expect(s.inbound()).toEqual([])
    await until(() => linesOf(dir, 1).some(l => l.line === 'replayed'), 2000)
    expect(linesOf(dir, 1).map(l => l.line)).toEqual(['start', 'done', 'result', 'late', 'taken', 'replayed'])
    expect(serverLog(dir)).not.toContain(WORDS)
    await s.close()
    await settled(dir, 5)
  }, 60000)

  test('departure 3. an owed note\'s first event, its sender taken off allowFrom while the second server runs and before its late line, hands nothing on when rebuilt; the third server\'s start refuses its late event once more, writing a not admitted late line, and hands nothing', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE)])
    // The resume's file work runs again at start and is held there all the
    // while.
    const held = { method: 'getFile', has: '"file_id":"v1"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const s = await server(dir, [held])
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await report(s, [])
    await idleCopy(s, 1, 'refused')
    expect(s.inbound()).toEqual([])
    await until(() => linesOf(dir, 1).some(l => l.line === 'replayed'), 2000)
    await s.close()
    expect(linesOf(dir, 1).map(l => l.line)).toEqual(['start', 'done', 'replayed'])
    const s3 = await server(dir)
    expect(s3.stderr()).not.toContain('an earlier server handed')
    await until(() => linesOf(dir, 1).some(l => l.line === 'late'), 4000)
    expect(linesOf(dir, 1).filter(l => l.line === 'late').map(l => [l.outcome, l.key])).toEqual([['not admitted', undefined]])
    await report(s3, [])
    await wait(IDLE_MS + STEP_MS)
    expect(s3.inbound()).toEqual([])
    await s3.close()
  }, 60000)

  test('departure 3. a refused copy starts no guard: with no key reported yet, a text whose sender was taken off allowFrom is refused, and a later text from a sender still let in, never reported, is still sent again after 30 s of idle', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const s = await server(dir)
    await report(s, [])
    deliver(dir, [textIn(1, SENDER, DM, WORDS)])
    await until(() => s.inbound().length === 1, 6000)
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await idleCopy(s, 1, 'refused')
    deliver(dir, [textIn(2, OTHER, { id: 2, type: 'private' }, 'still let in')])
    await until(() => s.inbound().length === 2, 6000)
    await idleCopy(s, 2, 'sent')
    expect(s.inbound().map(n => n.meta.user_id)).toEqual(['1', '2', '2'])
    expect(s.stderr()).not.toContain('the idle rule stops')
    await s.close()
  }, 60000)

  test('departure 3. a refused rebuilt copy leaves no copy on its way: an owed note\'s first event refused when rebuilt, its sender let back in while the resume still runs, the late event goes as this server\'s own, unmarked, and with the session idle and no report it is sent again', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE)])
    // The resume's file work runs again at start, held there a while.
    const slow = { method: 'getFile', has: '"file_id":"v1"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const s = await server(dir, [slow])
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['2'] })
    await report(s, [])
    await idleCopy(s, 1, 'refused')
    expect(s.inbound()).toEqual([])
    setAccess(dir, { dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    // The module's minute calls, a turn running all the while, until the
    // note's late event has come.
    for (let n = 0; n < 9 && !s.inbound().some(x => x.meta.late === 'true'); n++) {
      await wait(MINUTE)
      await report(s, [], 'running')
    }
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    expect(s.inbound().map(n => [n.meta.late, n.meta.sent_again])).toEqual([['true', undefined]])
    await report(s, [])
    await idleCopy(s, 1, 'sent')
    expect(s.inbound().map(n => n.meta.late)).toEqual(['true', 'true'])
    await s.close()
  }, 90000)

  test('departure 3. a rebuilt copy whose stored update holds no file sends nothing: it is logged as not sent with that reason, never as sent again, and starts no guard, so a later missed text from a sender let in is still sent again after 30 s of idle', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2'] })
    // A record no server writes, as a damaged or hand-edited one holds: an
    // entry whose file work ran past its hand-on, its update a plain text.
    const u: Update = { update_id: 1, message: { message_id: 101, date: seconds() - 600, from: SENDER, chat: DM, text: 'no file here' } }
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE)])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    await idleCopy(s, 1, 'refused', 'the stored update holds no file')
    expect(s.inbound()).toEqual([])
    deliver(dir, [textIn(2, OTHER, { id: 2, type: 'private' }, 'still let in')])
    await until(() => s.inbound().length === 1, 6000)
    await idleCopy(s, 2, 'sent')
    expect(s.inbound().map(n => n.meta.user_id)).toEqual(['2', '2'])
    expect(s.stderr()).not.toContain('the idle rule stops')
    await s.close()
  }, 60000)

  test('departure 4. a late event rebuilt from the record whose sender was taken off allowFrom: the second server is refused once and writes a not admitted late line, and the third keeps nothing and writes no further not admitted line', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['2'] })
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() - MINUTE), resultLine(u), taken(u), lateLine(u)])
    const notAdmitted = () => linesOf(dir, 1).filter(l => l.line === 'late' && l.outcome === 'not admitted').length
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    await idleCopy(s, 1, 'refused')
    await until(() => notAdmitted() === 1, 2000)
    expect(s.inbound()).toEqual([])
    await s.close()
    const s3 = await server(dir)
    expect(s3.stderr()).not.toContain('an earlier server handed')
    await report(s3, [])
    await wait(IDLE_MS + STEP_MS)
    expect(notAdmitted()).toBe(1)
    expect(s3.inbound()).toEqual([])
    await s3.close()
  }, 60000)
})
