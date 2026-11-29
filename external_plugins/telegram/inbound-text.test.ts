// The texts of messages received, each a file its tag names as text_path,
// and the bound that holds their folder. See inbound-text.ts.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { createTexts, TEXT_NAME, TEXTS_FLOOR, TEXTS_MAX } from './inbound-text.ts'
import { mergeInbound, type Inbound } from './batch.ts'
import { pruneOldest } from './log.ts'

const made: string[] = []
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })
// A texts folder that does not exist yet, as on a fresh state folder.
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tg-texts-'))
  made.push(dir)
  return join(dir, 'inbox', 'texts')
}
// The disk a file takes, read from the file system the test runs on: the
// larger of its length and its blocks of 512 bytes.
const onDisk = (path: string) => { const st = statSync(path); return Math.max(st.size, st.blocks * 512) }
// What a file of 100 bytes takes on this file system, read from one written
// beside the folder. On a file system that gives each file a block, it is
// more than 100; a case that rests on that asserts it first.
function hundred(dir: string): number {
  const probe = join(dir, '..', 'probe')
  writeFileSync(probe, 'p'.repeat(100))
  const disk = onDisk(probe)
  rmSync(probe)
  return disk
}
// A clock that moves one millisecond at each read, so each file's name
// sorts after the one before it.
const ticking = () => { let t = 1_793_000_000_000; return () => ++t }
const files = (dir: string) => readdirSync(dir).sort()
const quiet = () => {}

describe('createTexts', () => {
  test('the bounds are 64 MiB and 48 MiB of disk, and the name pattern is the time, the pid and the number', () => {
    expect([TEXTS_MAX, TEXTS_FLOOR]).toEqual([64 * 1024 * 1024, 48 * 1024 * 1024])
    expect(TEXT_NAME.test(`1793000000000-${process.pid}-1.txt`)).toBe(true)
    expect(TEXT_NAME.test('1793000000000-photo.jpg')).toBe(false)
  })

  test('two texts written in the same millisecond get two files, each holding its own content, numbered 1 and 2', () => {
    const dir = folder()
    const t = createTexts(dir, { now: () => 1_793_000_000_000 })
    const a = t.keep('one').text_path!
    const b = t.keep('two').text_path!
    expect([a, b]).toEqual([join(dir, `1793000000000-${process.pid}-1.txt`), join(dir, `1793000000000-${process.pid}-2.txt`)])
    expect([readFileSync(a, 'utf8'), readFileSync(b, 'utf8')]).toEqual(['one', 'two'])
    expect([statSync(a).mode & 0o777, statSync(b).mode & 0o777, statSync(dir).mode & 0o777]).toEqual([0o600, 0o600, 0o700])
  })

  test('at the first text, and once the count passes the bound, the oldest others go until the rest fit the floor, by the disk they take, and the file just written stays', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const b = hundred(dir)
    // Three texts an earlier server left, the oldest first.
    const left = ['1-9-1.txt', '2-9-1.txt', '3-9-1.txt']
    left.forEach((n, i) => { writeFileSync(join(dir, n), 'o'.repeat(100)); utimesSync(join(dir, n), i + 1, i + 1) })
    const t = createTexts(dir, { now: ticking(), max: 4 * b, floor: 2 * b })
    const kept = () => basename(t.keep('n'.repeat(100)).text_path!)
    // The first text looks: four files, down to two.
    const first = kept()
    expect(files(dir)).toEqual(['3-9-1.txt', first].sort())
    // Two more fit the count, at three and four files: no look.
    const second = kept()
    const third = kept()
    expect(files(dir)).toEqual(['3-9-1.txt', first, second, third].sort())
    // The next passes it: down to two, the one just written among them.
    const fourth = kept()
    expect(files(dir)).toEqual([third, fourth])
    expect(files(dir).reduce((sum, n) => sum + onDisk(join(dir, n)), 0)).toBeLessThanOrEqual(2 * b)
  })

  // The file just written stays though it is not the newest file there, as
  // after the clock stepped back: files an earlier server left carry later times.
  test('the file just written stays at a look though files an earlier server left are newer, as after the clock stepped back', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const b = hundred(dir)
    const later = Math.floor(Date.now() / 1000) + 3600
    const left = ['1-9-1.txt', '2-9-1.txt', '3-9-1.txt']
    left.forEach((n, i) => { writeFileSync(join(dir, n), 'o'.repeat(100)); utimesSync(join(dir, n), later + i, later + i) })
    const t = createTexts(dir, { now: ticking(), log: quiet, max: 4 * b, floor: 2 * b })
    const kept = basename(t.keep('n'.repeat(100)).text_path!)
    expect(files(dir)).toEqual(['3-9-1.txt', kept].sort())
  })

  test('a text that cannot be written gives no text_path and one log line for the run of failures, never the content, and a write that succeeds ends the run', () => {
    const dir = folder()
    const lines: string[] = []
    const t = createTexts(dir, { log: l => lines.push(l) })
    expect(t.keep('the folder is made').text_path).toBeDefined()
    rmSync(dir, { recursive: true })
    writeFileSync(dir, "a file in the folder's place")
    expect([t.keep('secret one'), t.keep('secret two')]).toEqual([{}, {}])
    expect(lines.length).toBe(1)
    expect(lines[0]).toStartWith("telegram channel: a message's text was not saved as a file: ")
    rmSync(dir)
    expect(t.keep('written again').text_path).toBeDefined()
    expect(lines.length).toBe(1)
    rmSync(dir, { recursive: true })
    writeFileSync(dir, 'in the way again')
    expect(t.keep('secret three')).toEqual({})
    expect(lines.length).toBe(2)
    expect(lines.join('')).not.toContain('secret')
  })

  test('a file already at the name keep would take fails the write: no text_path, one log line, and that file\'s bytes and mode as they were', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const taken = join(dir, `1793000000000-${process.pid}-1.txt`)
    writeFileSync(taken, 'already here')
    chmodSync(taken, 0o640)
    const lines: string[] = []
    const t = createTexts(dir, { now: () => 1_793_000_000_000, log: l => lines.push(l) })
    expect(t.keep('new words')).toEqual({})
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('EEXIST')
    expect(readFileSync(taken, 'utf8')).toBe('already here')
    expect(statSync(taken).mode & 0o777).toBe(0o640)
    // The next number is free, and the run of failures ends.
    expect(t.keep('new words').text_path).toBe(join(dir, `1793000000000-${process.pid}-2.txt`))
  })

  // The look's count, through the prune function the options take.
  function counted(at: number[]) {
    let n = 0
    const prune: typeof pruneOldest = (...args) => { at.push(n); return pruneOldest(...args) }
    return { prune, write: (t: ReturnType<typeof createTexts>) => { n++; return t.keep('c'.repeat(100)).text_path! } }
  }

  test('once a look has trimmed the folder to the floor, the files written until the count passes the bound again bring no further look', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const b = hundred(dir)
    const looks: number[] = []
    const c = counted(looks)
    const t = createTexts(dir, { now: ticking(), log: quiet, prune: c.prune, max: 4 * b, floor: 2 * b })
    for (let i = 0; i < 11; i++) c.write(t)
    // The first text, then each third: the floor's two, two more that fit
    // the bound, and the one that passes it.
    expect(looks).toEqual([1, 5, 8, 11])
    expect(files(dir).length).toBe(2)
  })

  test('with files deleted from the folder between writes, as the turn-end hook does, holding it just under the bound, a look still comes only once for each slice of bound less floor written', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const b = hundred(dir)
    const looks: number[] = []
    const c = counted(looks)
    const t = createTexts(dir, { now: ticking(), log: quiet, prune: c.prune, max: 4 * b, floor: 2 * b })
    for (let i = 0; i < 11; i++) {
      c.write(t)
      // A stand-in for the week's sweep: the folder never holds more than
      // three files after a write, one file under the bound.
      const names = files(dir)
      for (const n of names.slice(0, Math.max(0, names.length - 3))) rmSync(join(dir, n))
    }
    expect(looks).toEqual([1, 5, 8, 11])
  })

  test('a folder of 100-byte texts is held by the disk they take, each file the larger of its length and its blocks of 512 bytes', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const b = hundred(dir)
    expect(b).toBeGreaterThan(100)
    const t = createTexts(dir, { now: ticking(), log: quiet, max: 4 * b, floor: 2 * b })
    for (let i = 0; i < 20; i++) expect(t.keep('h'.repeat(100)).text_path).toBeDefined()
    const total = files(dir).reduce((sum, n) => sum + onDisk(join(dir, n)), 0)
    expect(total).toBeLessThanOrEqual(4 * b)
    expect(files(dir).length).toBeLessThanOrEqual(4)
  })

  // The bound and the floor the server runs with, since it passes neither:
  // the look's count reaches 64 MiB through the prune function, so the case
  // writes four small files, never 64 MiB.
  test('with no max or floor given, a look trims to 48 MiB, and the next comes only once the count passes 64 MiB', () => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const w = hundred(dir)
    const looks: { at: number; max: number }[] = []
    let n = 0
    // What each look leaves: two 100-byte texts short of the bound, so the
    // third write brings the count to the bound exactly and the fourth passes it.
    const prune: typeof pruneOldest = (_dir, _pattern, _keep, max) => { looks.push({ at: n, max }); return TEXTS_MAX - 2 * w }
    const t = createTexts(dir, { now: ticking(), log: quiet, prune })
    for (let i = 0; i < 4; i++) { n++; expect(t.keep('c'.repeat(100)).text_path).toBeDefined() }
    expect(looks).toEqual([{ at: 1, max: TEXTS_FLOOR }, { at: 4, max: TEXTS_FLOOR }])
  })
})

describe('mergeInbound and words', () => {
  const photo = (id: number): Inbound => ({ content: '(photo)', meta: { chat_id: '1', message_id: String(id) } })
  const said = (id: number, content: string): Inbound => ({ content, meta: { chat_id: '1', message_id: String(id) }, words: true })

  test('a burst holds words when any of its messages does, not when none does, and the mark never reaches the tag', () => {
    const mixed = mergeInbound([photo(1), said(2, 'look')])
    expect(mixed.words).toBe(true)
    expect(Object.keys(mixed.meta)).not.toContain('words')
    expect(mergeInbound([said(1, 'look'), photo(2)]).words).toBe(true)
    const none = mergeInbound([photo(1), photo(2)])
    expect('words' in none).toBe(false)
  })
})
