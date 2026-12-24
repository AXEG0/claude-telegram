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
// - A done line with retrying_until says the message went on while its file
//   work still ran: its first event reached Claude, and a late event is owed
//   until that time, its window's end in epoch ms. Such an entry is owed.
// - A late line closes an owed entry once its late event has reached Claude,
//   with the done line's fields, or once the access check found its sender no
//   longer admitted, outcome not admitted, nothing handed on.
// - A done or late line of an event that was handed over also names its key and
//   the Claude Code process, its session. The pipe's word is not the reader's:
//   when that process ended before reading the event, the next polling server
//   sends it again (see unread.ts).
// - An again line comes first when it does, so a send the record cannot hold is
//   not made, and none is made twice. It leaves its entry as it was; every later
//   event of that update is marked sent_again.
//
// The result line of a work that ran past its message's hand-on is written as
// the work ends, before its late event. At start the polling server resumes
// each owed entry, never replays it: from its newest result line written
// after its newest start line, or by running the work again until its window's
// end, or with a give-up once the window has passed.
//
// A done or replayed line finishes an entry, and so does a late line. Any other entry with a start line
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
// start line and newest result line, and each owed entry's newest start line,
// its done line and its newest result line after that start line, in the
// file's order, so it holds every unfinished and owed entry at every moment;
// a finished or closed entry's lines, its result line included, stay in the
// copy alone. Every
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

// Each file step's count of tries, when any step ran more than once.
export type Tries = { getFile?: number; download?: number; transcribe?: number }

// What a closing line says about one message, carried with it to its
// delivery: a done line, or for a late event, a late line, as line names.
export type DoneSeed = {
  line: 'done' | 'late'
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
  // A message handed on while its file work still runs: its window's end, in
  // epoch ms, on its done line.
  retrying_until?: number
  tries?: Tries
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
  tries?: Tries
}
export type ResultLine = ResultSeed & { line: 'result'; at: number }
// An unfinished entry the replay hands in: its newest start line, with its
// newest result line beside it when it has one.
export type ReplayEntry = StartLine & { result?: ResultLine }
// An owed entry the polling server resumes at start: its newest start line,
// its done line, and its newest result line written after that start line,
// which only this message's own work writes.
export type OwedEntry = { start: StartLine; done: Record<string, unknown>; result?: ResultLine }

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
  line: 'start' | 'result' | 'done' | 'replayed' | 'late' | 'again'; update_id: number; sent?: number; text: string
  rec: Record<string, unknown>; start?: StartLine; result?: ResultLine
}
type Line = ArrivalLine
// One message under one update id, its lines read together: every line, in
// order, its newest start and result lines, and whether a done, replayed or
// late line finished it. closer is the line that finished it, late its late
// line, and owed says a done line with retrying_until finished it and no late
// line closed it since.
export type ArrivalEntry = {
  update_id: number; lines: ArrivalLine[]; start?: ArrivalLine; result?: ArrivalLine; finished: boolean
  closer?: ArrivalLine; late?: ArrivalLine; owed: boolean
}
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
      && (kind === 'done' || kind === 'replayed' || kind === 'result' || kind === 'late' || kind === 'again' || (kind === 'start' && typeof rec.sent === 'number'))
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
// start line after a done, replayed or late line of its id opens a new entry,
// which holds no line from before it: Telegram can give a new update an old
// id. An entry holding a late line is closed; one finished by a done line with
// retrying_until and holding no late line is owed.
export function arrivalEntries(lines: ArrivalLine[]): ArrivalEntry[] {
  const all: ArrivalEntry[] = []
  const current = new Map<number, ArrivalEntry>()
  for (const l of lines) {
    let e = current.get(l.update_id)
    if (!e || (l.line === 'start' && e.finished)) {
      current.set(l.update_id, e = { update_id: l.update_id, lines: [], finished: false, owed: false })
      all.push(e)
    }
    e.lines.push(l)
    if (l.line === 'start') e.start = l
    else if (l.line === 'result') e.result = l
    else if (l.line !== 'again') {
      if (!e.finished) e.closer = l
      if (l.line === 'late') e.late = l
      e.finished = true
    }
  }
  for (const e of all) e.owed = e.closer?.line === 'done' && typeof e.closer.rec.retrying_until === 'number' && !e.late
  return all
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
  // An owed entry's newest result line written after its newest start line.
  const ownResult = (e: Entry): Line | undefined => {
    const from = e.start ? e.lines.lastIndexOf(e.start) : -1
    return e.lines.slice(from + 1).filter(l => l.line === 'result').at(-1)
  }

  function compact(size: number): void {
    try {
      const lines = parse(io.read(file), 'arrivals.jsonl')
      io.copy(file, old)
      const keep = new Set<Line>()
      for (const e of byUpdate(lines).values()) {
        if (unfinished(e)) {
          keep.add(e.start!)
          if (e.result) keep.add(e.result)
        } else if (e.owed) {
          if (e.start) keep.add(e.start)
          keep.add(e.closer!)
          const result = ownResult(e)
          if (result) keep.add(result)
        }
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

  // Whether the line was written.
  function append(rec: { line: Line['line']; update_id: number } & Record<string, unknown>): boolean {
    const n = counting.get(rec.update_id)
    if (n !== undefined) counting.set(rec.update_id, n + 1)
    try {
      io.append(file, `${ragged ? '\n' : ''}${JSON.stringify(rec)}\n`)
      ragged = false
    } catch (err) {
      ragged = true
      log(`arrivals.jsonl not written: ${err}`)
      return false
    }
    let size: number
    try {
      size = io.size(file)
    } catch {
      return true
    }
    if (size > bound && size >= retryAt) compact(size)
    return true
  }

  function close(update_id: number, outcome: 'not replayed' | 'not delivered', reason: string): void {
    append({ line: 'done', update_id, at: now(), outcome, reason })
  }

  return {
    // The entries to replay, from the file alone: every update id whose newest
    // entry there has a start line and no done or replayed line, each with its
    // newest result line when it has one. The entries owed a late event, from
    // the file alone: every update id whose newest entry there is owed and has
    // a start line, whatever its age. The ids to skip, from the file and
    // from arrivals.jsonl.1 alike: every update whose message is under 24 h old.
    // The messages that came in, from both files alike, for the reaction rule:
    // the chat id and message id, as "<chat>:<id>", of every start line whose
    // update holds a message or an edited_message, finished or not; nothing
    // else is read from those lines for it.
    // unread picks, from both files' lines, the done and late lines of events
    // Claude never read. An update under 24 h old whose newest line is one of
    // them, result lines aside, joins the entries to replay when its first
    // event is among them, or else, its first event read, those owed a late
    // event. Their ids are in lost, and every id with an again line in again.
    // With arrivals.jsonl gone or unreadable, its again lines are unknown, so
    // unread is not asked.
    open(unread: (lines: ArrivalLine[]) => Set<ArrivalLine> = () => new Set()): {
      replay: ReplayEntry[]; owed: OwedEntry[]; skip: Set<number>; inbound: Set<string>; lost: Set<number>; again: Set<number>
    } {
      let lines: Line[] = [], live = false
      try {
        const text = io.read(file)
        ragged = text.length > 0 && !text.endsWith('\n')
        lines = parse(text, 'arrivals.jsonl')
        live = true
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
      const all = [...older, ...lines]
      const never = live ? unread(all) : new Set<Line>()
      const whole: Entry[] = [], late: Entry[] = []
      for (const e of byUpdate(all).values()) {
        const newest = e.lines.findLast(l => l.line !== 'result')
        if (!newest || !never.has(newest) || !e.start || t - e.start.sent! >= KEPT_MS) continue
        (e.lines.some(l => l.line === 'done' && never.has(l)) ? whole : late).push(e)
      }
      const lost = new Set([...whole, ...late].map(e => e.update_id))
      const again = new Set(all.filter(l => l.line === 'again').map(l => l.update_id))
      const replay = [...[...byUpdate(lines).values()].filter(unfinished), ...whole]
        .map((e): ReplayEntry => ({ ...e.start!.start!, ...(e.result ? { result: e.result.result! } : {}) }))
        .sort((a, b) => a.update_id - b.update_id)
      const owed = [...[...byUpdate(lines).values()].filter(e => e.owed && e.start !== undefined && !lost.has(e.update_id)), ...late]
        .map((e): OwedEntry => {
          const result = ownResult(e)
          return { start: e.start!.start!, done: e.closer!.rec, ...(result ? { result: result.result! } : {}) }
        })
        .sort((a, b) => a.start.update_id - b.start.update_id)
      const skip = new Set<number>()
      for (const l of all) if (l.line === 'start' && t - l.sent! < KEPT_MS) skip.add(l.update_id)
      const inbound = new Set<string>()
      for (const l of all) {
        const u = l.start?.update as { message?: unknown; edited_message?: unknown } | null | undefined
        const m = (u && typeof u === 'object' ? u.message ?? u.edited_message : undefined) as { message_id?: unknown; chat?: { id?: unknown } } | null | undefined
        if (m && typeof m === 'object' && typeof m.message_id === 'number' && m.chat && typeof m.chat === 'object' && m.chat.id != null) inbound.add(`${String(m.chat.id)}:${m.message_id}`)
      }
      return { replay, owed, skip, inbound, lost, again }
    },

    start(update: { update_id: number }, sent: number, arrived: number): void {
      append({ line: 'start', update_id: update.update_id, sent, arrived, at: now(), update })
    },

    // Before an event Claude never read is sent again; false when it was not
    // written, and then the event must not go.
    again: (update_id: number): boolean => append({ line: 'again', update_id, at: now() }),

    // What a message's file work made, as the work ends.
    result(seed: ResultSeed): void {
      const { update_id, outcome, text, path, transcribed_by, reason, tries } = seed
      append({
        line: 'result', update_id, at: now(), outcome,
        ...(text !== undefined ? { text } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(transcribed_by !== undefined ? { transcribed_by } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(tries !== undefined ? { tries } : {}),
      })
    },

    // The one writer of a seed's closing line, the kind its line names: a
    // done line, with retrying_until for a message handed on while its file
    // work still runs, or a late line, whose ms holds the steps that ran and
    // the total. to is what was handed to which Claude Code process, for
    // unread.ts.
    write(seed: DoneSeed, to?: { key: string; session: string }): void {
      const t = now()
      const { update_id, chat_id, message_id, kind, size, outcome, reason, retrying_until, tries } = seed
      const steps = {
        ...(seed.getFile !== undefined ? { getFile: seed.getFile } : {}),
        ...(seed.download !== undefined ? { download: seed.download } : {}),
        ...(seed.transcribe !== undefined ? { transcribe: seed.transcribe } : {}),
      }
      append({
        line: seed.line, update_id, at: t, chat_id, message_id, kind, size,
        ms: seed.line === 'late'
          ? { ...steps, total: t - seed.arrived }
          : { queued: seed.queued, ...steps, batched: t - seed.handed, total: t - seed.arrived },
        outcome,
        ...(reason !== undefined ? { reason } : {}),
        ...(seed.line === 'done' && retrying_until !== undefined ? { retrying_until } : {}),
        ...(tries !== undefined ? { tries } : {}),
        ...to,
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
