// Which messages Claude Code took from the pipe and never read, judged by the
// next polling server from two records: the done and late lines of
// arrivals.jsonl, each naming the message's key and the Claude Code process it
// was handed to, and the keys that process read, which the hooks module notes
// before Claude sees them (hooks/reads.ts).
//
// Claude Code reads its queue in order, so once a process has ended, what was
// handed to it after the last message it noted was never read. A process that
// noted nothing itself proves nothing, since the module may not run there, and
// another process can note its messages from a quote of them. In doubt
// nothing is sent: a message that comes back after Claude acted on it does
// more harm than one lost.
import { readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { KEPT_MS, type ArrivalLine } from './arrivals.ts'
import { statOf } from './polling.ts'

// The most keys of one ended process sent again: more unread at once looks
// like notes that stopped, not messages lost.
export const MOST_KEYS = 10
// How long a file in reads/ that no longer changes is kept.
export const READS_KEPT_MS = 7 * 24 * 60 * 60 * 1000

// The sent_again attribute: what it means stands on the tag itself, since the
// server's instructions have no room left under Claude Code's 4096 characters.
export const SENT_AGAIN = 'the session this was first handed to ended, apparently before reading it; if it was already acted on, do not act on it again'

// One copy of the module: its Claude Code's pid, when it loaded, what it read.
export type Reads = { pid: number; loaded: number; keys: string[] }

// Every copy's file. Throws on one that cannot be read, since its keys are
// then unknown.
export function loadReads(dir: string): Reads[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return names.filter(n => n.endsWith('.json')).map(n => {
    const r = JSON.parse(readFileSync(join(dir, n), 'utf8'))
    if (typeof r?.pid !== 'number' || typeof r.loaded !== 'number' || !Array.isArray(r.keys)) throw new Error(`${n} is not a record of reads`)
    return r
  })
}

export function pruneReads(dir: string, now = Date.now()): void {
  try {
    for (const n of readdirSync(dir)) if (now - statSync(join(dir, n)).mtimeMs > READS_KEPT_MS) rmSync(join(dir, n))
  } catch {}
}

// Whether a session, "<pid>-<start time>", has ended: its pid is gone, is
// another process's or is a zombie's. One that cannot be read counts as running.
export function ended(session: string, proc = '/proc'): boolean {
  const [pid, start] = session.split('-')
  try {
    const stat = statOf(Number(pid), proc)
    return stat[19] !== start || stat[0] === 'Z' || stat[0] === 'X'
  } catch (err) {
    return ['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? '')
  }
}

// When a session's process started, in epoch ms, from its start time in
// hundredths of a second after boot.
export function startedAt(session: string, now = Date.now(), proc = '/proc'): number {
  const uptime = Number(readFileSync(join(proc, 'uptime'), 'utf8').split(' ')[0])
  return now - (uptime - Number(session.split('-')[1]) / 100) * 1000
}

// The done and late lines of messages no one read, of every process that
// ended: those after its last key noted in any file, but none when more than
// MOST_KEYS are, whatever their age, so none slips under the limit a day
// later; and none from before a copy of the module that loaded into that
// process afterwards, since a note may be missing between the two. A later
// process can have the same pid, as in a container, so only copies loaded
// before this one started (born) count.
export function unreadLines(lines: ArrivalLine[], reads: Reads[], o: {
  ended: (session: string) => boolean; born: number; now: number; log: (line: string) => void
}): Set<ArrivalLine> {
  const read = new Set(reads.flatMap(r => r.keys))
  const sessions = Map.groupBy(lines.filter(l => typeof l.rec.session === 'string' && typeof l.rec.key === 'string'), l => l.rec.session as string)
  const out = new Set<ArrivalLine>()
  for (const [session, own] of sessions) {
    if (!o.ended(session)) continue
    const keys = own.map(l => l.rec.key as string)
    const last = keys.findLastIndex(k => read.has(k))
    const tail = new Set(keys.slice(last + 1))
    const copies = reads.filter(r => r.pid === Number(session.split('-')[0]) && r.loaded < o.born)
    if (tail.size === 0 || !copies.some(r => r.keys.some(k => keys.includes(k)))) continue
    const copied = Math.max(...copies.map(r => r.loaded))
    const unread = own.filter(l => tail.has(l.rec.key as string))
    const sure = tail.size > MOST_KEYS ? [] : unread.filter(l => (l.rec.at as number) > copied)
    for (const l of sure) out.add(l)
    const left = unread.filter(l => !sure.includes(l) && o.now - (l.rec.at as number) < KEPT_MS)
    if (left.length > 0) o.log(`${left.length} messages handed to Claude Code ${session} may not have been read; not sent again: ${tail.size > MOST_KEYS ? `more than ${MOST_KEYS}` : 'the hooks module was loaded again after them'}`)
  }
  return out
}
