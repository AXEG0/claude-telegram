// Every 429 any of the server's Telegram calls gets writes one flood control
// line to the log, naming the call, the chat and the wait (flood.ts), beside
// any line its caller already writes, in the running server. Only Telegram's
// HTTP is fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, until, wait, type Call, type Server } from './fixtures/harness.ts'
import { FLOOD_LINE } from './flood.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const PEER = { id: 7080, is_bot: true, first_name: 'Peer', username: 'peer_eighty_bot' }
const now = () => Math.floor(Date.now() / 1000)
const tooMany = (n: number) => ({ error_code: 429, description: `Too Many Requests: retry after ${n}`, parameters: { retry_after: n } })
const PREFIX = `telegram channel: ${FLOOD_LINE}`
const floodLines = (srv: Server) => srv.stderr().split('\n').filter(l => l.startsWith(PREFIX))
// The one flood control line the server wrote, naming the call, the chat and
// the wait, with the hold's end.
function expectOneLine(srv: Server, method: string, chat: string, n: number): void {
  const lines = floodLines(srv)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toStartWith(`${PREFIX}${method} to chat ${chat}: 429, retry after ${n} s, held until `)
  expect(lines[0]).toMatch(/held until \d\d:\d\d:\d\d UTC \(Telegram: Too Many Requests: retry after \d+\)$/)
  expect(lines[0]).toEndWith(`(Telegram: Too Many Requests: retry after ${n})`)
}
const refused = (dir: string, method: string) => calls(dir).filter(c => c.method === method && c.refused)

type Options = { rules?: object[]; env?: Record<string, string>; argv?: string[] }
async function server(dir: string, o: Options = {}): Promise<Server> {
  const polling = !o.argv
  const srv = start(dir, o.argv ?? fixture.argv, { TELEGRAM_TEST_RULES: JSON.stringify(o.rules ?? []), ...o.env })
  await srv.ready()
  if (polling) await until(() => srv.stderr().includes('polling as '), 6000)
  return srv
}
const tool = async (srv: Server, name: string, args: object) => (await srv.request('tools/call', { name, arguments: args })).result
const text = (r: any): string => r.content[0].text

describe.skipIf(process.platform !== 'linux')('a flood control line for every 429', () => {
  test('a reply\'s text part', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendMessage', has: 'hello', times: 1, error: tooMany(7) }] })
    const r = await tool(srv, 'reply', { chat_id: '1', text: 'hello' })
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('reply failed: not sent; Telegram asks to wait 7 s (Telegram answered 429: Too Many Requests: retry after 7)')
    expectOneLine(srv, 'sendMessage', '1', 7)
    await srv.close()
  }, 15000)

  test('a reply\'s album to another bot, its chat named by @username', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', String(PEER.id)] })
    mkdirSync(join(dir, 'inbox'))
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, 'inbox', f), f)
    const srv = await server(dir, {
      argv: ['claude', '-p', 'hello'],
      env: { TELEGRAM_TEST_USERS: JSON.stringify({ [PEER.id]: PEER }) },
      rules: [{ method: 'sendMediaGroup', times: 1, error: tooMany(11) }],
    })
    const r = await tool(srv, 'reply', { chat_id: String(PEER.id), text: 'the files', files: [join(dir, 'inbox', 'a.txt'), join(dir, 'inbox', 'b.txt')] })
    expect(r.isError).toBe(true)
    expect(refused(dir, 'sendMediaGroup').map(c => c.payload.chat_id)).toEqual([`@${PEER.username}`])
    expectOneLine(srv, 'sendMediaGroup', `@${PEER.username}`, 11)
    await srv.close()
  }, 15000)

  // The first update the server handles, so its reply goes through the API
  // grammY gives that update, never one made after it.
  test('a command reply, through the update\'s own API, beside its own line', async () => {
    const dir = state()
    deliver(dir, [{ message: { message_id: 1, date: now(), from: OWNER, chat: { id: 1, type: 'private' }, text: '/help', entities: [{ type: 'bot_command', offset: 0, length: 5 }] } }])
    const srv = await server(dir, { rules: [{ method: 'sendMessage', has: 'Messages you send here', times: 1, error: tooMany(12) }] })
    await until(() => srv.stderr().includes('/help reply not sent'), 6000)
    expect(srv.stderr()).toContain('telegram channel: /help reply not sent: Call to \'sendMessage\' failed! (429: Too Many Requests: retry after 12)')
    expectOneLine(srv, 'sendMessage', '1', 12)
    await srv.close()
  }, 15000)

  test('a poll, which names no chat, beside the poll\'s own line', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'getUpdates', times: 1, error: tooMany(1) }] })
    await until(() => calls(dir).filter(c => c.method === 'getUpdates').length >= 2, 6000)
    expect(srv.stderr()).toMatch(/telegram channel: poll failed after \d+\.\d s: 429: Too Many Requests: retry after 1\n/)
    expect(floodLines(srv)).toEqual([`${PREFIX}getUpdates to no chat: 429, retry after 1 s, nothing held (Telegram: Too Many Requests: retry after 1)`])
    await srv.close()
  }, 15000)
})

describe.skipIf(process.platform !== 'linux')('a flood control line for every 429 of the subagents message', () => {
})
