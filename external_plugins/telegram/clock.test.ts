// The driven clock's record of each process's timers (fixtures/timers.ts),
// under Bun's fake timers in this process: the moment each kind of timer
// falls due, the count beside Bun's own, and the checks that fail a move
// when a timer is set or cleared by a way the record misses.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { install, move, type Timers } from './fixtures/timers.ts'

const T0 = 1_000_000
let timers: Timers
beforeEach(() => {
  jest.useFakeTimers({ now: T0 } as never)
  timers = install()
})
afterEach(() => {
  timers.uninstall()
  jest.useRealTimers()
})

const turns = async () => { for (let i = 0; i < 3; i++) await new Promise<void>(r => setImmediate(r)) }
// One step of Bun's clock to its next timer, the work it starts run, after
// checking that the earliest moment kept is where Bun moves and both counts
// agree before and after.
async function next(): Promise<void> {
  expect(timers.kept()).toBe(jest.getTimerCount())
  const due = timers.earliest()
  jest.advanceTimersToNextTimer()
  await turns()
  expect(Date.now()).toBe(due!)
  expect(timers.kept()).toBe(jest.getTimerCount())
}

test('each kind of timer is known by the moment Bun fires it: timeouts of 0, -5, 0.4, 1.5, 2.7, NaN, 2**31 and "30" ms, an interval, Bun.sleep and AbortSignal.timeout', async () => {
  for (const ms of [0, -5, 0.4, 1.5, 2.7, NaN, 2 ** 31, '30']) setTimeout(() => {}, ms as number)
  const interval = setInterval(() => {}, 7)
  void Bun.sleep(12.6)
  void Bun.sleep(0)
  AbortSignal.timeout(15.2)
  AbortSignal.timeout(0.5)
  expect(timers.kept()).toBe(13)
  expect(timers.kept()).toBe(jest.getTimerCount())
  // The sleep of 0 and the signal of 0.5 fall due at once.
  expect(timers.earliest()).toBe(T0)
  const moments: number[] = []
  while (Date.now() < T0 + 30) { await next(); moments.push(Date.now() - T0) }
  expect(moments).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 2, 7, 12, 14, 15, 21, 28, 30])
  clearInterval(interval)
  expect(timers.kept()).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
  expect(timers.earliest()).toBeUndefined()
})

test('an interval is known by its next firing after each one, a refreshed timer by its new moment, and a timer cleared, closed or fired, a settled sleep and an aborted signal not at all', async () => {
  const interval = setInterval(() => {}, 10)
  expect(timers.earliest()).toBe(T0 + 10)
  await next()
  expect(timers.earliest()).toBe(T0 + 20)
  clearInterval(interval)
  expect(timers.earliest()).toBeUndefined()

  const refreshed = setTimeout(() => {}, 10)
  jest.advanceTimersByTime(4)
  refreshed.refresh()
  expect(timers.earliest()).toBe(Date.now() + 10)
  await next()
  expect(timers.kept()).toBe(0)
  // Refreshed once it fired, it falls due again.
  refreshed.refresh()
  expect(timers.earliest()).toBe(Date.now() + 10)
  expect(timers.kept()).toBe(jest.getTimerCount())
  clearTimeout(refreshed)

  const cleared = setTimeout(() => {}, 5)
  clearTimeout(cleared)
  const byNumber = setTimeout(() => {}, 5)
  clearTimeout(Number(byNumber) as never)
  const closed = setTimeout(() => {}, 5)
  closed.close()
  closed.refresh()
  const crossed = setInterval(() => {}, 5)
  clearTimeout(crossed)
  expect(timers.kept()).toBe(0)
  expect(jest.getTimerCount()).toBe(0)

  let slept = false
  void Bun.sleep(3).then(() => { slept = true })
  const signal = AbortSignal.timeout(4)
  setTimeout(() => {}, 5)
  expect(timers.kept()).toBe(3)
  await next()
  expect(slept).toBe(true)
  expect(timers.kept()).toBe(2)
  await next()
  expect(signal.aborted).toBe(true)
  expect(timers.kept()).toBe(1)
  await next()
  expect(timers.kept()).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
})

// A small seeded generator, so a run that parts from Bun can be named and
// run again.
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

test('over 500 seeded runs of setting, clearing, refreshing and firing timers of every kind, the earliest moment and the count stay equal to Bun\'s', async () => {
  const delays = [0, -1, 0.3, 1, 1.7, 2, 3, 5, 8, 13, 21, NaN, 2 ** 31, '4']
  for (let seed = 1; seed <= 500; seed++) {
    const random = seeded(seed)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
    const made: ReturnType<typeof setTimeout>[] = []
    const where = (step: number, what: string) => `seed ${seed}, step ${step}, ${what}`
    for (let step = 0; step < 40; step++) {
      const op = Math.floor(random() * 10)
      let what = ''
      if (op === 0) { what = 'timeout'; made.push(setTimeout(() => {}, pick(delays) as number)) }
      else if (op === 1) { what = 'interval'; made.push(setInterval(() => {}, pick([1, 3, 7, 10]))) }
      else if (op === 2 && made.length) {
        const t = pick(made)
        what = pick(['clearTimeout', 'clearInterval', 'by number', 'close'])
        if (what === 'clearTimeout') clearTimeout(t)
        else if (what === 'clearInterval') clearInterval(t)
        else if (what === 'by number') clearTimeout(Number(t) as never)
        else t.close()
      } else if (op === 3 && made.length) { what = 'refresh'; pick(made).refresh() }
      else if (op === 4) { what = 'sleep'; void Bun.sleep(pick([0, 1, 2.5, 6, 9])) }
      else if (op === 5) { what = 'signal'; AbortSignal.timeout(pick([0, 0.5, 2, 5])) }
      else if (op === 6) { what = 'advance by'; jest.advanceTimersByTime(pick([1, 2, 5, 11])); await turns() }
      else if (jest.getTimerCount() > 0) {
        what = 'advance to next'
        const due = timers.earliest()
        jest.advanceTimersToNextTimer()
        await turns()
        if (Date.now() !== due) throw new Error(`${where(step, what)}: Bun moved to ${Date.now()}, the earliest kept was ${due}`)
      }
      if (timers.kept() !== jest.getTimerCount()) throw new Error(`${where(step, what)}: kept ${timers.kept()}, Bun ${jest.getTimerCount()}`)
      const late = timers.check()
      if (late) throw new Error(`${where(step, what)}: ${late}`)
    }
    for (const t of made) clearTimeout(t)
    for (let i = 0; jest.getTimerCount() > 0 && i < 100; i++) {
      const due = timers.earliest()
      jest.advanceTimersToNextTimer()
      await turns()
      if (Date.now() !== due) throw new Error(`seed ${seed}, draining: Bun moved to ${Date.now()}, the earliest kept was ${due}`)
    }
    expect(jest.getTimerCount()).toBe(0)
    expect(timers.kept()).toBe(0)
  }
})

test('a timer set around the wrapping fails the check before the clock moves, naming both counts, and one set around it by a timer that fires in a step fails the check before the next advance', async () => {
  timers.around.setTimeout(() => {}, 50)
  expect(await move(timers, T0 + 100, 'step')).toBe('Bun holds 1 timers and the clock keeps 0, before the clock moved')
  expect(Date.now()).toBe(T0)
  jest.clearAllTimers()

  setTimeout(() => { timers.around.setTimeout(() => {}, 30) }, 10)
  setTimeout(() => {}, 20)
  // The move's own stop timer is in both counts.
  expect(await move(timers, T0 + 100, 'step')).toBe(`Bun holds 3 timers and the clock keeps 2, before a timer at ${T0 + 10}`)
  expect(Date.now()).toBe(T0 + 10)
})

test('a kept timer Bun no longer holds fails the count check at once, and with a repeating timer set around the wrapping offsetting it, fails the entry check at the first check past its moment', async () => {
  const stale = setTimeout(() => {}, 20)
  timers.around.clearTimeout(stale)
  expect(await move(timers, T0 + 100, 'step')).toBe('Bun holds 0 timers and the clock keeps 1, before the clock moved')
  expect(Date.now()).toBe(T0)

  timers.around.setInterval(() => {}, 10)
  expect(timers.kept()).toBe(jest.getTimerCount())
  expect(await move(timers, T0 + 100, 'step')).toBe(`a kept timeout due at ${T0 + 20} has not fired with the clock at ${T0 + 30}, before a timer at ${T0 + 30}`)
  expect(Date.now()).toBe(T0 + 30)
})

test('a jump whose earliest moment falls before its target after step 1 stops before the clock moves, naming the moment and the target', async () => {
  setTimeout(() => {}, 5000)
  // Work that lands as the jump starts, which its step 1 runs, sets a timer
  // the settle before it never saw. A jump wakes no held poll.
  let woken = false
  setImmediate(() => { setTimeout(() => {}, 50) })
  expect(await move(timers, T0 + 5000, 'jump', () => { woken = true })).toBe(`a timer falls due at ${T0 + 50}, before the jump's target ${T0 + 5000}`)
  expect(woken).toBe(false)
  expect(Date.now()).toBe(T0)
  // The same jump with nothing taken in step 1 moves to its target.
  jest.clearAllTimers()
  timers.uninstall()
  timers = install()
  setTimeout(() => {}, 5000)
  expect(await move(timers, T0 + 5000, 'jump')).toBeUndefined()
  expect(Date.now()).toBe(T0 + 5000)
})
