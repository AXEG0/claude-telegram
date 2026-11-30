// A download still running at the mark, in the running server, with long
// polls: in a file of its own, so the parallel runner gives its five minutes
// of the test's clock a worker of their own. Only Telegram's HTTP, its file host and
// the transcription endpoint are fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, until, wait } from './fixtures/harness.ts'
import { FILE_LIMIT_MS } from './stt.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const DM = { id: 1, type: 'private' }
const seconds = () => Math.floor(Date.now() / 1000)

describe.skipIf(process.platform !== 'linux')('the limit on a message\'s file work', () => {
  test('I9 a download still running at the mark sends the note on at 300 s, still being tried, then the text sent after it, then its late transcript', async () => {
    const dir = state()
    const channel = start(dir, fixture.argv, {
      TELEGRAM_TEST_LONG_POLL: '1',
      TELEGRAM_STT_OPENAI_KEY: 'test-key',
      TELEGRAM_TEST_FILES: JSON.stringify({ v1: { path: 'voice/file_1.oga', text: 'a long note' } }),
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'getFile', holdMs: 20_000 }, { method: 'download', holdMs: 290_000 }]),
    })
    await channel.ready()
    const sent = seconds()
    deliver(dir, [{ update_id: 1, message: { message_id: 1, date: sent, from: OWNER, chat: DM,
      voice: { file_id: 'v1', file_unique_id: 'u-v1', duration: 600, mime_type: 'audio/ogg', file_size: 11 } } }])
    await until(() => calls(dir).some(c => c.method === 'getFile'), 4000)
    const t0 = Date.now()
    await until(() => calls(dir).some(c => c.method === 'download'), 25_000)
    await wait(5000)
    deliver(dir, [{ update_id: 2, message: { message_id: 2, date: seconds(), from: OWNER, chat: DM, text: 'sent after the note' } }])
    await until(() => channel.inbound().length > 0, FILE_LIMIT_MS + 5000)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(FILE_LIMIT_MS - 1000)
    expect(Date.now() - t0).toBeLessThan(FILE_LIMIT_MS + 1000)
    await until(() => channel.inbound().length === 2, 4000)
    const [note, after] = channel.inbound()
    expect(note.content).toBe('(voice message)')
    expect(note.meta.transcript_error).toBe('download still running after 300 s')
    expect(note.meta.retrying_ids).toBe('1')
    expect(Date.parse(note.meta.retrying_until)).toBeGreaterThan(Date.now() + 50 * 60_000)
    expect(note.meta.attachment_file_id).toBeUndefined()
    expect(note.meta.attachment_kind).toBe('voice')
    expect(after.content).toBe('sent after the note')
    // The download, uncut, finishes at about 310 s; the late transcript follows.
    await until(() => channel.inbound().length === 3, 30_000)
    const late = channel.inbound()[2]
    expect(late.content).toBe('[transcript] heard: a long note')
    expect(late.meta).toMatchObject({ message_id: '1', late: 'true', transcribed_by: 'gpt-transcribe', attachment_kind: 'voice' })
    expect(calls(dir).filter(c => c.method === 'download')).toHaveLength(1)
    const lines = readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.update_id === 1)
    expect(lines.map(l => l.line)).toEqual(['start', 'done', 'result', 'late'])
    expect(lines[1].retrying_until).toBe(Date.parse(note.meta.retrying_until))
    expect(lines[3].outcome).toBe('transcribed')
    await channel.close()
  }, 120000)
})
