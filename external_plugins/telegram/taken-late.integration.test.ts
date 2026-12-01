// An earlier server's event of a message whose file work ran past its
// hand-on, sent again, on the driven clock: its first event and its late event
// are rebuilt from the record, never through the message's handler, so the
// resume of the entry stays the only owner of the file work. The test plays
// the plugin's hooks module by calling arrivals_taken. Only Telegram's HTTP,
// its file host and the transcription endpoint are fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, STEP_MS, until, wait, type Server } from './fixtures/harness.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const FILES: Record<string, { path: string; text: string }> = {
  v1: { path: 'voice/file_1.oga', text: 'the first note' },
}
const seconds = () => Math.floor(Date.now() / 1000)
const MINUTE = 60_000

type Update = { update_id: number; message: { message_id: number; date: number } & Record<string, unknown> }
const voice = (update_id: number, caption?: string): Update => ({
  update_id,
  message: {
    message_id: 100 + update_id, date: seconds() - 600, from: OWNER, chat: { id: 1, type: 'private' },
    voice: { file_id: 'v1', file_unique_id: 'u-v1', duration: 3, mime_type: 'audio/ogg', file_size: FILES.v1!.text.length },
    ...(caption !== undefined ? { caption } : {}),
  },
})
const text = (update_id: number, words: string) =>
  ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from: OWNER, chat: { id: 1, type: 'private' }, text: words } })

// A key as a line carries it, and as the module reports it.
const keyArray = (u: Update, late = false) => ['1', String(u.message.message_id), new Date(u.message.date * 1000).toISOString(), null, late ? 'true' : null, null, null]
const keyOf = (meta: Record<string, string>) => {
  const k: Record<string, string> = { chat_id: meta.chat_id!, message_id: meta.message_id!, ts: meta.ts! }
  for (const m of ['edited', 'late', 'reaction', 'button']) if (meta[m] !== undefined) k[m] = meta[m]!
  return k
}

// The record an earlier server left: its lines, each its own object.
const writeRecord = (dir: string, lines: object[]) =>
  writeFileSync(join(dir, 'arrivals.jsonl'), lines.map(l => `${JSON.stringify(l)}\n`).join(''))
const record = (dir: string): any[] => readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const startLine = (u: Update) => ({ line: 'start', update_id: u.update_id, sent: u.message.date * 1000, arrived: Date.now() - 10 * MINUTE, at: Date.now() - 10 * MINUTE, update: u })
const firstDone = (u: Update, until: number, key = true) => ({
  line: 'done', update_id: u.update_id, at: Date.now() - 5 * MINUTE, chat_id: '1', message_id: String(u.message.message_id), kind: 'voice',
  ms: { queued: 0, total: 300_000 }, outcome: 'untranscribed', reason: 'getFile: Gateway Timeout', retrying_until: until,
  ...(key ? { key: keyArray(u) } : {}),
})
const resultLine = (u: Update) => ({ line: 'result', update_id: u.update_id, at: Date.now() - 4 * MINUTE, outcome: 'transcribed', text: 'heard: the first note', transcribed_by: 'whisper-1' })
const lateLine = (u: Update, outcome: string, reason?: string) => ({
  line: 'late', update_id: u.update_id, at: Date.now() - 3 * MINUTE, chat_id: '1', message_id: String(u.message.message_id), kind: 'voice',
  ms: { total: 420_000 }, outcome, ...(reason !== undefined ? { reason } : {}), key: keyArray(u, true),
})
const taken = (u: Update, late = false) => ({ line: 'taken', update_id: u.update_id, at: Date.now() - 2 * MINUTE, key: keyArray(u, late) })

async function server(dir: string, rules: object[] = []): Promise<Server> {
  const s = start(dir, fixture.argv, { TELEGRAM_STT_OPENAI_KEY: 'test-key', TELEGRAM_TEST_FILES: JSON.stringify(FILES), TELEGRAM_TEST_RULES: JSON.stringify(rules) })
  await s.ready()
  await until(() => s.stderr().includes('polling as '), 6000)
  return s
}
async function report(s: Server, keys: Record<string, string>[], turn: 'running' | 'idle' = 'idle') {
  const r = await s.request('tools/call', { name: 'arrivals_taken', arguments: { keys, turn } })
  expect(r.result?.isError).not.toBe(true)
}
const fileCalls = (dir: string) => calls(dir).filter(c => c.method === 'getFile' || c.method === 'transcribe').length
const linesOf = (dir: string, id: number) => record(dir).filter(l => l.update_id === id)

// A third server on the record, once every event is reported: it resumes
// nothing, keeps nothing and, after its sign of life and a reported later
// message, sends nothing again.
async function settled(dir: string, laterId: number) {
  const before = fileCalls(dir)
  const s = await server(dir)
  await report(s, [])
  deliver(dir, [text(laterId, 'later')])
  await until(() => s.inbound().length === 1, 4000)
  await report(s, [keyOf(s.inbound()[0]!.meta)])
  await wait(30_000 + STEP_MS)
  expect(s.inbound().map(n => n.content)).toEqual(['later'])
  expect(s.stderr()).not.toContain('resuming owed')
  expect(s.stderr()).not.toContain('an earlier server handed that the session has not yet reported taken')
  expect(fileCalls(dir)).toBe(before)
  await s.close()
}

describe.skipIf(process.platform !== 'linux')('an event of a message whose file work ran past its hand-on, sent again', () => {
  test('30. an owed note\'s first event, unreported, comes again once its late event is reported, rebuilt from the record with no file to fetch and no retrying_ids, marked sent_again, its done line joining the entry with its key and no start line; one getFile and one transcription in all', async () => {
    const dir = state()
    const u = voice(1, 'listen')
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE)])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    const late = s.inbound().find(n => n.meta.late === 'true')!
    expect(late.content).toBe('[transcript] heard: the first note')
    await report(s, [keyOf(late.meta)])
    await until(() => s.inbound().length === 2, 4000)
    const copy = s.inbound()[1]!
    expect(copy.content).toBe('listen')
    expect(copy.meta.late).toBeUndefined()
    expect(copy.meta.attachment_kind).toBe('voice')
    expect(copy.meta.attachment_file_id).toBeUndefined()
    expect(copy.meta.retrying_ids).toBeUndefined()
    expect(copy.meta.retrying_until).toBeUndefined()
    expect(copy.meta.transcript_error).toBe('getFile: Gateway Timeout')
    expect(copy.meta.sent_again).toContain('this event came before message_id 101 at ')
    expect(copy.meta.sent_again).toContain(', a late transcript')
    await until(() => linesOf(dir, 1).filter(l => l.line === 'done').length === 2, 2000)
    const lines = linesOf(dir, 1)
    expect(lines.map(l => l.line)).toEqual(['start', 'done', 'result', 'late', 'taken', 'done'])
    expect(lines[5]!.key).toEqual(keyArray(u))
    expect(lines[5]!.retrying_until).toBeUndefined()
    expect(calls(dir).filter(c => c.method === 'getFile')).toHaveLength(1)
    expect(calls(dir).filter(c => c.method === 'transcribe')).toHaveLength(1)
    await report(s, [keyOf(copy.meta)])
    await until(() => linesOf(dir, 1).filter(l => l.line === 'taken').length === 2, 2000)
    await wait(30_000 + STEP_MS)
    expect(s.inbound()).toHaveLength(2)
    await s.close()
    await settled(dir, 5)
  }, 90000)

  test('31. a late event\'s copy: an entry whose first event was taken and whose give-up late line carries an untaken key sends the late event again in its give-up form once a later message is reported, its late line joining the entry with its key, and no getFile is made', async () => {
    const dir = state()
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() - MINUTE), taken(u), lateLine(u, 'untranscribed', 'getFile: Gateway Timeout')])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    deliver(dir, [text(4, 'later')])
    await until(() => s.inbound().length === 1, 4000)
    await report(s, [keyOf(s.inbound()[0]!.meta)])
    await until(() => s.inbound().length === 2, 4000)
    const copy = s.inbound()[1]!
    expect(copy.content).toBe('(voice message)')
    expect(copy.meta.late).toBe('true')
    expect(copy.meta.attachment_file_id).toBe('v1')
    expect(copy.meta.transcript_error).toContain('getFile: Gateway Timeout')
    expect(copy.meta.sent_again).toContain('message_id 104')
    await until(() => linesOf(dir, 1).filter(l => l.line === 'late').length === 2, 2000)
    const lines = linesOf(dir, 1)
    expect(lines.map(l => l.line)).toEqual(['start', 'done', 'taken', 'late', 'late'])
    expect(lines[4]!.key).toEqual(keyArray(u, true))
    expect(calls(dir).filter(c => c.method === 'getFile')).toEqual([])
    await report(s, [keyOf(copy.meta)])
    await until(() => linesOf(dir, 1).filter(l => l.line === 'taken').length === 2, 2000)
    await s.close()
    await settled(dir, 5)
  }, 90000)

  test('33. the rebuilt copies\' form: a first event whose late event has not gone carries retrying_ids naming its message and retrying_until from its done line, which its own done line carries too, with its caption, its attachment fields but no file to fetch, its reply context and its origin mark; with its late line in the record it carries neither, and its late event, rebuilt from a transcribed result line, carries the transcript with late="true"', async () => {
    // Its file work runs again at start and is held there all the while.
    const held = { method: 'getFile', has: '"file_id":"v1"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const dir = state()
    const base = voice(1, 'listen')
    const u: Update = { ...base, message: {
      ...base.message,
      reply_to_message: { message_id: 50, date: seconds() - 900, from: OWNER, chat: { id: 1, type: 'private' }, text: 'the question' },
      forward_origin: { type: 'hidden_user', sender_user_name: 'Someone Else', date: seconds() - 900 },
    } }
    const until_ = Date.now() + 30 * MINUTE
    writeRecord(dir, [startLine(u), firstDone(u, until_)])
    const s = await server(dir, [held])
    await report(s, [])
    await wait(30_000 + STEP_MS)
    await until(() => s.inbound().length === 1, 4000)
    const copy = s.inbound()[0]!
    expect(copy.content).toBe('listen')
    expect(copy.meta).toMatchObject({
      message_id: '101', attachment_kind: 'voice', retrying_ids: '101', retrying_until: new Date(until_).toISOString(),
      reply_to_message_id: '50', reply_to_text: 'the question', transcript_error: 'getFile: Gateway Timeout',
    })
    expect(copy.meta.forwarded_from).toBeDefined()
    expect(copy.meta.attachment_file_id).toBeUndefined()
    expect(copy.meta.late).toBeUndefined()
    await until(() => linesOf(dir, 1).filter(l => l.line === 'done').length === 2, 2000)
    expect(linesOf(dir, 1).filter(l => l.line === 'done')[1]).toMatchObject({ retrying_until: until_, key: keyArray(u) })
    expect(linesOf(dir, 1).filter(l => l.line === 'start')).toHaveLength(1)
    await s.close()

    // With the late line in the record: a later message's report sends both
    // events again, the first with no retrying_ids, the late from its result.
    const dir2 = state()
    writeRecord(dir2, [startLine(u), firstDone(u, until_), resultLine(u), lateLine(u, 'transcribed')])
    const s2 = await server(dir2)
    expect(s2.stderr()).toContain('kept 2 events an earlier server handed')
    await report(s2, [])
    deliver(dir2, [text(4, 'later')])
    await until(() => s2.inbound().length === 1, 4000)
    await report(s2, [keyOf(s2.inbound()[0]!.meta)])
    await until(() => s2.inbound().length === 3, 4000)
    const [first, late] = [s2.inbound()[1]!, s2.inbound()[2]!]
    expect([first.content, first.meta.late, first.meta.retrying_ids, first.meta.retrying_until, first.meta.reply_to_message_id]).toEqual(['listen', undefined, undefined, undefined, '50'])
    expect([late.content, late.meta.late, late.meta.transcribed_by, late.meta.attachment_file_id]).toEqual(['[transcript] heard: the first note', 'true', 'whisper-1', undefined])
    expect(fileCalls(dir2)).toBe(0)
    await s2.close()
  }, 90000)

  test('32. both keys across a restart: a new server keeps both events of an entry whose first event\'s copy never went, and a report of the late key sends the first event again at once, rebuilt with no file work and marked, never the late event', async () => {
    const dir = state()
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE), resultLine(u), lateLine(u, 'transcribed')])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 2 events an earlier server handed')
    await report(s, [])
    await report(s, [{ chat_id: '1', message_id: '101', ts: new Date(u.message.date * 1000).toISOString(), late: 'true' }])
    await until(() => s.inbound().length === 1, 4000)
    const copy = s.inbound()[0]!
    expect(copy.content).toBe('(voice message)')
    expect(copy.meta.late).toBeUndefined()
    expect(copy.meta.attachment_file_id).toBeUndefined()
    expect(copy.meta.retrying_ids).toBeUndefined()
    expect(copy.meta.sent_again).toContain('message_id 101')
    await wait(30_000 + STEP_MS)
    expect(s.inbound()).toHaveLength(1)
    expect(fileCalls(dir)).toBe(0)
    expect(linesOf(dir, 1).filter(l => l.line === 'start')).toHaveLength(1)
    await s.close()
  }, 60000)

  for (const [name, until_] of [['still in its window', 30 * MINUTE], ['its window ended', -MINUTE]] as const) {
    test(`35. chosen by the entry, ${name}: a first event rebuilt after the late line and left unreported, its done line with key and no retrying_until, is rebuilt again by a third server, with no fresh start line, getFile or transcription`, async () => {
      const dir = state()
      const u = voice(1)
      writeRecord(dir, [startLine(u), firstDone(u, Date.now() + until_)])
      const s = await server(dir)
      await report(s, [])
      await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
      await report(s, [keyOf(s.inbound().find(n => n.meta.late === 'true')!.meta)])
      await until(() => s.inbound().length === 2, 4000)
      await until(() => linesOf(dir, 1).filter(l => l.line === 'done').length === 2, 2000)
      const copyDone = linesOf(dir, 1).filter(l => l.line === 'done')[1]!
      expect(copyDone.key).toEqual(keyArray(u))
      expect(copyDone.retrying_until).toBeUndefined()
      await s.close()
      const files = fileCalls(dir)
      const s3 = await server(dir)
      expect(s3.stderr()).toContain('kept 1 event an earlier server handed')
      await report(s3, [])
      deliver(dir, [text(4, 'later')])
      await until(() => s3.inbound().length === 1, 4000)
      await report(s3, [keyOf(s3.inbound()[0]!.meta)])
      await until(() => s3.inbound().length === 2, 4000)
      const again = s3.inbound()[1]!
      expect(again.meta.message_id).toBe('101')
      expect(again.meta.late).toBeUndefined()
      expect(again.meta.retrying_ids).toBeUndefined()
      expect(linesOf(dir, 1).filter(l => l.line === 'start')).toHaveLength(1)
      expect(fileCalls(dir)).toBe(files)
      await s3.close()
    }, 60000)
  }

  test('39. a burst member across two restarts: of an earlier server\'s burst of two photos, the first still trying at the mark with its window ended, the resume hands the first\'s give-up, whose report sends the burst again, the first rebuilt from the record under its own key with no start line and the second through its handler; once both are reported, a third server keeps and resumes nothing', async () => {
    const dir = state()
    const photo = (update_id: number, fileId: string): Update => ({
      update_id,
      message: { message_id: 100 + update_id, date: seconds() - 600, from: OWNER, chat: { id: 1, type: 'private' }, photo: [{ file_id: fileId, file_unique_id: `u-${fileId}`, width: 1, height: 1, file_size: 10 }] },
    })
    const a = photo(1, 'p1'), b = photo(2, 'p2')
    const burstKey = keyArray(b)
    const photoDone = (u: Update, rest: object) => ({
      line: 'done', update_id: u.update_id, at: Date.now() - 5 * MINUTE, chat_id: '1', message_id: String(u.message.message_id), kind: 'photo',
      ms: { queued: 0, total: 300_000 }, key: burstKey, ...rest,
    })
    writeRecord(dir, [
      startLine(a), startLine(b),
      photoDone(a, { outcome: 'photo missing', reason: 'getFile: Gateway Timeout', retrying_until: Date.now() - MINUTE }),
      photoDone(b, { outcome: 'photo saved' }),
    ])
    const s = await server(dir)
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    const late = s.inbound()[0]!
    expect([late.content, late.meta.message_id, late.meta.attachment_file_id]).toEqual(['(photo)', '101', 'p1'])
    await report(s, [keyOf(late.meta)])
    await until(() => s.inbound().length === 3, 4000)
    const [first, second] = [s.inbound()[1]!, s.inbound()[2]!]
    expect([first.meta.message_id, first.meta.late, first.meta.attachment_file_id, first.meta.retrying_ids]).toEqual(['101', undefined, undefined, undefined])
    expect(second.meta.message_id).toBe('102')
    await until(() => linesOf(dir, 1).filter(l => l.line === 'done').length === 2 && linesOf(dir, 2).filter(l => l.line === 'done').length === 2, 2000)
    expect(linesOf(dir, 1).map(l => l.line)).toEqual(['start', 'done', 'late', 'taken', 'done'])
    expect(linesOf(dir, 1).at(-1)!.key).toEqual(keyArray(a))
    expect(linesOf(dir, 2).map(l => l.line)).toEqual(['start', 'done', 'start', 'result', 'done'])
    expect(linesOf(dir, 2).at(-1)!.key).toEqual(burstKey)
    await report(s, [keyOf(first.meta), keyOf(second.meta)])
    await until(() => record(dir).filter(l => l.line === 'taken').length === 3, 2000)
    await s.close()
    await settled(dir, 5)
  }, 90000)

  test('33. the rebuilt copy\'s path: it goes after every batch waiting in its chat: in a group, another sender\'s text held in its batch behind a photo still downloading reaches Claude before the copy a report sends at that moment', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: false, allowFrom: [] } } })
    const group = { id: -100, type: 'supergroup', title: 'g' }
    const other = { id: 2, is_bot: false, first_name: 'Other', username: 'other' }
    const base = voice(1)
    const u: Update = { ...base, message: { ...base.message, chat: group } }
    const groupKey = (late = false) => ['-100', '101', new Date(u.message.date * 1000).toISOString(), null, late ? 'true' : null, null, null]
    writeRecord(dir, [
      startLine(u), { ...firstDone(u, Date.now() - MINUTE), chat_id: '-100', key: groupKey() },
      { ...lateLine(u, 'untranscribed', 'getFile: Gateway Timeout'), chat_id: '-100', key: groupKey(true) },
      { ...taken(u, true), key: groupKey(true) },
    ])
    FILES.p9 = { path: 'photos/file_9.jpg', text: 'jpeg 9' }
    const held = { method: 'getFile', has: '"file_id":"p9"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const s = await server(dir, [held])
    expect(s.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s, [])
    const at = (update_id: number, extra: object) => ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from: other, chat: group, ...extra } })
    deliver(dir, [at(3, { text: 'first' })])
    await until(() => s.inbound().length === 1, 4000)
    deliver(dir, [at(4, { text: 'waiting' }), at(5, { photo: [{ file_id: 'p9', file_unique_id: 'u-p9', width: 1, height: 1, file_size: 10 }] })])
    await until(() => calls(dir).some(c => c.method === 'getFile' && c.payload.file_id === 'p9'), 4000)
    await report(s, [keyOf(s.inbound()[0]!.meta)])
    await until(() => s.inbound().length === 3, 4000)
    expect(s.inbound().map(n => n.content)).toEqual(['first', 'waiting', '(voice message)'])
    delete FILES.p9
    await s.close()
  }, 60000)

  test('34. in the running server, a same-notification copy of a note handed still being tried, sent again once its late event went, carries neither retrying_ids nor retrying_until, on the event or its line', async () => {
    const dir = state()
    const slow = { method: 'getFile', has: '"file_id":"v1"', holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 }
    const s = await server(dir, [slow])
    await report(s, [], 'running')
    const note = { update_id: 1, message: { message_id: 101, date: seconds(), from: OWNER, chat: { id: 1, type: 'private' }, voice: { file_id: 'v1', file_unique_id: 'u-v1', duration: 3, mime_type: 'audio/ogg', file_size: FILES.v1!.text.length } } }
    deliver(dir, [note])
    // The module's minute calls, a turn running all the while, until the
    // note's late event has come.
    for (let n = 0; n < 9 && !s.inbound().some(x => x.meta.late === 'true'); n++) {
      await wait(MINUTE)
      await report(s, [], 'running')
    }
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    const [first, late] = [s.inbound()[0]!, s.inbound()[1]!]
    expect([first.meta.retrying_ids, late.meta.late]).toEqual(['101', 'true'])
    await report(s, [keyOf(late.meta)], 'running')
    await until(() => s.inbound().length === 3, 4000)
    const copy = s.inbound()[2]!
    expect(copy.meta.message_id).toBe('101')
    expect(copy.meta.late).toBeUndefined()
    expect(copy.meta.retrying_ids).toBeUndefined()
    expect(copy.meta.retrying_until).toBeUndefined()
    await until(() => linesOf(dir, 1).filter(l => l.line === 'done').length === 2, 2000)
    const done = linesOf(dir, 1).filter(l => l.line === 'done')
    expect(typeof done[0]!.retrying_until).toBe('number')
    expect(done[1]!.retrying_until).toBeUndefined()
    await s.close()
  }, 60000)

  test('38. an owed entry whose first event\'s key was taken, with no late line, is resumed by a new server, and its late event is handed', async () => {
    const dir = state()
    const u = voice(1)
    writeRecord(dir, [startLine(u), firstDone(u, Date.now() + 30 * MINUTE), taken(u)])
    const s = await server(dir)
    expect(s.stderr()).not.toContain('an earlier server handed that the session has not yet reported taken')
    await until(() => s.inbound().some(n => n.meta.late === 'true'), 4000)
    expect(s.inbound().map(n => [n.content, n.meta.late])).toEqual([['[transcript] heard: the first note', 'true']])
    expect(linesOf(dir, 1).map(l => l.line)).toEqual(['start', 'done', 'taken', 'result', 'late'])
    await s.close()
  }, 30000)
})
