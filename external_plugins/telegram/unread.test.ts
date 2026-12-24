import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { KEPT_MS, type ArrivalLine } from './arrivals.ts'
import { ended, loadReads, MOST_KEYS, pruneReads, READS_KEPT_MS, startedAt, unreadLines, type Reads } from './unread.ts'

const HOUR = 60 * 60 * 1000
const T = 1_800_000_000_000
const dirs: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'tg-unread-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// Events handed to one session, a minute apart from T on, each named by its key.
const to = (session: string, ...keys: string[]) => keys.map((key, i): ArrivalLine =>
  ({ line: 'done', update_id: i, text: '', rec: { key, session, at: T + i * 60_000 } }))
const noted = (pid: number, loaded: number, ...keys: string[]): Reads => ({ pid, loaded, keys })
function judge(lines: ArrivalLine[], reads: Reads[], o: { now?: number; born?: number } = {}) {
  const log: string[] = []
  const now = o.now ?? T + HOUR
  const out = unreadLines(lines, reads, { ended: s => s !== '9-9', born: o.born ?? now, now, log: l => log.push(l) })
  return { keys: [...out].map(l => l.rec.key), log }
}

describe('what an ended session never read', () => {
  test('is what was handed over after the last key it noted, in any file', () => {
    expect(judge(to('7-1', 'a', 'b', 'c', 'd'), [noted(7, 1, 'a'), noted(8, 2, 'b')])).toEqual({ keys: ['c', 'd'], log: [] })
    expect(judge(to('7-1', 'a', 'b'), [noted(7, 1, 'a', 'b')]).keys).toEqual([])
  })

  test('is nothing when only another process noted its messages, as from a quote of them', () => {
    expect(judge(to('7-1', 'a', 'b', 'c'), [noted(7, 1), noted(8, 2, 'b')])).toEqual({ keys: [], log: [] })
  })

  test('leaves out an event whose own note is missing when a later one was noted', () => {
    expect(judge(to('7-1', 'a', 'b', 'c'), [noted(7, 1, 'a', 'c')]).keys).toEqual([])
  })

  test('is nothing while the session runs, for one that noted nothing, and for lines that name no session', () => {
    expect(judge(to('9-9', 'a', 'b'), [noted(9, 1, 'a')]).keys).toEqual([])
    // An old file with the same pid holds none of this session's keys.
    expect(judge(to('7-2', 'b', 'c'), [noted(7, 1, 'a')])).toEqual({ keys: [], log: [] })
    const old = to('7-1', 'a', 'b')
    for (const l of old) delete l.rec.session
    expect(judge(old, [noted(7, 1, 'a')]).keys).toEqual([])
  })

  test('is left out past the limit, at every later start, with one line in the log while an event is under 24 h old', () => {
    const keys = Array.from({ length: MOST_KEYS + 1 }, (_, i) => `k${i}`)
    const lines = to('7-1', 'a', ...keys)
    for (const now of [T + HOUR, T + KEPT_MS + 30_000]) {
      const r = judge(lines, [noted(7, 1, 'a')], { now })
      expect(r.keys).toEqual([])
      expect(r.log).toEqual([expect.stringContaining('more than 10')])
    }
    expect(judge(lines, [noted(7, 1, 'a')], { now: T + 3 * KEPT_MS }).log).toEqual([])
    expect(judge(lines.slice(0, -1), [noted(7, 1, 'a')]).keys).toEqual(keys.slice(0, -1))
  })

  test('counts a joined burst, whose lines share one key, once', () => {
    const burst = Array.from({ length: 12 }, () => 'b')
    expect(judge(to('7-1', 'a', ...burst), [noted(7, 1, 'a')]).keys).toEqual(burst)
  })

  test('leaves out what was handed over before a later copy of the module loaded into that process', () => {
    // b was handed over at one minute, c at two; the second copy came between.
    const r = judge(to('7-1', 'a', 'b', 'c'), [noted(7, 1, 'a'), noted(7, T + 90_000)])
    expect(r.keys).toEqual(['c'])
    expect(r.log).toEqual([expect.stringContaining('loaded again')])
    // Another process's copy says nothing, nor does this start's own under the
    // same pid, as in a container.
    expect(judge(to('7-1', 'a', 'b'), [noted(7, 1, 'a'), noted(8, T + 90_000)]).keys).toEqual(['b'])
    expect(judge(to('7-1', 'a', 'b'), [noted(7, 1, 'a'), noted(7, T + 90_000)], { born: T + 80_000 }).keys).toEqual(['b'])
  })
})

describe('whether a session\'s process has ended', () => {
  const stat = (dir: string, state: string, start: number) => {
    mkdirSync(join(dir, '7'), { recursive: true })
    writeFileSync(join(dir, '7', 'stat'), `7 (a) b) ${state} 1 ${Array(17).fill(0).join(' ')} ${start} 0\n`)
  }
  test('it runs under its own pid and start time alone, and not as a zombie', () => {
    const dir = scratch()
    expect(ended('7-100', dir)).toBe(true)
    stat(dir, 'S', 100)
    expect(ended('7-100', dir)).toBe(false)
    expect(ended('7-99', dir)).toBe(true)
    stat(dir, 'Z', 100)
    expect(ended('7-100', dir)).toBe(true)
  })

  test('one that cannot be read counts as running', () => {
    const dir = scratch()
    mkdirSync(join(dir, '7', 'stat'), { recursive: true })
    expect(ended('7-100', dir)).toBe(false)
  })

  test('its start on the clock comes from the time since boot', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'uptime'), '500.25 900.00\n')
    expect(startedAt('7-10025', T, dir)).toBe(T - 400_000)
  })
})

describe('the files of what was read', () => {
  test('a missing folder holds none, a half-saved file is no record, and one that cannot be read is an error', () => {
    const dir = scratch()
    expect(loadReads(join(dir, 'none'))).toEqual([])
    writeFileSync(join(dir, 'a.json'), JSON.stringify(noted(7, 1, 'k')))
    writeFileSync(join(dir, 'b.tmp'), '{"pid"')
    expect(loadReads(dir)).toEqual([noted(7, 1, 'k')])
    for (const bad of ['{"pid"', 'null', '{"pid":7}']) {
      writeFileSync(join(dir, 'c.json'), bad)
      expect(() => loadReads(dir)).toThrow()
    }
  })

  test('one unchanged for seven days goes', () => {
    const dir = scratch()
    for (const n of ['old.json', 'new.json']) writeFileSync(join(dir, n), '{}')
    const now = Date.now(), old = (now - READS_KEPT_MS - 1000) / 1000
    utimesSync(join(dir, 'old.json'), old, old)
    pruneReads(dir, now)
    pruneReads(join(dir, 'none'), now)
    expect(readdirSync(dir)).toEqual(['new.json'])
  })
})
