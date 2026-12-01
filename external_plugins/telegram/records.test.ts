// The one reader of the three records: which files it reads, the streaming
// read, both time forms, the copy of the record of arrivals, entries, and each
// pair of files read as it stood at one moment while a server rotates or
// compacts beside it.
import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type Stats } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { arrivalEntries, createArrivals, parseArrivals } from './arrivals.ts'
import { appender } from './log.ts'
import { fileId, readArrivals, readLogs, type CallLine, type LogLine, type RecordsIo } from './records.ts'
import { readLines } from './calls.ts'
import { timeline } from './timeline.ts'

const S = 1000
const M = 60 * S
const D = Date.UTC(2026, 10, 2, 9, 0, 0)
const at = (t: number) => new Date(t).toISOString()
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'records-test-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'logs'))
  return dir
}
const put = (dir: string, name: string, lines: string[]) =>
  writeFileSync(name.startsWith('arrivals') ? join(dir, name) : join(dir, 'logs', name), lines.map(l => `${l}\n`).join(''))
const call = (pid: number, t: number, f: object = {}) => JSON.stringify({ at: at(t), pid, version: `v${pid}`, call: 'getMe', ok: true, ms: 10, ...f })
const log = (pid: number, t: number, text: string) => JSON.stringify({ at: at(t), pid, version: `v${pid}`, log: `telegram channel: ${text}` })
const start = (id: number, t: number) => JSON.stringify({ line: 'start', update_id: id, sent: t, arrived: t, at: t, update: { update_id: id, message: { message_id: id, chat: { id: 1 }, date: t / 1000, text: 'x' } } })
const done = (id: number, t: number, f: object = {}) => JSON.stringify({ line: 'done', update_id: id, at: t, outcome: 'delivered', ...f })
// Every line a read gives, by its text, so a line read twice shows.
function readAll(dir: string, o: { io?: Partial<RecordsIo>; chunk?: number } = {}) {
  const lines: string[] = []
  const r = readLogs(dir, { ...o, onCall: (l: CallLine) => lines.push(`${l.file} ${l.at}`), onLog: (l: LogLine) => lines.push(`${l.file} ${l.at}`) })
  return { ...r, lines }
}

describe('the files', () => {
  test('E1: two servers with their .1, the record of arrivals with its copy; a saved copy of words unread; a folder at a call file listed as unreadable; counts, times, versions; nothing on stderr; calls.ts lists the call files alone', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl.1', [call(1, D), call(1, D + S)])
    put(dir, 'calls-1.jsonl', [call(1, D + 2 * S)])
    put(dir, 'server-1.jsonl.1', [log(1, D, 'a')])
    put(dir, 'server-1.jsonl', [log(1, D + S, 'b')])
    put(dir, 'calls-2.jsonl.1', [call(2, D + 3 * S)])
    put(dir, 'calls-2.jsonl', [call(2, D + 4 * S), call(2, D + 5 * S)])
    put(dir, 'server-2.jsonl.1', [log(2, D + 3 * S, 'c')])
    put(dir, 'server-2.jsonl', [log(2, D + 4 * S, 'd')])
    put(dir, 'text-20261102T090000000Z-1-1.jsonl', [JSON.stringify({ at: at(D), pid: 1, call: 'sendMessage', log: 'words' })])
    mkdirSync(join(dir, 'logs', 'calls-0.jsonl'))
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S), start(2, D + 2 * S)])
    put(dir, 'arrivals.jsonl', [start(2, D + 2 * S), 'not json', done(2, D + 3 * S)])
    const written: string[] = []
    const raw = process.stderr.write
    ;(process.stderr as any).write = (chunk: unknown) => { written.push(String(chunk)); return true }
    let r: ReturnType<typeof readAll>, a: ReturnType<typeof readArrivals>
    try {
      r = readAll(dir)
      a = readArrivals(dir)
    } finally {
      ;(process.stderr as any).write = raw
    }
    expect(written).toEqual([])
    expect(r.files.map(f => [f.name, f.lines, f.first, f.last, f.version, f.unreadable])).toEqual([
      ['calls-0.jsonl', 0, undefined, undefined, undefined, true],
      ['calls-1.jsonl', 1, at(D + 2 * S), at(D + 2 * S), 'v1', undefined],
      ['calls-1.jsonl.1', 2, at(D), at(D + S), 'v1', undefined],
      ['calls-2.jsonl', 2, at(D + 4 * S), at(D + 5 * S), 'v2', undefined],
      ['calls-2.jsonl.1', 1, at(D + 3 * S), at(D + 3 * S), 'v2', undefined],
      ['server-1.jsonl', 1, at(D + S), at(D + S), 'v1', undefined],
      ['server-1.jsonl.1', 1, at(D), at(D), 'v1', undefined],
      ['server-2.jsonl', 1, at(D + 4 * S), at(D + 4 * S), 'v2', undefined],
      ['server-2.jsonl.1', 1, at(D + 3 * S), at(D + 3 * S), 'v2', undefined],
    ])
    expect(r.lines.some(l => l.startsWith('text-'))).toBe(false)
    // calls.ts reads the call record alone, never the server logs beside it.
    expect(readLines(dir).files.map(f => f.name)).toEqual(['calls-0.jsonl', 'calls-1.jsonl', 'calls-1.jsonl.1', 'calls-2.jsonl', 'calls-2.jsonl.1'])
    expect(a.files.map(f => [f.name, f.lines, f.skipped])).toEqual([['arrivals.jsonl.1', 3, 0], ['arrivals.jsonl', 2, 1]])
    // The carried start line of update 2 is read once.
    expect(a.lines.map(l => `${l.line} ${l.update_id}`)).toEqual(['start 1', 'done 1', 'start 2', 'done 2'])
  })

  test("E1: a folder at a file's name whose size reads 0, as some file systems give one, is listed as unreadable by the reader calls.ts reads through and in the timeline's head", () => {
    const dir = folder()
    mkdirSync(join(dir, 'logs', 'calls-5.jsonl'))
    mkdirSync(join(dir, 'arrivals.jsonl.1'))
    put(dir, 'calls-1.jsonl', [call(1, D)])
    put(dir, 'arrivals.jsonl', [start(1, D), done(1, D + S)])
    // fstat and stat as the reader's own, the kind they give kept, but a
    // folder's size read as 0.
    const fs = require('fs')
    const zero = (s: Stats) => ({ ...fileId(s), ...(s.isDirectory() ? { size: 0 } : {}) })
    const io: Partial<RecordsIo> = { fstat: fd => zero(fs.fstatSync(fd)), stat: path => zero(fs.statSync(path)) }
    expect(readAll(dir, { io }).files.map(f => [f.name, f.lines, f.unreadable])).toEqual([['calls-1.jsonl', 1, undefined], ['calls-5.jsonl', 0, true]])
    expect(readArrivals(dir, { io }).files.map(f => [f.name, f.lines, f.unreadable])).toEqual([['arrivals.jsonl.1', 0, true], ['arrivals.jsonl', 2, undefined]])
    const out = timeline(dir, { from: D, to: D + M, now: D + M, io })
    expect(out).toContain('\n  calls-5.jsonl: unreadable, skipped\n')
    expect(out).toContain('\n  arrivals.jsonl.1: unreadable, skipped\n')
  })

  test("E1: a file that cannot be opened, or whose id cannot be read, is listed at its name's place, a live file before its .1, as calls.ts listed it", () => {
    const dir = folder()
    put(dir, 'calls-6.jsonl', [call(6, D)])
    put(dir, 'calls-6.jsonl.1', [call(6, D - S)])
    put(dir, 'calls-7.jsonl', [call(7, D)])
    put(dir, 'calls-7.jsonl.1', [call(7, D - S)])
    const fs = require('fs')
    let held = -1
    // calls-6.jsonl.1 as a file whose mode bars its open, calls-7.jsonl.1 as
    // one whose id cannot be read.
    const io: Partial<RecordsIo> = {
      open: path => {
        if (path.endsWith('calls-6.jsonl.1')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        const fd = fs.openSync(path, 'r')
        if (path.endsWith('calls-7.jsonl.1')) held = fd
        return fd
      },
      fstat: fd => {
        if (fd === held) { held = -1; throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }) }
        return fileId(fs.fstatSync(fd))
      },
    }
    expect(readAll(dir, { io }).files.map(f => [f.name, f.lines, f.unreadable])).toEqual([
      ['calls-6.jsonl', 1, undefined], ['calls-6.jsonl.1', 0, true], ['calls-7.jsonl', 1, undefined], ['calls-7.jsonl.1', 0, true],
    ])
  })

  test('E2: the streaming read: a line and a four-byte character cut by a chunk read whole, a torn last line counted and the next file read, blank lines left out', () => {
    const dir = folder()
    const wide = log(1, D, 'a wide 😀 character')
    writeFileSync(join(dir, 'logs', 'server-1.jsonl'), `${wide}\n\n${log(1, D + S, 'next')}\n{"at":"2026-11`)
    put(dir, 'server-2.jsonl', [log(2, D + 2 * S, 'other')])
    const texts: string[] = []
    const r = readLogs(dir, { chunk: 3, onLog: l => texts.push(l.log) })
    expect(texts).toEqual(['telegram channel: a wide 😀 character', 'telegram channel: next', 'telegram channel: other'])
    expect(r.files.map(f => [f.name, f.lines, f.skipped])).toEqual([['server-1.jsonl', 2, 1], ['server-2.jsonl', 1, 0]])
    expect(r.skipped).toBe(1)
  })

  test('E3: an arrival in epoch ms sorts between two call lines in ISO text', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [call(1, D + M, { ms: 0 }), call(1, D + 3 * M, { ms: 0 })])
    put(dir, 'arrivals.jsonl', [start(1, D + 2 * M)])
    const rows = timeline(dir, { from: D, to: D + 10 * M, now: D + 10 * M }).split('timeline:\n')[1]!.trimEnd().split('\n')
    expect(rows.map(r => r.slice(0, 24))).toEqual([at(D + M), at(D + 2 * M), at(D + 3 * M)])
    expect(rows[1]).toContain(' in   update 1 ')
  })
})

describe('the record of arrivals', () => {
  test('E4: an entry unfinished across a compaction is read once, joined across the two files, and the record is whole from the copy\'s first line a compaction never carries', () => {
    const dir = folder()
    let t = D
    const ar = createArrivals(join(dir, 'arrivals.jsonl'), { now: () => t, bound: 600, log: () => {} })
    const update = (id: number) => ({ update_id: id, message: { message_id: id, chat: { id: 1 }, date: 1 } })
    ar.start(update(1), D, D)
    // Update 3's start line passes the bound: one compaction, carrying 1 and 3.
    for (let id = 2; id < 4; id++) {
      t += S
      ar.start(update(id), t, t)
      t += S
      ar.write({ line: 'done', update_id: id, chat_id: '1', kind: 'text', arrived: t, queued: 0, handed: t, outcome: 'delivered' })
    }
    const copy = readFileSync(join(dir, 'arrivals.jsonl.1'), 'utf8')
    expect(copy).toContain('"update_id":1,')
    t += S
    ar.write({ line: 'done', update_id: 1, chat_id: '1', kind: 'text', arrived: D, queued: 0, handed: t, outcome: 'delivered' })
    const a = readArrivals(dir)
    const one = a.entries.filter(e => e.update_id === 1)
    expect(one).toHaveLength(1)
    expect(one[0]!.lines.map(l => l.line)).toEqual(['start', 'done'])
    expect(a.lines.filter(l => l.line === 'start' && l.update_id === 1)).toHaveLength(1)
    // The copy opens with update 1's start line, at D; its first done line is
    // update 2's, at D + 2 s.
    expect(a.wholeFrom).toBe(D + 2 * S)

    // A done line with retrying_until is one a compaction carries.
    put(dir, 'arrivals.jsonl.1', [start(7, D), done(7, D + S, { retrying_until: D + M }), done(8, D + 2 * S), start(9, D + 3 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 2 * S)
    // A copy holding no such line: its last line.
    put(dir, 'arrivals.jsonl.1', [start(7, D), start(8, D + S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + S)
    // No copy: the live file's first line.
    rmSync(join(dir, 'arrivals.jsonl.1'))
    put(dir, 'arrivals.jsonl', [start(10, D + 5 * S), done(10, D + 6 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 5 * S)
  })

  test('19. where the hooks module reports, the copy is whole from its first taken line outside an owed entry; a keyed done line may be carried, and so may a keyless one or a replayed one of an update with a keyed one; with no key and no taken line, today\'s rule', () => {
    const dir = folder()
    const K = (id: number) => ['1', String(id), at(D), null, null, null, null]
    const taken = (id: number, t: number) => JSON.stringify({ line: 'taken', update_id: id, at: t, key: K(id) })
    // Every done line keyed; an owed entry's taken line first, a fresh one after.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M, key: K(1) }), taken(1, D + 2 * S), start(2, D + 3 * S), done(2, D + 4 * S, { key: K(2) }), taken(2, D + 5 * S), start(3, D + 6 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 5 * S)
    // A keyed first done line and no taken line: the next line never carried.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { key: K(1) }), done(2, D + 2 * S), start(3, D + 3 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 2 * S)
    // No key and no taken line: as today.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S), start(2, D + 2 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + S)
    // An entry compaction kept whole: a keyless done line written before the
    // reports worked and a same-notification copy's keyed one; then a fresh
    // taken line of another update.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S), done(1, D + 2 * S, { key: K(1) }), start(2, D + 3 * S), done(2, D + 4 * S, { key: K(2) }), taken(2, D + 5 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 5 * S)
    // An entry whose file work ran past its hand-on, kept whole while it
    // awaits its late event: its late line with key, its first event's taken
    // line and that event's copy handed after its report, with neither
    // retrying_until nor key; then a fresh taken line of another update.
    const LK = (id: number) => ['1', String(id), at(D), null, 'true', null, null]
    const late = (id: number, t: number, extra: object = {}) => JSON.stringify({ line: 'late', update_id: id, at: t, outcome: 'transcribed', ...extra })
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M, key: K(1) }), late(1, D + 2 * S, { key: LK(1) }), taken(1, D + 3 * S), done(1, D + 4 * S), start(2, D + 5 * S), done(2, D + 6 * S, { key: K(2) }), taken(2, D + 7 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 7 * S)
    // One kept whole while it awaits its first event, with a not admitted
    // late line, which carries no key.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M, key: K(1) }), late(1, D + 2 * S, { outcome: 'not admitted' }), start(2, D + 3 * S), done(2, D + 4 * S, { key: K(2) }), taken(2, D + 5 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 5 * S)
    // One whose first event went before the reports worked, so its done line
    // carries no key, and whose late line carries one: a copy of its first
    // event reported before it was handed, with neither retrying_until nor
    // key, may be carried beside it.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M }), late(1, D + 2 * S, { key: LK(1) }), done(1, D + 3 * S), start(2, D + 4 * S), done(2, D + 5 * S, { key: K(2) }), taken(2, D + 6 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 6 * S)
    // A closed one with no key: its late line, as today.
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M }), late(1, D + 2 * S), start(2, D + 3 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 2 * S)
    // One kept whole while its late event awaits, whose first event's copy
    // the access check refused, so a replayed line follows its keyed done
    // line: that replayed line may be carried; then a fresh taken line of
    // another update.
    const replayed = (id: number, t: number) => JSON.stringify({ line: 'replayed', update_id: id, at: t })
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S, { retrying_until: D + M, key: K(1) }), late(1, D + 2 * S, { key: LK(1) }), replayed(1, D + 3 * S), start(2, D + 4 * S), done(2, D + 5 * S, { key: K(2) }), taken(2, D + 6 * S)])
    expect(readArrivals(dir).wholeFrom).toBe(D + 6 * S)
  })

  test('E5: both entries of an update id Telegram gave twice, while the server replays the second alone', () => {
    const dir = folder()
    const lines = [start(1, D), done(1, D + S), start(1, D + 2 * S)]
    put(dir, 'arrivals.jsonl', lines)
    const entries = arrivalEntries(parseArrivals(lines.join('\n'), 'arrivals.jsonl', () => {}))
    expect(entries.map(e => e.lines.map(l => l.line))).toEqual([['start', 'done'], ['start']])
    const { replay } = createArrivals(join(dir, 'arrivals.jsonl'), { now: () => D + 3 * S, log: () => {} }).open()
    expect(replay.map(e => [e.update_id, e.sent])).toEqual([[1, D + 2 * S]])
  })
})

describe('each pair as it stood at one moment', () => {
  test('E6: a compaction between the reads of arrivals.jsonl and its copy repeats and loses no line', () => {
    const dir = folder()
    let t = D
    const ar = createArrivals(join(dir, 'arrivals.jsonl'), { now: () => t, bound: 2000, log: () => {} })
    const update = (id: number) => ({ update_id: id, message: { message_id: id, chat: { id: 1 }, date: 1 } })
    let id = 0
    const step = () => {
      id++
      t += S
      ar.start(update(id), t, t)
      ar.write({ line: 'done', update_id: id, chat_id: '1', kind: 'text', arrived: t, queued: 0, handed: t, outcome: 'delivered' })
    }
    const copy = () => { try { return readFileSync(join(dir, 'arrivals.jsonl.1'), 'utf8') } catch { return '' } }
    ar.start(update(100), t, t)
    // A first compaction, then entries finished after it, in the live file
    // alone when the read starts.
    while (copy() === '') step()
    const after = id + 1
    for (let i = 0; i < 2; i++) step()
    const last = id
    let compacted = false
    let opens = 0
    const fs = require('fs')
    const io: Partial<RecordsIo> = {
      // Once the first of the two files is read and checked, as the second
      // opens, a compaction.
      open: path => {
        if (++opens === 2) {
          compacted = true
          const was = copy()
          while (copy() === was) step()
        }
        return fs.openSync(path, 'r')
      },
    }
    const a = readArrivals(dir, { io })
    expect(compacted).toBe(true)
    const ids = a.entries.map(e => e.update_id)
    expect(new Set(ids).size).toBe(ids.length)
    for (let n = after; n <= last; n++) expect(ids).toContain(n)
    expect(a.entries.find(e => e.update_id === 100)!.lines.filter(l => l.line === 'start')).toHaveLength(1)
  })

  test('E6: a copy rewritten during its own read is read again', () => {
    const dir = folder()
    put(dir, 'arrivals.jsonl.1', [start(1, D), done(1, D + S)])
    put(dir, 'arrivals.jsonl', [start(2, D + 2 * S)])
    const fresh = join(dir, 'fresh')
    writeFileSync(fresh, [start(1, D), done(1, D + S), start(2, D + 2 * S), done(2, D + 3 * S), start(3, D + 4 * S)].map(l => `${l}\n`).join(''))
    let reads = 0
    let fd1 = -1
    const fs = require('fs')
    const io: Partial<RecordsIo> = {
      open: path => { const fd = fs.openSync(path, 'r'); if (path.endsWith('.1') && fd1 === -1) fd1 = fd; return fd },
      read: (fd, buf, position) => {
        const n = fs.readSync(fd, buf, 0, buf.length, position)
        if (fd === fd1 && reads++ === 0) copyFileSync(fresh, join(dir, 'arrivals.jsonl.1'))
        return n
      },
    }
    const a = readArrivals(dir, { io })
    expect(a.lines.map(l => `${l.line} ${l.update_id}`)).toEqual(['start 1', 'done 1', 'start 2', 'done 2', 'start 3'])
  })

  // A server's call file rotated by log.ts's own appender, its bound passed
  // by the next line.
  const rotate = (dir: string, pid: number, t: string) => appender(join(dir, 'logs'), `calls-${pid}.jsonl`, 1, 'v')({ call: 'getMe', ok: true, at: t })

  test('E6: a rotation between the opens of a call file and its .1 reads that file once, as the .1 it now is, and leaves out the .1 it replaced', () => {
    const dir = folder()
    put(dir, 'calls-7.jsonl.1', [call(7, D)])
    put(dir, 'calls-7.jsonl', [call(7, D + S), call(7, D + 2 * S)])
    const fs = require('fs')
    let done_ = false
    const io: Partial<RecordsIo> = {
      open: path => {
        if (path.endsWith('calls-7.jsonl.1') && !done_) { done_ = true; rotate(dir, 7, at(D + 3 * S)) }
        return fs.openSync(path, 'r')
      },
    }
    const r = readAll(dir, { io })
    expect(r.lines).toEqual(['calls-7.jsonl.1 2026-11-02T09:00:01.000Z', 'calls-7.jsonl.1 2026-11-02T09:00:02.000Z', expect.stringMatching(/^calls-7\.jsonl\.1 /)])
    expect(r.files.map(f => [f.name, f.lines, f.first])).toEqual([['calls-7.jsonl.1', 3, at(D + S)]])
  })

  test('E6: a rotation after both opens reads each file whole, once', () => {
    const dir = folder()
    put(dir, 'calls-7.jsonl.1', [call(7, D)])
    put(dir, 'calls-7.jsonl', [call(7, D + S), call(7, D + 2 * S)])
    const fs = require('fs')
    let done_ = false
    const io: Partial<RecordsIo> = {
      read: (fd, buf, position) => {
        if (!done_) { done_ = true; rotate(dir, 7, at(D + 3 * S)) }
        return fs.readSync(fd, buf, 0, buf.length, position)
      },
    }
    const r = readAll(dir, { io })
    expect(r.lines).toEqual(['calls-7.jsonl 2026-11-02T09:00:01.000Z', 'calls-7.jsonl 2026-11-02T09:00:02.000Z', 'calls-7.jsonl.1 2026-11-02T09:00:00.000Z'])
  })

  test("E6: a server's first rotation between the listing and the opens loses nothing, and no file reads as unreadable", () => {
    const dir = folder()
    put(dir, 'calls-7.jsonl', [call(7, D), call(7, D + S)])
    const fs = require('fs')
    const io: Partial<RecordsIo> = {
      readdir: path => {
        const names = fs.readdirSync(path)
        rotate(dir, 7, at(D + 2 * S))
        return names
      },
    }
    const r = readAll(dir, { io })
    expect(r.files.map(f => [f.name, f.lines, f.unreadable])).toEqual([['calls-7.jsonl.1', 3, undefined]])
    expect(r.lines.slice(0, 2)).toEqual(['calls-7.jsonl.1 2026-11-02T09:00:00.000Z', 'calls-7.jsonl.1 2026-11-02T09:00:01.000Z'])
  })
})
