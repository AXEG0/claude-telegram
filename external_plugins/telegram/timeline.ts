#!/usr/bin/env bun
// What the bot did over a time window: every call to Telegram but a poll, every
// server log line and every arrival the record of arrivals holds, by time,
// from every server that wrote to the state folder (records.ts). A summary
// comes first: calls per kind and outcome, the writes Telegram left
// unanswered, failed polls, stalls, the arrivals the pipe to Claude Code did
// not take, the longest delay and the bot's message ids by sequence. It prints
// no message's words from the record of arrivals, each server log line as the
// server wrote it, reads only, writes nothing, calls nothing, and prints to
// stdout alone, a usage error included. Node's built-ins and the plugin's own
// modules that carry none, so it runs with no install.
//
//   bun timeline.ts [--state <folder>] [--from <UTC time>] [--to <UTC time>] [--hours <n>] [--chat <id or @name>]...
import { awaitingEvents, NOT_HANDED, type ArrivalEntry, type ArrivalLine } from './arrivals.ts'
import { kindOf } from './calls.ts'
import { FLOOD_LINE, neverLeft } from './flood.ts'
import { CONFLICT, OPENED_CHAT, POLL_FAILED, POLLING_ERROR, readOpenedChat, SHUTTING_DOWN } from './log.ts'
import { parseTime, readArrivals, readLogs, type CallLine, type FileInfo, type LogLine, type RecordsIo } from './records.ts'
import { isAnswer, isWrite, readStallLine, STALL_CLOSED, STALL_NOT_HANDED, STALL_OPENED, type StallRead } from './stall.ts'
import { stateDir } from './typing.ts'

const HOUR_MS = 3600_000
const DAY_MS = 24 * HOUR_MS
// A server whose call record and log both end this long before the run has
// stopped: a live server with an open stall writes a probe's call line at
// least every 90 s or so.
const STOPPED_MS = 2 * 60_000
const PREFIX = 'telegram channel: '
// A supergroup's or a channel's number is below this; every other negative
// number is a basic group's (TDLib's ZERO_CHANNEL_ID).
const CHANNEL_BOUND = -1_000_000_000_000

const iso = (t: number) => new Date(t).toISOString()
// Telegram's own times are whole seconds.
const tgIso = (t: number) => iso(t).replace('.000Z', 'Z')
const secs = (ms: number) => (ms / 1000).toFixed(1)

// Which message id sequence a chat's messages take: one for every private
// chat and basic group, a @name being another bot's private chat, and one of
// its own for each supergroup or channel.
export function sequenceOf(chat: string): string {
  if (chat.startsWith('@')) return 'common'
  const n = Number(chat)
  return Number.isFinite(n) && n < CHANNEL_BOUND ? chat : 'common'
}
const privateChat = (chat: string) => /^\d+$/.test(chat)

// A call that left: at less how long it took.
const leftAt = (l: CallLine) => l.t - (typeof l.ms === 'number' && Number.isFinite(l.ms) ? l.ms : 0)
// A request that never left: its connection refused or its host's name not
// found, by the rule a reply's verdict reads (flood.ts).
const neverLeftCall = (l: CallLine) => l.ok === null && typeof l.error === 'string' && l.error.startsWith('HttpError/') && neverLeft(l.error.slice('HttpError/'.length))
// A write Telegram left unanswered: no answer or a 5xx, one that never left
// aside.
const unanswered = (l: CallLine) => isWrite(l.call) && !isAnswer({ call: l.call, ms: l.ms ?? 0, ok: l.ok, error_code: l.error_code }) && !neverLeftCall(l)
// A call that makes a message: a send, typing aside.
const makesMessage = (call: string) => call.startsWith('send') && call !== 'sendChatAction'
const idsOf = (l: CallLine) => (Array.isArray(l.message_ids) ? l.message_ids : typeof l.message_id === 'number' ? [l.message_id] : []).filter(id => Number.isSafeInteger(id) && id !== 0)

// What an arrival is, from its start line's update alone: its kind, chat,
// message, whether it has a time of its own, and a bot sender's number and
// name. Never its words.
type Update = { kind: string; chat?: string; message?: number; own: boolean; newMessage: boolean; bot?: { id: string; name: string } }
function readUpdate(u: unknown): Update {
  const up = (u && typeof u === 'object' ? u : {}) as Record<string, any>
  const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined)
  const chatOf = (m: any) => (num(m?.chat?.id) !== undefined ? String(m.chat.id) : undefined)
  const botOf = (from: any) => (from?.is_bot === true && num(from.id) !== undefined && typeof from.username === 'string'
    ? { id: String(from.id), name: `@${from.username.toLowerCase()}` } : undefined)
  if (up.message) return { kind: 'message', chat: chatOf(up.message), message: num(up.message.message_id), own: true, newMessage: true, bot: botOf(up.message.from) }
  if (up.edited_message) return { kind: 'edit', chat: chatOf(up.edited_message), message: num(up.edited_message.message_id), own: true, newMessage: false, bot: botOf(up.edited_message.from) }
  if (up.message_reaction) return { kind: 'reaction', chat: chatOf(up.message_reaction), message: num(up.message_reaction.message_id), own: true, newMessage: false, bot: botOf(up.message_reaction.user) }
  if (up.callback_query) {
    const q = up.callback_query
    const perm = typeof q.data === 'string' && q.data.startsWith('perm:')
    return { kind: perm ? 'permission' : 'press', chat: chatOf(q.message), message: num(q.message?.message_id), own: false, newMessage: false, bot: botOf(q.from) }
  }
  const key = Object.keys(up).find(k => k !== 'update_id')
  return { kind: key ?? 'unknown', own: true, newMessage: false }
}

// The marks a server log line gets, by its opening words after the prefix.
function markOf(text: string): string | undefined {
  const t = text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text
  if (t.startsWith(POLL_FAILED)) return 'failed poll'
  if (t.startsWith(CONFLICT)) return 'conflict'
  if (t.startsWith(POLLING_ERROR)) return 'polling error'
  if (t.startsWith(STALL_OPENED)) return 'stall opened'
  if (t.startsWith(STALL_CLOSED)) return 'stall closed'
  if (t.startsWith(STALL_NOT_HANDED)) return 'stall not handed'
  if (t.startsWith(SHUTTING_DOWN)) return 'shutting down'
  if (t.startsWith(OPENED_CHAT)) return 'opened chat'
  if (t.startsWith(FLOOD_LINE)) return 'flood'
  return undefined
}
const bare = (text: string) => (text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text)

type Made = { what: 'sent' | 'came in'; t: number; inWindow: boolean }
type Send = { left: number; call: string; chat: string; why: string }
type StallLog = { pid: string; t: number; read: StallRead }

export type Options = { from: number; to: number; chats?: string[]; now?: number; io?: Partial<RecordsIo>; chunk?: number }

export function timeline(dir: string, o: Options): string {
  const { from, to } = o
  const now = o.now ?? Date.now()
  const given = o.chats ?? []

  // The call record, streamed: the lines in the window, and the small sets
  // the ties, the stalls and the ids need from every line read.
  const calls: CallLine[] = []
  const silent = new Set<string>()
  const nameIds = new Map<string, Set<number>>()
  const privateIds = new Map<number, Set<string>>()
  const made = new Map<string, Map<number, Made>>()
  const missed: Send[] = []
  const lastCall = new Map<string, number>()
  const make = (seq: string, id: number, m: Made) => {
    const ids = made.get(seq) ?? new Map<number, Made>()
    made.set(seq, ids)
    const had = ids.get(id)
    if (!had || (m.inWindow && !had.inWindow)) ids.set(id, m)
  }
  const pidOf = (file: string) => /-(\d+)\.jsonl/.exec(file)?.[1] ?? '?'
  const onCall = (l: CallLine) => {
    const pid = pidOf(l.file)
    lastCall.set(pid, Math.max(lastCall.get(pid) ?? -Infinity, l.t))
    const left = leftAt(l)
    const inWindow = left < to && l.t >= from
    if (inWindow) calls.push(l)
    if (l.silent && l.ok === true && l.message_id !== undefined) silent.add(`${l.chat}/${l.message_id}`)
    const chat = l.chat
    if (chat !== undefined && l.ok === true) {
      if (chat.startsWith('@') && makesMessage(l.call)) {
        const s = nameIds.get(chat) ?? new Set<number>()
        for (const id of idsOf(l)) s.add(id)
        nameIds.set(chat, s)
      } else if (privateChat(chat)) {
        for (const id of idsOf(l)) {
          const s = privateIds.get(id) ?? new Set<string>()
          s.add(chat)
          privateIds.set(id, s)
        }
      }
    }
    if (chat !== undefined && l.ok === true && makesMessage(l.call)) {
      for (const id of idsOf(l)) make(sequenceOf(chat), id, { what: 'sent', t: l.t, inWindow })
    }
    if (chat !== undefined && makesMessage(l.call) && unanswered(l)) {
      missed.push({ left, call: l.call, chat, why: l.ok === null ? `no answer ${l.error ?? ''}`.trim() : `answered ${l.error_code}` })
    }
  }

  // The server log, streamed: the lines in the window, each server's stall
  // and shutting down lines and its last line, and the opened chat lines.
  const logs: LogLine[] = []
  const stalls: StallLog[] = []
  const shutdowns: { pid: string; t: number }[] = []
  const lastLog = new Map<string, number>()
  const ties: { name: string; id: string; how: string }[] = []
  const onLog = (l: LogLine) => {
    const pid = pidOf(l.file)
    lastLog.set(pid, Math.max(lastLog.get(pid) ?? -Infinity, l.t))
    if (l.t >= from && l.t < to) logs.push(l)
    const text = bare(l.log)
    const stall = readStallLine(text)
    if (stall) {
      stalls.push({ pid, t: l.t, read: stall })
      for (const e of stall.entries) if (e.chat !== undefined && e.bot !== undefined) ties.push({ name: `@${e.bot.replace(/^@/, '').toLowerCase()}`, id: e.chat, how: `by a ${stall.kind === 'opened' ? STALL_OPENED : stall.kind === 'closed' ? STALL_CLOSED : STALL_NOT_HANDED} line at ${l.at}` })
    } else if (text.startsWith(SHUTTING_DOWN)) shutdowns.push({ pid, t: l.t })
    else {
      const opened = readOpenedChat(text)
      if (opened) ties.push({ name: opened.name, id: opened.id, how: `by the log's opened chat line at ${l.at}` })
    }
  }

  const read = readLogs(dir, { onCall, onLog, io: o.io, chunk: o.chunk })
  const arrivals = readArrivals(dir, { io: o.io })
  // The reader hands the lines over file by file, the servers in their
  // names' order and a live file before its older .1, so a window across a
  // rotation or several servers reads them out of time order. Every part
  // below reads them by time: a call by when it left, a log line by its own.
  calls.sort((a, b) => leftAt(a) - leftAt(b))
  logs.sort((a, b) => a.t - b.t)

  // The arrivals: each update's entries whose start lines' sent lie under 24
  // hours apart read as one, so an event sent again through its handler,
  // which opens an entry of its own, counts once (Telegram gives a new update
  // an old id only after a week with none); each arrival's update read once,
  // the ties its bot senders give, and the ids its new messages hold.
  // close is its newest done or replayed line, save that a replayed line after
  // a done line that handed it on leaves that done line as close and counts
  // in refused, a copy the gate refused; late is its newest late line, and
  // owed says its first event was handed with a late event still owed.
  type Arrival = { e: ArrivalEntry; es: ArrivalEntry[]; lines: ArrivalLine[]; u: Update; first?: ArrivalLine; starts: ArrivalLine[]; close?: ArrivalLine; refused: ArrivalLine[]; late?: ArrivalLine; owed: boolean; at: number; sent?: number }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const sentOf = (e: ArrivalEntry) => num(e.lines.find(l => l.line === 'start')?.start?.sent)
  const groups: ArrivalEntry[][] = []
  const lastOf = new Map<number, ArrivalEntry[]>()
  for (const e of arrivals.entries) {
    const g = lastOf.get(e.update_id)
    const a = g ? sentOf(g[0]!) : undefined, b = sentOf(e)
    if (g && a !== undefined && b !== undefined && Math.abs(b - a) < DAY_MS) { g.push(e); continue }
    const fresh = [e]
    groups.push(fresh)
    lastOf.set(e.update_id, fresh)
  }
  const all: Arrival[] = groups.map(es => {
    const e = es[0]!
    const lines = es.flatMap(x => x.lines)
    const starts = e.lines.filter(l => l.line === 'start')
    const first = starts[0]
    const u = readUpdate(first?.start?.update)
    // A replayed line after a done line that handed the message on is a copy
    // the gate refused, never a replay: the close stays that done line.
    const newest = [...lines].reverse().find(l => l.line === 'done' || l.line === 'replayed')
    const handedBefore = newest?.line === 'replayed'
      ? lines.slice(0, lines.indexOf(newest)).reverse().find(l => l.line === 'done' && !NOT_HANDED.includes(String(l.rec.outcome)))
      : undefined
    const close = handedBefore ?? newest
    const refused = handedBefore ? lines.filter(l => l.line === 'replayed' && lines.indexOf(l) > lines.indexOf(handedBefore)) : []
    const at = num(first?.start?.arrived) ?? num(e.lines[0]!.rec.at) ?? 0
    const late = [...lines].reverse().find(l => l.line === 'late')
    return { e, es, lines, u, first, starts, close, refused, late, owed: es.some(x => x.owed), at, sent: num(first?.start?.sent) }
  })
  for (const a of all) {
    if (a.u.bot) ties.push({ name: a.u.bot.name, id: a.u.bot.id, how: `by its own message, update ${a.e.update_id}` })
    if (a.u.chat !== undefined && a.u.message !== undefined && privateChat(a.u.chat)) {
      const s = privateIds.get(a.u.message) ?? new Set<string>()
      s.add(a.u.chat)
      privateIds.set(a.u.message, s)
    }
    if (a.u.newMessage && a.u.chat !== undefined && a.u.message !== undefined && a.u.message !== 0 && a.sent !== undefined) {
      make(sequenceOf(a.u.chat), a.u.message, { what: 'came in', t: a.sent, inWindow: a.sent >= from && a.sent < to })
    }
  }
  // One message seen under both names: a send to @name given id M, and an
  // accepted call or an arrival in private chat N naming M.
  for (const [name, ids] of nameIds) {
    for (const id of ids) for (const chat of privateIds.get(id) ?? []) ties.push({ name, id: chat, how: `by message ${id}, seen under both` })
  }

  // The names each number is joined to: a name tied to one number joins it; a
  // name tied to two is joined to neither.
  const tiedTo = new Map<string, Map<string, string>>()
  for (const t of ties) {
    const m = tiedTo.get(t.name) ?? new Map<string, string>()
    if (!m.has(t.id)) m.set(t.id, t.how)
    tiedTo.set(t.name, m)
  }
  const alias = new Map<string, string>()
  for (const [name, m] of tiedTo) if (m.size === 1) alias.set(name, [...m.keys()][0]!)
  const namesOf = new Map<string, string[]>()
  for (const [name, id] of alias) namesOf.set(id, [...(namesOf.get(id) ?? []), name])
  const joined = (chat: string) => alias.get(chat) ?? chat
  const chatText = (chat: string) => {
    const id = joined(chat)
    return [id, ...(namesOf.get(id) ?? [])].join(' ')
  }
  const wanted = new Set(given.map(joined))
  const inChats = (chat: string | undefined) => !given.length || (chat !== undefined && wanted.has(joined(chat)))

  // Arrivals in the window: any of their own times in it, or got before its
  // end and closed at or after its start, or not closed yet. An owed entry is
  // not closed until its late line; a closed one, at its newest closing line.
  const timesOf = (a: Arrival) => [a.sent, ...a.lines.map(l => (l.line === 'start' ? l.start?.arrived : l.rec.at))].filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
  const atOf = (l: ArrivalLine | undefined) => (typeof l?.rec.at === 'number' ? l.rec.at : undefined)
  const closeAt = (a: Arrival) => {
    if (a.owed) return undefined
    const ts = [atOf(a.late), atOf(a.close)].filter((t): t is number => t !== undefined)
    return ts.length ? Math.max(...ts) : undefined
  }
  const arrivalsIn = all.filter(a => {
    if (timesOf(a).some(t => t >= from && t < to)) return true
    if (!a.first) return false
    const c = closeAt(a)
    return a.at < to && (c === undefined || c >= from)
  })
  const shownArrivals = arrivalsIn.filter(a => inChats(a.u.chat))

  const out: string[] = []
  // The head: the files, how far each record reaches, the window, the ties.
  out.push(`state folder: ${dir}`)
  const notParsed = read.skipped + arrivals.files.reduce((n, f) => n + f.skipped, 0)
  for (const f of arrivals.files) {
    if (f.absent) { out.push(`  ${f.name}: none`); continue }
    if (f.unreadable) { out.push(`  ${f.name}: unreadable, skipped`); continue }
    const whole = (f.name === 'arrivals.jsonl.1' || arrivals.files[0]!.absent) && arrivals.wholeFrom !== undefined ? `, whole from ${iso(arrivals.wholeFrom)}` : ''
    out.push(`  ${f.name}: ${f.lines} lines, ${f.skipped} not parsed, ${f.first !== undefined ? iso(f.first) : '-'} to ${f.last !== undefined ? iso(f.last) : '-'}${whole}`)
  }
  const rotatedLate = (f: FileInfo) => f.name.endsWith('.1') && f.firstT !== undefined && f.firstT > from
  const meets = (f: FileInfo) => f.firstT !== undefined && f.lastT !== undefined && f.firstT < to && f.lastT >= from
  const others = { n: 0, skipped: 0 }
  for (const f of read.files) {
    if (f.unreadable) out.push(`  ${f.name}: unreadable, skipped`)
    else if (meets(f) || rotatedLate(f)) out.push(`  ${f.name}: ${f.lines} lines, ${f.skipped} not parsed, ${f.first ?? '-'} to ${f.last ?? '-'}${f.version ? `, version ${f.version}` : ''}`)
    else { others.n++; others.skipped += f.skipped }
  }
  if (others.n) out.push(`  other files: ${others.n}, none meeting the window, ${others.skipped} ${others.skipped === 1 ? 'line' : 'lines'} not parsed among them`)
  const lostIn = calls.reduce((n, l) => n + (typeof l.lost === 'number' && Number.isFinite(l.lost) ? l.lost : 0), 0)
  out.push(`  lines not parsed: ${notParsed}; call lines lost: ${read.lost}`)
  out.push(`window: ${tgIso(from)} to ${tgIso(to)}${given.length ? `, chat ${given.map(chatText).join(', ')}` : ', every chat'}`)
  // Warnings: rotation, compaction and the sweep cutting the window, and
  // call lines lost in it.
  for (const f of read.files.filter(rotatedLate)) out.push(`  warning: ${f.name.slice(0, -2)} rotated; its kept lines start ${f.first}, after the window's start`)
  if (arrivals.wholeFrom !== undefined && arrivals.wholeFrom > from) out.push(`  warning: the record of arrivals is whole only from ${iso(arrivals.wholeFrom)}, after the window's start`)
  for (const [kind, words] of [['calls', 'call record'], ['server', 'server log']] as const) {
    const firsts = read.files.filter(f => f.kind === kind && f.firstT !== undefined).map(f => f.firstT!)
    const oldest = firsts.length ? Math.min(...firsts) : undefined
    if (oldest === undefined || oldest > from) out.push(`  warning: the window starts before the ${words}'s oldest line${oldest !== undefined ? `, ${iso(oldest)}` : ', which holds none'}; the turn-end hook deletes log files untouched for a week`)
  }
  if (lostIn) out.push(`  warning: ${lostIn} call ${lostIn === 1 ? 'line' : 'lines'} lost in the window`)
  const seenNames = new Set<string>()
  for (const l of calls) if (l.chat?.startsWith('@')) seenNames.add(l.chat)
  for (const name of given) if (name.startsWith('@')) seenNames.add(name)
  const chatLines: string[] = []
  for (const [name, m] of [...tiedTo].sort()) {
    if (m.size === 1) { const [[id, how]] = [...m] as [[string, string]]; chatLines.push(`  ${name} is ${id}, ${how}`) }
    else chatLines.push(`  ${name} is tied to ${[...m.keys()].join(' and ')}, so joined to neither`)
  }
  for (const name of [...seenNames].sort()) if (!tiedTo.has(name)) chatLines.push(`  ${name}: no record ties it to a number, read as a chat of its own`)
  if (chatLines.length) out.push('chats:', ...chatLines)

  // The summary.
  const list = silent
  const kind = (l: CallLine) => kindOf(l, list)
  const mine = calls.filter(l => given.length ? l.chat !== undefined && inChats(l.chat) : true)
  const per = new Map<string, { ok: number; refused: Map<string, number>; none: number }>()
  for (const l of mine) {
    const k = kind(l)
    const c = per.get(k) ?? { ok: 0, refused: new Map(), none: 0 }
    if (l.ok === true) c.ok++
    else if (l.ok === false) { const r = l.not_modified ? '400 not modified' : String(l.error_code ?? '?'); c.refused.set(r, (c.refused.get(r) ?? 0) + 1) }
    else c.none++
    per.set(k, c)
  }
  out.push(`calls in the window${given.length ? `, chat ${given.map(chatText).join(', ')}` : ', every chat'}: accepted, refused by code, no answer`)
  for (const [k, c] of [...per].sort()) out.push(`  ${k}: ${c.ok} accepted, ${[...c.refused].map(([r, n]) => `${n} ${r}`).join(', ') || '0 refused'}, ${c.none} no answer`)
  if (!per.size) out.push('  none')
  if (given.length) {
    const outside = calls.filter(l => !(l.chat !== undefined && inChats(l.chat)))
    const tally = (ls: CallLine[]) => `${ls.length} calls, ${ls.filter(l => l.ok === true).length} accepted, ${ls.filter(l => l.ok === false).length} refused, ${ls.filter(l => l.ok === null).length} no answer`
    out.push(`  other chats: ${tally(outside.filter(l => l.chat !== undefined))}`)
    out.push(`  no chat: ${tally(outside.filter(l => l.chat === undefined))}`)
  }
  // Writes Telegram left unanswered, in the window and the chats read or
  // naming none: one by one, but typing and the list's edits per chat, and
  // setMyCommands, as a count with the first and the last.
  const why = (l: CallLine) => (l.ok === null ? `no answer ${l.error ?? ''}`.trim() : `answered ${l.error_code}`)
  out.push('writes Telegram left unanswered:')
  const counted = new Map<string, number[]>()
  const unans: string[] = []
  for (const l of calls) {
    if (!unanswered(l) || !(l.chat === undefined || inChats(l.chat))) continue
    const k = kind(l)
    if (k === 'sendChatAction' || k === 'editMessageText (list)' || k === 'setMyCommands') {
      const key = l.chat === undefined ? k : `${k} chat ${chatText(l.chat)}`
      counted.set(key, [...(counted.get(key) ?? []), leftAt(l)])
    } else unans.push(`  ${iso(leftAt(l))} ${k}${l.chat !== undefined ? ` chat ${chatText(l.chat)}` : ''}: ${why(l)}, ${l.ms ?? '?'} ms`)
  }
  for (const [key, ts] of [...counted].sort()) unans.push(`  ${key}: ${ts.length}, first left ${iso(Math.min(...ts))}, last ${iso(Math.max(...ts))}`)
  out.push(...(unans.length ? unans : ['  none']))
  // Failed polls, conflicts and the poll loop's other errors.
  const tallies = { 'failed polls': [] as number[], conflicts: [] as number[], 'polling errors': [] as number[] }
  for (const l of logs) {
    const m = markOf(l.log)
    if (m === 'failed poll') tallies['failed polls'].push(l.t)
    else if (m === 'conflict') tallies.conflicts.push(l.t)
    else if (m === 'polling error') tallies['polling errors'].push(l.t)
  }
  out.push(Object.entries(tallies).map(([k, ts]) => `${k}: ${ts.length}${ts.length ? `, first ${iso(ts[0]!)}, last ${iso(ts.at(-1)!)}` : ''}`).join('; '))
  // Stalls: each opened line paired with its server's next close line.
  out.push('stalls:')
  const stallOut: string[] = []
  const byServer = new Map<string, StallLog[]>()
  for (const s of stalls) byServer.set(s.pid, [...(byServer.get(s.pid) ?? []), s])
  for (const [pid, ss] of [...byServer].sort()) {
    ss.sort((a, b) => a.t - b.t)
    for (let i = 0; i < ss.length; i++) {
      const open = ss[i]!
      if (open.read.kind !== 'opened') continue
      const close = ss.slice(i + 1).find(s => s.read.kind !== 'opened')
      const nextOpen = ss.slice(i + 1).find(s => s.read.kind === 'opened')
      const closing = close && (!nextOpen || close.t <= nextOpen.t) ? close : undefined
      if (open.t >= to || (closing && closing.t < from)) continue
      const before = open.t < from ? ', before the window' : ''
      let tail: string
      if (closing) {
        const r = closing.read
        tail = `${r.kind === 'closed' ? 'closed' : 'its event not handed to Claude'} ${iso(closing.t)}, until ${r.until ?? '?'}, by ${r.closed_by ?? '?'}, ${r.probe ? 'the probe' : 'not the probe'}; ${r.entries.length} ${r.entries.length === 1 ? 'send' : 'sends'}`
      } else {
        const last = Math.max(lastCall.get(pid) ?? -Infinity, lastLog.get(pid) ?? -Infinity)
        // A stall whose server's last line came before the window was over
        // before it, as a call that settled before it is.
        if (last < from) continue
        const shut = shutdowns.some(s => s.pid === pid && s.t >= open.t)
        const quiet = (lastCall.get(pid) ?? -Infinity) < now - STOPPED_MS && (lastLog.get(pid) ?? -Infinity) < now - STOPPED_MS
        tail = shut || quiet
          ? `ended with its server: its last line is at ${iso(last)}; a restart loses the record`
          : `still open; its server's last line is at ${iso(last)}`
      }
      stallOut.push(`  server ${pid}: since ${open.read.since ?? '?'}, opened ${iso(open.t)}${before}; ${tail}`)
    }
  }
  out.push(...(stallOut.length ? stallOut : ['  none']))
  // Arrivals: taken by the pipe to Claude Code, by outcome, and not.
  // An entry with a late line counts by it: taken under its outcome, but for
  // not admitted, which handed nothing on. An owed entry is on its way.
  const handed = (a: Arrival) => a.close?.line === 'done' && a.close.rec.outcome !== 'not replayed' && a.close.rec.outcome !== 'not delivered'
  const lateHanded = (a: Arrival) => a.late !== undefined && a.late.rec.outcome !== 'not admitted'
  const taken = new Map<string, number>()
  const notTaken: string[] = []
  const onWay: string[] = []
  const what = (a: Arrival) => `update ${a.e.update_id} chat ${a.u.chat !== undefined ? chatText(a.u.chat) : '-'} message ${a.u.message ?? '-'} ${kindName(a)}`
  // Taken by the session, where the hooks module reports: an arrival with a
  // taken line, or one of whose events still awaits the session by the
  // record's reading, among those taken by the pipe. An arrival with no key
  // on any line counts in neither.
  const keyed = (a: Arrival) => a.lines.some(l => l.line === 'taken' || ((l.line === 'done' || l.line === 'late') && l.rec.key !== undefined))
  const sessionTook = (a: Arrival) => a.lines.some(l => l.line === 'taken')
  const awaits = (a: Arrival) => awaitingEvents(a.es.at(-1)!).length > 0
  const reports = shownArrivals.some(keyed)
  let sessionN = 0
  const bySession = (a: Arrival) => {
    if (keyed(a) && sessionTook(a) && !awaits(a)) sessionN++
    else if (keyed(a)) notTaken.push(`  ${what(a)}: not taken by the session`)
  }
  const owedUntil = (a: Arrival) => { const u = a.es.find(x => x.owed)?.closer?.rec.retrying_until; return typeof u === 'number' ? iso(u) : '?' }
  for (const a of shownArrivals) {
    if (a.owed) { onWay.push(`  ${what(a)}: on its way, a late event owed until ${owedUntil(a)}`); continue }
    if (a.late) {
      if (lateHanded(a)) { const k = String(a.late.rec.outcome); taken.set(k, (taken.get(k) ?? 0) + 1); bySession(a) }
      else notTaken.push(`  ${what(a)}: late ${String(a.late.rec.outcome)}`)
      continue
    }
    if (handed(a)) { const k = String(a.close!.rec.outcome); taken.set(k, (taken.get(k) ?? 0) + 1); bySession(a); continue }
    const how = !a.close ? 'no closing line' : a.close.line === 'replayed' ? 'replayed, not handed' : String(a.close.rec.outcome)
    notTaken.push(`  ${what(a)}: ${how}`)
  }
  const tookN = [...taken.values()].reduce((n, v) => n + v, 0)
  out.push(`arrivals: ${shownArrivals.length}, ${tookN} taken by the pipe to Claude Code${taken.size ? ` (${[...taken].sort().map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}${reports ? `, ${sessionN} taken by the session` : ''}${onWay.length ? `, ${onWay.length} on their way` : ''}, ${notTaken.length} not`)
  out.push(...onWay, ...notTaken)
  const cameIn = shownArrivals.filter(a => a.sent !== undefined && a.sent >= from && a.sent < to).length
  const replays = shownArrivals.filter(a => a.starts.length > 1 || a.close?.line === 'replayed').length
  // Sent again: an arrival of more than one entry, or one entry with two hand-on
  // lines of one kind, done or late, outside the outcomes that hand nothing on.
  const handOns = (e: ArrivalEntry, kind: string) => e.lines.filter(l => (l.line as string) === kind && !NOT_HANDED.includes(String(l.rec.outcome))).length
  const again = shownArrivals.filter(a => a.es.length > 1 || a.es.some(e => handOns(e, 'done') > 1 || handOns(e, 'late') > 1)).length
  out.push(`  came in, sent in the window: ${cameIn}; replayed: ${replays}${reports ? `; sent again: ${again}` : ''}`)
  const delays = shownArrivals.filter(a => a.u.own && a.sent !== undefined && a.first).map(a => ({ a, d: a.at - a.sent! }))
  const longest = delays.reduce<typeof delays[number] | undefined>((m, x) => (!m || x.d > m.d ? x : m), undefined)
  out.push(`  longest delay: ${longest ? `${secs(longest.d)} s, update ${longest.a.e.update_id}` : 'none'}`)

  // Message ids, by sequence, every chat whatever --chat names.
  const madeAt = (m: Made) => (m.what === 'sent' ? `sent, settled ${iso(m.t)}` : `came in, Telegram's time ${tgIso(m.t)}`)
  const bound = (m: Made) => (m.what === 'sent' ? m.t : m.t + 1000)
  for (const seq of [...made.keys()].sort((a, b) => (a === 'common' ? -1 : b === 'common' ? 1 : a < b ? -1 : 1))) {
    const ids = made.get(seq)!
    const inWin = [...ids].filter(([, m]) => m.inWindow).map(([id]) => id).sort((a, b) => a - b)
    if (!inWin.length) continue
    const lo = inWin[0]!, hi = inWin.at(-1)!
    out.push(`message ids, ${seq === 'common' ? 'private chats and basic groups, one sequence' : `chat ${seq}, its own sequence`}: ${lo} to ${hi}`)
    out.push(`  sent: ${inWin.filter(id => ids.get(id)!.what === 'sent').join(', ') || 'none'}`)
    out.push(`  arrived: ${inWin.filter(id => ids.get(id)!.what === 'came in').join(', ') || 'none'}`)
    const outside: string[] = []
    const runs: string[] = []
    let id = lo
    while (id <= hi) {
      const m = ids.get(id)
      if (m) { if (!m.inWindow) outside.push(`${id} (${madeAt(m)})`); id++; continue }
      const a = id
      while (id <= hi && !ids.has(id)) id++
      const b = id - 1
      const before = ids.get(a - 1)!, after = ids.get(b + 1)!
      const sends = missed.filter(s => sequenceOf(s.chat) === seq && s.left < bound(after)).sort((x, y) => x.left - y.left)
      const sendText = (s: Send) => `${iso(s.left)} ${s.call} chat ${chatText(s.chat)}`
      const offered = !sends.length ? 'none'
        : sends.length <= 3 ? `${sends.length}, ${sends.map(sendText).join('; ')}`
        : `${sends.length}, the earliest left ${iso(sends[0]!.left)}; the latest three: ${sends.slice(-3).map(sendText).join('; ')}`
      runs.push(`${a === b ? a : `${a}-${b}`} (after ${a - 1} ${madeAt(before)}, before ${b + 1} ${madeAt(after)}; sends left unanswered that left before it: ${offered})`)
    }
    if (outside.length) out.push(`  held only by a record outside the window: ${outside.join(', ')}`)
    out.push(`  accounted for by no record: ${runs.join('; ') || 'none'}`)
  }

  // The timeline: every line in the window, by time.
  out.push('timeline:')
  const rows: { t: number; text: string }[] = []
  for (const l of calls) {
    if (!(l.chat === undefined || inChats(l.chat))) continue
    const left = leftAt(l)
    const ids = idsOf(l)
    const res = l.ok === true ? `ok${ids.length ? `, message${ids.length > 1 ? 's' : ''} ${ids.join(', ')}` : ''}`
      : l.ok === false ? `refused ${l.error_code ?? '?'}${l.not_modified ? ' not modified' : ''}${l.retry_after !== undefined ? `, wait ${l.retry_after} s` : ''}`
      : `no answer ${l.error ?? ''}`.trim() + (neverLeftCall(l) ? ', never left' : '')
    const settled = l.t - left >= 1000 ? `, settled ${l.at}` : ''
    rows.push({ t: left, text: `${iso(left)} call ${pidOf(l.file)} ${kind(l)}${l.chat !== undefined ? ` chat ${chatText(l.chat)}` : ''}: ${res}, ${l.ms ?? '?'} ms${settled}${l.silent ? ', silent' : ''}${l.lost ? `, lost ${l.lost}` : ''}` })
  }
  for (const l of logs) {
    const m = markOf(l.log)
    rows.push({ t: l.t, text: `${l.at} log  ${pidOf(l.file)} ${m ? `[${m}] ` : ''}${l.log.split('\n').join('\n    ')}` })
  }
  for (const a of shownArrivals) {
    const parts: string[] = []
    if (!a.first) parts.push('no start line')
    else if (!a.u.own) parts.push('no time of its own')
    else if (a.sent !== undefined) parts.push(`sent ${tgIso(a.sent)}, delay ${secs(a.at - a.sent)} s`)
    for (const s of a.starts.slice(1)) parts.push(`replayed ${iso(Number(s.start?.arrived))}`)
    for (const r of a.e.lines.filter(l => l.line === 'result')) parts.push(`result ${String(r.rec.outcome)}`)
    for (const x of a.es.slice(1)) {
      const s = x.lines.find(l => l.line === 'start')
      parts.push(`sent again ${s ? iso(Number(s.start?.arrived)) : '?'}`)
    }
    for (const r of a.refused) parts.push(`a copy refused ${typeof r.rec.at === 'number' ? iso(r.rec.at) : '?'}, nothing handed`)
    for (const t of a.lines.filter(l => l.line === 'taken')) parts.push(`taken by the session ${typeof t.rec.at === 'number' ? iso(t.rec.at) : '?'}`)
    const c = a.close
    const ct = atOf(c)
    const closing = !c ? (a.late ? 'no done line' : 'no closing line')
      : c.line === 'replayed' ? `${ct !== undefined ? iso(ct) : '?'} replayed, not handed`
      : handed(a) ? `handed ${ct !== undefined ? iso(ct) : '?'}, ${String(c.rec.outcome)}${typeof c.rec.reason === 'string' ? `: ${c.rec.reason}` : ''}`
      : `closed ${ct !== undefined ? iso(ct) : '?'}, ${String(c.rec.outcome)}${typeof c.rec.reason === 'string' ? `: ${c.rec.reason}` : ''}`
    // An owed entry, still on its way; a closed one, its late line's time and outcome.
    const lt = atOf(a.late)
    const later = a.owed ? `; on its way, a late event owed until ${owedUntil(a)}`
      : a.late ? `; late ${lt !== undefined ? iso(lt) : '?'}, ${String(a.late.rec.outcome)}${lateHanded(a) ? '' : ', not handed'}`
      : ''
    rows.push({ t: a.at, text: `${iso(a.at)} in   ${what(a)}: ${parts.join(', ')}; ${closing}${later}` })
  }
  rows.sort((a, b) => a.t - b.t)
  out.push(...rows.map(r => r.text))
  return out.join('\n') + '\n'

  function kindName(a: Arrival): string {
    const k = a.close?.line === 'done' ? a.close.rec.kind : undefined
    return typeof k === 'string' ? k : a.u.kind
  }
}

const USAGE = 'usage: bun timeline.ts [--state <folder>] [--from <UTC time>] [--to <UTC time>] [--hours <n>] [--chat <id or @name>]...\n'

if (import.meta.main) {
  const args = process.argv.slice(2)
  const chats: string[] = []
  let dir = stateDir()
  let from: number | undefined
  let to: number | undefined
  let hours: number | undefined
  const usage = () => { process.stdout.write(USAGE); process.exit(1) }
  for (let i = 0; i < args.length; i++) {
    const v = args[i + 1]
    if (args[i] === '--state' && v) { dir = v; i++ }
    else if (args[i] === '--chat' && v) { chats.push(v.startsWith('@') ? v.toLowerCase() : v); i++ }
    else if (args[i] === '--from' && v && parseTime(v) !== undefined) { from = parseTime(v); i++ }
    else if (args[i] === '--to' && v && parseTime(v) !== undefined) { to = parseTime(v); i++ }
    else if (args[i] === '--hours' && v && Number.isFinite(Number(v)) && Number(v) > 0) { hours = Number(v); i++ }
    else usage()
  }
  if (from !== undefined && hours !== undefined) usage()
  const now = Date.now()
  const end = to ?? now
  const start = from ?? end - (hours ?? 1) * HOUR_MS
  if (start >= end) usage()
  process.stdout.write(timeline(dir, { from: start, to: end, chats, now }))
}
