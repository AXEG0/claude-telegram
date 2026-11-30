// Each pending timer of a process on the driven clock, with the moment it
// falls due, so the clock knows where the next one is without moving there:
// Bun's fake timers give no call that reads it. install() wraps the faked
// setTimeout, setInterval, clearTimeout, clearInterval, a timer's refresh and
// close, Bun.sleep and AbortSignal.timeout; each wrapped call still calls
// Bun's own, so every timer fires exactly as before. The moment follows Bun's
// own rules, read on 1.4.4: a timeout's or an interval's delay is cut to whole
// milliseconds, and one under 1 ms, not a number or over 2,147,483,647 ms
// counts as 1 ms; a sleep's or a signal's is cut too, one under 1 ms or not a
// number counting as none, and a sleep over that bound waits that bound.
//
// The checks compare what is kept with Bun's own count of timers, which
// counts a timeout, an interval once, an unreferenced timer, a sleep and a
// signal's timeout alike, and find any kept timer more than 1 ms behind the
// clock that never fired. A timer set by a way the wrapping misses, or one
// cleared by such a way, fails a check before the clock can move past it.
// move() is one move of the clock, with the checks at every point where the
// clock is about to move or has stopped.
import { jest } from 'bun:test'

type Kind = 'timeout' | 'interval' | 'sleep' | 'signal'
type Entry = { kind: Kind; due: number; ms: number; cleared: boolean }

const MAX = 2 ** 31 - 1
// A timeout's or an interval's delay, as Bun takes it.
function timerDelay(ms: unknown): number {
  const n = Number(ms)
  return n >= 1 && n <= MAX ? Math.trunc(n) : 1
}
// A sleep's or a signal's delay, as Bun takes it.
function sleepDelay(ms: unknown): number {
  const n = Number(ms)
  return n >= 1 ? Math.min(Math.trunc(n), MAX) : 0
}

type AnyFn = (...args: any[]) => any
export type Timers = {
  // The earliest moment a kept timer falls due, or undefined with none.
  earliest(): number | undefined
  // How many timers are kept, an interval once.
  kept(): number
  // What a failed check names, or undefined when both hold.
  check(): string | undefined
  // Bun's faked calls as they stood before the wrapping, for a fixture alone.
  around: { setTimeout: typeof setTimeout; setInterval: typeof setInterval; clearTimeout: typeof clearTimeout; clearInterval: typeof clearInterval }
  // Whether a move runs: outside one, each change of the earliest moment is
  // published as it happens.
  moving(on: boolean): void
  uninstall(): void
}

let current: Timers | undefined
// The wrapping installed in this process, if any.
export const installed = (): Timers | undefined => current

export function install(publish: (due: number | undefined) => void = () => {}): Timers {
  const g = globalThis as any
  const fake = {
    setTimeout: g.setTimeout as AnyFn,
    setInterval: g.setInterval as AnyFn,
    clearTimeout: g.clearTimeout as AnyFn,
    clearInterval: g.clearInterval as AnyFn,
    sleep: Bun.sleep as AnyFn,
    signalTimeout: AbortSignal.timeout as AnyFn,
  }
  const entries = new Set<Entry>()
  const byTimer = new Map<object, Entry>()
  const byId = new Map<number, Entry>()
  let inMove = false
  let published: number | undefined | null = null
  const earliest = () => {
    let min: number | undefined
    for (const e of entries) if (min === undefined || e.due < min) min = e.due
    return min
  }
  const changed = () => {
    if (inMove) return
    const due = earliest()
    if (due !== published) { published = due; publish(due) }
  }
  const add = (e: Entry) => { entries.add(e); changed() }
  const drop = (e: Entry) => { if (entries.delete(e)) changed() }
  const idOf = (t: unknown): number | undefined => {
    if (t === null || t === undefined) return undefined
    const n = Number(t)
    return Number.isFinite(n) ? n : undefined
  }
  const entryOf = (t: unknown): Entry | undefined =>
    (typeof t === 'object' && t !== null ? byTimer.get(t) : undefined) ?? byId.get(idOf(t) ?? NaN)
  const forget = (e: Entry, t: object) => {
    byTimer.delete(t)
    const id = idOf(t)
    if (id !== undefined && byId.get(id) === e) byId.delete(id)
  }

  // A timer object Bun returns: its refresh puts it back at a new moment,
  // even once it fired, but not once cleared or closed; its close clears it.
  function track(t: any, e: Entry): void {
    byTimer.set(t, e)
    const id = idOf(t)
    if (id !== undefined) byId.set(id, e)
    const refresh = t.refresh, close = t.close
    if (typeof refresh === 'function') t.refresh = function (this: unknown, ...a: unknown[]) {
      const r = refresh.apply(this, a)
      if (!e.cleared) { e.due = Date.now() + e.ms; entries.delete(e); add(e) }
      return r
    }
    if (typeof close === 'function') t.close = function (this: unknown, ...a: unknown[]) {
      const r = close.apply(this, a)
      e.cleared = true
      drop(e)
      return r
    }
  }
  const clear = (real: AnyFn) => function (this: unknown, t: unknown) {
    const r = real.call(this, t)
    const e = entryOf(t)
    if (e) { e.cleared = true; drop(e); if (typeof t === 'object' && t !== null) forget(e, t) }
    return r
  }
  g.setTimeout = function (this: unknown, cb: unknown, ms?: unknown, ...args: unknown[]) {
    if (typeof cb !== 'function') return fake.setTimeout.call(this, cb, ms, ...args)
    const e: Entry = { kind: 'timeout', due: Date.now() + timerDelay(ms), ms: timerDelay(ms), cleared: false }
    const t = fake.setTimeout.call(this, function (this: unknown, ...a: unknown[]) {
      drop(e)
      return (cb as AnyFn).apply(this, a)
    }, ms, ...args)
    track(t, e)
    add(e)
    return t
  }
  g.setInterval = function (this: unknown, cb: unknown, ms?: unknown, ...args: unknown[]) {
    if (typeof cb !== 'function') return fake.setInterval.call(this, cb, ms, ...args)
    const e: Entry = { kind: 'interval', due: Date.now() + timerDelay(ms), ms: timerDelay(ms), cleared: false }
    const t = fake.setInterval.call(this, function (this: unknown, ...a: unknown[]) {
      // Its next firing, counted from this one.
      if (!e.cleared) { e.due = Date.now() + e.ms; entries.delete(e); add(e) }
      return (cb as AnyFn).apply(this, a)
    }, ms, ...args)
    track(t, e)
    add(e)
    return t
  }
  g.clearTimeout = clear(fake.clearTimeout)
  g.clearInterval = clear(fake.clearInterval)
  Bun.sleep = function (ms: unknown) {
    const p = fake.sleep.call(Bun, ms) as Promise<void>
    const e: Entry = { kind: 'sleep', due: Date.now() + sleepDelay(ms), ms: sleepDelay(ms), cleared: false }
    add(e)
    p.then(() => drop(e), () => drop(e))
    return p
  } as typeof Bun.sleep
  AbortSignal.timeout = function (ms: number) {
    const signal = fake.signalTimeout.call(AbortSignal, ms) as AbortSignal
    const e: Entry = { kind: 'signal', due: Date.now() + sleepDelay(ms), ms: sleepDelay(ms), cleared: false }
    add(e)
    signal.addEventListener('abort', () => drop(e), { once: true })
    return signal
  }

  const timers: Timers = {
    earliest,
    kept: () => entries.size,
    check() {
      const bun = jest.getTimerCount()
      if (bun !== entries.size) return `Bun holds ${bun} timers and the clock keeps ${entries.size}`
      const now = Date.now()
      for (const e of entries) {
        if (e.due < now - 1) return `a kept ${e.kind} due at ${e.due} has not fired with the clock at ${now}`
      }
      return undefined
    },
    around: {
      setTimeout: fake.setTimeout as typeof setTimeout,
      setInterval: fake.setInterval as typeof setInterval,
      clearTimeout: fake.clearTimeout as typeof clearTimeout,
      clearInterval: fake.clearInterval as typeof clearInterval,
    },
    moving(on) { inMove = on; changed() },
    uninstall() {
      g.setTimeout = fake.setTimeout
      g.setInterval = fake.setInterval
      g.clearTimeout = fake.clearTimeout
      g.clearInterval = fake.clearInterval
      Bun.sleep = fake.sleep as typeof Bun.sleep
      AbortSignal.timeout = fake.signalTimeout as typeof AbortSignal.timeout
      if (current === timers) current = undefined
    },
  }
  current = timers
  return timers
}

// setImmediate is not faked, so it lets pending I/O and promise chains run.
const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const turns = async () => { for (let i = 0; i < 3; i++) await turn() }

export type MoveKind = 'step' | 'jump' | 'settle'
// One move of the clock to `to`, returning what a failed check names, if
// any. Step 1 takes what reached the process at the moment the clock stands
// at: in a step or a settle, `wake` lets a held poll look for a round, then
// three turns of the event loop run what is queued. A jump wakes no held
// poll: the settle right before it took every round written by then, and the
// harness settles again for one written since, so the only round its step 1
// could find is one another server writes during the same jump, at its
// target, while this process's clock still stands at the jump's start. The
// checks run before the clock moves, and in a jump a kept timer due before
// the target fails it: the process took something its last settle did not
// see. A settle is step 1 alone. Step 2 moves from timer to timer up to
// `to`, each timer at its own moment and in its order, three turns after
// each, a stop timer at `to` keeping the clock from passing it, the checks
// before each advance and at the move's end. A failed check stops the move
// where it stands.
export async function move(timers: Timers, to: number, kind: MoveKind, wake: () => void = () => {}): Promise<string | undefined> {
  timers.moving(true)
  try {
    if (kind !== 'jump') wake()
    await turns()
    const first = timers.check()
    if (first) return `${first}, before the clock moved`
    const due = timers.earliest()
    if (kind === 'jump' && due !== undefined && due < to) return `a timer falls due at ${due}, before the jump's target ${to}`
    if (kind === 'settle') return undefined
    // One more timer, due at the time to move to, keeps the clock from
    // passing it.
    const stop = setTimeout(() => {}, Math.max(0, to - Date.now()))
    let failed: string | undefined
    for (let still = 0; Date.now() < to;) {
      failed = timers.check()
      if (failed) { failed = `${failed}, before a timer at ${Date.now()}`; break }
      const before = Date.now()
      jest.advanceTimersToNextTimer()
      await turns()
      // Timers that keep coming due at the same instant would hold the clock
      // there; after a thousand of them it moves 1 ms.
      still = Date.now() === before ? still + 1 : 0
      if (still > 1000) { jest.advanceTimersByTime(1); still = 0 }
    }
    clearTimeout(stop)
    if (failed) return failed
    const last = timers.check()
    return last ? `${last}, at the move's end` : undefined
  } finally {
    timers.moving(false)
  }
}
