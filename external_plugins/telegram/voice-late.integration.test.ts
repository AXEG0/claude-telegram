// A file Telegram or the transcription service is slow to hand over, in the
// running server: the message goes on at its mark, still being tried, and its
// late event follows once the work ends. One run drives about 380 s of the
// test's clock, so it sits in a file of its own, as the limit's test does.
// Only Telegram's HTTP, its file host and the transcription endpoint are fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { calls, cleanup, deliver, driveClock, until, wait } from './fixtures/harness.ts'
import { failing } from './fixtures/failing.ts'
import { prompt, type Line } from './fixtures/turns.ts'
import { state } from './fixtures/harness.ts'
import { FILE_LIMIT_MS, FILE_WINDOW_MS } from './stt.ts'

beforeEach(driveClock)
afterEach(cleanup)

const person = (id: number, name: string) => ({ id, is_bot: false, first_name: name, username: name.toLowerCase() })
const OWNER = person(1, 'Owner')
const A = person(2, 'Ann'), B = person(3, 'Ben'), C = person(4, 'Cid'), D = person(5, 'Dan'), E = person(6, 'Eve')
const G = person(7, 'Gus'), H = person(8, 'Hal'), I = person(9, 'Ida'), J = person(10, 'Jon')
const seconds = () => Math.floor(Date.now() / 1000)
const dm = (u: { id: number }) => ({ id: u.id, type: 'private' })

// The files Telegram holds, by file id.
const FILES: Record<string, { path: string; text: string }> = {}
for (const id of ['va', 've', 'vh', 'vi', 'vo', 'vf', 'vt']) FILES[id] = { path: `voice/file_${id}.oga`, text: `the note ${id}` }
for (const id of ['pb', 'pc1', 'pc2', 'pd', 'pg', 'pi']) FILES[id] = { path: `photos/file_${id}.jpg`, text: `jpeg ${id}` }
FILES.dd = { path: 'documents/file_dd.pdf', text: 'a document' }
FILES.dl = { path: 'photos/file_dl.jpg', text: 'jpeg dl' }

type Update = { update_id: number } & Record<string, unknown>
const msg = (update_id: number, from: { id: number }, extra: object): Update =>
  ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from, chat: dm(from), ...extra } })
const voice = (id: number, from: { id: number }, fileId: string, extra: object = {}) =>
  msg(id, from, { voice: { file_id: fileId, file_unique_id: `u-${fileId}`, duration: 3, mime_type: 'audio/ogg', file_size: FILES[fileId]!.text.length }, ...extra })
const photo = (id: number, from: { id: number }, fileId: string) =>
  msg(id, from, { photo: [{ file_id: fileId, file_unique_id: `u-${fileId}`, width: 1, height: 1, file_size: 10 }] })
const doc = (id: number, from: { id: number }, fileId: string) =>
  msg(id, from, { document: { file_id: fileId, file_unique_id: `u-${fileId}`, file_name: 'a.pdf', mime_type: 'application/pdf', file_size: 10 } })
const text = (id: number, from: { id: number }, t: string) => msg(id, from, { text: t })

// getFile for one file: 504 after 120 s, three times, then its path.
const slow = (fileId: string) => ({ method: 'getFile', has: `"file_id":"${fileId}"`, holdMs: 120_000, error: { error_code: 504, description: 'Gateway Timeout' }, times: 3 })

// A channel tag as Claude Code writes one around a notification it took, and
// its record of a fold mid-turn: the queue record, then the attachment.
const iso = (t: number) => new Date(t).toISOString()
const tag = (n: { content: string; meta: Record<string, string> }) =>
  `<channel source="telegram" ${Object.entries(n.meta).map(([k, v]) => `${k}="${v.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join(' ')}>\n${n.content}\n</channel>`
const fold = (n: { content: string; meta: Record<string, string> }, t: number): Line[] => [
  { type: 'queue-operation', timestamp: iso(t), operation: 'remove', reason: 'absorbed_mid_turn', content: tag(n) },
  { type: 'attachment', uuid: `fold-${n.meta.message_id}-${n.meta.late ?? ''}`, timestamp: iso(t - 50), attachment: { type: 'queued_command', prompt: tag(n), commandMode: 'prompt', origin: { kind: 'channel', server: 'telegram' }, isMeta: true } } as Line,
]

describe.skipIf(process.platform !== 'linux')('a file slow to come, past the mark', () => {
  test('I37 to I43 notes, photos and bursts still being tried at the mark go on with retrying_ids, each listed message gets its late event, and download_attachment answers within 90 s', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] })
    const rules = [
      ...['va', 'pb', 'pc1', 'pd', 'vh', 'vi', 'vo', 'vf', 'vt'].map(slow),
      // I41: the fourth lookup answers 400 two seconds after it is made.
      { method: 'getFile', has: '"file_id":"vh"', holdMs: 2000, error: { error_code: 400, description: 'Bad Request: wrong file_id or the file is temporarily unavailable' } },
      // I39: every transcription of this note answers 500.
      { method: 'transcribe', has: FILES.ve!.text, error: { error_code: 500, description: 'Internal Server Error' } },
      // I40: a lookup and a download that end just past the mark.
      { method: 'getFile', has: '"file_id":"pg"', holdMs: 200_000 },
      { method: 'download', has: FILES.pg!.path, holdMs: 100_200 },
      // I42: a lookup held 150 s for download_attachment.
      { method: 'getFile', has: '"file_id":"dl"', holdMs: 150_000 },
      // I43: a photo sent at 100 s whose lookup answers at about 380 s.
      { method: 'getFile', has: '"file_id":"pi"', holdMs: 280_000 },
    ]
    const s = await failing({
      TELEGRAM_STT_OPENAI_KEY: 'test-key',
      TELEGRAM_TEST_FILES: JSON.stringify(FILES),
      TELEGRAM_TEST_RULES: JSON.stringify(rules),
    }, dir)
    const channel = s.channel
    await until(() => channel.stderr().includes('polling as '))
    // A turn runs while the late events come, so the owner's is folded mid-turn.
    const turnStart = Date.now() - 2000
    s.write(prompt('p0', Date.now(), '9', 1))
    const t0 = Date.now()
    deliver(dir, [
      voice(1, A, 'va'),
      photo(2, B, 'pb'),
      photo(3, C, 'pc1'), photo(4, C, 'pc2'),
      photo(5, D, 'pd'), doc(6, D, 'dd'),
      voice(7, E, 've'),
      photo(8, G, 'pg'),
      voice(9, H, 'vh'),
      voice(10, I, 'vi'),
      voice(11, OWNER, 'vo'),
      voice(12, OWNER, 'vf', { forward_origin: { type: 'user', date: 1, sender_user: A } }),
      // Test 17: a note in topic 9 of a private chat with topics, replying to
      // the topic's creation message, as every message in a topic does.
      voice(16, J, 'vt', { message_thread_id: 9, is_topic_message: true, reply_to_message: { message_id: 9, date: seconds(), chat: dm(J), from: J, message_thread_id: 9, forum_topic_created: { name: 'Notes', icon_color: 7322096 } } }),
    ])
    await until(() => calls(dir).filter(c => c.method === 'getFile').length >= 10, 4000)

    // I42: download_attachment for a file whose lookup is held 150 s.
    const call = (n: number) => channel.request('tools/call', { name: 'download_attachment', arguments: { file_id: 'dl' } }, 120_000).then(r => ({ r, at: Date.now() - t0, n }))
    const first = call(1)
    await wait(10_000)
    deliver(dir, [text(13, A, 'after my note'), text(14, E, 'after my unheard note')])
    const one = await first
    expect(one.r.result.isError).toBe(true)
    expect(one.r.result.content[0].text).toContain('Telegram is still slow to hand over this file')
    expect(one.at).toBeGreaterThanOrEqual(90_000)
    expect(one.at).toBeLessThan(91_000)
    await wait(100_000 - (Date.now() - t0))
    deliver(dir, [photo(15, I, 'pi')])
    const two = await call(2)
    expect(two.r.result.isError).toBeUndefined()
    expect(two.r.result.content[0].text).toMatch(/-u-dl\.jpg$/)
    expect(two.at).toBeGreaterThanOrEqual(150_000)
    expect(two.at).toBeLessThan(152_000)
    expect(calls(dir).filter(c => c.method === 'getFile' && c.payload.file_id === 'dl')).toHaveLength(1)

    // The mark: each first event at 300 s.
    const byId = (id: number) => channel.inbound().filter(n => n.meta.message_id === String(100 + id) || n.meta.message_ids?.split(',').includes(String(100 + id)))
    const firstOf = (id: number) => byId(id).find(n => n.meta.late === undefined)
    const lateOf = (id: number) => byId(id).find(n => n.meta.late === 'true')
    await until(() => [1, 2, 3, 5, 7, 9, 10, 11, 12].every(id => firstOf(id) !== undefined), FILE_LIMIT_MS)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(FILE_LIMIT_MS - 1000)
    // Test 17: topic 9 is renamed after its note's event at the mark.
    deliver(dir, [msg(17, J, { message_thread_id: 9, is_topic_message: true, forum_topic_edited: { name: 'Voice notes' } })])
    const arrived = (id: number) => record(dir).find(l => l.line === 'start' && l.update_id === id)!.arrived as number
    // I37: the lone note and the lone photo, no file to fetch, still being tried.
    for (const id of [1, 2]) {
      const n = firstOf(id)!
      expect(n.meta.retrying_ids).toBe(String(100 + id))
      expect(n.meta.retrying_until).toBe(iso(arrived(id) + FILE_WINDOW_MS))
      expect(n.meta.attachment_file_id).toBeUndefined()
    }
    expect(firstOf(1)!.content).toBe('(voice message)')
    expect(firstOf(1)!.meta.transcript_error).toContain('504')
    expect(firstOf(2)!.content).toBe('(photo)')
    expect(firstOf(2)!.meta.image_path).toBeUndefined()
    // The burst lists its first photo's id; the burst with a document names the
    // document's file and the photo's id.
    expect(firstOf(3)!.meta).toMatchObject({ message_ids: '103,104', retrying_ids: '103' })
    expect(firstOf(3)!.meta.image_path).toBeDefined()
    expect(firstOf(5)!.meta).toMatchObject({ message_ids: '105,106', retrying_ids: '105', attachment_file_id: 'dd' })
    // The note's sender's next text follows it.
    await until(() => channel.inbound().some(n => n.content === 'after my note'), 4000)
    const order = channel.inbound().map(n => n.content === 'after my note' ? 'text' : n.meta.message_id === '101' && !n.meta.late ? 'note' : '')
    expect(order.indexOf('note')).toBeLessThan(order.indexOf('text'))
    // I39: a note whose transcription answers 500 on every try holds its
    // sender's text until the mark; both reach Claude then.
    const e = firstOf(7)!
    expect(e.meta.retrying_ids).toBe('107')
    expect(e.meta.transcript_error).toContain('transcription HTTP 500')
    const eText = channel.inbound().findIndex(n => n.content === 'after my unheard note')
    expect(eText).toBeGreaterThan(channel.inbound().indexOf(e))
    expect(transcribed(dir, 've').length).toBeGreaterThan(1)

    // The late events, by about 380 s.
    await until(() => [1, 2, 3, 5, 9, 10, 11, 12, 8, 16].every(id => lateOf(id) !== undefined) && byId(15).length > 0, 100_000)
    // Test 17: the note in topic 9 carries its topic on its event at the mark
    // and on its late event, each with the name the record held as it was
    // sent, and its typing goes to that topic alone.
    expect(firstOf(16)!.meta).toMatchObject({ chat_id: '10', message_thread_id: '9', topic_name: 'Notes' })
    expect(lateOf(16)!.meta).toMatchObject({ chat_id: '10', message_thread_id: '9', topic_name: 'Voice notes' })
    expect(firstOf(16)!.meta.retrying_ids).toBe('116')
    const typedJ = calls(dir).filter(c => c.method === 'sendChatAction' && String(c.payload.chat_id) === '10')
    expect(typedJ.length).toBeGreaterThan(0)
    expect(new Set(typedJ.map(c => String(c.payload.message_thread_id)))).toEqual(new Set(['9']))
    // I37: the note's transcript as a file, the photo's saved file.
    const lateNote = lateOf(1)!
    expect(lateNote.content).toBe('[transcript] heard: the note va')
    expect(lateNote.meta).toMatchObject({ chat_id: '2', message_id: '101', late: 'true', transcribed_by: 'gpt-transcribe', attachment_kind: 'voice' })
    expect(lateNote.meta.text_path).toBeDefined()
    expect(lateNote.meta.retrying_ids).toBeUndefined()
    expect(lateOf(2)!.content).toBe('(photo)')
    expect(lateOf(2)!.meta.image_path).toBeDefined()
    expect(lateOf(3)!.meta).toMatchObject({ message_id: '103', late: 'true' })
    expect(lateOf(3)!.meta.image_path).toBeDefined()
    expect(lateOf(5)!.meta).toMatchObject({ message_id: '105', late: 'true' })
    // Each listed id's record: its done line with retrying_until, then its
    // result line and its late line, each with tries.
    for (const id of [1, 2, 3, 5]) {
      const lines = record(dir).filter(l => l.update_id === id)
      expect(lines.map(l => l.line)).toEqual(['start', 'done', 'result', 'late'])
      expect(lines[1].retrying_until).toBe(arrived(id) + FILE_WINDOW_MS)
      expect(lines[2].tries.getFile).toBe(4)
      expect(lines[3].tries.getFile).toBe(4)
    }
    // I40: the photo whose work ended just past its mark, its first event
    // still in its photo gap: the first event, then the late one.
    const g = byId(8)
    expect(g.map(n => n.meta.late ?? 'first')).toEqual(['first', 'true'])
    expect(record(dir).filter(l => l.update_id === 8).map(l => l.line)).toEqual(['start', 'result', 'done', 'late'])
    // I41: a lookup's fourth try answering 400: the give-up.
    const h = lateOf(9)!
    expect(h.content).toBe('(voice message)')
    expect(h.meta).toMatchObject({ late: 'true', attachment_file_id: 'vh' })
    expect(h.meta.transcript_error).toContain('400')
    expect(h.meta.transcript_error).toContain('after 4 tries')
    expect(h.meta.text_path).toBeUndefined()
    expect(record(dir).find(l => l.line === 'late' && l.update_id === 9)).toMatchObject({ outcome: 'untranscribed', tries: { getFile: 4 } })
    // I43: the note's late event before the photo its sender sent at 100 s.
    const all = channel.inbound()
    expect(all.indexOf(lateOf(10)!)).toBeLessThan(all.indexOf(byId(15)[0]!))

    // I44: the owner's own note: its late transcript, folded mid-turn, is due
    // by the key marked late; his forward of a note gives no copy, and carries
    // forwarded_from on both its events.
    expect(firstOf(12)!.meta.forwarded_from).toBeDefined()
    expect(lateOf(12)!.meta.forwarded_from).toBe(firstOf(12)!.meta.forwarded_from)
    for (const n of [firstOf(11)!, lateOf(11)!, firstOf(12)!, lateOf(12)!]) s.write(...fold(n, Date.now()))
    expect(s.stop('done')).toEqual([0])
    const due = await channel.request('tools/call', { name: 'owner_words_due', arguments: { start: turnStart, end: Date.now(), aborted: false } }, 40_000)
    const answer = JSON.parse(due.result.content[0].text) as { due: { key: Record<string, string>; words: string }[] }
    expect(answer.due.map(d => [d.key.message_id, d.key.late, d.words])).toEqual([['111', 'true', '[transcript] heard: the note vo']])
    await channel.close()
  }, 120000)
})

const record = (dir: string): any[] =>
  readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const transcribed = (dir: string, fileId: string) => calls(dir).filter(c => c.method === 'transcribe' && c.payload.file === FILES[fileId]!.text)
