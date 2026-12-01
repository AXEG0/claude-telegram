// The server keeps each event it hands Claude Code until the session has it,
// and sends again one the session never got.
//
// A notification resolves once the pipe to Claude Code takes the write, which
// says nothing of the session: Claude Code drops a channel event written
// before its channel handler exists, and one that fails its check of the
// channel as it lands, with no word to the server. The plugin's hooks module
// sees each row the conversation keeps (hooks/taken.ts) and reports the key
// of each Telegram tag in a turn-starting row or a fold into a running turn
// through the server's arrivals_taken tool, with its word on whether a
// main-session turn runs. That report is the session's word for the event.
//
// The server keeps every message, edit, reaction and press it hands, never a
// permission answer, which becomes no row, until the session's word comes for
// its key, or for 24 hours, Telegram's keeping time, at most KEEP_CAP of them.
// Each reported tag closes the oldest kept event with its key, and the record
// gets a taken line for each update id that event covers. Two rules send an
// event again, each at most once per event and server process, and both act
// only while the module is present: its last call of arrivals_taken reached
// this server under ABSENT_MS ago, the module calling once a minute for as
// long as Claude Code keeps it loaded:
//
// - In order. Claude Code processes the events queued into a session in
//   order, so when the session reports an event at position p, every kept
//   event written before p that it has not reported was never queued. Each
//   goes again at once, in position order. A call's keys are all marked first.
// - Idle. An event not reported after IDLE_MS in which the module's own word
//   said no main-session turn ran, counted from the latest of its hand-on,
//   this server's first call from the module, or its first after an absence,
//   and the module's last turn end, goes again: an idle session takes a
//   queued event at once.
//
// A copy goes the way its event first went: an event this server handed, as
// the same notification; an earlier server's event the record still shows
// awaiting the session, through its handler, from its stored update and
// newest result line, as the start-up replay hands one, save an event of an
// entry whose file work ran past its hand-on, its first or its late event,
// which is rebuilt from the record with no file work, its closing line
// joining that entry. A first event's copy promises its late event in
// retrying_ids only while that event has not gone. Every copy, by any path,
// goes only to a sender still admitted: a refused one hands nothing on, and
// the record gains the line that ends its wait. A copy that sends nothing as
// it is sent, refused as the same notification or rebuilt from the record,
// or rebuilt from a stored update that holds no file, is let go at once,
// logged as not sent with its reason, and starts no guard, since nothing
// went; one the gate refuses after its handler runs is known only by its
// record line, so it counts as sent. A copy is never a second kept event:
// it takes the place of the event it copies, already
// counted as sent again. One that goes after a newer event of its chat
// already reached the session carries sent_again, naming those events.
//
// Without the module's word, nothing is ever sent again and no done line
// carries a key: until the first sign of life the server keeps only what it
// handed in its first ANNOUNCE_MS. A done line carries its key while the
// module is present and has reported a key to this server. When the module's
// presence lapses, as when Claude Code unloads it mid-session, the server
// logs it, lets go of the events it handed itself, keeps nothing new and
// writes no key until a call comes, so nothing from the gap goes again when
// the module returns; an earlier server's events stay kept, since the record
// holds them anyway. While no key has been reported to this server, the idle
// rule stops once IDLE_MS pass after a copy with still no report, until one
// comes.
//
// The server reads the idle rule, the guard and what leaves at the moment the
// next of them falls due, on one timer armed for that moment after each
// change, and arms none while nothing is due.

import type { AwaitingEvent, AwaitingLine, DoneSeed, KeyArray } from './arrivals.ts'
import type { Inbound } from './batch.ts'
import { describeKey, keyId, keyOf, type Key } from './tags.ts'

export const TAKEN_TOOL = 'arrivals_taken'
export const IDLE_MS = 30_000
export const ANNOUNCE_MS = 2 * 60_000
// How long after its last call the module reads as gone: three of its
// minute calls, so one late call never reads as absence.
export const ABSENT_MS = 3 * 60_000
export const KEEP_CAP = 1000
export const KEEP_MS = 24 * 60 * 60 * 1000
// How many newer events sent_again names before "and N more".
export const MARK_NAMES = 5

export type Turn = 'running' | 'idle'
export type Rule = 'in order' | 'idle'

// One event the server keeps: this server's own item as it first handed it,
// or an earlier server's awaiting event from the record.
type Kept = {
  serial: number
  id: string
  key: Key
  chat: string
  updateIds: number[]
  position: number
  // When this server handed it; 0 for an earlier server's.
  handed: number
  // The start line's sent, for its 24 hours.
  sent: number
  sentAgain: boolean
  item?: Inbound
  record?: AwaitingLine[]
  // An earlier server's event's mark, set as its copies go.
  mark?: string
}
// What deliver does with an item: one this server hands for the first time,
// a same-notification copy, or a copy through a handler of an earlier
// server's event.
export type Plan =
  | { kind: 'new'; position: number }
  | { kind: 'same'; serial: number }
  | { kind: 'handler'; ids: number[]; mark?: string; position: number }

const keyArray = (k: Key): KeyArray => JSON.parse(keyId(k))
const keyFromArray = (a: KeyArray): Key | undefined => {
  const [chat_id, message_id, ts, edited, late, reaction, button] = a
  return keyOf({
    ...(chat_id ? { chat_id } : {}), ...(message_id ? { message_id } : {}), ...(ts ? { ts } : {}),
    ...(edited != null ? { edited } : {}), ...(late != null ? { late } : {}),
    ...(reaction != null ? { reaction } : {}), ...(button != null ? { button } : {}),
  })
}

// The value of sent_again: what the plugin knows, never that the session
// lacked the event.
export function sentAgainText(newer: Key[]): string {
  const named = newer.slice(0, MARK_NAMES).map(describeKey).join('; ')
  const more = newer.length > MARK_NAMES ? `; and ${newer.length - MARK_NAMES} more` : ''
  return `this event came before ${named}${more}, which already reached you; the plugin sent it again because it saw no sign the session got it`
}

export function createTaken(opts: {
  now?: () => number
  log: (line: string) => void
  // The record's writer of a taken line, and its live read of the events
  // awaiting the session (see arrivals.ts).
  taken: (update_id: number, key: KeyArray) => void
  awaiting: () => AwaitingEvent[]
  // Hands a same-notification copy on, alone, after every batch waiting in
  // its chat, once its sender passes the access check; when nothing went, as
  // when the check refused it, it answers why, in a few words with none of
  // the message's, and the kept event goes.
  resend: (item: Inbound) => string | void
  // Sends an earlier server's event through its handler, from its stored
  // update and newest result line, or rebuilds it from the record when its
  // entry's file work ran past its hand-on; a rebuilt copy that sent nothing,
  // its sender refused or its stored update holding no file, answers why.
  replay: (line: AwaitingLine) => string | void
  // Whether a message's late event has gone, read as a copy is built: this
  // server handed it, or the record holds its entry's late line.
  lateGone?: (update_id: number) => boolean
  // The timer the tracker arms for the moment its next read falls due. With
  // none, the caller reads it by tick().
  timer?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
}) {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const kept = new Map<number, Kept>()
  let serials = 0
  let positions = 0
  // The module's word: its first call, or its first after an absence, its
  // last call, whether its absence has been read, its turn state and when it
  // last went from running to idle.
  let firstCall: number | undefined
  let lastCall = 0
  let absent = false
  let turn: Turn = 'idle'
  let idleSince = 0
  // Whether a key has been reported to this server, and the guard's state.
  let reportedHere = false
  let guardSince: number | undefined
  let guardStopped = false
  // The events reported to this server, by chat, for sent_again.
  const reported = new Map<string, { position: number; key: Key }[]>()
  // The update ids of earlier servers' events whose copy is on its way
  // through a handler.
  const copying = new Set<number>()

  function keep(k: Omit<Kept, 'serial'>): Kept {
    const ev: Kept = { ...k, serial: ++serials }
    kept.set(ev.serial, ev)
    if (kept.size > KEEP_CAP) {
      const oldest = [...kept.values()].reduce((a, b) => (b.position < a.position ? b : a))
      kept.delete(oldest.serial)
      opts.log(`event let go past the cap of ${KEEP_CAP} kept: update ${oldest.updateIds.join(',')} chat ${oldest.chat} message ${oldest.key.message_id}`)
    }
    return ev
  }

  const alive = () => firstCall !== undefined
  // The module is present while its last call is under ABSENT_MS old.
  const present = () => alive() && !absent && now() - lastCall < ABSENT_MS
  // Keys go on done lines while the module is present and its reports are
  // shown to work to this server.
  const writesKey = () => present() && reportedHere
  const own = (ev: Kept) => ev.item !== undefined

  // The module's absence, read once at the moment its presence lapses: this
  // server's own kept events go, so its return sends none of them again.
  function readAbsence(t: number): void {
    if (!alive() || absent || t - lastCall < ABSENT_MS) return
    absent = true
    let n = 0
    for (const ev of [...kept.values()]) if (own(ev)) { kept.delete(ev.serial); n++ }
    opts.log(`the hooks module is absent: no call for ${Math.round(ABSENT_MS / 60_000)} min; let go ${n} kept ${n === 1 ? 'event' : 'events'} this server handed`)
  }

  function markFor(ev: Kept): string | undefined {
    const inChat = reported.get(ev.chat) ?? []
    const newer = (own(ev) ? inChat.filter(r => r.position > ev.position) : inChat)
      .slice().sort((a, b) => a.position - b.position).map(r => r.key)
    return newer.length ? sentAgainText(newer) : undefined
  }

  // A copy that went starts the guard while no key has been reported; one
  // that sent nothing, as one the server refused, no report could follow.
  function went(rule: Rule): void {
    if (!reportedHere && rule === 'idle' && guardSince === undefined) guardSince = now()
  }
  const notSentText = (rule: Rule, ids: number[], ev: Kept, why: string) =>
    `not sent again by the ${rule} rule: update ${ids.join(',')} chat ${ev.chat} message ${ev.key.message_id}: ${why}`

  function sendAgain(ev: Kept, rule: Rule): void {
    ev.sentAgain = true
    const mark = markFor(ev)
    if (ev.item) {
      const t = now()
      const meta = { ...ev.item.meta }
      if (mark) meta.sent_again = mark
      // A first event handed while its file work still ran promises a late
      // event in retrying_ids only for the messages whose late event has not
      // gone, read now, each member's line keeping retrying_until only then.
      const done = (ev.item.done ?? []).map(s => {
        if (s.retrying_until === undefined || !opts.lateGone?.(s.update_id)) return { ...s, handed: t }
        const { retrying_until: _, ...rest } = s
        return { ...rest, handed: t }
      })
      if (meta.retrying_ids !== undefined) {
        const still = done.filter(s => s.retrying_until !== undefined && s.message_id !== undefined)
        delete meta.retrying_ids
        delete meta.retrying_until
        if (still.length > 0) {
          meta.retrying_ids = still.map(s => s.message_id!).join(',')
          meta.retrying_until = new Date(Math.max(...still.map(s => s.retrying_until!))).toISOString()
        }
      }
      const copy: Inbound = { ...ev.item, meta, done, resend: ev.serial }
      // Its sender no longer admitted: nothing went, and it waits no more.
      const why = opts.resend(copy)
      if (why) {
        kept.delete(ev.serial)
        opts.log(notSentText(rule, ev.updateIds, ev, why))
        return
      }
      went(rule)
      opts.log(`sent again by the ${rule} rule as the same notification: update ${ev.updateIds.join(',')} chat ${ev.chat} message ${ev.key.message_id}${mark ? ', marked sent_again' : ''}`)
      return
    }
    ev.mark = mark
    // Each member goes on its own; one rebuilt from the record that sent
    // nothing, its sender no longer admitted or its stored update holding no
    // file, has no copy on its way, and it waits no more. One line per reason.
    const unsent = new Map<string, number[]>()
    for (const line of ev.record ?? []) {
      copying.add(line.update_id)
      const why = opts.replay(line)
      if (why) {
        copying.delete(line.update_id)
        unsent.set(why, [...(unsent.get(why) ?? []), line.update_id])
      }
    }
    if (unsent.size > 0) {
      const gone = [...unsent.values()].flat()
      ev.updateIds = ev.updateIds.filter(id => !gone.includes(id))
      ev.record = ev.record?.filter(l => !gone.includes(l.update_id))
      for (const [why, ids] of unsent) opts.log(notSentText(rule, ids, ev, why))
      if (ev.updateIds.length === 0) {
        kept.delete(ev.serial)
        return
      }
    }
    went(rule)
    opts.log(`sent again by the ${rule} rule through its handler: update ${ev.updateIds.join(',')} chat ${ev.chat} message ${ev.key.message_id}${mark ? ', marked sent_again' : ''}`)
  }

  // The moment the next read falls due, or none: an event's 24 hours, the
  // announcement window's end for this server's own events while the module
  // is silent, and, while the module is present, the moment its presence
  // lapses and, while it says the session is idle, the guard's 30 s and each
  // event's idle deadline. Each is one tick() settles.
  function due(): number | undefined {
    let at = Infinity
    for (const ev of kept.values()) at = Math.min(at, ev.sent + KEEP_MS)
    if (!alive() && [...kept.values()].some(own)) at = Math.min(at, startedAt + ANNOUNCE_MS)
    if (present()) at = Math.min(at, lastCall + ABSENT_MS)
    if (present() && turn === 'idle') {
      if (!reportedHere && guardSince !== undefined && !guardStopped) at = Math.min(at, guardSince + IDLE_MS)
      if (!guardStopped) for (const ev of kept.values()) if (!ev.sentAgain) at = Math.min(at, Math.max(ev.handed, firstCall!, idleSince) + IDLE_MS)
    }
    return at === Infinity ? undefined : at
  }
  let armed: { at: number; handle: unknown } | undefined
  function arm(): void {
    const timer = opts.timer
    if (!timer) return
    const at = due()
    if (armed?.at === at) return
    if (armed) timer.clear(armed.handle)
    armed = undefined
    if (at === undefined) return
    armed = { at, handle: timer.set(() => { armed = undefined; tick() }, Math.max(0, at - now())) }
  }

  // The idle rule, the guard and what leaves, read now.
  function tick(): void {
    const t = now()
    for (const ev of [...kept.values()]) if (t - ev.sent >= KEEP_MS) kept.delete(ev.serial)
    if (!alive() && t - startedAt >= ANNOUNCE_MS) for (const ev of [...kept.values()]) if (own(ev)) kept.delete(ev.serial)
    readAbsence(t)
    if (present() && turn === 'idle') {
      if (!reportedHere && guardSince !== undefined && !guardStopped && t - guardSince >= IDLE_MS) {
        guardStopped = true
        opts.log(`the idle rule stops: no event was reported taken since the start, ${Math.round(IDLE_MS / 1000)} s after a copy`)
      }
      if (!guardStopped) {
        for (const ev of [...kept.values()].sort((a, b) => a.position - b.position)) {
          if (ev.sentAgain) continue
          if (t - Math.max(ev.handed, firstCall!, idleSince) >= IDLE_MS) sendAgain(ev, 'idle')
        }
      }
    }
    arm()
  }

  // The session's word for one event: a taken line for each update id it
  // covers, and it leaves.
  function close(ev: Kept): void {
    const key = keyArray(ev.key)
    for (const id of ev.updateIds) opts.taken(id, key)
    kept.delete(ev.serial)
    reported.set(ev.chat, [...(reported.get(ev.chat) ?? []), { position: ev.position, key: ev.key }].slice(-KEEP_CAP))
  }

  return {
    // The record as the polling server read it at start, before the replay
    // hands anything in: an earlier server's awaiting events, each kept at a
    // position before every one of this server's own, in the record's order,
    // and not sent at start.
    load(record: AwaitingEvent[]): void {
      let n = 0
      for (const a of record) {
        const key = keyFromArray(a.key)
        if (!key) continue
        keep({
          id: keyId(key), key, chat: key.chat_id, updateIds: a.lines.map(l => l.update_id), position: ++positions,
          handed: 0, sent: Math.min(...a.lines.map(l => l.start.sent)), sentAgain: false, record: a.lines,
        })
        n++
      }
      if (n) opts.log(`kept ${n} ${n === 1 ? 'event' : 'events'} an earlier server handed that the session has not yet reported taken`)
      arm()
    },

    // Before deliver writes an item: its place, and for a copy through a
    // handler the mark it carries.
    plan(item: Inbound): Plan | undefined {
      if (item.resend !== undefined) return { kind: 'same', serial: item.resend }
      const ids = (item.done ?? []).map(s => s.update_id)
      if (ids.length === 0) return undefined
      const copies = ids.filter(id => copying.has(id))
      if (copies.length > 0) {
        for (const id of copies) copying.delete(id)
        const ev = [...kept.values()].find(k => k.record && k.updateIds.some(id => copies.includes(id)))
        return { kind: 'handler', ids: copies, ...(ev?.mark ? { mark: ev.mark } : {}), position: ++positions }
      }
      return { kind: 'new', position: ++positions }
    },

    // Once the pipe took the item: what is kept, and the key each of its done
    // lines carries, or none.
    handed(item: Inbound, plan: Plan | undefined): (seed: DoneSeed) => KeyArray | undefined {
      const none = () => undefined
      if (!plan) return none
      const key = keyOf(item.meta)
      if (!key) return none
      const t = now()
      readAbsence(t)
      if (plan.kind === 'same') {
        const ev = kept.get(plan.serial)
        return ev && writesKey() ? () => keyArray(ev.key) : none
      }
      if (plan.kind === 'handler') {
        const ev = [...kept.values()].find(k => k.record && k.updateIds.some(id => plan.ids.includes(id)))
        // The session reported the event while its copy was on its way.
        if (!ev) return none
        ev.updateIds = ev.updateIds.filter(id => !plan.ids.includes(id))
        ev.record = ev.record?.filter(l => !plan.ids.includes(l.update_id))
        if (ev.updateIds.length === 0) kept.delete(ev.serial)
        const id = keyId(key)
        keep({
          id, key, chat: key.chat_id, updateIds: plan.ids,
          // The place of the first notification that carried its key.
          position: id === ev.id ? ev.position : plan.position,
          handed: t, sent: ev.sent, sentAgain: true, item,
        })
        arm()
        return () => keyArray(key)
      }
      // This server's own, kept in the announcement window before the
      // module's first call, and after it while the module is present.
      if (!(present() || (!alive() && t - startedAt < ANNOUNCE_MS))) return none
      const ts = Date.parse(key.ts)
      keep({
        id: keyId(key), key, chat: key.chat_id, updateIds: (item.done ?? []).map(s => s.update_id),
        position: plan.position, handed: t, sent: Number.isFinite(ts) ? ts : t, sentAgain: false, item,
      })
      arm()
      return writesKey() ? () => keyArray(key) : none
    },

    // The module's call: its keys, in row order, and its turn state. Answers
    // how many reported tags closed an event.
    call(keys: Key[], state: Turn): number {
      const t = now()
      readAbsence(t)
      if (firstCall === undefined) {
        firstCall = t
        opts.log(`the hooks module's first sign of life: ${keys.length} ${keys.length === 1 ? 'key' : 'keys'} reported, turn ${state}`)
      } else if (absent) {
        // Back after an absence: its return counts as its first call for the
        // idle rule, so no time of the gap counts.
        absent = false
        firstCall = t
        opts.log(`the hooks module is back: ${keys.length} ${keys.length === 1 ? 'key' : 'keys'} reported, turn ${state}`)
      }
      lastCall = t
      if (turn === 'running' && state === 'idle') idleSince = t
      turn = state
      let n = 0
      let highest = -Infinity
      for (const key of keys) {
        const id = keyId(key)
        const ev = [...kept.values()].filter(k => k.id === id).sort((a, b) => a.position - b.position)[0]
        if (ev) {
          highest = Math.max(highest, ev.position)
          close(ev)
          n++
          continue
        }
        // Not kept: the oldest awaiting event of the record with its key.
        const rec = opts.awaiting().find(a => a.keyId === id)
        if (rec) {
          for (const l of rec.lines) opts.taken(l.update_id, rec.key)
          n++
        }
      }
      if (keys.length > 0 && !reportedHere) reportedHere = true
      if (keys.length > 0) {
        guardSince = undefined
        if (guardStopped) {
          guardStopped = false
          opts.log('the idle rule is on again: the hooks module reported an event taken')
        }
      }
      // Each kept event before the highest position reported, not yet sent
      // again, was never queued.
      if (highest > -Infinity) {
        for (const ev of [...kept.values()].filter(k => k.position < highest && !k.sentAgain).sort((a, b) => a.position - b.position)) sendAgain(ev, 'in order')
      }
      arm()
      return n
    },

    // The idle rule, the guard and what leaves, read now; the armed timer
    // calls it at each moment one falls due.
    tick,

    // What the server keeps, for its tests.
    kept: () => [...kept.values()].sort((a, b) => a.position - b.position).map(ev => ({
      key: ev.key, updateIds: [...ev.updateIds], position: ev.position, sentAgain: ev.sentAgain, own: own(ev),
    })),
    alive,
  }
}
export type Taken = ReturnType<typeof createTaken>
