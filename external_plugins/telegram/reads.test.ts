// The hooks module that notes each message just before Claude reads it
// (hooks/reads.ts), against a stand-in for the mods API (fixtures/reads.ts).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadReader, tagOf } from './fixtures/reads.ts'
import { KEYS_KEPT } from './hooks/reads.ts'
import { keyId as serverKeyId, keyOf } from './owner-words.ts'
import { SENT_AGAIN } from './unread.ts'

const dirs: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'tg-reads-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const file = (dir: string) => {
  const names = readdirSync(join(dir, 'reads'))
  expect(names).toEqual([expect.stringMatching(/^[0-9a-f-]+\.json$/)])
  return JSON.parse(readFileSync(join(dir, 'reads', names[0]!), 'utf8'))
}
const event = (id: number, extra: Record<string, string> = {}) =>
  ({ content: `m${id}`, meta: { chat_id: '1', message_id: String(id), user: 'a', ts: '2026-12-01T10:00:00.000Z', ...extra } })
const key = (id: number, extra: Record<string, string> = {}) => serverKeyId(keyOf(event(id, extra).meta)!)

describe('the module that notes what Claude reads', () => {
  test('its file is there from the session\'s start, naming the process and when the copy loaded, with no keys', async () => {
    const dir = scratch(), before = Date.now()
    const m = await loadReader(dir, 77)
    expect(m.log).toEqual(['saved', 'started'])
    const f = file(dir)
    expect(f).toEqual({ pid: 77, loaded: expect.any(Number), keys: [] })
    expect(f.loaded).toBeGreaterThanOrEqual(before)
  })

  test('a row waits until its key is saved, and the key is the one the server records, marks and escaped values included', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    const marked = { button: 'Yes & "no"', sent_again: 'true' }
    m.log.length = 0
    await m.row('prompt', tagOf(event(1)))
    expect(m.log).toEqual(['saved', 'kept'])
    await m.row('delivery', tagOf(event(1, { edited: 'true' })))
    await m.row('prompt', `${tagOf(event(2, { late: 'true' }))}\n${tagOf(event(3, marked))}`)
    expect(file(dir).keys).toEqual([key(1), key(1, { edited: 'true' }), key(2, { late: 'true' }), key(3, marked)])
  })

  test('a tool result, a model answer, a queue record, a subagent\'s row and another server\'s tag note nothing', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    for (const door of ['tool-result', 'tool-message', 'response', 'queue', 'attachment', 'hook-context', 'compaction', 'note']) {
      expect(await m.row(door, tagOf(event(1)))).toBe(false)
    }
    m.log.length = 0
    await m.row('prompt', tagOf(event(1)), { agentId: 'a1' })
    await m.row('prompt', tagOf(event(1), 'plugin:telegram:other'))
    await m.row('prompt', 'no tag')
    expect(m.log).toEqual(['kept', 'kept', 'kept'])
    expect(file(dir).keys).toEqual([])
  })

  test('a save that fails lets the row through, and its key goes with the next', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    m.log.length = 0
    m.fail.writes = 1
    await m.reads(event(1))
    expect(m.log).toEqual(['kept'])
    expect(file(dir).keys).toEqual([])
    await m.reads(event(2))
    expect(file(dir).keys).toEqual([key(1), key(2)])
  })

  test('the newest keys stay, up to the bound', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    await m.row('prompt', Array.from({ length: KEYS_KEPT + 2 }, (_, i) => tagOf(event(i))).join('\n'))
    const { keys } = file(dir)
    expect(keys.length).toBe(KEYS_KEPT)
    expect([keys[0], keys.at(-1)]).toEqual([key(2), key(KEYS_KEPT + 1)])
  })

  test('a row that quotes many older tags pushes out no newer key, nor do the same tags quoted again and again', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    const row = (from: number, n: number) => m.row('prompt', Array.from({ length: n }, (_, i) => tagOf(event(from + i))).join('\n'))
    await row(5000, 130)
    for (let i = 0; i < 12; i++) {
      await row(1, 100)
      expect(file(dir).keys).toContain(key(5129))
    }
  })

  test('a resent message has the key the server records, whatever Claude Code makes of the sentence in its mark', async () => {
    const dir = scratch()
    const m = await loadReader(dir, 77)
    await m.reads(event(1, { sent_again: 'the session; it&#39;s cut' }), event(2))
    expect(file(dir).keys).toEqual([key(1, { sent_again: SENT_AGAIN }), key(2)])
    expect(key(1, { sent_again: SENT_AGAIN })).not.toBe(key(1))
  })

  test.each([
    ['CLAUDE_CONFIG_DIR', (dir: string) => ({ CLAUDE_CONFIG_DIR: dir, HOME: '/nowhere' }), 'channels/telegram'],
    ['the home folder', (dir: string) => ({ HOME: dir }), '.claude/channels/telegram'],
  ])('with no TELEGRAM_STATE_DIR it takes the folder under %s, as the server does', async (_, env, under) => {
    const dir = scratch()
    await loadReader(dir, 77, env(dir))
    expect(file(join(dir, under)).pid).toBe(77)
  })
})
