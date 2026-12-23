// The production server in a subprocess, under a process named claude, with
// only Telegram's HTTP replaced offline by telegram-preload.ts. Shared by the
// integration tests; these tests never use the owner's bot.
import { expect, setSystemTime } from 'bun:test'
import { callLogDiff } from './call-log.ts'
import { spawn, type ChildProcess } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CHAT_GAP_MS, CLOSING_EDIT_MS } from '../agents.ts'
import { CHANNEL_ENTRY, LISTEN_MS } from '../polling.ts'

// The longest a server takes to exit once its input closes: its closing edit
// of the subagents message may wait for the chat's next slot first.
export const EXIT_MS = CHAT_GAP_MS + CLOSING_EDIT_MS + 1000

// The timeout grammY sends with each long poll, in milliseconds: the stand-in
// holds an idle poll that long, as Telegram does.
export const LONG_POLL_MS = 30_000

export const children: ChildProcess[] = []
const dirs: string[] = []

export function state(access: object = { dmPolicy: 'allowlist', allowFrom: ['1'] }): string {
  const dir = mkdtempSync(join(tmpdir(), 'tg-polling-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'access.json'), JSON.stringify(access))
  return dir
}

// A test on the driven clock (driveClock()) and its servers share one
// timeline: the servers' fake timers (fixtures/clock.ts) and this process's
// Date.now(), pinned to it. Time on it moves only while the test waits. Each
// server's clock keeps when each of its timers falls due (fixtures/timers.ts).
// While a timer of any server falls due within the next STEP_MS, or a running
// wait's limit comes within it, every server moves STEP_MS, or to that limit,
// so the test sees what happened at most one move late; when none does, the
// servers first settle, each taking what reached it at the moment the clock
// stands at, and then move in one jump to the moment the next timer falls due
// or to the earliest limit of a running wait, so a stretch with nothing due
// costs one move however long it is. Each server's timers fire at their own
// due times.
export const STEP_MS = 100
let timeline: number | undefined
let advances = 0
// Each test's waits belong to it: once it ends, a wait it left running moves
// no clock.
let epoch = 0
const driven = new Set<ChildProcess>()
// Each move the harness made for the running test, logged as it signals it:
// a step of STEP_MS or less, a jump, the 1 ms move after a wait ends, or a
// settle, which moves no clock. `due` is the earliest moment a server had
// published as due, and `limit` the earliest limit of a running wait, when
// the move was chosen.
export type Move = { kind: 'step' | 'jump' | 'after' | 'settle'; at: number; length?: number; due: number; limit: number }
let moveLog: Move[] = []
export const moves = (): readonly Move[] => moveLog
export function driveClock(): void {
  epoch++
  timeline = Date.now()
  setSystemTime(new Date(timeline))
  moveLog = []
}
// A wait left running by a test that has ended, such as one past Bun's limit
// per test, fails saying so.
const LEFT_OVER = 'the test that started this wait has ended; this wait is left over from it'
function serverPidOf(child: ChildProcess): number | undefined {
  try { return Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(' ')[0]) || undefined } catch { return undefined }
}
function clockOf(dir: string, pid: number): { n: number; now: number; failed?: string } | undefined {
  try { return JSON.parse(readFileSync(join(dir, 'clock', `${pid}.now`), 'utf8')) } catch { return undefined }
}
const dirOf = new Map<ChildProcess, string>()
// The production server's pid under each test process, kept once read, so
// its counts can still be read once it has exited.
const pidOf = new Map<ChildProcess, number>()
function knownPid(child: ChildProcess): number | undefined {
  const pid = pidOf.get(child) ?? serverPidOf(child)
  if (pid !== undefined) pidOf.set(child, pid)
  return pid
}
const live = () => [...driven].filter(c => c.exitCode === null && c.signalCode === null)

// Every wait a test makes through the harness (until, wait, a request), and
// cleanup's wait for a server's exit. Each ends when what it waits for holds,
// at its limit on the test's clock, or with the test, at the test's own limit,
// which Bun holds for each case in real time: none holds a limit in real time
// of its own. Off the driven clock its limit is the test's own.
type Wait = {
  kind: 'until' | 'wait' | 'request' | 'exit'
  what: string
  epoch: number
  from: number
  timeout: number
  holds: () => boolean
  // A request whose answer can no longer come: the error it fails with.
  gone?: () => Error | undefined
  // Its failure at its limit, or none where it simply ends there.
  atLimit: () => Error | undefined
  // What cleanup adds when it names the wait.
  detail?: () => string
  done: boolean
  promise: Promise<void>
  resolve: () => void
  reject: (err: unknown) => void
}
const waits = new Set<Wait>()
function waitFor(spec: Pick<Wait, 'kind' | 'what' | 'timeout' | 'holds' | 'gone' | 'atLimit' | 'detail'>): Wait {
  let resolve!: () => void, reject!: (err: unknown) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  const w: Wait = { ...spec, epoch, from: timeline ?? Date.now(), done: false, promise, resolve, reject }
  waits.add(w)
  if (timeline !== undefined) startDriver()
  return w
}
function finish(w: Wait, err?: unknown): void {
  if (w.done) return
  w.done = true
  waits.delete(w)
  if (err) w.reject(err)
  else w.resolve()
}
const clockNow = () => timeline ?? Date.now()
const passed = (w: Wait) => clockNow() - w.from
const limitOf = (w: Wait) => w.from + w.timeout

// Every process under this one: the test's servers, their claude stand-ins
// and any helper the test spawned.
function descendants(): number[] {
  const found: number[] = []
  const walk = (pid: number) => {
    let threads: string[] = []
    try { threads = readdirSync(`/proc/${pid}/task`) } catch { return }
    for (const thread of threads) {
      let kids = ''
      try { kids = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8').trim() } catch {}
      for (const kid of kids ? kids.split(' ').map(Number) : []) { found.push(kid); walk(kid) }
    }
  }
  walk(process.pid)
  return found
}
// Whether any thread of those processes runs or waits on the disk.
function working(): boolean {
  for (const pid of descendants()) {
    let threads: string[] = []
    try { threads = readdirSync(`/proc/${pid}/task`) } catch { continue }
    for (const thread of threads) {
      let stat = ''
      try { stat = readFileSync(`/proc/${pid}/task/${thread}/stat`, 'utf8') } catch { continue }
      const state = stat[stat.lastIndexOf(')') + 2]
      if (state === 'R' || state === 'D') return true
    }
  }
  return false
}
// Real work, such as a server's parsing worker or a helper still starting,
// ends before the clock moves, so a timer on the test's clock never runs out
// while work it bounds is still running in real time. Once a check finds
// work, the clock waits for two idle checks in a row. Whether it had to wait.
async function idle(): Promise<boolean> {
  if (!working()) return false
  const end = performance.now() + 30_000
  for (let idle = 0; idle < 2;) {
    if (performance.now() > end) throw new Error('a process of the test kept working for 30 s, so the clock could not move')
    await Bun.sleep(1)
    idle = working() ? 0 : idle + 1
  }
  return true
}
// What a server that did not move shows: each thread's name, state and
// kernel wait, the signals pending, blocked and caught, its clock files, and
// the end of its error output.
const stderrOf = new Map<ChildProcess, () => string>()
function read(path: string): string { try { return readFileSync(path, 'utf8') } catch (err) { return `(${(err as Error).message})` } }
function field(status: string, name: string): string { return status.match(new RegExp(`^${name}:\\s*(.*)$`, 'm'))?.[1] ?? '?' }
function snapshot(child: ChildProcess, dir: string, pid: number): string {
  const status = read(`/proc/${pid}/status`)
  const lines = [`server ${pid}: ShdPnd ${field(status, 'ShdPnd')} SigCgt ${field(status, 'SigCgt')} SigIgn ${field(status, 'SigIgn')}`]
  let threads: string[] = []
  try { threads = readdirSync(`/proc/${pid}/task`) } catch {}
  for (const tid of threads) {
    const t = read(`/proc/${pid}/task/${tid}/status`)
    lines.push(`  thread ${tid} ${field(t, 'Name')} ${field(t, 'State')} wchan=${read(`/proc/${pid}/task/${tid}/wchan`)} SigPnd ${field(t, 'SigPnd')} SigBlk ${field(t, 'SigBlk')} syscall=${read(`/proc/${pid}/task/${tid}/syscall`).trim()}`)
  }
  lines.push(`  request ${read(join(dir, 'clock', String(pid)))}; now ${read(join(dir, 'clock', `${pid}.now`))}`)
  lines.push(`  stderr: ${(stderrOf.get(child)?.() ?? '').slice(-2000)}`)
  return lines.join('\n')
}
// What the test wrote to a server, a request, a notification or the end of
// its input, reaches the server some time after the write, and Bun calls the
// write's callback before it has. A move that starts before the server has
// taken it up moves the server's clock past the time the test wrote it. The
// clock waits until each server has taken all of it, by what the server's
// clock reports (fixtures/clock.ts), so the server reads it at the time the
// test wrote it, and the check for real work that follows sees the server
// take it up. A server that exits, or an input that fails, holds nothing back.
type Owed = { pid: number; written: number; ending: boolean } | undefined
const owedBy = new Map<ChildProcess, () => Owed>()
function inputOf(dir: string, pid: number): { bytes: number; ended: boolean } {
  try { return JSON.parse(readFileSync(join(dir, 'clock', `${pid}.input`), 'utf8')) } catch { return { bytes: 0, ended: false } }
}
function owing(child: ChildProcess): Owed {
  const owed = owedBy.get(child)?.()
  if (!owed) return undefined
  const input = inputOf(dirOf.get(child)!, owed.pid)
  return input.bytes < owed.written || (owed.ending && !input.ended) ? owed : undefined
}
// Whether it had to wait.
async function taken(): Promise<boolean> {
  const end = performance.now() + 30_000
  for (let waited = false; ; waited = true) {
    const waiting = live().filter(c => owing(c) !== undefined)
    if (waiting.length === 0) return waited
    if (performance.now() > end) {
      throw new Error(`a server did not take up what the test wrote to it within 30 s\n${waiting.map(c => {
        const { pid, written, ending } = owing(c) ?? { pid: 0, written: 0, ending: false }
        const input = inputOf(dirOf.get(c)!, pid)
        return `server ${pid}: written ${written} bytes${ending ? ' and the end' : ''}, taken ${input.bytes}${input.ended ? ' and the end' : ''}\n${snapshot(c, dirOf.get(c)!, pid)}`
      }).join('\n')}`)
    }
    await Bun.sleep(1)
  }
}
// What each server wrote to its two outputs, its answers and notifications on
// the standard output and its log lines on the error output, reaches the
// test's code before the clock moves: the bytes the server counts as handed
// each output (fixtures/clock.ts), against the bytes the test's data handlers
// have read, unless the test no longer reads that output, its stream ended,
// closed or destroyed. Read only once no process of the test is working, since
// a server that has taken a request may still be writing its answer.
type Outputs = { out: number; err: number; outGone: () => boolean; errGone: () => boolean }
const outputsOf = new Map<ChildProcess, Outputs>()
function handedBy(dir: string, pid: number): { out: number; err: number } {
  try { return JSON.parse(readFileSync(join(dir, 'clock', `${pid}.output`), 'utf8')) } catch { return { out: 0, err: 0 } }
}
function unread(child: ChildProcess): { pid: number; out: number; err: number; handed: { out: number; err: number } } | undefined {
  const o = outputsOf.get(child)
  const pid = knownPid(child)
  if (!o || pid === undefined) return undefined
  const handed = handedBy(dirOf.get(child)!, pid)
  const out = o.outGone() ? 0 : Math.max(0, handed.out - o.out)
  const err = o.errGone() ? 0 : Math.max(0, handed.err - o.err)
  return out || err ? { pid, out, err, handed } : undefined
}
async function outputs(): Promise<boolean> {
  const end = performance.now() + 30_000
  for (let waited = false; ; waited = true) {
    const waiting = live().filter(c => unread(c) !== undefined)
    if (waiting.length === 0) return waited
    if (performance.now() > end) {
      throw new Error(`the test did not read what a server wrote within 30 s\n${waiting.map(c => {
        const u = unread(c)!
        return `server ${u.pid}: handed ${u.handed.out} bytes to its output and ${u.handed.err} to its error output, ${u.out} and ${u.err} of them unread\n${snapshot(c, dirOf.get(c)!, u.pid)}`
      }).join('\n')}`)
    }
    await Bun.sleep(1)
  }
}
// A server still starting has no clock yet. The timeline waits for it, so
// every server of the test stays on the same time.
const started = (c: ChildProcess) => { const pid = serverPidOf(c); return pid !== undefined && clockOf(dirOf.get(c)!, pid) !== undefined }
async function booted(): Promise<boolean> {
  const booting = performance.now() + 30_000
  let waited = false
  while (live().some(c => !started(c))) {
    if (performance.now() > booting) throw new Error('a server did not start its clock')
    waited = true
    await Bun.sleep(5)
  }
  return waited
}
// One pass before a move: every server has started its clock and taken all
// the test wrote, no process of the test is working, and the test has read
// all each server wrote to an output it still reads, in that order. The test's
// own code can run while the pass awaits and write to a server, so a pass in
// which the idle check had to wait runs again. Whether any part had to wait.
async function pass(e: number): Promise<boolean> {
  let any = false
  for (;;) {
    const boot = await booted()
    const input = await taken()
    const waited = await idle()
    const output = await outputs()
    if (epoch !== e) return any
    any ||= boot || input || waited || output
    if (!waited) return any
  }
}

// The files each server's stand-in reads as rounds of updates for its polls,
// from the environment start() gave it: its round file, by whether it exists
// and its inode, size and modification time, and, where TELEGRAM_TEST_BRIDGE
// names a folder with no username, the names in it the stand-in reads.
type RoundFiles = { inbound?: string; bridge?: string }
const roundFilesOf = new Map<ChildProcess, RoundFiles>()
type Listing = Map<ChildProcess, { inbound?: string; bridge: Set<string> }>
function inboundMark(path: string | undefined): string | undefined {
  if (!path) return undefined
  try { const s = statSync(path); return `${s.ino}:${s.size}:${s.mtimeMs}` } catch { return undefined }
}
function bridgeNames(dir: string | undefined): string[] {
  if (!dir) return []
  try { return readdirSync(dir).filter(f => /^\d+\.json$/.test(f)) } catch { return [] }
}
function listRounds(servers: ChildProcess[]): Listing {
  const listing: Listing = new Map()
  for (const c of servers) {
    const f = roundFilesOf.get(c) ?? {}
    listing.set(c, { inbound: inboundMark(f.inbound), bridge: new Set(bridgeNames(f.bridge)) })
  }
  return listing
}
// A round file that exists now and did not at the listing, or with another
// inode, size or modification time, or a bridge name the listing lacks: a
// round written since that listing, which a held poll looks for only when a
// move wakes it.
function roundSince(listing: Listing): boolean {
  for (const [c, was] of listing) {
    const f = roundFilesOf.get(c) ?? {}
    const now = inboundMark(f.inbound)
    if (now !== undefined && now !== was.inbound) return true
    if (bridgeNames(f.bridge).some(name => !was.bridge.has(name))) return true
  }
  return false
}
function dueOf(child: ChildProcess): number {
  const pid = serverPidOf(child)
  if (pid === undefined) return Infinity
  try { return (JSON.parse(readFileSync(join(dirOf.get(child)!, 'clock', `${pid}.due`), 'utf8')) as { due: number | null }).due ?? Infinity } catch { return Infinity }
}
const earliestDue = (servers: ChildProcess[]) => Math.min(Infinity, ...servers.map(dueOf))
const earliestLimit = (e: number) => Math.min(Infinity, ...[...waits].filter(w => w.epoch === e).map(limitOf))

// Signals every live server to move its clock to `to`, and waits until each
// reports the move. A failed check of a server's clock fails the test with
// what the server named. With no server to signal, the clock stays and real
// time passes instead.
async function moveAll(e: number, kind: Move['kind'], ms: number, due: number, limit: number): Promise<void> {
  const n = ++advances
  const to = timeline! + ms
  const moving: [string, number, ChildProcess][] = []
  for (const child of live()) {
    const pid = serverPidOf(child)
    const dir = dirOf.get(child)!
    if (pid === undefined || clockOf(dir, pid) === undefined) continue
    writeFileSync(join(dir, 'clock', String(pid)), JSON.stringify({ n, to, kind: kind === 'after' ? 'step' : kind }))
    try { process.kill(pid, 'SIGUSR2'); moving.push([dir, pid, child]) } catch {}
  }
  moveLog.push({ kind, at: timeline!, ...(kind === 'settle' ? {} : { length: ms }), due, limit })
  if (moving.length === 0) { await Bun.sleep(10); return }
  const end = performance.now() + 30_000
  const stalled = () => moving.filter(([dir, pid]) => clockOf(dir, pid)?.n !== n && existsSync(`/proc/${pid}`))
  while (stalled().length) {
    if (performance.now() > end) throw new Error(`a server did not move its clock\n${stalled().map(([dir, pid, child]) => snapshot(child, dir, pid)).join('\n')}`)
    await Bun.sleep(1)
  }
  if (epoch !== e) return
  for (const [dir, pid] of moving) {
    const report = clockOf(dir, pid)
    if (report?.n === n && report.failed) throw new Error(`the test clock of server ${pid} stopped its ${kind === 'after' ? 'step' : kind} to ${to}: ${report.failed}`)
  }
  if (ms > 0) {
    timeline = to
    setSystemTime(new Date(timeline))
  }
}

// Ends each wait whose condition holds, whose answer can no longer come, or
// whose limit has come, before any further move; an until or a request that
// holds ends after the 1 ms move that follows it, so what the test does next
// comes after what it waited for, never at the same instant. Whether any
// wait ended.
async function endWaits(e: number): Promise<boolean> {
  const after: Wait[] = []
  let ended = false
  for (const w of [...waits]) {
    if (w.epoch !== e || w.done) continue
    let held = false
    try { held = w.holds() } catch (err) { finish(w, err); ended = true; continue }
    if (held) {
      ended = true
      if (w.kind === 'until' || w.kind === 'request') { waits.delete(w); after.push(w) } else finish(w)
      continue
    }
    const gone = w.gone?.()
    if (gone) { finish(w, gone); ended = true; continue }
    if (passed(w) >= w.timeout) { finish(w, w.atLimit()); ended = true }
  }
  // Each makes its own 1 ms move, in turn.
  for (const [i, w] of after.entries()) {
    try {
      await pass(e)
      if (epoch === e) await moveAll(e, 'after', 1, earliestDue(live()), earliestLimit(e))
    } catch (err) {
      for (const left of after.slice(i)) finish(left, err)
      throw err
    }
    finish(w)
  }
  return ended
}

// One choice of the drive: a pass, the waits' conditions, then a step, or a
// settle and a jump.
async function driveOnce(e: number): Promise<void> {
  await pass(e)
  if (epoch !== e) return
  if (await endWaits(e)) return
  if (epoch !== e) return
  const servers = live()
  if (servers.length === 0) {
    // With no server to move, the clock stays and real time passes instead;
    // a wait for time alone ends at once, as it always has.
    for (const w of [...waits]) if (w.epoch === e && w.kind === 'wait') finish(w)
    await Bun.sleep(10)
    return
  }
  const now = timeline!
  const limit = earliestLimit(e)
  const due = earliestDue(servers)
  if (due <= now + STEP_MS || limit <= now + STEP_MS) {
    // A condition may have written to a server: the next pass takes it.
    if (servers.some(c => owing(c) !== undefined)) return
    await moveAll(e, 'step', Math.min(STEP_MS, limit - now), due, limit)
    return
  }
  for (;;) {
    const listing = listRounds(servers)
    await moveAll(e, 'settle', 0, due, limit)
    if (epoch !== e) return
    for (;;) {
      const waited = await pass(e)
      if (epoch !== e) return
      if (await endWaits(e)) return
      if (roundSince(listing)) break
      if (!waited) break
    }
    if (roundSince(listing)) continue
    const now2 = timeline!
    const after = live()
    const due2 = earliestDue(after)
    const limit2 = earliestLimit(e)
    // The settle brought a timer due within a step: the drive steps.
    if (due2 <= now2 + STEP_MS || limit2 <= now2 + STEP_MS) return
    // The last check, with no await before the signals: every live server
    // has started its clock and was listed, nothing the test wrote is owed,
    // the test has read all each server wrote, and no round was written
    // since the settle.
    if (after.some(c => !started(c) || !listing.has(c) || owing(c) !== undefined || unread(c) !== undefined) || roundSince(listing)) continue
    await moveAll(e, 'jump', Math.min(due2, limit2) - now2, due2, limit2)
    return
  }
}

// One drive runs while any wait of the running test is on the driven clock,
// so every wait is known to every move: no move passes a running wait's
// limit. A failure of the drive fails every wait of the test.
let driver: Promise<void> | undefined
function startDriver(): void {
  if (driver) return
  driver = (async () => {
    for (;;) {
      const e = epoch
      if (timeline === undefined || ![...waits].some(w => w.epoch === e)) return
      try {
        await driveOnce(e)
      } catch (err) {
        for (const w of [...waits]) if (w.epoch === e) finish(w, err)
      }
    }
  })().finally(() => {
    driver = undefined
    if (timeline !== undefined && [...waits].some(w => w.epoch === epoch)) startDriver()
  })
}
export const onDrivenClock = () => timeline !== undefined

// Lets ms pass: on the driven clock by moving it, otherwise in real time.
export async function wait(ms: number): Promise<void> {
  if (timeline === undefined) return Bun.sleep(ms)
  const w = waitFor({ kind: 'wait', what: `wait(${ms})`, timeout: ms, holds: () => false, atLimit: () => undefined })
  return w.promise
}
// Gives a file the test wrote the time on the test's clock, as a file the
// server reads the time of would have if written at that moment.
export function stamp(path: string): void {
  utimesSync(path, Date.now() / 1000, Date.now() / 1000)
}

export async function until(check: () => boolean, timeout = 4000): Promise<void> {
  const what = `until(${String(check)})`
  if (timeline !== undefined) {
    const w = waitFor({ kind: 'until', what, timeout, holds: check, atLimit: () => new Error('subprocess did not reach expected state') })
    return w.promise
  }
  // On real time the test's own limit bounds the wait.
  const w = waitFor({ kind: 'until', what, timeout: Infinity, holds: check, atLimit: () => undefined })
  w.promise.catch(() => {})
  try {
    while (!check()) {
      if (w.epoch !== epoch || w.done) throw new Error(LEFT_OVER)
      await Bun.sleep(10)
    }
  } finally {
    finish(w)
  }
}

export type Call = { pid: number; method: string; payload: any; at: number; message_id?: number; refused?: string; started?: number[]; taken?: string[]; aborted?: boolean; failed?: string; answered?: string }
// Each call the fake logged. A line not yet ended is still being written,
// and is read once it is.
export function calls(dir: string): Call[] {
  const file = join(dir, 'api.jsonl')
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line))
}

// Telegram's answer to a poll while another poller holds the bot, and the
// environment that makes the fake give it, by the fake's rules.
export const CONFLICT = { error_code: 409, description: 'Conflict: terminated by other getUpdates request' }
export const conflicts = (rules: object[]) => ({ TELEGRAM_TEST_RULES: JSON.stringify(rules) })
// The gaps between the server's polls, in milliseconds, by the fake's log.
export const pollGaps = (dir: string) => calls(dir).filter(c => c.method === 'getUpdates').map((c, i, all) => i ? c.at - all[i - 1]!.at : 0).slice(1)
// Each gap within slack of its seconds reads as those seconds; one outside
// reads as its milliseconds.
export const asSeconds = (gaps: number[], seconds: number[], slack: number) =>
  gaps.map((gap, i) => Math.abs(gap - (seconds[i] ?? 0) * 1000) <= slack ? seconds[i] : gap)

// A round of updates for the next getUpdates, written whole before the fake
// can read it.
export function deliver(dir: string, updates: object[]): void {
  const file = join(dir, 'inbound.json')
  writeFileSync(`${file}.tmp`, JSON.stringify(updates.map((u, i) => ({ update_id: i + 1, ...u }))))
  renameSync(`${file}.tmp`, file)
}

// The path a tag with words names as text_path: a file in the state folder's
// inbox/texts, named by its time, the server's pid and its number (see
// inbound-text.ts).
export const inTexts = (dir: string) =>
  expect.stringMatching(new RegExp(`^${join(dir, 'inbox', 'texts').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\d+-\\d+-\\d+\\.txt$`))

// What a call past its limit on the test's clock shows: each call that reached
// the fake Telegram in the test's state folder since the call was sent, with
// when it came on the clock from then and the server that made it, and each
// server's polls as a count and when the last came.
function callsSince(dir: string, from: number, self: number | undefined): string {
  const who = (pid: number) => `server ${pid}${pid === self ? ' (this call\'s)' : ''}`
  const lines: string[] = []
  const polls = new Map<number, { n: number; last: number }>()
  for (const c of calls(dir)) {
    if (c.at < from) continue
    if (c.method === 'getUpdates') {
      const p = polls.get(c.pid) ?? { n: 0, last: 0 }
      polls.set(c.pid, { n: p.n + 1, last: c.at - from })
      continue
    }
    const message = c.payload?.message_id !== undefined ? ` message ${c.payload.message_id}` : ''
    lines.push(`  ${c.at - from} ms: ${who(c.pid)} ${c.method}${message}${c.refused ? `, which the fake refuses: ${c.refused}` : ''}`)
  }
  for (const [pid, p] of polls) lines.push(`  ${who(pid)}: ${p.n} polls, the last at ${p.last} ms`)
  return lines.length ? lines.join('\n') : '  none'
}

export function start(dir: string, argv: string[], env: Record<string, string> = {}) {
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    TELEGRAM_STATE_DIR: dir,
    TELEGRAM_BOT_TOKEN: '123:test-token',
    TELEGRAM_ACCESS_MODE: 'static',
    TELEGRAM_RICH_MESSAGES: 'false',
    TELEGRAM_STT_OPENAI_KEY: '',
    TELEGRAM_TEST_API_LOG: join(dir, 'api.jsonl'),
    TELEGRAM_TEST_INBOUND: join(dir, 'inbound.json'),
    ...(timeline !== undefined ? { TELEGRAM_TEST_CLOCK_NOW: String(timeline) } : {}),
    ...env,
  }
  const child = spawn(process.execPath, [join(import.meta.dir, 'claude-parent.ts'), ...argv.slice(1)], {
    argv0: argv[0],
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  if (timeline !== undefined) { driven.add(child); dirOf.set(child, dir) }
  let bridge: { dir?: string; username?: string } = {}
  try { bridge = childEnv.TELEGRAM_TEST_BRIDGE ? JSON.parse(childEnv.TELEGRAM_TEST_BRIDGE) : {} } catch {}
  roundFilesOf.set(child, { inbound: childEnv.TELEGRAM_TEST_INBOUND, bridge: bridge.username ? undefined : bridge.dir })
  // Each write counts its bytes, and the end of the input counts once, for
  // the server to take up before the clock moves; an input that fails, or a
  // server that exits, holds nothing back.
  let written = 0, ending = false, failed = false
  const input = child.stdin
  const write = input.write.bind(input), finishInput = input.end.bind(input)
  const bytes = (chunk: unknown, encoding: unknown) => typeof chunk === 'string'
    ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8')
    : (chunk as Uint8Array).byteLength
  input.write = ((chunk: unknown, ...rest: unknown[]) => {
    written += bytes(chunk, rest[0])
    return write(chunk as never, ...(rest as []))
  }) as typeof input.write
  input.end = ((...args: unknown[]) => {
    if (args[0] != null && typeof args[0] !== 'function') written += bytes(args[0], args[1])
    ending = true
    return finishInput(...(args as []))
  }) as typeof input.end
  input.on('error', () => { failed = true })
  owedBy.set(child, () => {
    if (failed || child.exitCode !== null || child.signalCode !== null || (written === 0 && !ending)) return undefined
    const pid = serverPidOf(child)
    return pid === undefined ? undefined : { pid, written, ending }
  })
  // The bytes the test has read from each output, and whether it still reads
  // it: an output whose stream ended, closed or was destroyed holds nothing
  // back.
  const counts = { out: 0, err: 0, outEnded: false, errEnded: false }
  const outGone = () => counts.outEnded || child.stdout.destroyed
  const errGone = () => counts.errEnded || child.stderr.destroyed
  outputsOf.set(child, {
    get out() { return counts.out }, get err() { return counts.err }, outGone, errGone,
  })
  child.stdout.on('end', () => { counts.outEnded = true })
  child.stdout.on('close', () => { counts.outEnded = true })
  child.stderr.on('end', () => { counts.errEnded = true })
  child.stderr.on('close', () => { counts.errEnded = true })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk; counts.err += chunk.length })
  stderrOf.set(child, () => stderr)
  let output = ''
  let id = 0
  const replies = new Map<number, (value: any) => void>()
  // Notifications the server sent Claude, such as inbound channel messages.
  const notifications: { method: string; params: any }[] = []
  child.stdout.on('data', chunk => {
    counts.out += chunk.length
    output += chunk
    let newline: number
    while ((newline = output.indexOf('\n')) >= 0) {
      const message = JSON.parse(output.slice(0, newline))
      output = output.slice(newline + 1)
      if (message.id === undefined) notifications.push(message)
      replies.get(message.id)?.(message)
      replies.delete(message.id)
    }
  })
  // What ended the server's answers, once the test no longer reads its
  // output: the test's own destroy of it, or the server's exit, by its
  // parent's code or signal, read once the exit has come.
  const ended = (): string | undefined => child.stdout.destroyed && !child.stdout.readableEnded ? 'the test destroyed the server\'s output'
    : child.exitCode !== null ? `the server exited with code ${child.exitCode}`
    : child.signalCode !== null ? `the server exited on ${child.signalCode}`
    : undefined
  // The output's end or close and the exit, each a moment a request whose
  // answer did not come fails.
  const onEnd = new Set<() => void>()
  const answersEnd = () => { for (const check of [...onEnd]) check() }
  child.stdout.on('end', answersEnd)
  child.stdout.on('close', answersEnd)
  child.on('exit', answersEnd)
  async function request(method: string, params: object, timeout = 4000) {
    const next = ++id
    let came = false
    const response = new Promise<any>(resolve => {
      replies.set(next, value => { came = true; resolve(value) })
    })
    const from = clockNow()
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n')
    const cannot = () => {
      const why = came || !outGone() ? undefined : ended()
      return why ? new Error(`${method} can no longer be answered: ${why}: ${stderr}`) : undefined
    }
    const w = waitFor({
      kind: 'request',
      what: `the ${method} request`,
      timeout: timeline === undefined ? Infinity : timeout,
      holds: () => came,
      gone: cannot,
      // On the driven clock the answer may wait on the server's timers, so
      // time moves until it comes, within the limit on the test's clock.
      atLimit: () => new Error(`${method} timed out on the test's clock: ${stderr}\nTelegram calls since it was sent, by when each reached the fake on the test's clock:\n${callsSince(dir, from, serverPidOf(child))}`),
      detail: () => `its server's error output: ${stderr}\nTelegram calls since it was sent, by when each reached the fake on the test's clock:\n${callsSince(dir, from, knownPid(child))}`,
    })
    // An answer that can no longer come fails the request at once, also once
    // its wait has left the drive.
    const check = () => { const err = cannot(); if (err) finish(w, err) }
    onEnd.add(check)
    void w.promise.then(() => onEnd.delete(check), () => onEnd.delete(check))
    check()
    if (timeline === undefined) {
      try { await Promise.race([response, w.promise]) } finally { finish(w) }
      return response
    }
    await w.promise
    return response
  }
  return {
    child, request, stderr: () => stderr,
    // The bytes the test has read from each of the server's outputs.
    outputRead: () => ({ out: counts.out, err: counts.err }),
    // A notification from Claude Code, such as a permission prompt.
    notify(method: string, params: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    },
    notifications,
    inbound: () => notifications.filter(n => n.method === 'notifications/claude/channel').map(n => n.params),
    // The handshake alone: the server's first event waits LISTEN_MS from here.
    async connect() {
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    },
    // The handshake and, for a server that polls, that wait.
    async ready() {
      await this.connect()
      if (argv.includes(CHANNEL_ENTRY)) await wait(LISTEN_MS)
    },
    async close() { child.stdin.end(); await until(() => child.exitCode !== null, EXIT_MS) },
    // The production server's own pid: the one child of the process named claude.
    serverPid: () => Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(' ')[0]),
    exited: () => child.exitCode !== null || child.signalCode !== null,
  }
}
export type Server = ReturnType<typeof start>

// Ends with SIGKILL every production server a test left running on its state
// folder, read from the fake's log and checked by that folder in its
// environment: a server whose broken output kept it from exiting would
// otherwise outlive the test.
export function killServers(dir: string): void {
  for (const pid of new Set(calls(dir).map(c => c.pid))) {
    let env = ''
    try { env = readFileSync(`/proc/${pid}/environ`, 'utf8') } catch { continue }
    if (!env.split('\0').includes(`TELEGRAM_STATE_DIR=${dir}`)) continue
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

// Cleanup's wait for a server's exit once its input closed: a give-up before
// a SIGKILL, not a check. On the driven clock it moves the clock as a wait
// does and gives up at EXIT_MS on that clock; off it, it looks every 10 ms and
// gives up at EXIT_MS of real time. Whether the server exited.
async function exited(child: ChildProcess): Promise<boolean> {
  const gone = () => child.exitCode !== null || child.signalCode !== null
  if (timeline === undefined) {
    const end = performance.now() + EXIT_MS
    while (!gone() && performance.now() < end) await Bun.sleep(10)
    return gone()
  }
  const w = waitFor({ kind: 'exit', what: 'a server\'s exit', timeout: EXIT_MS, holds: gone, atLimit: () => undefined })
  try { await w.promise } catch {}
  return gone()
}

// Each test file runs this after each test. It first names each wait the
// test left running, while the error outputs and state folders it reads are
// still there, then ends the servers the test started, checks each state
// folder's call record against what the fake Telegram answered (see
// call-log.ts), removes the folders, and then fails the test on any wait it
// named and any difference.
export async function cleanup(): Promise<void> {
  const named: string[] = []
  for (const w of [...waits]) {
    named.push(`  ${w.what}, its limit ${w.timeout === Infinity ? 'the test\'s own' : `${w.timeout} ms`}, ${passed(w)} ms of the test's clock passed${w.detail ? `\n${w.detail()}` : ''}`)
    waits.delete(w)
    if (w.kind !== 'request') finish(w, new Error(LEFT_OVER))
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      // Read while its parent still runs: a server that made no Telegram
      // call is in no stand-in log for killServers to find.
      const pid = serverPidOf(child)
      child.stdin?.end()
      if (!(await exited(child))) {
        if (pid !== undefined) try { process.kill(pid, 'SIGKILL') } catch {}
        child.kill('SIGKILL')
      }
    }
  }
  for (const dir of dirs) killServers(dir)
  const callLogDiffs: string[] = []
  for (const dir of dirs) {
    try { callLogDiffs.push(...callLogDiff(dir)) } catch (err) { callLogDiffs.push(`${dir}: ${err}`) }
  }
  for (const dir of dirs.splice(0)) {
    // A test may leave its state folder read-only.
    try { chmodSync(dir, 0o700) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  driven.clear()
  dirOf.clear()
  pidOf.clear()
  owedBy.clear()
  outputsOf.clear()
  roundFilesOf.clear()
  stderrOf.clear()
  for (const w of [...waits]) if (w.kind !== 'request') finish(w, new Error(LEFT_OVER))
  epoch++
  if (timeline !== undefined) { timeline = undefined; setSystemTime() }
  const failures = [
    ...(named.length ? [`the test left these waits running:\n${named.join('\n')}`] : []),
    ...(callLogDiffs.length ? [`the call record differs from what the fake Telegram answered:\n${callLogDiffs.join('\n')}`] : []),
  ]
  if (failures.length) throw new Error(failures.join('\n'))
}
