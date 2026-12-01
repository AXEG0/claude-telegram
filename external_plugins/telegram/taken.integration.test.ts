// The running server keeps each event it hands until the session's word comes
// and sends again one the session never got, on the driven clock. The test
// plays the plugin's hooks module by calling arrivals_taken, and plays a
// Claude Code not yet listening by not reporting a notification.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { calls, cleanup, deliver, driveClock, stamp, start, state, STEP_MS, until, wait, type Server } from './fixtures/harness.ts'
import fixture from './fixtures/channel-argv.json'
import { IDLE_MS } from './taken.ts'

beforeEach(driveClock)
afterEach(cleanup)

const SENDER = { id: 1, is_bot: false, first_name: 'Sender', username: 'sender' }
const OTHER = { id: 2, is_bot: false, first_name: 'Other', username: 'other' }
const now = () => Math.floor(Date.now() / 1000)
// A text in the sender's private chat, with its own update id.
const dm = (update_id: number, message_id: number, text: string) =>
  ({ update_id, message: { message_id, date: now(), from: SENDER, chat: { id: 1, type: 'private' }, text } })
const lines = (dir: string): any[] => existsSync(join(dir, 'arrivals.jsonl'))
  ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  : []
// A notification's key, as the module reads it from the tag.
const keyOf = (meta: Record<string, string>) => {
  const k: Record<string, string> = { chat_id: meta.chat_id!, message_id: meta.message_id!, ts: meta.ts! }
  for (const m of ['edited', 'late', 'reaction', 'button']) if (meta[m] !== undefined) k[m] = meta[m]!
  return k
}
const keyArray = (k: Record<string, string>) => [k.chat_id, k.message_id, k.ts, k.edited ?? null, k.late ?? null, k.reaction ?? null, k.button ?? null]
// What a notification says, its fresh text file aside.
const said = (n: { content: string; meta: Record<string, string> }) => { const { text_path, ...meta } = n.meta; return { content: n.content, meta } }

async function server(dir: string, env: Record<string, string> = {}): Promise<Server> {
  const s = start(dir, fixture.argv, env)
  await s.ready()
  await until(() => s.stderr().includes('polling as '), 6000)
  return s
}
// The hooks module's call.
async function report(s: Server, keys: Record<string, string>[], turn: 'running' | 'idle' = 'idle') {
  const r = await s.request('tools/call', { name: 'arrivals_taken', arguments: { keys, turn } })
  expect(r.result?.isError).not.toBe(true)
  return r
}
const serverLog = (dir: string) => readdirSync(join(dir, 'logs')).filter(f => f.startsWith('server-')).map(f => readFileSync(join(dir, 'logs', f), 'utf8')).join('')

describe.skipIf(process.platform !== 'linux')('an event the session never got', () => {
  test('20. the issue\'s case: a message waiting at start whose notification goes unreported comes once more after 30 s of idle, with no sent_again, and its report writes a taken line', async () => {
    const dir = state()
    deliver(dir, [dm(1, 10, 'sent while the session restarted')])
    const s = await server(dir)
    await until(() => s.inbound().length === 1, 6000)
    await report(s, [])
    await wait(IDLE_MS + STEP_MS)
    expect(s.inbound().length).toBe(2)
    const [first, copy] = s.inbound()
    expect(said(copy!)).toEqual(said(first!))
    expect(copy!.meta.sent_again).toBeUndefined()
    await report(s, [keyOf(copy!.meta)])
    await until(() => lines(dir).some(l => l.line === 'taken'))
    const kinds = lines(dir).map(l => l.line)
    expect(kinds).toEqual(['start', 'done', 'done', 'taken'])
    expect(lines(dir).at(-1)).toMatchObject({ line: 'taken', update_id: 1, key: keyArray(keyOf(first!.meta)) })
    await s.close()
  }, 60000)

  test('21. in order: the first of two messages goes unreported and the second is reported, so the first comes again at once, marked sent_again naming the second', async () => {
    const dir = state()
    const s = await server(dir)
    deliver(dir, [dm(1, 10, 'first')])
    await until(() => s.inbound().length === 1, 6000)
    deliver(dir, [dm(2, 11, 'second')])
    await until(() => s.inbound().length === 2, 6000)
    const [first, second] = s.inbound()
    await report(s, [keyOf(second!.meta)])
    await until(() => s.inbound().length === 3, 2000)
    const copy = s.inbound()[2]!
    const { sent_again, ...meta } = said(copy).meta
    expect({ content: copy.content, meta }).toEqual(said(first!))
    expect(sent_again).toBe(`this event came before message_id 11 at ${second!.meta.ts}, which already reached you; the plugin sent it again because it saw no sign the session got it`)
    await s.close()
  }, 20000)

  // A first server hands a burst of two texts after a report, so both its
  // done lines carry the burst's key, and closes with neither reported.
  async function burstLeftAwaiting(dir: string) {
    const s1 = await server(dir)
    deliver(dir, [dm(1, 10, 'before')])
    await until(() => s1.inbound().length === 1, 6000)
    await report(s1, [keyOf(s1.inbound()[0]!.meta)])
    deliver(dir, [dm(2, 11, 'one'), dm(3, 12, 'two')])
    await until(() => s1.inbound().length === 2, 6000)
    const burst = s1.inbound()[1]!
    expect(burst.meta.message_ids).toBe('11,12')
    await until(() => lines(dir).filter(l => l.line === 'done' && l.key).length === 2)
    await s1.close()
    return burst
  }

  test('22. a restart: the next server keeps the earlier server\'s burst, sends nothing at start, and after 30 s of idle sends each message again through its handler, alone; their reports write taken lines, and a later report sends nothing more', async () => {
    const dir = state()
    const burst = await burstLeftAwaiting(dir)
    const before = lines(dir).length
    const s2 = await server(dir)
    expect(s2.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s2, [])
    await wait(IDLE_MS - 1000)
    expect(s2.inbound()).toEqual([])
    await wait(1000 + STEP_MS)
    await until(() => s2.stderr().includes('sent again by the idle rule through its handler: update 2,3 '), 2000)
    // A message the sender sends just after the copies joins neither: each
    // copy went at once, waiting in no batch.
    deliver(dir, [dm(4, 13, 'later')])
    await until(() => s2.inbound().length === 3, 2000)
    expect(s2.inbound().map(n => [n.content, n.meta.message_id, n.meta.message_ids])).toEqual([['one', '11', undefined], ['two', '12', undefined], ['later', '13', undefined]])
    const fresh = lines(dir).slice(before)
    expect(fresh.map(l => `${l.line}:${l.update_id}`).sort()).toEqual(['done:2', 'done:3', 'done:4', 'start:2', 'start:3', 'start:4'])
    // The copies' done lines carry their keys; the later message's none, as
    // no key has been reported to this server yet.
    expect(fresh.filter(l => l.line === 'done').map(l => l.key)).toEqual([...s2.inbound().slice(0, 2).map(n => keyArray(keyOf(n.meta))), undefined])
    await report(s2, s2.inbound().slice(0, 2).map(n => keyOf(n.meta)))
    await until(() => lines(dir).filter(l => l.line === 'taken').length === 3)
    await wait(1000)
    await report(s2, [keyOf(s2.inbound()[2]!.meta)])
    await wait(IDLE_MS + STEP_MS)
    expect(s2.inbound().length).toBe(3)
    expect(burst.meta.message_id).toBe('12')
    await s2.close()
  }, 60000)

  test('23. a reload with Claude Code still holding the burst: its key reported to the next server closes both entries, and no copy comes', async () => {
    const dir = state()
    const burst = await burstLeftAwaiting(dir)
    const s2 = await server(dir)
    await report(s2, [])
    await wait(5000)
    await report(s2, [keyOf(burst.meta)])
    expect(lines(dir).filter(l => l.line === 'taken').map(l => l.update_id)).toEqual([1, 2, 3])
    deliver(dir, [dm(4, 13, 'later')])
    await until(() => s2.inbound().length === 1, 6000)
    await wait(1000)
    await report(s2, [keyOf(s2.inbound()[0]!.meta)])
    await wait(1000)
    expect(s2.inbound().length).toBe(1)
    await s2.close()
  }, 30000)

  test('22. a copy through its handler goes after every batch waiting in its chat: in a group, another sender\'s text still in its batch reaches Claude before the copy that a report sends at that moment', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: false, allowFrom: [] } } })
    const group = { id: -100, type: 'supergroup', title: 'g' }
    const inGroup = (update_id: number, message_id: number, from: typeof SENDER, words: string) =>
      ({ update_id, message: { message_id, date: now(), from, chat: group, text: words } })
    const s1 = await server(dir)
    deliver(dir, [inGroup(1, 10, SENDER, 'before')])
    await until(() => s1.inbound().length === 1, 6000)
    await report(s1, [keyOf(s1.inbound()[0]!.meta)])
    deliver(dir, [inGroup(2, 11, SENDER, 'unheard')])
    await until(() => s1.inbound().length === 2, 6000)
    await until(() => lines(dir).some(l => l.line === 'done' && l.update_id === 2 && l.key))
    await s1.close()
    const s2 = await server(dir)
    expect(s2.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s2, [])
    deliver(dir, [inGroup(3, 12, OTHER, 'first')])
    await until(() => s2.inbound().length === 1, 4000)
    deliver(dir, [inGroup(4, 13, OTHER, 'waiting')])
    await until(() => lines(dir).some(l => l.line === 'start' && l.update_id === 4), 4000)
    await report(s2, [keyOf(s2.inbound()[0]!.meta)])
    await until(() => s2.inbound().length === 3, 4000)
    expect(s2.inbound().map(n => n.content)).toEqual(['first', 'waiting', 'unheard'])
    await s2.close()
  }, 60000)

  test('24. a copy that goes unreported too: a third server keeps both copies, each an event of its own', async () => {
    const dir = state()
    await burstLeftAwaiting(dir)
    const s2 = await server(dir)
    await report(s2, [])
    await wait(IDLE_MS + STEP_MS)
    await until(() => s2.inbound().length === 2, 2000)
    await until(() => lines(dir).filter(l => l.line === 'done' && l.key).length === 4)
    await s2.close()
    const s3 = await server(dir)
    expect(s3.stderr()).toContain('kept 2 events an earlier server handed')
    await s3.close()
  }, 60000)

  test('25. with no call of arrivals_taken, a call of owner_words_due included, nothing is sent again and no done line carries a key', async () => {
    const dir = state()
    deliver(dir, [dm(1, 10, 'unreported')])
    const s = await server(dir)
    await until(() => s.inbound().length === 1, 6000)
    await s.request('tools/call', { name: 'owner_words_due', arguments: { start: Date.now() - 1000, end: Date.now(), aborted: false } })
    await wait(IDLE_MS + STEP_MS)
    expect(s.inbound().length).toBe(1)
    expect(lines(dir).some(l => l.key !== undefined)).toBe(false)
    await s.close()
  }, 60000)

  test('25. a taken line under 24 hours old in the record turns nothing on: with no call of arrivals_taken a message\'s done line carries no key, and the next server keeps nothing', async () => {
    const dir = state()
    const s1 = await server(dir)
    deliver(dir, [dm(1, 10, 'reported')])
    await until(() => s1.inbound().length === 1, 6000)
    await report(s1, [keyOf(s1.inbound()[0]!.meta)])
    await until(() => lines(dir).some(l => l.line === 'taken'))
    await s1.close()
    const s2 = await server(dir)
    deliver(dir, [dm(2, 11, 'with no module')])
    await until(() => s2.inbound().length === 1, 6000)
    await until(() => lines(dir).some(l => l.line === 'done' && l.update_id === 2))
    expect(lines(dir).filter(l => l.line === 'done' && l.update_id === 2).map(l => l.key)).toEqual([undefined])
    await s2.close()
    const s3 = await server(dir)
    expect(s3.stderr()).not.toContain('an earlier server handed')
    await s3.close()
  }, 30000)

  test('17. under the pairing policy, a message whose copy through its handler handed nothing on, its sender no longer admitted, ends its wait: a third server keeps nothing, runs no handler for it and sends no pairing reminder', async () => {
    const live = { TELEGRAM_ACCESS_MODE: '' }
    const dir = state({ dmPolicy: 'pairing', allowFrom: ['1', '2'], groups: {}, pending: {} })
    // A first server, after a report, hands the sender's message, keyed, and
    // closes with it never reported.
    const s1 = await server(dir, live)
    deliver(dir, [dm(1, 10, 'before')])
    await until(() => s1.inbound().length === 1, 6000)
    await report(s1, [keyOf(s1.inbound()[0]!.meta)])
    deliver(dir, [dm(2, 11, 'left waiting')])
    await until(() => s1.inbound().length === 2, 6000)
    await until(() => lines(dir).some(l => l.line === 'done' && l.update_id === 2 && l.key))
    await s1.close()
    // The sender's pairing is removed.
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'pairing', allowFrom: ['2'], groups: {}, pending: {} }))
    const toSender = () => calls(dir).filter(c => c.method === 'sendMessage' && String(c.payload?.chat_id) === '1')
    // A second server sends it through its handler, whose gate answers with a
    // pairing reply and hands nothing on: the record gains a replayed line.
    const s2 = await server(dir, live)
    expect(s2.stderr()).toContain('kept 1 event an earlier server handed')
    await report(s2, [])
    await wait(IDLE_MS + STEP_MS)
    await until(() => lines(dir).some(l => l.line === 'replayed' && l.update_id === 2), 2000)
    expect(s2.inbound()).toEqual([])
    expect(toSender().length).toBe(1)
    await s2.close()
    // A third server keeps nothing of it, and a later report sends nothing.
    const s3 = await server(dir, live)
    expect(s3.stderr()).not.toContain('an earlier server handed')
    await report(s3, [])
    deliver(dir, [{ update_id: 3, message: { message_id: 20, date: now(), from: OTHER, chat: { id: 2, type: 'private' }, text: 'another sender' } }])
    await until(() => s3.inbound().length === 1, 6000)
    await report(s3, [keyOf(s3.inbound()[0]!.meta)])
    await wait(2000)
    expect(lines(dir).filter(l => l.line === 'replayed' && l.update_id === 2).length).toBe(1)
    expect(toSender().length).toBe(1)
    const access = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'))
    expect(Object.values(access.pending as Record<string, { replies: number }>).map(p => p.replies)).toEqual([1])
    await s3.close()
  }, 60000)

  test('27. a send-again\'s log line holds no words of the message', async () => {
    const dir = state()
    const MARKER = 'zebra-quartz-marker'
    const s = await server(dir)
    deliver(dir, [dm(1, 10, `first ${MARKER}`)])
    await until(() => s.inbound().length === 1, 6000)
    deliver(dir, [dm(2, 11, 'second')])
    await until(() => s.inbound().length === 2, 6000)
    await report(s, [keyOf(s.inbound()[1]!.meta)])
    await until(() => s.inbound().length === 3, 2000)
    await until(() => s.stderr().includes('sent again by the in order rule'))
    expect(s.stderr()).not.toContain(MARKER)
    expect(serverLog(dir)).toContain('sent again by the in order rule')
    expect(serverLog(dir)).not.toContain(MARKER)
    await s.close()
  }, 20000)

  test('29. a busy mark written after the turn\'s end does not hold the idle rule: the module\'s word that no turn runs does', async () => {
    const dir = state()
    deliver(dir, [dm(1, 10, 'unreported')])
    const s = await server(dir)
    await until(() => s.inbound().length === 1, 6000)
    await report(s, [], 'running')
    await report(s, [], 'idle')
    mkdirSync(join(dir, 'turns'), { recursive: true })
    const busy = join(dir, 'turns', `busy-${s.child.pid}`)
    writeFileSync(busy, '')
    stamp(busy)
    await wait(IDLE_MS + STEP_MS)
    expect(s.inbound().length).toBe(2)
    await s.close()
  }, 60000)
})
