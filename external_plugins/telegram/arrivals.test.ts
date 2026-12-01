import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { arrivalEntries, ARRIVALS_BOUND, awaitingOf, createArrivals, KEPT_MS, parseArrivals, PERMISSION_NOT_REPLAYED, TOO_OLD, type ArrivalsIo, type DoneSeed } from './arrivals.ts'

const T = 1_800_000_000_000
// Each test's folders go when it ends.
const made: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'tg-arrivals-')); made.push(dir); return dir }
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const file = () => join(scratch(), 'arrivals.jsonl')
const lines = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const update = (id: number, pad = 0) => ({ update_id: id, message: { message_id: id, date: T / 1000, text: `m${id}`, pad: 'x'.repeat(pad) } })
const seed = (id: number): DoneSeed => ({ line: 'done', update_id: id, chat_id: '1', message_id: String(id), kind: 'text', arrived: T, queued: 0, handed: T, outcome: 'delivered' })
// The update id and kind of each line, in order.
const kinds = (path: string) => lines(path).map(l => `${l.line}:${l.update_id}`)
const start = (rec: ReturnType<typeof createArrivals>, id: number, pad = 0) => rec.start(update(id, pad), T, T)
// Lines as the record writes them, for a file a test builds whole.
const startRec = (id: number, sent = T) => ({ line: 'start', update_id: id, sent, arrived: T, at: T, update: update(id) })
const resultRec = (id: number, rest: object) => ({ line: 'result', update_id: id, at: T, ...rest })
const doneRec = (id: number) => ({ line: 'done', update_id: id, at: T, outcome: 'delivered' })
const replayedRec = (id: number) => ({ line: 'replayed', update_id: id, at: T })
const words = (id: number) => ({ outcome: 'transcribed', text: `the words of ${id}`, path: `/inbox/${id}.ogg`, transcribed_by: 'model-a' })
const unheard = (id: number) => ({ outcome: 'untranscribed', reason: 'transcription HTTP 502: Bad Gateway', path: `/inbox/${id}.ogg` })
const build = (path: string, recs: (object | string)[]) =>
  writeFileSync(path, recs.map(r => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join(''))
// What the record hands in for each unfinished entry: its id, and the result
// line beside it, if any.
const handed = (path: string) => createArrivals(path, { now: () => T, log: () => {} }).open().replay
  .map(e => ({ id: e.update_id, result: e.result }))
// Finished entries from id 1 on, until the file is within 40 KB of the bound;
// returns the next free id.
function fillUnder(rec: ReturnType<typeof createArrivals>, path: string): number {
  let id = 1
  do { start(rec, id, 30_000); rec.write(seed(id)); id++ } while (readFileSync(path, 'utf8').length < ARRIVALS_BOUND - 40_000)
  return id
}

describe('the record of arrivals', () => {
  test('R2 a compaction replaces the file through a temp file: a write that fails half way leaves every unfinished start line', () => {
    // Finished entries just under the bound and 500 unfinished; 501's start
    // line crosses the bound.
    const fill = (rec: ReturnType<typeof createArrivals>, path: string) => { const n = fillUnder(rec, path); start(rec, 500); return n }
    const real = file()
    const realRec = createArrivals(real, { now: () => T, log: () => {} })
    const n = fill(realRec, real)
    const before = readFileSync(real, 'utf8')
    start(realRec, 501, 60_000)
    expect(readFileSync(`${real}.1`, 'utf8').startsWith(before)).toBe(true)
    expect(kinds(`${real}.1`).length).toBe(2 * (n - 1) + 2)
    expect(kinds(real)).toEqual(['start:500', 'start:501'])

    // The same, with a write that puts down half of what it is given and throws.
    const failing = file()
    const reports: string[] = []
    const half: Partial<ArrivalsIo> = {
      write: (path, data) => { writeFileSync(path, data.slice(0, data.length / 2)); throw new Error('ENOSPC: no space left on device') },
    }
    const failingRec = createArrivals(failing, { now: () => T, log: l => reports.push(l), io: half })
    fill(failingRec, failing)
    start(failingRec, 501, 60_000)
    const unfinished = lines(failing).filter(l => l.line === 'start' && l.update_id >= 500).map(l => l.update_id)
    expect(unfinished).toEqual([500, 501])
    expect(reports.some(r => r.includes('not compacted') && r.includes('ENOSPC'))).toBe(true)
    expect(createArrivals(failing, { now: () => T, log: () => {} }).open().replay.map(e => e.update_id)).toEqual([500, 501])
  })

  test('R3 a replayed handler that writes nothing gets a replayed line after it; one that writes its own line gets none', async () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    start(rec, 1)
    start(rec, 2)
    const order: string[] = []
    const { replay } = createArrivals(path, { now: () => T, log: () => {} }).open()
    await rec.replay(replay, async u => {
      const id = (u as { update_id: number }).update_id
      order.push(`handled:${id}:${kinds(path).filter(k => k === `replayed:${id}`).length}`)
      if (id === 2) start(rec, 2)
    })
    expect(order).toEqual(['handled:1:0', 'handled:2:0'])
    expect(kinds(path)).toEqual(['start:1', 'start:2', 'replayed:1', 'start:2'])
  })

  test('R3 a replayed handler whose start line sets off a compaction gets no replayed line', async () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    // Finished entries just under the bound, and one unfinished entry.
    fillUnder(rec, path)
    start(rec, 999)
    const { replay } = rec.open()
    expect(replay.map(e => e.update_id)).toEqual([999])
    // The handler's own start line is the append that crosses the bound.
    await rec.replay(replay, async () => { start(rec, 999, 60_000) })
    expect(existsSync(`${path}.1`)).toBe(true)
    const own = lines(path).filter(l => l.update_id === 999).map(l => l.line)
    expect(own).not.toContain('replayed')
    expect(own.at(-1)).toBe('start')
  })

  test('R4 a record whose writes and reads fail reports each failure once and never throws', async () => {
    const reports: string[] = []
    const enospc = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) }
    const rec = createArrivals(file(), { now: () => T, log: l => reports.push(l), io: { append: enospc, read: enospc } })
    expect(() => start(rec, 1)).not.toThrow()
    expect(() => rec.write(seed(1))).not.toThrow()
    let opened: ReturnType<typeof rec.open> | undefined
    expect(() => { opened = rec.open() }).not.toThrow()
    expect(opened!.replay).toEqual([])
    await rec.replay([{ line: 'start', update_id: 3, sent: T, arrived: T, at: T, update: update(3) }], async () => {})
    expect(reports.filter(r => r.includes('not written'))).toHaveLength(3)
    expect(reports.filter(r => r.includes('not read'))).toHaveLength(2)
  })

  test('R4 after a compaction fails, the next append does not try it again', () => {
    const path = file()
    let writes = 0
    const reports: string[] = []
    const rec = createArrivals(path, { now: () => T, log: l => reports.push(l), io: { write: () => { writes++; throw new Error('ENOSPC: no space left on device') } } })
    for (let id = 1; writes === 0 && id < 200; id++) start(rec, id, 30_000)
    expect(writes).toBe(1)
    start(rec, 500)
    expect(writes).toBe(1)
    expect(reports.filter(r => r.includes('not compacted'))).toHaveLength(1)
  })

  test('R4 after a compaction that leaves unfinished start lines over the bound, the next append does not compact again', () => {
    const path = file()
    let copies = 0
    const rec = createArrivals(path, { now: () => T, log: () => {}, io: { copy: (from, to) => { copies++; copyFileSync(from, to) } } })
    // Unfinished entries alone take the file past the bound.
    let id = 1
    for (; copies === 0 && id < 200; id++) start(rec, id, 30_000)
    expect(copies).toBe(1)
    expect(readFileSync(path, 'utf8').length).toBeGreaterThan(ARRIVALS_BOUND)
    const skipped = readFileSync(`${path}.1`, 'utf8')
    start(rec, id, 30_000)
    start(rec, id + 1, 30_000)
    expect(copies).toBe(1)
    expect(readFileSync(`${path}.1`, 'utf8')).toBe(skipped)
  })

  test('R5 appends past the bound compact the file while running, and the next open skips the finished entries moved aside', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    start(rec, 1)
    start(rec, 2)
    let id = 3
    let before = ''
    for (; !existsSync(`${path}.1`) && id < 200; id++) {
      before = readFileSync(path, 'utf8')
      start(rec, id, 30_000)
      rec.write(seed(id))
    }
    expect(existsSync(`${path}.1`)).toBe(true)
    const size = readFileSync(path, 'utf8').length
    expect(size).toBeLessThan(ARRIVALS_BOUND)
    expect(kinds(path).slice(0, 2)).toEqual(['start:1', 'start:2'])
    expect(readFileSync(`${path}.1`, 'utf8').startsWith(before)).toBe(true)
    const { replay, skip } = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect(replay.map(e => e.update_id)).toEqual([1, 2])
    expect(skip.has(3)).toBe(true)
    expect(skip.has(id - 2)).toBe(true)
  })

  test('R5 an entry in flight at a compaction and finished after it is not replayed, and is skipped', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    fillUnder(rec, path)
    // 900 is in its work when 901's start line crosses the bound.
    start(rec, 900)
    start(rec, 901, 60_000)
    expect(existsSync(`${path}.1`)).toBe(true)
    rec.write(seed(901))
    rec.write(seed(900))
    const { replay, skip } = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect(replay).toEqual([])
    expect(skip.has(900)).toBe(true)
    expect(skip.has(901)).toBe(true)
  })

  test('R6 an append after a line cut short, by the file or by a failed append, reads back whole', () => {
    const torn = file()
    writeFileSync(torn, `${JSON.stringify({ line: 'start', update_id: 1, sent: T, arrived: T, at: T, update: update(1) })}\n{"line":"done","upda`)
    const rec = createArrivals(torn, { now: () => T, log: () => {} })
    rec.open()
    start(rec, 2)
    expect(createArrivals(torn, { now: () => T, log: () => {} }).open().replay.map(e => e.update_id)).toEqual([1, 2])

    const cut = file()
    let first = true
    const halfAppend: Partial<ArrivalsIo> = {
      append: (path, data) => {
        if (!first) return appendFileSync(path, data)
        first = false
        appendFileSync(path, data.slice(0, data.length / 2))
        throw new Error('ENOSPC: no space left on device')
      },
    }
    const cutRec = createArrivals(cut, { now: () => T, log: () => {}, io: halfAppend })
    start(cutRec, 1)
    start(cutRec, 2)
    expect(createArrivals(cut, { now: () => T, log: () => {} }).open().replay.map(e => e.update_id)).toEqual([2])
  })

  test('R9 a result line holds what the work made, and an entry holding one with no done or replayed line is handed in with it', () => {
    const path = file()
    const reports: string[] = []
    const rec = createArrivals(path, { now: () => T, log: l => reports.push(l) })
    start(rec, 1)
    rec.result({ update_id: 1, ...words(1) })
    start(rec, 2)
    rec.result({ update_id: 2, ...unheard(2) })
    start(rec, 3)
    rec.result({ update_id: 3, outcome: 'photo missing', reason: 'download HTTP 404' })
    expect(lines(path).filter(l => l.line === 'result')).toEqual([
      { line: 'result', update_id: 1, at: T, ...words(1) },
      { line: 'result', update_id: 2, at: T, ...unheard(2) },
      { line: 'result', update_id: 3, at: T, outcome: 'photo missing', reason: 'download HTTP 404' },
    ])
    const { replay } = rec.open()
    expect(reports).toEqual([])
    expect(replay.map(e => e.update_id)).toEqual([1, 2, 3])
    expect(replay[0]!.result).toEqual({ line: 'result', update_id: 1, at: T, ...words(1) })
    expect(replay[0]!.update).toEqual(update(1))

    // Each ordered case: start then result is unfinished, a done or replayed
    // line finishes it, a replay cut again keeps the held result, and a held
    // failure tried afresh leaves the newest result line the one that counts.
    const cases = file()
    build(cases, [
      startRec(10), resultRec(10, words(10)),
      startRec(11), resultRec(11, { outcome: 'photo saved', path: '/inbox/11.jpg' }), doneRec(11),
      startRec(12), resultRec(12, words(12)), replayedRec(12),
      startRec(13), resultRec(13, words(13)), startRec(13),
      startRec(14), resultRec(14, unheard(14)), startRec(14), resultRec(14, words(14)),
      startRec(15), resultRec(15, unheard(15)), startRec(15), resultRec(15, words(15)), doneRec(15),
    ])
    expect(handed(cases)).toEqual([
      { id: 10, result: resultRec(10, words(10)) },
      { id: 13, result: resultRec(13, words(13)) },
      { id: 14, result: resultRec(14, words(14)) },
    ])

    // A start line cut short by a failed append, as R6 cuts it, then the
    // result line of the same update and no done line: nothing to hand in.
    const cut = file()
    let first = true
    const cutRec = createArrivals(cut, { now: () => T, log: () => {}, io: {
      append: (p, data) => {
        if (!first) return appendFileSync(p, data)
        first = false
        appendFileSync(p, data.slice(0, data.length / 2))
        throw new Error('ENOSPC: no space left on device')
      },
    } })
    start(cutRec, 20)
    cutRec.result({ update_id: 20, ...words(20) })
    const raw = readFileSync(cut, 'utf8').split('\n').filter(Boolean)
    expect(raw).toHaveLength(2)
    expect(() => JSON.parse(raw[0]!)).toThrow()
    expect(JSON.parse(raw[1]!)).toMatchObject({ line: 'result', update_id: 20 })
    expect(handed(cut)).toEqual([])
  })

  test('R10 a compaction keeps each unfinished entry\'s newest start and result lines in the file\'s order, and moves finished entries, an old one whose id a new update took included, and lone result lines to the copy whole', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    // Finished entries, each with a result line, just under the bound.
    let id = 1
    do {
      start(rec, id, 30_000)
      rec.result({ update_id: id, outcome: 'photo saved', path: `/inbox/${id}.jpg` })
      rec.write(seed(id))
      id++
    } while (readFileSync(path, 'utf8').length < ARRIVALS_BOUND - 40_000)
    const finished = id - 1
    // 900: made, not handed. 901: a held failure, its replay cut again. 902:
    // a result line whose start line was lost. 904: a new update with the id
    // of an old finished entry, which held a result line.
    start(rec, 900)
    rec.result({ update_id: 900, ...words(900) })
    start(rec, 901)
    rec.result({ update_id: 901, ...unheard(901) })
    start(rec, 901)
    rec.result({ update_id: 902, ...words(902) })
    rec.start(update(904), T - 8 * KEPT_MS, T - 8 * KEPT_MS)
    rec.result({ update_id: 904, ...words(904) })
    rec.write(seed(904))
    start(rec, 904)
    expect(existsSync(`${path}.1`)).toBe(false)
    const before = readFileSync(path, 'utf8')
    // 903's start line is the append that crosses the bound.
    start(rec, 903, 60_000)
    expect(existsSync(`${path}.1`)).toBe(true)
    expect(readFileSync(`${path}.1`, 'utf8').startsWith(before)).toBe(true)
    expect(kinds(`${path}.1`).filter(k => k.endsWith(':1'))).toEqual(['start:1', 'result:1', 'done:1'])
    expect(kinds(`${path}.1`)).toContain('result:902')
    expect(kinds(`${path}.1`).filter(k => k.endsWith(':904'))).toEqual(['start:904', 'result:904', 'done:904', 'start:904'])
    expect(kinds(path)).toEqual(['start:900', 'result:900', 'result:901', 'start:901', 'start:904', 'start:903'])
    expect(lines(path).find(l => l.update_id === 904)?.sent).toBe(T)
    expect(readFileSync(path, 'utf8').length).toBeLessThan(ARRIVALS_BOUND)
    const { replay, skip } = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect(replay.map(e => [e.update_id, e.result?.outcome])).toEqual([[900, 'transcribed'], [901, 'untranscribed'], [903, undefined], [904, undefined]])
    for (let n = 1; n <= finished; n++) expect(skip.has(n)).toBe(true)
  })

  test('R11 every sequence today\'s code writes gives today\'s replay and skip answers, a new update with an old finished id is handed in with none of the old entry\'s lines, and an unfinished entry with a result line 24 h old is closed, not replayed', async () => {
    // Today's rule: an entry whose newest line is a start line is unfinished.
    const today = (recs: (object | string)[]) => {
      const newest = new Map<number, string>()
      for (const r of recs) {
        if (typeof r === 'string') continue
        const l = r as { line: string; update_id: number }
        newest.set(l.update_id, l.line)
      }
      return [...newest].filter(([, line]) => line === 'start').map(([n]) => n).sort((a, b) => a - b)
    }
    const torn = '{"line":"done","upda'
    const tornStart = JSON.stringify(startRec(1)).slice(0, 40)
    const sequences: Record<string, (object | string)[]> = {
      R2: [startRec(1), doneRec(1), startRec(2), doneRec(2), startRec(500), startRec(501)],
      R3: [startRec(1), startRec(2), replayedRec(1), startRec(2)],
      R3compacted: [startRec(999), startRec(999)],
      R4: [startRec(1), { line: 'done', update_id: 1, at: T, outcome: 'not delivered', reason: 'replay failed: boom' }],
      R5: [startRec(1), startRec(2), startRec(3), doneRec(3), startRec(4), doneRec(4)],
      R5inFlight: [startRec(900), startRec(901), doneRec(901), doneRec(900)],
      R6torn: [startRec(1), torn],
      R6cut: [tornStart, startRec(2)],
      day: [startRec(1, T - KEPT_MS - 1), startRec(2, T - KEPT_MS + 60_000)],
      dayClosed: [startRec(1, T - KEPT_MS - 1), { line: 'done', update_id: 1, at: T, outcome: 'not replayed', reason: TOO_OLD }],
      // A new update with the id of an old finished entry, as Telegram can give.
      reusedId: [startRec(1, T - KEPT_MS - 1), doneRec(1), startRec(1)],
      reusedIdClosed: [startRec(1, T - KEPT_MS - 1), { line: 'done', update_id: 1, at: T, outcome: 'not replayed', reason: TOO_OLD }, startRec(1)],
      reusedIdReplayed: [startRec(1, T - KEPT_MS - 1), replayedRec(1), startRec(1)],
      reusedIdDone: [startRec(1, T - KEPT_MS - 1), doneRec(1), startRec(1), doneRec(1)],
    }
    for (const [name, recs] of Object.entries(sequences)) {
      const path = file()
      build(path, recs)
      const { replay, skip } = createArrivals(path, { now: () => T, log: () => {} }).open()
      const young = [...new Set(recs.flatMap(r => typeof r !== 'string' && (r as { line: string }).line === 'start' && T - (r as { sent: number }).sent < KEPT_MS ? [(r as { update_id: number }).update_id] : []))]
      expect({ name, replay: replay.map(e => e.update_id) }).toEqual({ name, replay: today(recs) })
      expect({ name, skip: [...skip].sort((a, b) => a - b) }).toEqual({ name, skip: young.sort((a, b) => a - b) })
    }

    // The old entry's result line is never handed in as the new update's, and
    // the new update's own is.
    const reused = file()
    build(reused, [startRec(1, T - KEPT_MS - 1), resultRec(1, words(1)), doneRec(1), startRec(1)])
    expect(handed(reused)).toEqual([{ id: 1, result: undefined }])
    const saved = { outcome: 'photo saved', path: '/inbox/1.jpg' }
    build(reused, [startRec(1, T - KEPT_MS - 1), resultRec(1, words(1)), doneRec(1), startRec(1), resultRec(1, saved)])
    expect(handed(reused)).toEqual([{ id: 1, result: resultRec(1, saved) }])

    const path = file()
    build(path, [startRec(1, T - KEPT_MS - 1), resultRec(1, words(1))])
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    const { replay } = rec.open()
    expect(replay.map(e => e.update_id)).toEqual([1])
    const handled: number[] = []
    await rec.replay(replay, async u => { handled.push((u as { update_id: number }).update_id) })
    expect(handled).toEqual([])
    expect(lines(path).at(-1)).toMatchObject({ line: 'done', update_id: 1, outcome: 'not replayed', reason: TOO_OLD })
    expect(handed(path)).toEqual([])
  })

  test('R13 a done line with retrying_until and no late line reads as owed, a late line closes it, compaction keeps an owed entry\'s start, done and own result lines, and a closed one goes to the copy', () => {
    const path = file()
    const until = T + 60 * 60 * 1000
    const owedDone = (id: number) => ({ line: 'done', update_id: id, at: T, chat_id: '1', message_id: String(id), kind: 'voice', outcome: 'untranscribed', retrying_until: until })
    const lateRec = (id: number, outcome = 'transcribed') => ({ line: 'late', update_id: id, at: T, chat_id: '1', message_id: String(id), kind: 'voice', outcome })
    // 1: owed, a result line before its start line (an older entry's) and
    // one after its done line. 2: owed, no result line. 3: closed by its late
    // line. 4: start, result, late with no done line: closed. 5: a done line
    // with no retrying_until: finished, not owed. 6: owed, a new update with
    // the id of an entry closed before it.
    build(path, [
      resultRec(1, words(1)), startRec(1), owedDone(1), resultRec(1, words(11)),
      startRec(2), owedDone(2),
      startRec(3), resultRec(3, words(3)), owedDone(3), lateRec(3),
      startRec(4), resultRec(4, words(4)), lateRec(4),
      startRec(5), doneRec(5),
      startRec(6), owedDone(6), lateRec(6), startRec(6), owedDone(6),
      // 8: owed, its only result line an older entry's, before its start line.
      resultRec(8, words(8)), startRec(8), owedDone(8),
    ])
    const { replay, owed } = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect(replay).toEqual([])
    expect(owed.map(e => [e.start.update_id, e.done.retrying_until, e.result?.text])).toEqual([[1, until, 'the words of 11'], [2, until, undefined], [6, until, undefined], [8, until, undefined]])
    // A late line parses, and the shared reading names owed and closed.
    const read = parseArrivals(readFileSync(path, 'utf8'), 'arrivals.jsonl', () => { throw new Error('a line did not parse') })
    const entries = arrivalEntries(read)
    expect(entries.map(e => [e.update_id, e.owed, e.late !== undefined])).toEqual([
      [1, true, false], [2, true, false], [3, false, true], [4, false, true], [5, false, false], [6, false, true], [6, true, false], [8, true, false],
    ])
    // Compaction: crossing the bound keeps the owed entries' lines whole and
    // moves the closed ones to the copy.
    const rec = createArrivals(path, { now: () => T, log: () => {}, bound: readFileSync(path, 'utf8').length + 10 })
    start(rec, 7, 100)
    expect(kinds(path)).toEqual(['start:1', 'done:1', 'result:1', 'start:2', 'done:2', 'start:6', 'done:6', 'start:8', 'done:8', 'start:7'])
    expect(lines(path).find(l => l.line === 'result')?.text).toBe('the words of 11')
    expect(kinds(`${path}.1`)).toContain('late:3')
    const again = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect(again.owed.map(e => e.start.update_id)).toEqual([1, 2, 6, 8])
    expect(again.replay.map(e => e.update_id)).toEqual([7])
  })

  test('R14 write() writes the line its seed names: a late line with the message\'s fields and no done line, a done line with retrying_until and tries, and a late line that cannot be written leaves the entry owed with its result line', () => {
    const path = file()
    let t = T
    const rec = createArrivals(path, { now: () => t, log: () => {} })
    const until = T + 60 * 60 * 1000
    start(rec, 1)
    t = T + 300_000
    rec.write({ ...seed(1), kind: 'voice', getFile: 300_000, retrying_until: until, tries: { getFile: 3 }, outcome: 'untranscribed', reason: 'getFile: 504' })
    t = T + 330_000
    rec.result({ update_id: 1, ...words(1), tries: { getFile: 4, download: 1, transcribe: 1 } })
    t = T + 331_000
    rec.write({ ...seed(1), line: 'late', kind: 'voice', getFile: 330_000, download: 10, transcribe: 990, outcome: 'transcribed', tries: { getFile: 4, download: 1, transcribe: 1 } })
    const [, done, result, late] = lines(path)
    expect(done).toMatchObject({ line: 'done', retrying_until: until, tries: { getFile: 3 }, ms: { queued: 0, getFile: 300_000, batched: 300_000, total: 300_000 } })
    expect(result).toMatchObject({ line: 'result', tries: { getFile: 4, download: 1, transcribe: 1 } })
    expect(late).toEqual({
      line: 'late', update_id: 1, at: T + 331_000, chat_id: '1', message_id: '1', kind: 'voice',
      ms: { getFile: 330_000, download: 10, transcribe: 990, total: 331_000 }, outcome: 'transcribed', tries: { getFile: 4, download: 1, transcribe: 1 },
    })
    expect(kinds(path)).toEqual(['start:1', 'done:1', 'result:1', 'late:1'])
    // A done seed writes the done line as before, with no retrying_until.
    start(rec, 2)
    rec.write(seed(2))
    expect(lines(path).at(-1)).toEqual({ line: 'done', update_id: 2, at: T + 331_000, chat_id: '1', message_id: '2', kind: 'text', ms: { queued: 0, batched: 331_000, total: 331_000 }, outcome: 'delivered' })
    // A late line whose append throws: the entry stays owed, with its result.
    const failing = file()
    const reports: string[] = []
    const rec2 = createArrivals(failing, { now: () => T, log: l => reports.push(l), io: {
      append: (p, data) => {
        if (data.includes('"line":"late"')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        appendFileSync(p, data)
      },
    } })
    start(rec2, 3)
    rec2.write({ ...seed(3), retrying_until: until })
    rec2.result({ update_id: 3, ...words(3) })
    expect(() => rec2.write({ ...seed(3), line: 'late', outcome: 'transcribed' })).not.toThrow()
    expect(reports.filter(r => r.includes('not written'))).toHaveLength(1)
    const { owed } = createArrivals(failing, { now: () => T, log: () => {} }).open()
    expect(owed.map(e => [e.start.update_id, e.result?.text])).toEqual([[3, 'the words of 3']])
  })

  test('R12 a result line that cannot be written is reported once and never throws, and its entry is handed in with no result', () => {
    const path = file()
    const reports: string[] = []
    const rec = createArrivals(path, { now: () => T, log: l => reports.push(l), io: {
      append: (p, data) => {
        if (data.includes('"line":"result"')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        appendFileSync(p, data)
      },
    } })
    start(rec, 1)
    expect(() => rec.result({ update_id: 1, ...words(1) })).not.toThrow()
    expect(reports.filter(r => r.includes('not written'))).toHaveLength(1)
    expect(kinds(path)).toEqual(['start:1'])
    expect(handed(path)).toEqual([{ id: 1, result: undefined }])
  })

  test('open() names every message and edit that came in, by chat and message id, from both files, finished or not, and nothing a reaction, a press or a permission tap brought', () => {
    const path = file()
    const chat = { id: 1, type: 'private' }
    const from = { id: 1, is_bot: false, first_name: 'Owner' }
    const startOf = (id: number, update: object) => ({ line: 'start', update_id: id, sent: T, arrived: T, at: T, update: { update_id: id, ...update } })
    const msg = (message_id: number, c: object = chat) => ({ message_id, date: T / 1000, chat: c, from, text: `m${message_id}` })
    build(`${path}.1`, [
      startOf(1, { message: msg(10) }), doneRec(1),
      startOf(2, { edited_message: msg(11) }), doneRec(2),
    ])
    build(path, [
      startOf(3, { message: msg(12) }),
      startOf(4, { message: msg(13) }), { line: 'done', update_id: 4, at: T, outcome: 'not replayed', reason: TOO_OLD },
      startOf(5, { message: msg(14, { id: -100, type: 'supergroup', title: 'g' }) }),
      startOf(6, { message_reaction: { chat, message_id: 20, user: from, date: T / 1000, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } }),
      startOf(7, { callback_query: { id: 'cb7', chat_instance: 'c', data: 'tgb:1:0', from, message: msg(21) } }),
      startOf(8, { callback_query: { id: 'cb8', chat_instance: 'c', data: 'perm:allow:abcde', from, message: msg(22) } }),
      '{"line":"start","update_id":9,"sent":1800000000000,"update":{"update_id":9,"message":{"message_id":23,"chat":{"id":1',
    ])
    const { inbound } = createArrivals(path, { now: () => T, log: () => {} }).open()
    expect([...inbound].sort()).toEqual(['-100:14', '1:10', '1:11', '1:12', '1:13'])
  })

  test('an entry over 24 h old gets a done line and is not handed in, and only younger ids are skipped', async () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    rec.start(update(1), T - KEPT_MS - 1, T - 1000)
    rec.start(update(2), T - KEPT_MS + 60_000, T - 1000)
    const { replay, skip } = rec.open()
    const handed: number[] = []
    await rec.replay(replay, async u => { handed.push((u as { update_id: number }).update_id) })
    expect(handed).toEqual([2])
    expect(lines(path).find(l => l.line === 'done' && l.update_id === 1)?.outcome).toBe('not replayed')
    expect([...skip]).toEqual([2])
  })

  test('R7 a start line whose sent is an arrival time, as a press\'s, is replayed and skipped under 24 h from that time, and closed not replayed once 24 h have passed from it, never from a later replay\'s start line', async () => {
    const path = file()
    let t = T
    const rec = createArrivals(path, { now: () => t, log: () => {} })
    // A press carries no date of its own; the message inside it is the card's.
    const press = { update_id: 1, callback_query: { id: 'cb1', data: 'btn:1:0', message: { message_id: 9, date: 0 } } }
    const first = T - 23 * 60 * 60 * 1000
    rec.start(press, first, first)
    const opened = rec.open()
    expect(opened.replay.map(e => e.update_id)).toEqual([1])
    expect([...opened.skip]).toEqual([1])
    // The replayed handler writes a fresh start line keeping the stored sent.
    await rec.replay(opened.replay, async (u, entry) => { rec.start(u as { update_id: number }, entry.sent, t) })
    expect(lines(path).filter(l => l.line === 'start').map(l => [l.sent, l.arrived])).toEqual([[first, first], [first, T]])
    // An hour past 24 h from its first arrival, under 24 h from the replay.
    t = first + KEPT_MS + 60 * 60 * 1000
    const later = rec.open()
    expect([...later.skip]).toEqual([])
    const handed: number[] = []
    await rec.replay(later.replay, async u => { handed.push((u as { update_id: number }).update_id) })
    expect(handed).toEqual([])
    expect(lines(path).at(-1)).toEqual({ line: 'done', update_id: 1, at: t, outcome: 'not replayed', reason: TOO_OLD })
  })

  test('R8 close writes a done line with only its outcome and reason, which finishes its entry for open() and compact(), and a replayed handler that writes it gets no replayed line', async () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {}, bound: 10_000 })
    start(rec, 1)
    start(rec, 2)
    start(rec, 3)
    rec.close(1, 'not delivered', 'the take was not written')
    expect(lines(path).at(-1)).toEqual({ line: 'done', update_id: 1, at: T, outcome: 'not delivered', reason: 'the take was not written' })
    const { replay } = rec.open()
    expect(replay.map(e => e.update_id)).toEqual([2, 3])
    // The handler of 2 closes its own entry, as a replayed permission answer does.
    await rec.replay(replay, async u => {
      if ((u as { update_id: number }).update_id === 2) rec.close(2, 'not replayed', PERMISSION_NOT_REPLAYED)
    })
    expect(kinds(path)).toEqual(['start:1', 'start:2', 'start:3', 'done:1', 'done:2', 'replayed:3'])
    expect(rec.open().replay).toEqual([])
    // The append that crosses the bound compacts the file, keeping no entry
    // close finished.
    start(rec, 4)
    start(rec, 5, 20_000)
    expect(kinds(`${path}.1`).slice(0, 6)).toEqual(['start:1', 'start:2', 'start:3', 'done:1', 'done:2', 'replayed:3'])
    expect(kinds(path)).toEqual(['start:4', 'start:5'])
  })
})

// The key a line carries: [chat_id, message_id, ts, edited, late, reaction,
// button].
const K = (id: number, chat = '1') => [chat, String(id), new Date(T).toISOString(), null, null, null, null]
const keyedDone = (id: number, key = K(id), rest: object = {}) => ({ ...doneRec(id), chat_id: '1', message_id: String(id), key, ...rest })
const takenRec = (id: number, key = K(id)) => ({ line: 'taken', update_id: id, at: T, key })

describe('what the session kept', () => {
  test('17. a taken line parses, finishes its entry and opens none; open() keeps an entry whose done line carries key with no taken line under 24 hours, and not one taken, one without key, one 24 hours old, one closed not delivered or one whose keyed done line a replayed line follows; it reads no flag for a recent taken line; the replay set is unchanged; an entry with a later keyless done line after its taken line awaits nothing, and one whose keyed done line a later not delivered one follows still awaits', () => {
    const path = file()
    build(path, [
      startRec(1), keyedDone(1),
      startRec(2), keyedDone(2), takenRec(2),
      startRec(3), doneRec(3),
      startRec(4, T - KEPT_MS), keyedDone(4),
      startRec(5), { line: 'done', update_id: 5, at: T, outcome: 'not delivered', reason: 'x' },
      startRec(6),
      takenRec(7),
      startRec(8), keyedDone(8), takenRec(8), { ...doneRec(8), chat_id: '1', message_id: '8' },
      startRec(9), keyedDone(9), { line: 'done', update_id: 9, at: T, outcome: 'not delivered', reason: 'x' },
      startRec(10), keyedDone(10), { line: 'replayed', update_id: 10, at: T },
    ])
    const rec = createArrivals(path, { now: () => T, log: () => {} })
    const opened = rec.open()
    expect(opened.awaiting.map(a => a.lines.map(l => l.update_id))).toEqual([[1], [9]])
    expect(opened.awaiting[0]).toMatchObject({ key: K(1), lines: [{ update_id: 1, message_id: '1', start: { update_id: 1 } }] })
    expect(Object.keys(opened).sort()).toEqual(['awaiting', 'inbound', 'owed', 'replay', 'skip'])
    expect(opened.replay.map(e => e.update_id)).toEqual([6])
    expect(rec.awaiting()).toEqual(opened.awaiting)
    const parsed = parseArrivals(readFileSync(path, 'utf8'), 'arrivals.jsonl', () => {})
    expect(parsed.filter(l => l.line === 'taken').length).toBe(3)
  })

  test('17. the lines of one key form one event when all but one name another message, as a burst\'s do, and stay an event each when each names the key\'s own, as two edits within a second do', () => {
    const lines = parseArrivals([
      startRec(1), keyedDone(1, K(2), { message_id: '1' }), startRec(2), keyedDone(2, K(2)),
      startRec(3), keyedDone(3, K(9), { message_id: '9' }), startRec(4), keyedDone(4, K(9), { message_id: '9' }),
    ].map(r => JSON.stringify(r)).join('\n'), 'x', () => {})
    expect(awaitingOf(lines, T).map(a => a.lines.map(l => l.update_id))).toEqual([[1, 2], [3], [4]])
  })

  test('18. a compaction keeps an awaiting entry under 24 hours whole but for its older result lines, and moves a taken one and a day-old one to the copy', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {}, bound: 1 })
    build(path, [
      startRec(1), resultRec(1, unheard(1)), resultRec(1, words(1)), keyedDone(1),
      startRec(2), keyedDone(2), takenRec(2),
      startRec(3, T - KEPT_MS), keyedDone(3),
    ])
    start(rec, 4)
    expect(kinds(path)).toEqual(['start:1', 'result:1', 'done:1', 'start:4'])
    expect(lines(path)[1]).toMatchObject(words(1))
    expect(rec.open().awaiting.map(a => a.lines[0]!.update_id)).toEqual([1])
  })

  // An entry whose file work ran past its hand-on: a first done line with
  // retrying_until, a result line and a late line, each event with its key.
  const LATE = (id: number) => [...K(id).slice(0, 4), 'true', null, null]
  const retried = (id: number, rest: object = {}) => keyedDone(id, K(id), { retrying_until: T + 60_000, ...rest })
  const lateRec = (id: number, rest: object = {}) => ({ line: 'late', update_id: id, at: T, chat_id: '1', message_id: String(id), outcome: 'transcribed', key: LATE(id), ...rest })

  test('17. an entry whose file work ran past its hand-on is read per event: it awaits its first event\'s key after its late key\'s taken line, none with both taken, its late key alone after its first key\'s, and nothing for a not admitted late line, for a keyed late line a not admitted one follows, or for a first event whose keyed done line a replayed line follows; each event comes back with its key, whether it is the late one, that its entry is such an entry, its own message_id and the newest result line; a done line rebuilt after the late line still makes the entry such an entry; a burst member\'s copy under its own key, taken, leaves nothing awaiting', () => {
    const lines = parseArrivals([
      startRec(1), retried(1), resultRec(1, words(1)), lateRec(1), takenRec(1, LATE(1)),
      startRec(2), retried(2), resultRec(2, words(2)), lateRec(2), takenRec(2, LATE(2)), takenRec(2),
      startRec(3), retried(3), takenRec(3), lateRec(3),
      startRec(4), retried(4), { ...lateRec(4, { outcome: 'not admitted' }), key: undefined },
      startRec(5), retried(5), takenRec(5), lateRec(5), takenRec(5, LATE(5)), keyedDone(5, K(5)),
      startRec(6), retried(6, { key: K(60) }), keyedDone(6, K(61)), takenRec(6, K(61)),
      startRec(7), keyedDone(7),
      // Its newest line a not admitted late line after its first key's taken
      // line: it awaits nothing.
      startRec(8), retried(8), takenRec(8), { ...lateRec(8, { outcome: 'not admitted' }), key: undefined },
      // A keyed late line, then a not admitted one, as a late copy for a
      // sender taken off the allowlist leaves it: the follow-up's sender can
      // no longer see it, so it awaits nothing.
      startRec(9), retried(9), takenRec(9), lateRec(9), { ...lateRec(9, { outcome: 'not admitted' }), key: undefined },
      // A keyed done line with retrying_until, then a replayed line, as a
      // refused copy of its first event leaves it: it awaits nothing.
      startRec(10), retried(10), { line: 'replayed', update_id: 10, at: T },
    ].map(r => JSON.stringify(r)).join('\n'), 'x', () => {})
    const found = awaitingOf(lines, T)
    expect(found.map(a => [a.lines[0]!.update_id, a.key[4], a.lines[0]!.late ?? false, a.lines[0]!.retried])).toEqual([
      [1, null, false, true], [3, 'true', true, true], [4, null, false, true], [5, null, false, true], [7, null, false, false],
    ])
    expect(found[0]!.lines[0]).toMatchObject({ key: K(1), message_id: '1', result: words(1) })
  })

  test('18. a compaction keeps an entry that awaits its first event after its late key\'s taken line whole but for its older result lines, and after it the entry reads closed, not owed, with its first event awaited', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {}, bound: 1 })
    build(path, [startRec(1), resultRec(1, unheard(1)), retried(1), resultRec(1, words(1)), lateRec(1), takenRec(1, LATE(1))])
    start(rec, 4)
    expect(kinds(path)).toEqual(['start:1', 'done:1', 'result:1', 'late:1', 'taken:1', 'start:4'])
    const opened = rec.open()
    expect(opened.owed).toEqual([])
    expect(opened.awaiting.map(a => [a.lines[0]!.update_id, a.key])).toEqual([[1, K(1)]])
  })

  test('37. an owed entry whose first event\'s key was taken, with no late line, reads owed and is returned for its resume before and after a compaction; so is one whose later done line with retrying_until and no key, a same-notification copy\'s written after the report, follows its taken line, which the compaction leaves in the copy', () => {
    const path = file()
    const rec = createArrivals(path, { now: () => T, log: () => {}, bound: 1 })
    build(path, [
      startRec(1), retried(1), takenRec(1),
      startRec(2), resultRec(2, unheard(2)), retried(2), takenRec(2), { ...doneRec(2), chat_id: '1', message_id: '2', retrying_until: T + 60_000 },
    ])
    expect(rec.open().owed.map(o => o.start.update_id)).toEqual([1, 2])
    expect(rec.open().awaiting).toEqual([])
    start(rec, 4)
    expect(kinds(path)).toEqual(['start:1', 'done:1', 'taken:1', 'start:2', 'result:2', 'done:2', 'taken:2', 'start:4'])
    expect(lines(path)[5]).toMatchObject({ key: K(2) })
    expect(rec.open().owed.map(o => [o.start.update_id, o.done.key])).toEqual([[1, K(1)], [2, K(2)]])
  })
})
