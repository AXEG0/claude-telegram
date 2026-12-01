// The one reader of the plugin's three records in a state folder: the call
// record (logs/calls-<pid>.jsonl and its .1, see flood.ts and log.ts), the
// server log (logs/server-<pid>.jsonl and its .1, log.ts) and the record of
// arrivals (arrivals.jsonl and its copy arrivals.jsonl.1, arrivals.ts).
// calls.ts and timeline.ts read through it. It opens files read-only and
// writes, renames and deletes nothing. Node's built-ins and the plugin's own
// modules that carry none, so it runs with no install.
//
// A call file also holds words lines (see logWords in log.ts), each the
// opening words of a message the bot sent: a line with no call and a text
// words. It is passed over for both readers before any count, never a call
// and never a line that does not parse, and none of its fields is handed on.
//
// Each pair of files is read as it stood at one moment during the read, while
// a server may rotate its files or compact its record of arrivals beside it:
//
// - A server's file and its .1: the live file is opened first, then its .1,
//   and both are read through those handles, each up to its size at its open.
//   A rotation after both opens renames files already held whole. A rotation
//   between the two opens leaves both handles on one file, by device and
//   inode, which is read once, as the .1 it now is. The pairs come from the
//   listing by pid, so a .1 the listing missed is read, and a name absent at
//   its open is no file at all, never an unreadable one.
// - arrivals.jsonl, then its copy: a compaction copies the live file as it
//   stands, and between compactions the live file only grows, so a copy made
//   between the two reads holds every line the first read took. A copy
//   rewritten during its own read differs afterwards, by inode, size or
//   modification time, from the one its handle opened, and is read again.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, type Stats } from 'fs'
import { join } from 'path'
import { arrivalEntries, parseArrivals, type ArrivalEntry, type ArrivalLine } from './arrivals.ts'
import { isWords } from './log.ts'

// The file calls a read makes, so a test can act between two of them. A
// file's id names it by device and inode, with its size, its modification
// time and whether it is a regular file.
export type FileId = { dev: number; ino: number; size: number; mtimeMs: number; file: boolean }
export type RecordsIo = {
  readdir: (dir: string) => string[]
  open: (path: string) => number
  fstat: (fd: number) => FileId
  stat: (path: string) => FileId
  read: (fd: number, buf: Uint8Array, position: number) => number
  close: (fd: number) => void
}
// What fstat or stat gives, as a file's id.
export const fileId = (s: Stats): FileId => ({ dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, file: s.isFile() })
const realIo: RecordsIo = {
  readdir: dir => readdirSync(dir),
  open: path => openSync(path, 'r'),
  fstat: fd => fileId(fstatSync(fd)),
  stat: path => fileId(statSync(path)),
  read: (fd, buf, position) => readSync(fd, buf, 0, buf.length, position),
  close: fd => closeSync(fd),
}
const CHUNK = 1024 * 1024

// One call line, as the call record writes it, with its time read and its
// file named.
export type CallLine = {
  at: string; t: number; pid: number; file: string; call: string; chat?: string; ok: boolean | null; ms?: number
  message_id?: number; message_ids?: number[]; silent?: true; error_code?: number; retry_after?: number
  not_modified?: true; error?: string; lost?: number; version?: string
}
// One server log line: its time, its server and its text as written.
export type LogLine = { at: string; t: number; pid: number; file: string; log: string; version?: string }
export type Kind = 'calls' | 'server'
// One call or server log file as read: its lines, the lines it could not
// parse, its first and last times, its version and the call lines lost.
export type FileInfo = {
  name: string; kind?: Kind; pid?: string; first?: string; last?: string; firstT?: number; lastT?: number
  lines: number; skipped: number; lost: number; version?: string; unreadable?: true
}

const errCode = (err: unknown) => (err as NodeJS.ErrnoException)?.code
const NAME = /^(calls|server)-(\d+)\.jsonl(\.1)?$/

// Reads one open file from its start up to size, in chunks, each line to
// line, blank lines left out. A character cut by a chunk's end is read whole.
function eachLine(io: RecordsIo, fd: number, size: number, chunk: number, line: (text: string) => void): void {
  const decoder = new TextDecoder()
  const buf = new Uint8Array(Math.max(1, chunk))
  let rest = ''
  let pos = 0
  while (pos < size) {
    const n = io.read(fd, buf.subarray(0, Math.min(buf.length, size - pos)), pos)
    if (n <= 0) break
    pos += n
    rest += decoder.decode(buf.subarray(0, n), { stream: true })
    let at: number
    while ((at = rest.indexOf('\n')) !== -1) {
      const text = rest.slice(0, at)
      rest = rest.slice(at + 1)
      if (text.trim()) line(text)
    }
  }
  rest += decoder.decode()
  if (rest.trim()) line(rest)
}

// A line of either log kind, 'words' for a call file's words line (above), or
// undefined when it does not parse: an object whose at is text that parses as
// a time and whose call, or log, is text.
function parseLine(kind: Kind, text: string, file: string): CallLine | LogLine | 'words' | undefined {
  let l: Record<string, unknown>
  try { l = JSON.parse(text) } catch { return undefined }
  if (!l || typeof l !== 'object') return undefined
  if (kind === 'calls' && isWords(l)) return 'words'
  const t = typeof l.at === 'string' ? Date.parse(l.at) : NaN
  if (!Number.isFinite(t)) return undefined
  if (kind === 'calls' ? typeof l.call !== 'string' : typeof l.log !== 'string') return undefined
  return { ...(l as object), t, file } as CallLine | LogLine
}

// Every call and server log file of the folder, each pair as it stood at one
// moment, each line handed to the callback of its kind. The files come back
// in their names' order, a live file before its .1.
export function readLogs(dir: string, o: {
  kinds?: Kind[]
  onCall?: (l: CallLine) => void
  onLog?: (l: LogLine) => void
  io?: Partial<RecordsIo>
  chunk?: number
} = {}): { files: FileInfo[]; skipped: number; lost: number } {
  const io: RecordsIo = { ...realIo, ...o.io }
  const kinds = new Set(o.kinds ?? ['calls', 'server'])
  const logs = join(dir, 'logs')
  const files: FileInfo[] = []
  let names: string[] = []
  try {
    names = io.readdir(logs)
  } catch (err) {
    if (errCode(err) !== 'ENOENT') files.push({ name: 'logs', lines: 0, skipped: 0, lost: 0, unreadable: true })
  }
  // Each pair once, by its live file's name, whichever form the listing gave.
  const bases = [...new Set(names.flatMap(n => {
    const m = NAME.exec(n)
    return m && kinds.has(m[1] as Kind) ? [`${m[1]}-${m[2]}.jsonl`] : []
  }))].sort()
  let skipped = 0
  let lost = 0
  for (const base of bases) {
    const [, kind, pid] = NAME.exec(base)! as unknown as [string, Kind, string]
    // Each name of the pair that is there, in order, with its handle and its
    // id, or with neither when it cannot be opened or its id read: a file
    // that cannot be read is listed at its name's place, a live file before
    // its .1, whatever stops its read, as calls.ts listed it.
    const opened: { name: string; fd?: number; id?: FileId }[] = []
    for (const name of [base, `${base}.1`]) {
      let fd: number
      try {
        fd = io.open(join(logs, name))
      } catch (err) {
        if (errCode(err) !== 'ENOENT') opened.push({ name })
        continue
      }
      let id: FileId
      try { id = io.fstat(fd) } catch { io.close(fd); opened.push({ name }); continue }
      opened.push({ name, fd, id })
    }
    // A rotation between the two opens: both handles name one file, read once
    // as the .1 it now is.
    const [live, older] = opened
    if (live?.id && older?.id && live.id.dev === older.id.dev && live.id.ino === older.id.ino) {
      io.close(live.fd!)
      opened.shift()
    }
    for (const f of opened) {
      const info: FileInfo = { name: f.name, kind, pid, lines: 0, skipped: 0, lost: 0 }
      if (f.fd === undefined || f.id === undefined) { files.push({ ...info, unreadable: true }); continue }
      try {
        if (!f.id.file) throw new Error('no regular file')
        eachLine(io, f.fd, f.id.size, o.chunk ?? CHUNK, text => {
          const l = parseLine(kind, text, f.name)
          if (l === 'words') return
          if (!l) { info.skipped++; return }
          info.lines++
          info.first ??= l.at
          info.firstT ??= l.t
          info.last = l.at
          info.lastT = l.t
          if (typeof l.version === 'string') info.version ??= l.version
          if (kind === 'calls') {
            const c = l as CallLine
            if (typeof c.lost === 'number' && Number.isFinite(c.lost)) info.lost += c.lost
            o.onCall?.(c)
          } else o.onLog?.(l as LogLine)
        })
      } catch {
        // A handle that is no regular file, such as a folder at a file's
        // name, is unreadable whatever size it reports, and so is a file
        // whose read fails.
        files.push({ name: f.name, kind, pid, lines: 0, skipped: 0, lost: 0, unreadable: true })
        continue
      } finally {
        io.close(f.fd)
      }
      skipped += info.skipped
      lost += info.lost
      files.push(info)
    }
  }
  return { files, skipped, lost }
}

// One arrivals file as read.
export type ArrivalsFile = { name: string; lines: number; skipped: number; first?: number; last?: number; unreadable?: true; absent?: true }
export type ArrivalsRead = {
  files: ArrivalsFile[]
  // Every line of both files, the copy's first, each carried line once.
  lines: ArrivalLine[]
  entries: ArrivalEntry[]
  // The time back to which the record is whole, or undefined with no line.
  wholeFrom?: number
}

// Reads one whole file through a handle, or says it is absent or unreadable.
function readWhole(io: RecordsIo, path: string): { text?: string; id?: FileId; absent?: true; unreadable?: true } {
  let fd: number
  try { fd = io.open(path) } catch (err) { return errCode(err) === 'ENOENT' ? { absent: true } : { unreadable: true } }
  try {
    const id = io.fstat(fd)
    // A handle that is no regular file, such as a folder at the file's name,
    // is unreadable whatever size it reports.
    if (!id.file) return { unreadable: true }
    const parts: Uint8Array[] = []
    let pos = 0
    // Up to its size at its open: the file as it stood then.
    while (pos < id.size) {
      const buf = new Uint8Array(Math.min(CHUNK, id.size - pos))
      const n = io.read(fd, buf, pos)
      if (n <= 0) break
      parts.push(buf.subarray(0, n))
      pos += n
    }
    return { text: Buffer.concat(parts).toString('utf8'), id }
  } catch {
    return { unreadable: true }
  } finally {
    io.close(fd)
  }
}

const same = (a: FileId, b: FileId) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs

// A line a compaction never carries over, read against the copy's own lines:
// a replayed line, a done line with neither retrying_until nor key, or a late
// line without key, of an update none of whose done or late lines in the copy
// carries key; or a taken line of an update none of whose done lines in the
// copy carries retrying_until. Compaction keeps an entry that awaits the
// session whole, so a line with key, or a keyless line beside one in its
// update, may be carried, a refused copy's replayed line while its late event
// still awaits included; it carries a taken line only in an entry still owed
// a late event, whose done line carries retrying_until.
export function neverCarriedIn(lines: ArrivalLine[]): (l: ArrivalLine) => boolean {
  const owed = new Set<number>()
  const keyed = new Set<number>()
  for (const l of lines) {
    const kind = l.line as string
    if (kind === 'done' && l.rec.retrying_until !== undefined) owed.add(l.update_id)
    if ((kind === 'done' || kind === 'late') && l.rec.key !== undefined) keyed.add(l.update_id)
  }
  return l => {
    const kind = l.line as string
    if (kind === 'replayed') return !keyed.has(l.update_id)
    if (kind === 'done') return l.rec.retrying_until === undefined && l.rec.key === undefined && !keyed.has(l.update_id)
    if (kind === 'late') return l.rec.key === undefined && !keyed.has(l.update_id)
    if (kind === 'taken') return !owed.has(l.update_id)
    return false
  }
}

// The record of arrivals: arrivals.jsonl, then its copy, each whole, through
// the server's own rule, each line it cannot parse counted for its file.
export function readArrivals(dir: string, o: { io?: Partial<RecordsIo> } = {}): ArrivalsRead {
  const io: RecordsIo = { ...realIo, ...o.io }
  const read = (name: string) => {
    const path = join(dir, name)
    let r = readWhole(io, path)
    // A copy a compaction rewrote during its own read is read again. The live
    // file is not: a compaction renames a new file over it, which leaves the
    // handle read whole, and the copy read after it holds every line it held.
    for (;;) {
      if (name !== 'arrivals.jsonl.1' || r.text === undefined || !r.id) break
      let now: FileId | undefined
      try { now = io.stat(path) } catch {}
      if (now && same(now, r.id)) break
      r = readWhole(io, path)
    }
    const file: ArrivalsFile = { name, lines: 0, skipped: 0 }
    if (r.absent) file.absent = true
    if (r.unreadable) file.unreadable = true
    const lines = r.text === undefined ? [] : parseArrivals(r.text, name, () => { file.skipped++ })
    file.lines = lines.length
    const ats = lines.map(l => l.rec.at).filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
    if (ats.length) { file.first = ats[0]; file.last = ats.at(-1) }
    return { file, lines }
  }
  const live = read('arrivals.jsonl')
  const copy = read('arrivals.jsonl.1')
  const carried = new Set(copy.lines.map(l => l.text))
  const lines = [...copy.lines, ...live.lines.filter(l => !carried.has(l.text))]
  const at = (l: ArrivalLine | undefined) => (typeof l?.rec.at === 'number' ? l.rec.at : undefined)
  const wholeFrom = copy.file.absent || !copy.lines.length
    ? at(live.lines[0])
    : at(copy.lines.find(neverCarriedIn(copy.lines)) ?? copy.lines.at(-1))
  return { files: [copy.file, live.file], lines, entries: arrivalEntries(lines), wholeFrom }
}

// A time given with no zone is UTC, never the machine's own zone: a date, or a
// date and time with T or a space between them, and a zone only as Z or
// +hh:mm. A day past its month's end, such as 2026-02-30, which Date.parse
// rolls over into the next month, is no time either. Undefined for no time.
const TIME = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})?)?$/i
export function parseTime(v: string): number | undefined {
  const m = TIME.exec(v)
  if (!m) return undefined
  const day = Date.parse(`${m[1]}T00:00:00Z`)
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== m[1]) return undefined
  const t = Date.parse(m[2] ? `${m[1]}T${m[2]}${(m[3] ?? 'Z').toUpperCase()}` : m[1]!)
  return Number.isFinite(t) ? t : undefined
}
