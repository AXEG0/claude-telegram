// The record of arrivals, arrivals.jsonl in the state folder: every message,
// edit, reaction, button press and permission answer that has not yet reached
// Claude, kept across restarts, and each delivered one's step times and
// outcome, readable afterwards.
//
// - A start line holds the raw update, written for every admitted message,
//   edit, reaction, press and permission answer before its handler returns, so
//   before the next poll confirms the update to Telegram.
// - A result line holds what a message's file work made, written as the work
//   ends and before the message goes on: a recording's transcript, the model
//   that made it and its saved file, a photo's saved file, or the reason the
//   work failed. A text, a document and anything else with no file work gets
//   none.
// - A done line holds the step times and the outcome or the reason, written
//   once the event has reached Claude: the notification's promise resolved,
//   so the pipe to Claude Code took the write. A done line written by close(),
//   the replay's own or a handler's, holds only its outcome, not replayed or
//   not delivered, and the reason: nothing was handed on.
// - A replayed line closes an entry the replay handed in when its handler
//   wrote nothing of its own, such as a sender no longer admitted.
// - A taken line says the session kept the event: the plugin's hooks module
//   saw its tag in a row the conversation kept, a turn-starting row or a fold
//   into a running turn, before the row was stored, and reported its key.
//   One per update id the reported event covers, written by the server alone
//   on the module's report. It finishes the entry it joins and opens none.
//
// Once the module's reports are shown to work, a done line also carries the
// event's key, as the server writes the key (see tags.ts): the event then
// awaits the session's word. An entry awaits the session while its newest
// done line outside `not replayed` and `not delivered` carries a key that no
// later taken line names, and no replayed line follows it: a replayed line
// there says the event's handler, run again for a copy, handed nothing on, as
// for a sender no longer admitted. The next polling server keeps such an entry, and
// sends it again only when the session shows it never got it (see taken.ts).
//
// A done or replayed line finishes an entry. Any other entry with a start line
// in the file is unfinished, whatever result lines it holds, and the next
// polling server replays it, with its newest result line beside it, so a
// transcript or a saved photo made before a crash or a restart is handed in
// without being made again. An entry with no start line in the file, as a
// result line whose start line a failed append cut short leaves, is never
// replayed. A start line after a done or replayed line of its update opens a
// new entry, since Telegram can give a new update an old id. Telegram keeps an
// update 24 hours, so an older entry is closed, not replayed, and only younger
// ids are skipped when a poll brings them again.
//
// Each append is synchronous, so an exit never drops one in flight, and starts
// on a fresh line, so a line cut short never swallows the next. Once an append
// leaves the file over the bound, the file is copied to arrivals.jsonl.1 and
// replaced, through a temp file and a rename, by each unfinished entry's newest
// start line and newest result line, and by every line but the older result
// lines of each entry under 24 hours old that awaits the session, in the
// file's order, so it holds every unfinished start line and every awaiting
// event at every moment; any other entry's lines, its result line included,
// stay in the copy alone. Every
// read and write catches its own failure: it goes to stderr, and the event
// carries on to Claude as if the record were not there.

import { appendFileSync, copyFileSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'

// The file's size past which an append compacts it.
export const ARRIVALS_BOUND = 1024 * 1024
// How long Telegram keeps an update: "they will not be kept longer than 24
// hours" (Bot API, Getting updates).
export const KEPT_MS = 24 * 60 * 60 * 1000
export const TOO_OLD = 'older than 24 h, the time Telegram keeps an update'
// Why a permission answer the record holds unfinished is never sent again.
export const PERMISSION_NOT_REPLAYED = 'a permission verdict answers only the prompt open when it was given'
// The outcomes of a done line that hands nothing on.
export const NOT_HANDED = ['not replayed', 'not delivered']

// A key as a line carries it: [chat_id, message_id, ts, edited, late,
// reaction, button], each mark null when absent (keyId in tags.ts).
export type KeyArray = (string | null)[]

export type StartLine = {
  line: 'start'
  update_id: number
  // Telegram's time for the event, or for a button press or a tapped
  // permission answer, which carry none, the time the server first got it, in
  // epoch ms: a message's own date, an edit's edit_date, a reaction's date.
  sent: number
  // When the server got the update, in epoch ms.
  arrived: number
  // When the line was written.
  at: number
  update: unknown
}

// What a done line says about one message, carried with it to its delivery.
export type DoneSeed = {
  update_id: number
  chat_id: string
  message_id?: string
  kind: string
  size?: number
  arrived: number
  // Times in ms: waiting in the lane, and each file step that ran.
  queued: number
  getFile?: number
  download?: number
  transcribe?: number
  // When the lane handed the message to the batcher.
  handed: number
  outcome: string
  reason?: string
  // The event's key, when the server awaits the session's word for it.
  key?: KeyArray
}

// What a message's file work made, for its result line.
export type ResultSeed = {
  update_id: number
  // transcribed, untranscribed, photo saved or photo missing, as the done line
  // will say.
  outcome: string
  // A recording's transcript, exactly as the event carries it after
  // "[transcript] ".
  text?: string
  // The saved recording or photo in the inbox.
  path?: string
  // The model that made the transcript, as the event names it.
  transcribed_by?: string
  // Why the work failed, whole.
  reason?: string
}
export type ResultLine = ResultSeed & { line: 'result'; at: number }
// An unfinished entry the replay hands in: its newest start line, with its
// newest result line beside it when it has one.
export type ReplayEntry = StartLine & { result?: ResultLine }

export type ArrivalsIo = {
  append: (file: string, data: string) => void
  read: (file: string) => string
  write: (file: string, data: string) => void
  rename: (from: string, to: string) => void
  copy: (from: string, to: string) => void
  size: (file: string) => number
}

const realIo: ArrivalsIo = {
  append: (file, data) => appendFileSync(file, data, { mode: 0o600 }),
  read: file => readFileSync(file, 'utf8'),
  write: (file, data) => writeFileSync(file, data, { mode: 0o600 }),
  rename: renameSync,
  copy: copyFileSync,
  size: file => statSync(file).size,
}

// One line of the file as read: its kind, its update, its text as written and
// its parsed object, a start or result line's also under its own kind.
export type ArrivalLine = {
  line: 'start' | 'result' | 'done' | 'replayed' | 'taken'; update_id: number; sent?: number; text: string
  rec: Record<string, unknown>; start?: StartLine; result?: ResultLine
}
type Line = ArrivalLine
// One message under one update id, its lines read together: every line, in
// order, its newest start and result lines, and whether a done or replayed
// line finished it.
export type ArrivalEntry = { update_id: number; lines: ArrivalLine[]; start?: ArrivalLine; result?: ArrivalLine; finished: boolean }
type Entry = ArrivalEntry

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT'

// The file's lines, by the one rule the server and every reader read it by.
// A line that is no JSON object with a numeric update_id, of a known kind, a
// start line with a numeric sent, goes to log, numbered as in the text, and
// is skipped.
export function parseArrivals(text: string, name: string, log: (line: string) => void): ArrivalLine[] {
  const out: ArrivalLine[] = []
  text.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return
    let rec: Record<string, unknown> | undefined
    try { rec = JSON.parse(raw) } catch {}
    const kind = rec?.line
    const ok = rec && typeof rec === 'object' && typeof rec.update_id === 'number'
      && (kind === 'done' || kind === 'replayed' || kind === 'result' || (kind === 'taken' && Array.isArray(rec.key)) || (kind === 'start' && typeof rec.sent === 'number'))
    if (!ok) {
      log(`${name} line ${i + 1} does not parse; skipped`)
      return
    }
    out.push({
      line: kind as ArrivalLine['line'], update_id: rec!.update_id as number, sent: rec!.sent as number | undefined, text: raw, rec: rec!,
      start: kind === 'start' ? rec as StartLine : undefined,
      result: kind === 'result' ? rec as ResultLine : undefined,
    })
  })
  return out
}

// Every entry, in the order each first line comes, with all its lines. A
// start line after a done or replayed line of its id opens a new entry, which
// holds no line from before it: Telegram can give a new update an old id. A
// taken line joins its id's entry and finishes it, and opens none.
export function arrivalEntries(lines: ArrivalLine[]): ArrivalEntry[] {
  const all: ArrivalEntry[] = []
  const current = new Map<number, ArrivalEntry>()
  for (const l of lines) {
    let e = current.get(l.update_id)
    if (!e && l.line === 'taken') continue
    if (!e || (l.line === 'start' && e.finished)) {
      current.set(l.update_id, e = { update_id: l.update_id, lines: [], finished: false })
      all.push(e)
    }
    e.lines.push(l)
    if (l.line === 'start') e.start = l
    else if (l.line === 'result') e.result = l
    else e.finished = true
  }
  return all
}

// One event of an entry that awaits the session's word: its key, the
// message its hand-on line names, the entry's update id, newest start line
// and newest result line.
export type AwaitingLine = {
  update_id: number; key: KeyArray; keyId: string; message_id?: string
  start: StartLine; result?: ResultLine
}
// What the server keeps of an earlier server's record: one event, a burst's
// several update ids among them, at the first one's place in the record.
export type AwaitingEvent = { key: KeyArray; keyId: string; lines: AwaitingLine[] }

const isKey = (v: unknown): v is KeyArray => Array.isArray(v) && v.length === 7 && v.every(x => x === null || typeof x === 'string')

// The events of an entry that await the session, read per event: its first
// event while its newest done line outside `not replayed` and `not delivered`
// carries a key that no later taken line names and no replayed line follows.
export function awaitingEvents(entry: ArrivalEntry): { key: KeyArray; message_id?: string }[] {
  const lines = entry.lines
  let at = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!
    if (l.line === 'done' && !NOT_HANDED.includes(String(l.rec.outcome))) { at = i; break }
  }
  if (at < 0) return []
  const key = lines[at]!.rec.key
  if (!isKey(key)) return []
  const id = JSON.stringify(key)
  if (lines.slice(at + 1).some(l => l.line === 'taken' && JSON.stringify(l.rec.key) === id)) return []
  // The event's handler, run again for a copy, handed nothing on.
  if (lines.slice(at + 1).some(l => l.line === 'replayed')) return []
  const m = lines[at]!.rec.message_id
  return [{ key, ...(typeof m === 'string' ? { message_id: m } : {}) }]
}

// The record's awaiting events, each update id's newest entry read, one under
// 24 hours old by its start line's sent. The lines of one key form one event,
// a burst as the earlier server handed it, when all but one of them name
// another message than the key's in their own message_id; lines of one key
// that each name the key's own message, as two edits of one message within a
// second do, stay an event each.
export function awaitingOf(lines: ArrivalLine[], now: number): AwaitingEvent[] {
  const newest = new Map<number, ArrivalEntry>()
  for (const e of arrivalEntries(lines)) newest.set(e.update_id, e)
  const found: AwaitingLine[] = []
  for (const e of newest.values()) {
    const start = e.start?.start
    if (!start || now - start.sent >= KEPT_MS) continue
    for (const a of awaitingEvents(e)) {
      found.push({ update_id: e.update_id, key: a.key, keyId: JSON.stringify(a.key), ...(a.message_id !== undefined ? { message_id: a.message_id } : {}), start, ...(e.result?.result ? { result: e.result.result } : {}) })
    }
  }
  const byKey = new Map<string, AwaitingLine[]>()
  for (const a of found) byKey.set(a.keyId, [...(byKey.get(a.keyId) ?? []), a])
  const out: AwaitingEvent[] = []
  for (const group of byKey.values()) {
    const other = group.filter(a => a.message_id !== group[0]!.key[1]).length
    if (group.length > 1 && other === group.length - 1) out.push({ key: group[0]!.key, keyId: group[0]!.keyId, lines: group })
    else for (const a of group) out.push({ key: a.key, keyId: a.keyId, lines: [a] })
  }
  const order = new Map(found.map((a, i) => [a, i]))
  return out.sort((a, b) => order.get(a.lines[0]!)! - order.get(b.lines[0]!)!)
}

export function createArrivals(file: string, opts: {
  now?: () => number
  log?: (line: string) => void
  io?: Partial<ArrivalsIo>
  bound?: number
} = {}) {
  const io: ArrivalsIo = { ...realIo, ...opts.io }
  const now = opts.now ?? Date.now
  const log = opts.log ?? (line => process.stderr.write(`telegram channel: ${line}\n`))
  const bound = opts.bound ?? ARRIVALS_BOUND
  const old = `${file}.1`
  // Whether the file may not end in a line break, so the next append starts
  // with one: learnt from the file's last byte, or set by a failed append.
  let ragged = false
  // The size the file must reach before the next compaction: another bound past
  // its size after the last one, whether that one failed or held only
  // unfinished entries' start and result lines over the bound, so no append
  // compacts again and overwrites arrivals.jsonl.1 at once.
  let retryAt = 0
  // Append calls for each update the replay is handing in, failed ones
  // included, counted in memory: a compaction can replace the file meanwhile.
  const counting = new Map<number, number>()

  const parse = (text: string, name: string): Line[] => parseArrivals(text, name, log)

  // Each update id's newest entry, in the order the ids first appear.
  function byUpdate(lines: Line[]): Map<number, Entry> {
    const out = new Map<number, Entry>()
    for (const e of arrivalEntries(lines)) out.set(e.update_id, e)
    return out
  }
  // An entry the replay hands in: no done or replayed line, and a start line.
  const unfinished = (e: Entry) => !e.finished && e.start !== undefined

  function compact(size: number): void {
    try {
      const lines = parse(io.read(file), 'arrivals.jsonl')
      io.copy(file, old)
      const keep = new Set<Line>()
      const t = now()
      for (const e of byUpdate(lines).values()) {
        // An entry that awaits the session, under 24 hours old, stays whole
        // but for its older result lines, so it reads the same after.
        if (e.start?.start && t - e.start.start.sent < KEPT_MS && awaitingEvents(e).length > 0) {
          for (const l of e.lines) if (l.line !== 'result' || l === e.result) keep.add(l)
          continue
        }
        if (!unfinished(e)) continue
        keep.add(e.start!)
        if (e.result) keep.add(e.result)
      }
      const kept = lines.filter(l => keep.has(l))
      const tmp = `${file}.${process.pid}.tmp`
      const data = kept.map(l => `${l.text}\n`).join('')
      io.write(tmp, data)
      io.rename(tmp, file)
      ragged = false
      retryAt = Buffer.byteLength(data) + bound
    } catch (err) {
      retryAt = size + bound
      log(`arrivals.jsonl not compacted: ${err}`)
    }
  }

  function append(rec: { line: Line['line']; update_id: number } & Record<string, unknown>): void {
    const n = counting.get(rec.update_id)
    if (n !== undefined) counting.set(rec.update_id, n + 1)
    try {
      io.append(file, `${ragged ? '\n' : ''}${JSON.stringify(rec)}\n`)
      ragged = false
    } catch (err) {
      ragged = true
      log(`arrivals.jsonl not written: ${err}`)
      return
    }
    let size: number
    try {
      size = io.size(file)
    } catch {
      return
    }
    if (size > bound && size >= retryAt) compact(size)
  }

  function close(update_id: number, outcome: 'not replayed' | 'not delivered', reason: string): void {
    append({ line: 'done', update_id, at: now(), outcome, reason })
  }

  return {
    // The entries to replay, from the file alone: every update id whose newest
    // entry there has a start line and no done or replayed line, each with its
    // newest result line when it has one. The ids to skip, from the file and
    // from arrivals.jsonl.1 alike: every update whose message is under 24 h old.
    // The messages that came in, from both files alike, for the reaction rule:
    // the chat id and message id, as "<chat>:<id>", of every start line whose
    // update holds a message or an edited_message, finished or not; nothing
    // else is read from those lines for it.
    //
    // Beside them, the events an earlier server handed that await the
    // session's word, from the file alone, where compaction keeps them.
    open(): { replay: ReplayEntry[]; skip: Set<number>; inbound: Set<string>; awaiting: AwaitingEvent[] } {
      let lines: Line[] = []
      try {
        const text = io.read(file)
        ragged = text.length > 0 && !text.endsWith('\n')
        lines = parse(text, 'arrivals.jsonl')
      } catch (err) {
        ragged = !missing(err)
        if (!missing(err)) log(`arrivals.jsonl not read: ${err}`)
      }
      let older: Line[] = []
      try {
        older = parse(io.read(old), 'arrivals.jsonl.1')
      } catch (err) {
        if (!missing(err)) log(`arrivals.jsonl.1 not read: ${err}`)
      }
      const t = now()
      const replay = [...byUpdate(lines).values()]
        .filter(unfinished)
        .map((e): ReplayEntry => ({ ...e.start!.start!, ...(e.result ? { result: e.result.result! } : {}) }))
        .sort((a, b) => a.update_id - b.update_id)
      const skip = new Set<number>()
      for (const l of [...older, ...lines]) if (l.line === 'start' && t - l.sent! < KEPT_MS) skip.add(l.update_id)
      const inbound = new Set<string>()
      for (const l of [...older, ...lines]) {
        const u = l.start?.update as { message?: unknown; edited_message?: unknown } | null | undefined
        const m = (u && typeof u === 'object' ? u.message ?? u.edited_message : undefined) as { message_id?: unknown; chat?: { id?: unknown } } | null | undefined
        if (m && typeof m === 'object' && typeof m.message_id === 'number' && m.chat && typeof m.chat === 'object' && m.chat.id != null) inbound.add(`${String(m.chat.id)}:${m.message_id}`)
      }
      const awaiting = awaitingOf(lines, t)
      return { replay, skip, inbound, awaiting }
    },

    // The events awaiting the session as the live file holds them now, read
    // and grouped as open() reads them: for a report that matches no event
    // the server keeps.
    awaiting(): AwaitingEvent[] {
      try {
        return awaitingOf(parse(io.read(file), 'arrivals.jsonl'), now())
      } catch (err) {
        if (!missing(err)) log(`arrivals.jsonl not read: ${err}`)
        return []
      }
    },

    // The session kept the event: one line per update id it covers, with its
    // key. Written on the module's report, outside a notification's then.
    taken(update_id: number, key: KeyArray): void {
      append({ line: 'taken', update_id, at: now(), key })
    },

    start(update: { update_id: number }, sent: number, arrived: number): void {
      append({ line: 'start', update_id: update.update_id, sent, arrived, at: now(), update })
    },

    // What a message's file work made, as the work ends.
    result(seed: ResultSeed): void {
      const { update_id, outcome, text, path, transcribed_by, reason } = seed
      append({
        line: 'result', update_id, at: now(), outcome,
        ...(text !== undefined ? { text } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(transcribed_by !== undefined ? { transcribed_by } : {}),
        ...(reason !== undefined ? { reason } : {}),
      })
    },

    done(seed: DoneSeed): void {
      const t = now()
      const { update_id, chat_id, message_id, kind, size, outcome, reason } = seed
      append({
        line: 'done', update_id, at: t, chat_id, message_id, kind, size,
        ms: {
          queued: seed.queued,
          ...(seed.getFile !== undefined ? { getFile: seed.getFile } : {}),
          ...(seed.download !== undefined ? { download: seed.download } : {}),
          ...(seed.transcribe !== undefined ? { transcribe: seed.transcribe } : {}),
          batched: t - seed.handed,
          total: t - seed.arrived,
        },
        outcome,
        ...(reason !== undefined ? { reason } : {}),
        ...(seed.key !== undefined ? { key: seed.key } : {}),
      })
    },

    // A done line that says nothing was handed on, with only its outcome (not
    // replayed or not delivered) and the reason: the replay's own, and a
    // handler's that closes its own start line, such as a press whose take
    // was not written or a replayed permission answer. It takes no seed.
    close,

    // Hands each entry to the handler in update_id order. An entry over 24 h
    // old gets a done line and is not delivered; a handler that throws gets a
    // done line with the reason; one that wrote no line of its own for the
    // update gets a replayed line after it returns.
    async replay(entries: ReplayEntry[], handle: (update: unknown, entry: ReplayEntry) => Promise<unknown>): Promise<void> {
      for (const entry of entries) {
        const id = entry.update_id
        if (now() - entry.sent >= KEPT_MS) {
          close(id, 'not replayed', TOO_OLD)
          continue
        }
        counting.set(id, 0)
        try {
          await handle(entry.update, entry)
        } catch (err) {
          counting.delete(id)
          close(id, 'not delivered', `replay failed: ${err}`)
          continue
        }
        const wrote = counting.get(id)!
        counting.delete(id)
        if (wrote === 0) append({ line: 'replayed', update_id: id, at: now() })
      }
    },
  }
}
export type Arrivals = ReturnType<typeof createArrivals>
