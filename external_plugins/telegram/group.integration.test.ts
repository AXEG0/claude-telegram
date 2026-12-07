// Finding a group's id with /group, in the running server: the command, the
// one-time keyboard whose button opens Telegram's chat picker, and the answer
// to a picked group (a chat_shared message), each behind the access checks
// that exist, with nothing kept and nothing handed to the session. Only
// Telegram's HTTP is fake (fixtures/telegram-preload.ts). The harness pins
// TELEGRAM_ACCESS_MODE=static unless a test sets it, so every case but the
// static one passes LIVE.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join, relative } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, start, state, until, wait, type Server } from './fixtures/harness.ts'

beforeEach(driveClock)
afterEach(cleanup)

const LIVE = { TELEGRAM_ACCESS_MODE: '' }
const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const STRANGER = { id: 2, is_bot: false, first_name: 'Stranger' }
const MEMBER = { id: 5, is_bot: false, first_name: 'Member', username: 'member' }
// The bot the stand-in's getMe names: the receiving bot itself.
const SELF = { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' }
const dmOf = (u: { id: number }) => ({ id: u.id, type: 'private' })
// Supergroup ids carry Telegram's -100 prefix; a basic group's id does not.
// Each is one no other number in a state folder holds.
const PICKED = -(10 ** 12 + 3517)
const ADMITTED = -(10 ** 12 + 2963)
const OLD = -4073
const MOVED = -(10 ** 12 + 4073)
// A group id kept on allowFrom alone, and one under a groups key set to
// null: neither is an entry, since admitted() drops their messages.
const ALONE = -(10 ** 12 + 5821)
const NULLED = -(10 ** 12 + 6197)
const supergroup = (id: number) => ({ id, type: 'supergroup', title: 'g' })

// Update and message ids grow across the file, so the record of arrivals
// never takes a later update for one it holds.
let updates = 0
let messages = 700
const seconds = () => Math.floor(Date.now() / 1000)
type Update = { update_id: number; message: Record<string, unknown> }
const up = (message: object): Update => ({ update_id: ++updates, message: { message_id: ++messages, date: seconds(), ...message } })
const command = (from: { id: number }, name: string, chat: object = dmOf(from)) =>
  up({ from, chat, text: `/${name}`, entities: [{ type: 'bot_command', offset: 0, length: name.length + 1 }] })
const text = (from: { id: number }, words: string, chat: object = dmOf(from)) => up({ from, chat, text: words })
// What Telegram sends when the sender picks a chat with the button.
const pick = (from: { id: number }, chat_id: number) => up({ from, chat: dmOf(from), chat_shared: { request_id: 1, chat_id } })

const PROMPT = 'Pick the group to admit; add me to it first if it is not listed.'
const BUTTON = {
  keyboard: [[{ text: 'Pick a group', request_chat: { request_id: 1, chat_is_channel: false, bot_is_member: true } }]],
  one_time_keyboard: true,
}
const REMOVED = { remove_keyboard: true }
const ADD = (id: number) => `Run in Claude Code:\n\n/telegram:access group add ${id}`
const ON_LIST = (id: number) => `Group ${id} is already on the allowlist.`
const PINNED = 'This server reads access.json only at its start (TELEGRAM_ACCESS_MODE=static), so the change reaches it once the session restarts, and until then a pick of this group shows this line again.'
const NOT_PAIRED = 'Not paired. Send me a message to get a pairing code.'

const sends = (dir: string) => calls(dir).filter(c => c.method === 'sendMessage')
const arrivals = (dir: string): any[] => existsSync(join(dir, 'arrivals.jsonl'))
  ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  : []
const recorded = (dir: string, ...ups: Update[]) => arrivals(dir).filter(l => ups.some(u => u.update_id === l.update_id))
const access = (dir: string) => JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'))
// What group add writes for a group: an entry object.
const admit = (dir: string, ids: Record<string, object>) => writeFileSync(join(dir, 'access.json'), JSON.stringify({ ...access(dir), groups: { ...access(dir).groups, ...ids } }))
// A message from the operator the session gets once every update before it
// was handled.
async function sentinel(dir: string, s: Server): Promise<void> {
  deliver(dir, [text(OWNER, 'sentinel')])
  await until(() => s.inbound().some(n => n.content === 'sentinel'), 8000)
}
// Each file under the state folder whose bytes hold the text, by its path in
// the folder, but the fake Telegram's own: its round files, its call log and
// answers.jsonl, its record of each answer with the call's payload
// (fixtures/telegram-preload.ts). None of the server's files is left out.
function holding(dir: string, needle: string): string[] {
  const found: string[] = []
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) { walk(path); continue }
      const rel = relative(dir, path)
      if (rel === 'api.jsonl' || rel === 'answers.jsonl' || rel === 'inbound.json' || rel.startsWith('inbound.json.')) continue
      if (readFileSync(path).includes(needle)) found.push(rel)
    }
  }
  walk(dir)
  return found
}

test('the operator finds and admits a group: /group shows the Pick a group button, a group picked with no entry gets the line that admits it, and once it is typed a reply lands in that group', async () => {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {} })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  const ask = command(OWNER, 'group')
  deliver(dir, [ask])
  await until(() => sends(dir).length === 1, 8000)
  // One message with a one-time keyboard of one button, asking for a group or
  // supergroup the bot is in, with no title, username or photo.
  expect(sends(dir)[0]!.payload).toEqual({ chat_id: OWNER.id, text: PROMPT, reply_markup: BUTTON })
  const picked = pick(OWNER, PICKED)
  deliver(dir, [picked])
  await until(() => sends(dir).length === 2)
  expect(sends(dir)[1]!.payload).toEqual({ chat_id: OWNER.id, text: ADD(PICKED), reply_markup: REMOVED })
  await sentinel(dir, s)
  expect(s.inbound().map(n => n.content)).toEqual(['sentinel'])
  expect(recorded(dir, ask, picked)).toEqual([])
  // The operator types the line in Claude Code, and the session's reply to
  // that id lands in that group.
  admit(dir, { [String(PICKED)]: { requireMention: true, allowFrom: [] } })
  const r = (await s.request('tools/call', { name: 'reply', arguments: { chat_id: String(PICKED), text: 'hello group' } })).result
  expect(r.isError).not.toBe(true)
  expect(sends(dir).at(-1)!.payload).toMatchObject({ chat_id: String(PICKED), text: 'hello group' })
  await s.close()
  // The search the next case makes finds the group once a send names it.
  expect(holding(dir, String(PICKED))).not.toEqual([])
}, 20000)

test('only the operator gets the button, and nothing is kept or handed to the session: under pairing a second account gets the not-paired answer, and the pick leaves no line, event or file naming the group', async () => {
  const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], groups: {}, pending: {} })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  const theirs = command(STRANGER, 'group')
  deliver(dir, [theirs])
  await until(() => sends(dir).length === 1, 8000)
  expect(sends(dir)[0]!.payload).toEqual({ chat_id: STRANGER.id, text: NOT_PAIRED })
  expect(access(dir).pending).toEqual({})
  const ask = command(OWNER, 'group')
  deliver(dir, [ask])
  await until(() => sends(dir).length === 2)
  expect(sends(dir)[1]!.payload).toEqual({ chat_id: OWNER.id, text: PROMPT, reply_markup: BUTTON })
  const picked = pick(OWNER, PICKED)
  deliver(dir, [picked])
  await until(() => sends(dir).length === 3)
  expect(sends(dir)[2]!.payload).toEqual({ chat_id: OWNER.id, text: ADD(PICKED), reply_markup: REMOVED })
  await sentinel(dir, s)
  expect(s.inbound().map(n => n.content)).toEqual(['sentinel'])
  expect(recorded(dir, theirs, ask, picked)).toEqual([])
  expect(access(dir).pending).toEqual({})
  await s.close()
  // Read once the server has exited, so every file it writes is whole.
  expect(holding(dir, String(PICKED))).toEqual([])
}, 20000)

test('a moved group, and a group already admitted, answer as they stand: the pick names the id the old group\'s notice names, and once that id is admitted a pick says so with no command', async () => {
  // The basic group was added with --no-mention.
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { [String(OLD)]: { requireMention: false, allowFrom: [] } } })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  // Telegram's notice in the old group that it became a supergroup.
  const notice = up({ from: MEMBER, chat: { id: OLD, type: 'group', title: 'g' }, migrate_to_chat_id: MOVED })
  deliver(dir, [notice])
  await until(() => s.inbound().some(n => n.meta.unsupported === 'migrate_to_chat_id'), 8000)
  const named = recorded(dir, notice).find(l => l.line === 'start')!.update.message.migrate_to_chat_id
  expect(named).toBe(MOVED)
  deliver(dir, [command(OWNER, 'group')])
  await until(() => sends(dir).length === 1)
  expect(sends(dir)[0]!.payload.reply_markup).toEqual(BUTTON)
  deliver(dir, [pick(OWNER, MOVED)])
  await until(() => sends(dir).length === 2)
  expect(sends(dir)[1]!.payload).toEqual({ chat_id: OWNER.id, text: ADD(named), reply_markup: REMOVED })
  // The operator types group add with the old group's flags.
  admit(dir, { [String(MOVED)]: { requireMention: false, allowFrom: [] } })
  deliver(dir, [command(OWNER, 'group')])
  await until(() => sends(dir).length === 3)
  deliver(dir, [pick(OWNER, MOVED)])
  await until(() => sends(dir).length === 4)
  expect(sends(dir)[3]!.payload).toEqual({ chat_id: OWNER.id, text: ON_LIST(MOVED), reply_markup: REMOVED })
  await s.close()
}, 20000)

test('under allowlist a sender not on allowFrom gets nothing for /group, and in an allowlisted group /group and /group with the bot\'s handle send nothing and reach no session', async () => {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { [String(ADMITTED)]: { requireMention: false, allowFrom: [] } } })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  const handle = `group@${SELF.username}`
  const theirs = command(STRANGER, 'group')
  const plain = command(MEMBER, 'group', supergroup(ADMITTED))
  const named = command(MEMBER, handle, supergroup(ADMITTED))
  deliver(dir, [theirs, plain, named])
  await until(() => !existsSync(join(dir, 'inbound.json')), 8000)
  await sentinel(dir, s)
  await wait(1000)
  expect(sends(dir)).toEqual([])
  expect(s.inbound().map(n => n.content)).toEqual(['sentinel'])
  expect(recorded(dir, theirs, plain, named)).toEqual([])
  await s.close()
}, 20000)

test('a pick from a sender not on allowFrom, or under a disabled policy, sends nothing, pairs nobody and reaches no session', async () => {
  const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], groups: {}, pending: {} })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  const theirs = pick(STRANGER, PICKED)
  deliver(dir, [theirs])
  await until(() => !existsSync(join(dir, 'inbound.json')), 8000)
  await sentinel(dir, s)
  await wait(1000)
  expect(sends(dir)).toEqual([])
  expect(access(dir).pending).toEqual({})
  expect(s.inbound().map(n => n.content)).toEqual(['sentinel'])
  expect(recorded(dir, theirs)).toEqual([])
  await s.close()

  const off = state({ dmPolicy: 'disabled', allowFrom: ['1'], groups: {}, pending: {} })
  const t = start(off, fixture.argv, LIVE)
  await t.ready()
  const mine = pick(OWNER, PICKED)
  deliver(off, [command(OWNER, 'group'), mine])
  await until(() => !existsSync(join(off, 'inbound.json')), 8000)
  await wait(2000)
  expect(sends(off)).toEqual([])
  expect(t.inbound()).toEqual([])
  expect(recorded(off, mine)).toEqual([])
  await t.close()
}, 30000)

test('a group id on allowFrom alone, or under a groups key set to null, has no entry: its pick gets the line that admits it', async () => {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', String(ALONE)], groups: { [String(NULLED)]: null } })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  deliver(dir, [pick(OWNER, ALONE)])
  await until(() => sends(dir).length === 1, 8000)
  expect(sends(dir)[0]!.payload).toEqual({ chat_id: OWNER.id, text: ADD(ALONE), reply_markup: REMOVED })
  deliver(dir, [pick(OWNER, NULLED)])
  await until(() => sends(dir).length === 2)
  expect(sends(dir)[1]!.payload).toEqual({ chat_id: OWNER.id, text: ADD(NULLED), reply_markup: REMOVED })
  await s.close()
}, 20000)

test('with access pinned at start, the restart note follows the command on a line of its own, and a group access.json gained since the start gets that line again', async () => {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { [String(ADMITTED)]: { requireMention: true, allowFrom: [] } } })
  const s = start(dir, fixture.argv)
  await s.ready()
  deliver(dir, [command(OWNER, 'group')])
  await until(() => sends(dir).length === 1, 8000)
  expect(sends(dir)[0]!.payload.reply_markup).toEqual(BUTTON)
  deliver(dir, [pick(OWNER, PICKED)])
  await until(() => sends(dir).length === 2)
  const answer = sends(dir)[1]!.payload
  expect(answer).toEqual({ chat_id: OWNER.id, text: `${ADD(PICKED)}\n\n${PINNED}`, reply_markup: REMOVED })
  // The command's line holds the command alone.
  expect(answer.text.split('\n')).toEqual(['Run in Claude Code:', '', `/telegram:access group add ${PICKED}`, '', PINNED])
  admit(dir, { [String(PICKED)]: { requireMention: true, allowFrom: [] } })
  deliver(dir, [pick(OWNER, PICKED)])
  await until(() => sends(dir).length === 3)
  expect(sends(dir)[2]!.payload.text).toBe(`${ADD(PICKED)}\n\n${PINNED}`)
  deliver(dir, [pick(OWNER, ADMITTED)])
  await until(() => sends(dir).length === 4)
  expect(sends(dir)[3]!.payload).toEqual({ chat_id: OWNER.id, text: ON_LIST(ADMITTED), reply_markup: REMOVED })
  await sentinel(dir, s)
  expect(s.inbound().map(n => n.content)).toEqual(['sentinel'])
  await s.close()
}, 20000)

test('a sender with a pending pairing code gets that code for /group, as for /status, and no button', async () => {
  const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], groups: {}, pending: {} })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  deliver(dir, [text(STRANGER, 'let me in')])
  await until(() => sends(dir).length === 1, 8000)
  const [code] = Object.keys(access(dir).pending)
  deliver(dir, [command(STRANGER, 'group')])
  await until(() => sends(dir).length === 2)
  expect(sends(dir)[1]!.payload).toEqual({ chat_id: STRANGER.id, text: `Pending pairing — run in Claude Code:\n\n/telegram:access pair ${code}` })
  await s.close()
}, 20000)

test('setMyCommands names group beside the other three, and /help lists it', async () => {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: {} })
  const s = start(dir, fixture.argv, LIVE)
  await s.ready()
  await until(() => calls(dir).some(c => c.method === 'setMyCommands'), 8000)
  expect(calls(dir).find(c => c.method === 'setMyCommands')!.payload).toEqual({
    commands: [
      { command: 'start', description: 'Welcome and setup guide' },
      { command: 'help', description: 'What this bot can do' },
      { command: 'status', description: 'Check your pairing status' },
      { command: 'group', description: "Find a group's ID to admit it" },
    ],
    scope: { type: 'all_private_chats' },
  })
  deliver(dir, [command(OWNER, 'help')])
  await until(() => sends(dir).length === 1)
  expect(sends(dir)[0]!.payload.text.split('\n').slice(-3)).toEqual([
    '/start — pairing instructions',
    '/status — check your pairing state',
    "/group — find a group's ID to admit it",
  ])
  await s.close()
}, 20000)
