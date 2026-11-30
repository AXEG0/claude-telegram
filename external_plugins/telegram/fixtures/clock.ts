// The production server's preload under a driven clock: the offline Telegram
// fake, then Bun's fake timers, which stop every clock in this process
// (Date.now, performance.now, setTimeout, setInterval, Bun.sleep), and the
// record of every pending timer with the moment it falls due (timers.ts),
// which the server's code loads after. The clock starts at the time the test
// gives in TELEGRAM_TEST_CLOCK_NOW, so every server of a test shares one
// timeline, and it moves only when the test asks: the test writes the time to
// move to, and the move's kind, into clock/<pid> in the state folder and sends
// SIGUSR2. Each move first takes what reached the server at the moment the
// clock stands at, a held poll looking for a round included in a step or a
// settle; a settle is that alone. A step or a jump then moves from timer to
// timer, so each timer fires at its own due time and in its order, and the work
// a timer starts, an awaited sleep's next step included, runs before the next
// timer. The checks of timers.ts run before the clock moves, before each timer
// and at the move's end, and a failed one stops the move. It writes where it
// stopped, the earliest moment a timer falls due, both counts of timers and
// what a failed check names to clock/<pid>.now, and the earliest moment alone
// to clock/<pid>.due, also whenever it changes outside a move. The test moves
// every server to the same time, so a server that started while the clock was
// moving catches up on its next move. What the server has taken from its input,
// in bytes, and whether the input ended, it writes to clock/<pid>.input: the
// test moves the clock only once each server has taken all it wrote, so a
// request is read at the time the test wrote it. The bytes it has handed each
// of its two outputs it writes to clock/<pid>.output: the test moves the clock
// only once it has read them.
import { wakePolls } from './telegram-preload.ts'
import { jest } from 'bun:test'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { install, move, type MoveKind } from './timers.ts'

const folder = join(process.env.TELEGRAM_STATE_DIR!, 'clock')
mkdirSync(folder, { recursive: true })
const request = join(folder, String(process.pid))

function publish(path: string, value: object): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value))
  renameSync(`${path}.tmp`, path)
}

jest.useFakeTimers({ now: Number(process.env.TELEGRAM_TEST_CLOCK_NOW) || Date.now() } as never)
const timers = install(due => publish(`${request}.due`, { due: due ?? null }))

function stopped(n: number, failed?: string): void {
  const due = timers.earliest() ?? null
  publish(`${request}.due`, { due })
  publish(`${request}.now`, { n, now: Date.now(), due, kept: timers.kept(), bun: jest.getTimerCount(), ...(failed ? { failed } : {}) })
}

// Counted as the input hands each chunk, and its end, to the server's own
// listeners, once they have run. A listener of its own here would start the
// input flowing before the server listens, and lose what came first.
const input = join(folder, `${process.pid}.input`)
let taken = 0
let ended = false
function took(): void {
  publish(input, { bytes: taken, ended })
}
const emit = process.stdin.emit
process.stdin.emit = function (this: typeof process.stdin, event: string | symbol, ...args: unknown[]) {
  try {
    return emit.call(this, event, ...args)
  } finally {
    if (event === 'data') {
      const chunk = args[0] as string | Uint8Array
      taken += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
      took()
    }
    if ((event === 'end' || event === 'close') && !ended) {
      ended = true
      took()
    }
  }
} as typeof process.stdin.emit

// The bytes handed each output, counted in the encoding each chunk is handed
// in. The standard output carries the MCP transport's messages; the plugin's
// log replaces the error output's write with one that masks a line and then
// calls this one, so its bytes are counted as masked.
const output = join(folder, `${process.pid}.output`)
const handed = { out: 0, err: 0 }
for (const [stream, key] of [[process.stdout, 'out'], [process.stderr, 'err']] as const) {
  const write = stream.write
  stream.write = function (this: typeof stream, chunk: unknown, ...rest: unknown[]) {
    const written = (write as (...a: unknown[]) => boolean).call(this, chunk, ...rest)
    handed[key] += typeof chunk === 'string'
      ? Buffer.byteLength(chunk, typeof rest[0] === 'string' ? rest[0] as BufferEncoding : 'utf8')
      : (chunk as Uint8Array).byteLength
    publish(output, handed)
    return written
  } as typeof stream.write
}

let moving = Promise.resolve()
process.on('SIGUSR2', () => {
  moving = moving.then(async () => {
    const { n, to, kind } = JSON.parse(readFileSync(request, 'utf8')) as { n: number; to: number; kind?: MoveKind }
    const failed = await move(timers, to, kind ?? 'step', wakePolls)
    stopped(n, failed)
  }).catch(err => { process.stderr.write(`telegram test clock: ${err}\n`) })
})
// The test signals only a server whose clock it can see, so the clock shows
// only once the signal has a handler: unhandled, SIGUSR2 ends the process.
stopped(0)
