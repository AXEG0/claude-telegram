// A message that waits while Claude Code starts. Claude Code drops a channel
// event that comes before it listens, with no error to the server; here it
// listens LISTENS_MS after its initialized notification, over twice the
// slowest start measured. Only Telegram's HTTP is fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, driveClock, EXIT_MS, start, state, until, wait, type Server } from './fixtures/harness.ts'
import { ownerWrites } from './fixtures/session.ts'
import { LISTEN_MS } from './polling.ts'

const LISTENS_MS = 2000

beforeEach(driveClock)
afterEach(cleanup)

// What the session gets: every event handed once Claude Code listens.
async function sessionGets(channel: Server): Promise<string[]> {
  await channel.connect()
  await wait(LISTENS_MS)
  const dropped = channel.inbound().length
  await wait(LISTEN_MS + 5000)
  return channel.inbound().slice(dropped).map(n => n.content)
}

describe.skipIf(process.platform !== 'linux')('a message that waits while Claude Code starts', () => {
  test('one Telegram holds reaches the session once', async () => {
    const dir = state()
    ownerWrites(dir, 'sent during the restart')
    expect(await sessionGets(start(dir, fixture.argv))).toEqual(['sent during the restart'])
  }, 20000)

  test('one the record holds from a server that stopped reaches the session once', async () => {
    const dir = state()
    ownerWrites(dir, 'cut off by the restart')
    const first = start(dir, fixture.argv)
    await first.connect()
    await until(() => { try { return readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').includes('"start"') } catch { return false } }, 20000)
    process.kill(first.serverPid(), 'SIGKILL')
    await until(() => first.exited())
    expect(first.inbound()).toEqual([])
    expect(await sessionGets(start(dir, fixture.argv))).toEqual(['cut off by the restart'])
  }, 20000)

  test('a server that stops during the wait polls nothing and exits', async () => {
    const dir = state()
    ownerWrites(dir, 'for the next server')
    const channel = start(dir, fixture.argv)
    await channel.connect()
    await wait(LISTENS_MS)
    channel.child.stdin.end()
    await until(() => channel.exited(), EXIT_MS)
    expect(channel.inbound()).toEqual([])
    expect(calls(dir).filter(c => c.method === 'getUpdates' && c.payload.timeout !== undefined)).toEqual([])
  }, 20000)
})
