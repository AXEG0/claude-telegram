// A message handed to a Claude Code that ended before reading it, in the
// running server: the next session gets it once, marked sent_again. What each
// session reads is noted by the plugin's own hooks module
// (fixtures/reads.ts). Only Telegram's HTTP is fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { calls, cleanup, deliver, driveClock, start, state, until, wait, type Server } from './fixtures/harness.ts'
import fixture from './fixtures/channel-argv.json'
import { loadReader } from './fixtures/reads.ts'
import { keyId } from './owner-words.ts'
import { SENT_AGAIN } from './unread.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner' }
const DM = { id: 1, type: 'private' }
const seconds = () => Math.floor(Date.now() / 1000)
const text = (id: number, words: string) => ({ update_id: id, message: { message_id: id, date: seconds(), text: words, from: OWNER, chat: DM } })
const record = (dir: string): any[] => readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const linesOf = (dir: string, id: number) => record(dir).filter(l => l.update_id === id).map(l => l.line)
const got = (s: Server) => s.inbound().map(n => ({ content: n.content, again: n.meta.sent_again }))

// A session: its server past the wait, with whatever it was handed at the
// start, and the module of its Claude Code.
async function session(dir: string, env: Record<string, string> = {}) {
  const server = start(dir, fixture.argv, env)
  const module = await loadReader(dir, server.child.pid!)
  await server.ready()
  await wait(3000)
  return { server, module }
}
// Claude Code gone at once, its server with it.
async function crash(s: Server): Promise<void> {
  process.kill(s.serverPid(), 'SIGKILL')
  await until(() => s.exited())
}
async function arrives(dir: string, s: Server, ...updates: object[]): Promise<void> {
  const before = s.inbound().length
  for (const [i, u] of updates.entries()) {
    deliver(dir, [u])
    await until(() => s.inbound().length === before + i + 1, 40_000)
  }
  await wait(500)
}
// What later starts hand over, one after another, each ending at once.
async function laterStarts(dir: string, n: number) {
  const out: ReturnType<typeof got>[] = []
  for (let i = 0; i < n; i++) {
    const { server } = await session(dir)
    out.push(got(server))
    await crash(server)
  }
  return out
}

// The record and the reads an ended session leaves, built whole. Pid 1 never
// has this start time, so the session has ended.
const GONE = '1-1'
const key = (id: number, extra: Record<string, string> = {}) => keyId({ chat_id: '1', message_id: String(id), ts: new Date(seconds() * 1000).toISOString(), ...extra })
const began = (update: { update_id: number }) => ({ line: 'start', update_id: update.update_id, sent: Date.now(), arrived: Date.now(), at: Date.now(), update })
const handed = (id: number, key: string, extra: object = {}) => ({ line: 'done', update_id: id, at: Date.now(), chat_id: '1', message_id: String(id), kind: 'text', ms: {}, outcome: 'delivered', key, session: GONE, ...extra })
function left(dir: string, lines: object[], read: string[]): void {
  writeFileSync(join(dir, 'arrivals.jsonl'), lines.map(l => `${JSON.stringify(l)}\n`).join(''))
  mkdirSync(join(dir, 'reads'), { recursive: true })
  writeFileSync(join(dir, 'reads', 'ended.json'), JSON.stringify({ pid: 1, loaded: 1, keys: read }))
}

describe.skipIf(process.platform !== 'linux')('a message the last session was handed and never read', () => {
  test('reaches the next session once, marked, and no later one', async () => {
    const dir = state()
    const one = await session(dir)
    await arrives(dir, one.server, text(1, 'read'), text(2, 'never read'))
    await one.module.reads(one.server.inbound()[0]!)
    await crash(one.server)
    const two = await session(dir)
    expect(got(two.server)).toEqual([{ content: 'never read', again: SENT_AGAIN }])
    expect(linesOf(dir, 2)).toEqual(['start', 'done', 'again', 'start', 'done'])
    await two.module.reads(...two.server.inbound())
    await crash(two.server)
    expect(await laterStarts(dir, 2)).toEqual([[], []])
  }, 40000)

  test('comes back again when its second session ended before reading it too, and goes alone beside a fresh message', async () => {
    const dir = state()
    const one = await session(dir)
    await arrives(dir, one.server, text(1, 'read'), text(2, 'b'), text(3, 'c'))
    await one.module.reads(one.server.inbound()[0]!)
    await crash(one.server)
    const two = await session(dir)
    expect(got(two.server)).toEqual([{ content: 'b', again: SENT_AGAIN }, { content: 'c', again: SENT_AGAIN }])
    await two.module.reads(two.server.inbound()[0]!)
    await crash(two.server)
    deliver(dir, [text(4, 'fresh')])
    const three = await session(dir)
    expect(got(three.server)).toEqual([{ content: 'c', again: SENT_AGAIN }, { content: 'fresh', again: undefined }])
    await three.module.reads(...three.server.inbound())
    await crash(three.server)
    expect(await laterStarts(dir, 1)).toEqual([[]])
  }, 40000)

  test('is left out when the session noted nothing it read', async () => {
    const dir = state()
    const one = await session(dir)
    await arrives(dir, one.server, text(1, 'a'), text(2, 'b'))
    await crash(one.server)
    expect(await laterStarts(dir, 1)).toEqual([[]])
  }, 30000)

  test('is not sent while its again line cannot be written, and goes at the next start', async () => {
    const dir = state()
    left(dir, [handed(1, key(1)), began(text(2, 'never read')), handed(2, key(2))], [key(1)])
    chmodSync(join(dir, 'arrivals.jsonl'), 0o400)
    const one = await session(dir)
    expect(got(one.server)).toEqual([])
    expect(one.server.stderr()).toContain('arrivals.jsonl not written')
    await crash(one.server)
    chmodSync(join(dir, 'arrivals.jsonl'), 0o600)
    const [next] = await laterStarts(dir, 1)
    expect(next).toEqual([{ content: 'never read', again: SENT_AGAIN }])
  }, 30000)

  test('keeps its mark when a crash cuts its second send off', async () => {
    const dir = state()
    const u = text(2, 'cut off')
    left(dir, [began(u), handed(2, key(2)), { line: 'again', update_id: 2, at: Date.now() }, began(u)], [])
    expect(await laterStarts(dir, 1)).toEqual([[{ content: 'cut off', again: SENT_AGAIN }]])
  }, 20000)

  test('is not sent when its sender is no longer let in, at this start or the next', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['2'] })
    left(dir, [handed(1, key(1)), began(text(2, 'never read')), handed(2, key(2))], [key(1)])
    expect(await laterStarts(dir, 2)).toEqual([[], []])
    expect(linesOf(dir, 2)).toEqual(['start', 'done', 'again'])
  }, 30000)

  test('is left out, with a line in the log, when a file of what was read cannot be read', async () => {
    const dir = state()
    left(dir, [handed(1, key(1)), began(text(2, 'never read')), handed(2, key(2))], [key(1)])
    writeFileSync(join(dir, 'reads', 'broken.json'), '{"pid"')
    const { server } = await session(dir)
    expect(got(server)).toEqual([])
    expect(server.stderr()).toContain('nothing is sent again')
  }, 20000)

  test('a press comes back with its choice already recorded, under the time it was first got', async () => {
    const dir = state()
    const at = Date.now() - 60_000
    const press = { update_id: 2, callback_query: { id: 'cb2', chat_instance: 'c', data: 'tgb:1:0', from: OWNER,
      message: { message_id: 90, date: seconds(), chat: DM, text: 'Merge?', reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'tgb:1:0' }]] } } } }
    const { buttonData } = await import('./buttons.ts')
    const data = buttonData(1, 0)
    press.callback_query.data = data
    press.callback_query.message.reply_markup.inline_keyboard[0]![0]!.callback_data = data
    left(dir, [handed(1, key(1)), { ...began(press), sent: at }, handed(2, 'press', { kind: 'press' })], [key(1)])
    const { server } = await session(dir)
    expect(server.inbound().map(n => [n.meta.button, n.meta.ts, n.meta.sent_again])).toEqual([['Yes', new Date(at).toISOString(), SENT_AGAIN]])
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('a photo whose file came late', () => {
  const shot = { update_id: 2, message: { message_id: 2, date: seconds(), caption: 'send this on', from: OWNER, chat: DM,
    photo: [{ file_id: 'p', file_unique_id: 'u-p', width: 1, height: 1, file_size: 10 }] } }
  // The first event at the mark, the photo saved, then the late event.
  const lines = (dir: string) => [
    began(shot), handed(2, key(2), { kind: 'photo', outcome: 'photo missing', retrying_until: Date.now() + 600_000 }),
    { line: 'result', update_id: 2, at: Date.now(), outcome: 'photo saved', path: join(dir, 'inbox', '1-u-p.jpg') },
  ]
  const late = () => handed(2, key(2, { late: 'true' }), { line: 'late', kind: 'photo', outcome: 'photo saved' })
  const events = (s: Server) => s.inbound().map(n => ({ content: n.content, late: n.meta.late, again: n.meta.sent_again, photo: n.meta.image_path?.endsWith('u-p.jpg') }))

  test('its caption read and its late event not: only the late event comes back, once', async () => {
    const dir = state()
    left(dir, [...lines(dir), late()], [key(2)])
    const one = await session(dir)
    expect(events(one.server)).toEqual([{ content: '(photo)', late: 'true', again: SENT_AGAIN, photo: true }])
    expect(calls(dir).some(c => c.method === 'getFile')).toBe(false)
    await one.module.reads(...one.server.inbound())
    await crash(one.server)
    expect(await laterStarts(dir, 1)).toEqual([[]])
  }, 30000)

  test.each([['handed over', true], ['still owed', false]])('neither read, its late event %s: the whole message comes back once, with the saved photo', async (_, sent) => {
    const dir = state()
    left(dir, [handed(1, key(1)), ...lines(dir), ...(sent ? [late()] : [])], [key(1)])
    const one = await session(dir)
    expect(events(one.server)).toEqual([{ content: 'send this on', late: undefined, again: SENT_AGAIN, photo: true }])
    await one.module.reads(...one.server.inbound())
    await crash(one.server)
    expect(await laterStarts(dir, 1)).toEqual([[]])
  }, 30000)
})
