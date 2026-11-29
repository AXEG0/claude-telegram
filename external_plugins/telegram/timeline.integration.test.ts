// The timeline command over the records a running server wrote, on the fake
// Telegram and the driven clock: a reply and the message it answers, a poll
// held past its deadline, and a stall a 502 opens and the probe closes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, until, type Server } from './fixtures/harness.ts'
import { PROBE_MS } from './stall.ts'
import { timeline } from './timeline.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const DM = { id: 1, type: 'private' }
const BAD_GATEWAY = { error_code: 502, description: 'Bad Gateway' }

async function server(dir: string, rules: object[] = [], env: Record<string, string> = {}): Promise<Server> {
  const srv = start(dir, fixture.argv, { TELEGRAM_TEST_RULES: JSON.stringify(rules), ...env })
  await srv.ready()
  await until(() => srv.stderr().includes('polling as '), 6000)
  return srv
}
const text = async (srv: Server, args: object) => (await srv.request('tools/call', { name: 'reply', arguments: args })).result.content[0].text as string
const arrivals = (dir: string) => (existsSync(join(dir, 'arrivals.jsonl')) ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8') : '')
const rowsOf = (out: string) => out.split('timeline:\n')[1]!.trimEnd().split('\n')

describe.skipIf(process.platform !== 'linux')('the timeline on a running server', () => {
  test("I1: the reply's call line with the id its answer named, and the message's arrival with its delay and closing line, both ids among the ids made", async () => {
    const dir = state()
    const from = Date.now() - 60_000
    const srv = await server(dir)
    const date = Math.floor(Date.now() / 1000) - 3
    deliver(dir, [{ message: { message_id: 600, date, from: OWNER, chat: DM, text: 'hello' } }])
    await until(() => srv.inbound().some(n => n.content === 'hello'))
    await until(() => arrivals(dir).includes('"line":"done"'))
    const answer = await text(srv, { chat_id: '1', text: 'the answer' })
    const id = Number(/^sent \(id: (\d+)\)$/.exec(answer)![1])
    const out = timeline(dir, { from, to: Date.now() + 60_000, now: Date.now() })
    const rows = rowsOf(out)
    expect(rows.some(r => / call \d+ sendMessage chat 1: ok, message (\d+), \d+ ms$/.exec(r)?.[1] === String(id))).toBe(true)
    const arrival = rows.find(r => r.includes(' in   update 1 chat 1 message 600 text: '))!
    expect(arrival).toMatch(new RegExp(`sent ${new Date(date * 1000).toISOString().replace('.000Z', 'Z')}, delay \\d+\\.\\d s; handed \\S+, delivered$`))
    const sent = out.split('\n').find(l => l.startsWith('  sent: '))!
    const arrived = out.split('\n').find(l => l.startsWith('  arrived: '))!
    expect(sent.slice(8).split(', ')).toContain(String(id))
    expect(arrived.slice(11).split(', ')).toContain('600')
    await srv.close()
  }, 30000)

  test('I2: a poll held past its 45 s deadline prints one line marked as a failed poll, counted once', async () => {
    const dir = state()
    const from = Date.now() - 60_000
    const srv = await server(dir, [{ method: 'getUpdates', skip: 1, times: 1, hang: true }], { TELEGRAM_TEST_LONG_POLL: '1' })
    // The first poll is held until the long poll's own end, the second until
    // its deadline.
    await until(() => srv.stderr().includes('poll failed after'), 120_000)
    const out = timeline(dir, { from, to: Date.now() + 1000, now: Date.now() })
    expect(rowsOf(out).filter(r => r.includes(' [failed poll] telegram channel: poll failed after 45.0 s: no answer within 45 s'))).toHaveLength(1)
    expect(out).toMatch(/\nfailed polls: 1, first \S+, last \S+; conflicts: 0; polling errors: 0\n/)
    await srv.close()
  }, 90000)

  test('I3: a reply answered 502 is a write left unanswered, and the stall it opens and the probe closes is one stall', async () => {
    const dir = state()
    const from = Date.now() - 60_000
    const srv = await server(dir, [{ method: 'sendMessage', has: 'lost', error: BAD_GATEWAY }])
    await text(srv, { chat_id: '1', text: 'a lost reply' })
    await until(() => calls(dir).filter(c => c.method === 'setMyCommands').length === 2, PROBE_MS + 5000)
    await until(() => srv.stderr().includes('stall closed: '), 5000)
    const out = timeline(dir, { from, to: Date.now() + 1000, now: Date.now() })
    expect(out).toMatch(/\nwrites Telegram left unanswered:\n {2}\S+ sendMessage chat 1: answered 502, \d+ ms\n/)
    const stalls = out.split('\nstalls:\n')[1]!.split('\narrivals:')[0]!.split('\n')
    expect(stalls).toHaveLength(1)
    expect(stalls[0]).toMatch(/^ {2}server \d+: since \S+, opened \S+; closed \S+, until \S+, by setMyCommands, the probe; 1 send$/)
    await srv.close()
  }, 90000)
})
