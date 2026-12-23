// The driven clock in the running server (fixtures/clock.ts, timers.ts and
// the drive in harness.ts): a stretch where nothing falls due costs one move,
// a held poll and a round written while it is held, the waits' limits on the
// test's clock and none in real time, what a server writes reaching the test
// before any move, the clock's checks, and the waits cleanup names. Only
// Telegram's HTTP is fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { asSeconds, calls, cleanup, deliver, driveClock, EXIT_MS, LONG_POLL_MS, moves, pollGaps, start, state, STEP_MS, until, wait, type Server } from './fixtures/harness.ts'

afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner' }
// The receiving bot of a bridge, as it knows itself; the sending bot is the
// stand-in's own, test_bot, id 123.
const RECEIVER = { id: 7090, is_bot: true, first_name: 'Receiver', username: 'receiving_bot' }
const DM = { id: 1, type: 'private' }
const SEND_ONLY = ['claude', '-p', 'hello']
const now = () => Math.floor(Date.now() / 1000)

async function polling(dir: string, env: Record<string, string> = {}): Promise<Server> {
  const srv = start(dir, fixture.argv, env)
  await srv.ready()
  await until(() => srv.stderr().includes('polling as '), 6000)
  return srv
}
async function sender(dir: string, rules: object[] = []): Promise<Server> {
  const srv = start(dir, SEND_ONLY, { TELEGRAM_TEST_RULES: JSON.stringify(rules) })
  await srv.ready()
  return srv
}
const reply = (srv: Server, text: string, timeout?: number, extra: object = {}) =>
  srv.request('tools/call', { name: 'reply', arguments: { chat_id: '1', text, ...extra } }, timeout)
// Each call's answer the stand-in gave, by when it gave it.
const answers = (dir: string): { method: string; at: number }[] => {
  const file = join(dir, 'answers.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
}
const startLines = (dir: string): { update_id: number; arrived: number }[] => {
  const file = join(dir, 'arrivals.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.line === 'start')
}
const clockFile = (dir: string, pid: number, name: string) => JSON.parse(readFileSync(join(dir, 'clock', `${pid}.${name}`), 'utf8'))
// The server's own pid, read on real time once its parent has started it.
async function serverPid(srv: Server): Promise<number> {
  for (;;) {
    try { const pid = srv.serverPid(); if (pid) return pid } catch {}
    await Bun.sleep(5)
  }
}
const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

describe('on the driven clock', () => {
  beforeEach(driveClock)

  test('two minutes of a polling server with only its own repeating timers due take one jump to each moment one falls due, and no move where nothing is due', async () => {
    const srv = await polling(state())
    const from = moves().length
    await wait(120_000)
    const made = moves().slice(from).filter(m => m.kind !== 'settle')
    for (const m of made) {
      const end = m.at + m.length!
      if (m.kind === 'jump') expect(end).toBe(Math.min(m.due, m.limit))
      if (m.kind === 'step') {
        expect(m.length!).toBeLessThanOrEqual(STEP_MS)
        expect(Math.min(m.due, m.limit)).toBeLessThanOrEqual(m.at + STEP_MS)
      }
    }
    expect(made.length).toBeLessThan(200)
    expect(made.some(m => m.kind === 'jump')).toBe(true)
    await srv.close()
  }, 30000)

  test('an idle polling server takes one poll per 30 s, each held to its timeout, and a round written while one is held is taken at that moment by a settle before any move, whether the test writes it between waits or a wait\'s condition writes it during a settle, into its round file or its bridge folder', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '123'] })
    const bridge = join(dir, 'bridge')
    const srv = await polling(dir, { TELEGRAM_TEST_BRIDGE: JSON.stringify({ dir: bridge, me: RECEIVER }) })
    await wait(LONG_POLL_MS * 3 + 5000)
    expect(asSeconds(pollGaps(dir), [30, 30, 30], 50)).toEqual([30, 30, 30])

    // Between waits.
    const delivered = Date.now()
    deliver(dir, [{ message: { message_id: 10, date: now(), from: OWNER, chat: DM, text: 'between waits' } }])
    await until(() => startLines(dir).some(l => l.update_id === 1), 10_000)
    expect(startLines(dir).find(l => l.update_id === 1)!.arrived).toBe(delivered)

    // By a wait's condition, after a settle's signals: the round file, then
    // the bridge folder.
    const writers: [number, () => void][] = [
      [2, () => writeFileSync(join(dir, 'inbound.json'), JSON.stringify([{ update_id: 2, message: { message_id: 11, date: now(), from: OWNER, chat: DM, text: 'round file' } }]))],
      [1001, () => {
        mkdirSync(bridge, { recursive: true })
        const chat = { id: 123, type: 'private', first_name: 'Test', username: 'test_bot' }
        writeFileSync(join(bridge, '000001.json'), JSON.stringify({ update_id: 1001, message: { message_id: 1, date: now(), from: { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' }, chat, text: 'bridge folder' } }))
      }],
    ]
    for (const [id, write] of writers) {
      let noted: number | undefined
      let wrote: number | undefined
      const outcome = await until(() => {
        if (noted === undefined) {
          const last = moves().at(-1)
          if (last?.kind === 'settle' && last.at === Date.now()) {
            noted = moves().length
            wrote = Date.now()
            write()
          }
          return false
        }
        return startLines(dir).some(l => l.update_id === id)
      }, 10_000).then(() => 'held', (err: Error) => err.message)
      const kinds = moves().slice(noted).map(m => m.kind)
      expect(kinds.at(-1)).toBe('after')
      expect(kinds.slice(0, -1).length).toBeGreaterThanOrEqual(1)
      expect(kinds.slice(0, -1).every(k => k === 'settle')).toBe(true)
      expect(outcome).toBe('held')
      expect(startLines(dir).find(l => l.update_id === id)!.arrived).toBe(wrote!)
    }
    await srv.close()
  }, 30000)

  test('a jump wakes no held poll, so a round another server writes at the jump\'s target reaches a server slow to start that jump at that moment, never before it', async () => {
    const receiverDir = state({ dmPolicy: 'allowlist', allowFrom: ['1', '123'] })
    const bridge = join(receiverDir, 'bridge')
    const receiver = await polling(receiverDir, { TELEGRAM_TEST_BRIDGE: JSON.stringify({ dir: bridge, me: RECEIVER }) })
    const pid = await serverPid(receiver)
    const senderDir = state({ dmPolicy: 'allowlist', allowFrom: ['1', String(RECEIVER.id)] })
    const sender = start(senderDir, SEND_ONLY, {
      TELEGRAM_TEST_USERS: JSON.stringify({ [RECEIVER.id]: RECEIVER }),
      TELEGRAM_TEST_BRIDGE: JSON.stringify({ dir: bridge, username: RECEIVER.username }),
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'sendMessage', preMs: 2000 }]),
    })
    await sender.ready()
    // Half a second off the receiver's own timers, so the send, 2 s on, is
    // what the drive jumps to.
    await wait(500)
    const sent = sender.request('tools/call', { name: 'reply', arguments: { chat_id: String(RECEIVER.id), text: 'from the sender' } }, 10_000)
    // After each settle, the receiver is held stopped for 300 ms of real time,
    // so the sender's part of the jump that follows, its send at the jump's
    // target included, runs before the receiver's starts.
    let heldAt = -1
    await until(() => {
      const log = moves()
      const last = log.at(-1)
      if (last?.kind === 'settle' && last.at === Date.now() && heldAt !== log.length) {
        heldAt = log.length
        process.kill(pid, 'SIGSTOP')
        void realSleep(300).then(() => process.kill(pid, 'SIGCONT'))
      }
      return receiver.inbound().length === 1
    }, 10_000)
    expect((await sent).result.isError).not.toBe(true)
    const written = calls(senderDir).find(c => c.method === 'sendMessage')!.at
    expect(startLines(receiverDir).find(l => l.update_id === 1001)!.arrived).toBe(written)
    expect(receiver.inbound()[0]!.content).toBe('from the sender')
  }, 30000)

  test('no move passes the limit of a running wait: an until with a 5 s limit beside a 60 s wait fails 5 s on, and the 60 s wait ends at its own moment', async () => {
    const srv = await polling(state())
    const t0 = Date.now()
    const long = wait(60_000).then(() => Date.now())
    const short = await until(() => false, 5000).then(() => 'held', (err: Error) => ({ error: err.message, at: Date.now() }))
    expect(short).toEqual({ error: 'subprocess did not reach expected state', at: t0 + 5000 })
    expect(await long).toBe(t0 + 60_000)
    await srv.close()
  }, 30000)

  test('what a server answers during a move reaches the test once the move ends, and the next request comes 1 ms after that answer', async () => {
    const dirA = state(), dirB = state()
    const a = await sender(dirA, [{ method: 'sendMessage', holdMs: 3000 }])
    const b = await sender(dirB)
    const waiting = wait(10_000)
    expect((await reply(a, 'held', 5000)).result.isError).not.toBe(true)
    const answered = answers(dirA).find(x => x.method === 'sendMessage')!.at
    expect(answered).toBe(calls(dirA).find(c => c.method === 'sendMessage')!.at + 3000)
    // The move the answer came in: a jump to it, or a step where another
    // timer fell due within 100 ms.
    const during = moves().find(m => m.kind !== 'settle' && m.at < answered && answered <= m.at + m.length!)!
    const ended = during.at + during.length!
    expect(ended - answered).toBeLessThan(STEP_MS)
    expect(Date.now()).toBe(ended + 1)
    expect((await reply(b, 'next')).result.isError).not.toBe(true)
    expect(calls(dirB).find(c => c.method === 'sendMessage')!.at).toBe(ended + 1)
    await waiting
    await a.close()
    await b.close()
  }, 30000)

  test('what a server writes while it handles a request between moves, its answer and a log line alike, ends the waits on it before any further move, and the bytes it counts as written meet the bytes the test read', async () => {
    const dir = state()
    const srv = await sender(dir)
    const pid = await serverPid(srv)
    const counted = () => clockFile(dir, pid, 'output') as { out: number; err: number }
    // Each of many requests, so an answer left unread when a move is chosen
    // shows in one of them.
    for (let i = 0; i < 25; i++) {
      const listed = moves().length
      const tools = await srv.request('tools/list', {})
      expect(tools.result.tools.length).toBeGreaterThan(0)
      expect(moves().slice(listed).map(m => m.kind)).toEqual(['after'])
      expect(counted().out).toBe(srv.outputRead().out)
      expect(counted().err).toBeLessThanOrEqual(srv.outputRead().err)
    }

    mkdirSync(join(dir, 'inbox'))
    const words = join(dir, 'inbox', 'words.txt')
    writeFileSync(words, 'words from a file')
    const replied = moves().length
    const [sent] = await Promise.all([
      srv.request('tools/call', { name: 'reply', arguments: { chat_id: '1', text_files: [words] } }),
      until(() => /: text from .*words\.txt.*; its copy: /.test(srv.stderr())),
    ])
    expect(sent.result.isError).not.toBe(true)
    expect(moves().slice(replied).map(m => m.kind)).toEqual(['after', 'after'])
    expect(counted().out).toBe(srv.outputRead().out)
    // The copy line among them: a count that missed the error output would
    // still be at most what the test read, so it must have counted something.
    expect(counted().err).toBeGreaterThan(0)
    expect(counted().err).toBeLessThanOrEqual(srv.outputRead().err)
    await srv.close()
  }, 30000)

  test.each([
    ['a timer set around the wrapping', { aroundMs: 2000 }, 1],
    ['a kept timer Bun no longer holds', { strayMs: 2000 }, -1],
  ] as const)('%s, made while the server handles a request between moves, fails the test at the next check before the clock moves, naming both counts', async (_, rule, more) => {
    const dir = state()
    const srv = await sender(dir, [{ method: 'sendMessage', ...rule }])
    const pid = await serverPid(srv)
    const asked = Date.now()
    const error = await reply(srv, 'set a timer').then(() => 'answered', (err: Error) => err.message)
    const counts = /^the test clock of server (\d+) stopped its step to (\d+): Bun holds (\d+) timers and the clock keeps (\d+), before the clock moved$/.exec(error)
    expect(counts).not.toBeNull()
    expect(Number(counts![1])).toBe(pid)
    expect(Number(counts![2])).toBe(asked + 1)
    expect(Number(counts![3]) - Number(counts![4])).toBe(more)
    expect(clockFile(dir, pid, 'now').now).toBe(asked)
  }, 30000)

  test('a server held stopped for 6 s of real time while ready() waits answers initialize, and an until with a 1 s limit passes when its condition comes 500 ms of clock in while the server is held stopped for 3 s', async () => {
    const dir = state()
    const srv = start(dir, SEND_ONLY)
    const pid = await serverPid(srv)
    process.kill(pid, 'SIGSTOP')
    let started = performance.now()
    void realSleep(6000).then(() => process.kill(pid, 'SIGCONT'))
    await srv.ready()
    expect(performance.now() - started).toBeGreaterThanOrEqual(6000)

    const t0 = Date.now()
    process.kill(pid, 'SIGSTOP')
    started = performance.now()
    void realSleep(3000).then(() => process.kill(pid, 'SIGCONT'))
    // A wait of 500 ms beside it brings the clock to that moment.
    await Promise.all([wait(500), until(() => Date.now() >= t0 + 500, 1000)])
    expect(Date.now()).toBe(t0 + 501)
    expect(performance.now() - started).toBeGreaterThanOrEqual(3000)
    await srv.close()
  }, 30000)

  test('a request whose server exits before answering fails at once, naming the exit and the server\'s error output', async () => {
    const dir = state()
    const srv = await sender(dir, [{ method: 'sendMessage', hang: true }])
    const asked = Date.now()
    const failed = reply(srv, 'never answered', 60_000).then(() => 'answered', (err: Error) => err.message)
    await until(() => calls(dir).some(c => c.method === 'sendMessage'))
    process.kill(srv.serverPid(), 'SIGKILL')
    const error = await failed
    expect(error).toStartWith('tools/call can no longer be answered: the server exited with code 1: ')
    expect(error).toContain('send-only')
    expect(Date.now() - asked).toBeLessThan(1000)
  }, 30000)

  test('a wait the case leaves running when it ends is named by cleanup, after cleanup has ended its server, with what it waited for, its limit, the clock that passed and, for a request, the calls since it was sent', async () => {
    const dir = state()
    const srv = await sender(dir, [{ method: 'sendMessage', hang: true }])
    let failure: string | undefined
    void reply(srv, 'left running', 60_000).catch((err: Error) => { failure = err.message })
    await until(() => calls(dir).some(c => c.method === 'sendMessage'))
    const named = await cleanup().then(() => 'clean', (err: Error) => err.message)
    expect(named).toStartWith('the test left these waits running:\n  the tools/call request, its limit 60000 ms, ')
    expect(named).toContain('ms of the test\'s clock passed')
    expect(named).toContain('send-only')
    expect(named).toMatch(/Telegram calls since it was sent, by when each reached the fake on the test's clock:\n(?: {2}.*\n)* {2}\d+ ms: server \d+ \(this call's\) sendMessage/)
    expect(named).not.toContain('a server\'s exit')
    // The request failed at once when cleanup ended its server.
    await until(() => failure !== undefined)
    expect(failure).toStartWith('tools/call can no longer be answered: the server exited')
  }, 30000)

  test('a server whose outputs the test destroyed keeps moving with the test clock and writing, and no wait or guard holds for the bytes nobody reads', async () => {
    const dir = state()
    const srv = await sender(dir, [{ method: 'sendMessage', holdMs: 5000 }])
    const pid = await serverPid(srv)
    const failed = reply(srv, 'held while its outputs go', 20_000).then(() => 'answered', (err: Error) => err.message)
    await until(() => calls(dir).some(c => c.method === 'sendMessage'))
    srv.child.stdout.destroy()
    srv.child.stderr.destroy()
    expect(await failed).toStartWith('tools/call can no longer be answered: the test destroyed the server\'s output: ')
    const started = performance.now()
    await wait(10_000)
    expect(performance.now() - started).toBeLessThan(15_000)
    expect(clockFile(dir, pid, 'now').now).toBe(Date.now())
    // The reply's answer, written after the hold, reached no reader.
    expect(answers(dir).some(x => x.method === 'sendMessage')).toBe(true)
    expect(clockFile(dir, pid, 'output').out).toBeGreaterThan(srv.outputRead().out)
  }, 30000)
})

describe('off the driven clock', () => {
  test('off the driven clock, a request to a server held stopped for 6 s of real time answers, and the case ends inside its own limit', async () => {
    const srv = start(state(), SEND_ONLY)
    const pid = await serverPid(srv)
    process.kill(pid, 'SIGSTOP')
    const started = performance.now()
    void realSleep(6000).then(() => process.kill(pid, 'SIGCONT'))
    await srv.ready()
    expect(performance.now() - started).toBeGreaterThanOrEqual(6000)
    const tools = await srv.request('tools/list', {})
    expect(tools.result.tools.length).toBeGreaterThan(0)
    await srv.close()
  }, 30000)

  test('off the driven clock, cleanup gives a server that does not exit EXIT_MS of real time and then ends it with SIGKILL, naming no wait of its own', async () => {
    const srv = start(state(), SEND_ONLY)
    await srv.ready()
    const pid = srv.serverPid()
    process.kill(pid, 'SIGSTOP')
    const started = performance.now()
    await cleanup()
    expect(performance.now() - started).toBeGreaterThanOrEqual(EXIT_MS)
    // Gone, or dead and not yet collected by its new parent.
    await until(() => {
      try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]![0] === 'Z' } catch { return true }
    })
  }, 30000)
})
