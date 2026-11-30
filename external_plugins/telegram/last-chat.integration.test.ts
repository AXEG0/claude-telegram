// The private chat that last wrote, kept across a restart (last-chat.ts), in
// the running server: a first server handles each event and closes, and a
// second server on the same state folder serves that chat before anyone
// writes, for typing and the subagents and shells message. Only Telegram's
// HTTP is fake (fixtures/telegram-preload.ts); the record lines a case needs
// are written here in the record's own shape, so the replay tests stay as
// they are.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, CONFLICT, deliver, driveClock, EXIT_MS, stamp, start, state, until, wait, type Call, type Server } from './fixtures/harness.ts'
import { AGENT_TICK_MS, agentEventFile, appendAgentEvent, CHAT_GAP_MS } from './agents.ts'
import { REFRESH_MS } from './typing.ts'
import { LAST_CHAT_FILE, NO_CHAT_YET } from './last-chat.ts'
import { stuckText } from './alerts.ts'
import { buttonData, lock } from './buttons.ts'

beforeEach(driveClock)
afterEach(cleanup)

type User = { id: number; is_bot: boolean; first_name: string; username?: string }
const OWNER: User = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const PERSON: User = { id: 5, is_bot: false, first_name: 'Manager', username: 'manager' }
// Another bot on the allowlist.
const PEER: User = { id: 7491000, is_bot: true, first_name: 'Peer', username: 'peer_bot' }
// The bot the stand-in's getMe names, and the bot a new token names.
const SELF_ID = 123
const NEW_BOT: User = { id: 7090, is_bot: true, first_name: 'Receiver', username: 'receiving_bot' }
const ONE = { dmPolicy: 'allowlist', allowFrom: ['1'] }
const BOTH = { dmPolicy: 'allowlist', allowFrom: ['1', '5'] }
const WITH_PEER = { dmPolicy: 'allowlist', allowFrom: ['1', String(PEER.id)] }

type Update = { update_id: number } & Record<string, any>
const seconds = () => Math.floor(Date.now() / 1000)
const dmOf = (u: User) => ({ id: u.id, type: 'private' })
const message = (update_id: number, from: User, text: string): Update =>
  ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from, chat: dmOf(from), text } })
const edited = (update_id: number, from: User, text: string): Update =>
  ({ update_id, edited_message: { message_id: 100 + update_id, date: seconds() - 60, edit_date: seconds(), from, chat: dmOf(from), text } })
const reacted = (update_id: number, user: User): Update =>
  ({ update_id, message_reaction: { chat: dmOf(user), message_id: 90, user, date: seconds(), old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } })

// The record of arrivals, each line parsed.
const arrivals = (dir: string): any[] => existsSync(join(dir, 'arrivals.jsonl'))
  ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  : []
const done = (dir: string, id: number) => arrivals(dir).some(l => l.line === 'done' && l.update_id === id)
// An event the record holds unfinished, its start line as the record writes
// one, its sent as the record defines it for each kind: a message's date, an
// edit's edit date, a reaction's date, a press's arrival.
const sentOf = (u: Update): number => u.message ? u.message.date * 1000
  : u.edited_message ? (u.edited_message.edit_date ?? u.edited_message.date) * 1000
  : u.message_reaction ? u.message_reaction.date * 1000
  : Date.now()
const unfinished = (dir: string, update: Update) => appendFileSync(join(dir, 'arrivals.jsonl'), JSON.stringify({
  line: 'start', update_id: update.update_id, sent: sentOf(update), arrived: Date.now(), at: Date.now(), update,
}) + '\n')
const kept = (dir: string): any => existsSync(join(dir, LAST_CHAT_FILE)) ? JSON.parse(readFileSync(join(dir, LAST_CHAT_FILE), 'utf8')) : undefined
const SERVING = (chat: string) => `telegram channel: typing and the subagents message go to chat ${chat}, the private chat that last wrote before this server started`

// A server that polls the bot, once it polls.
async function polling(dir: string, env: Record<string, string> = {}): Promise<Server> {
  const s = start(dir, fixture.argv, env)
  await s.ready()
  await until(() => s.stderr().includes('polling as '), 6000)
  return s
}
// A first server: it handles each update to its done line, and closes.
async function first(dir: string, updates: Update[], env: Record<string, string> = {}): Promise<void> {
  const s = await polling(dir, env)
  deliver(dir, updates)
  await until(() => updates.every(u => done(dir, u.update_id)), 6000)
  await s.close()
}
// Marks the session busy now, as the plugin's hook does for a tool call of a
// turn no message started.
function busy(dir: string, s: Server): void {
  mkdirSync(join(dir, 'turns'), { recursive: true })
  const file = join(dir, 'turns', `busy-${s.child.pid}`)
  writeFileSync(file, '')
  stamp(file)
}
// A background shell starts in the server's session, and ends.
function shell(dir: string, s: Server, id: string, description: string): void {
  mkdirSync(join(dir, 'tasks'), { recursive: true })
  const output = join(dir, 'tasks', `${id}.output`)
  writeFileSync(output, '')
  appendAgentEvent(agentEventFile(dir, s.child.pid!), { t: Date.now(), event: 'shell_start', task_id: id, description, output })
}
const shellEnds = (dir: string, id: string) => appendFileSync(join(dir, 'tasks', `${id}.output`), 'ok\n\n[exited with code 0]\n')
// The server's typing calls, by chat, and its first sends of the subagents
// and shells message, refused ones included.
const typing = (dir: string, s: Server): string[] => calls(dir).filter(c => c.pid === s.serverPid() && c.method === 'sendChatAction').map(c => String(c.payload.chat_id))
const panelSends = (dir: string, s: Server): Call[] => calls(dir).filter(c => c.pid === s.serverPid() && c.method === 'sendMessage' && /^(🤖|🐚)/u.test(c.payload.text ?? ''))
const sendsOf = (dir: string, s: Server): Call[] => calls(dir).filter(c => c.pid === s.serverPid() && c.method === 'sendMessage')

// A press on Yes of a reply with buttons the server sends into the chat, as
// Telegram returns it: the record of buttons holds its keyboard open.
async function buttonPress(dir: string, s: Server, update_id: number, from: User, chat: { id: number; type: string }): Promise<Update> {
  const text = `Pick one, ${update_id}`
  const r = (await s.request('tools/call', { name: 'reply', arguments: { chat_id: String(chat.id), text, buttons: [['Yes', 'No']] } })).result
  expect(r.isError).toBeFalsy()
  const sent = calls(dir).find(c => c.method === 'sendMessage' && c.payload.text === text)!
  const markup = typeof sent.payload.reply_markup === 'string' ? JSON.parse(sent.payload.reply_markup) : sent.payload.reply_markup
  const data = markup.inline_keyboard.flat().find((b: any) => b.text === 'Yes').callback_data
  return { update_id, callback_query: { id: `cb${update_id}`, chat_instance: 'c', data, from,
    message: { message_id: sent.message_id, date: seconds(), chat, text, reply_markup: markup } } }
}
// Typing for a turn no message started and the shells message, each to the
// chats it went to. The wait runs to its limit without failing, so the
// caller's check names the chats that got each, or none.
async function served(dir: string, s: Server, chat: string): Promise<{ typed: string[]; panels: string[] }> {
  busy(dir, s)
  shell(dir, s, 'b1', 'Kept job')
  await until(() => typing(dir, s).includes(chat) && panelSends(dir, s).length > 0, REFRESH_MS + 1000).catch(() => {})
  return { typed: [...new Set(typing(dir, s))], panels: [...new Set(panelSends(dir, s).map(c => String(c.payload.chat_id)))] }
}
// Neither typing for a turn no message started nor the shells message goes
// anywhere.
async function servesNone(dir: string, s: Server): Promise<void> {
  busy(dir, s)
  shell(dir, s, 'b1', 'Kept job')
  // A typing refresh and a stream tick, each at least once.
  await wait(REFRESH_MS + 500)
  expect(typing(dir, s)).toEqual([])
  expect(sendsOf(dir, s)).toEqual([])
}

describe.skipIf(process.platform !== 'linux')('the private chat that last wrote, across a restart', () => {
  test('after a restart, typing and the subagents message go to the private chat that last wrote, with no message since', async () => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before the restart')])
    expect(kept(dir)).toEqual({ chat_id: '1', is_bot: false, bot_id: SELF_ID, update_id: 1, sent: arrivals(dir)[0].sent })
    const s = await polling(dir)
    expect(await served(dir, s, '1')).toEqual({ typed: ['1'], panels: ['1'] })
    expect(panelSends(dir, s)[0]!.payload.text).toContain('Kept job')
    expect(panelSends(dir, s)[0]!.payload.disable_notification).toBe(true)
    // The second server's polls brought nothing.
    expect(s.inbound()).toEqual([])
    const err = s.stderr()
    expect(err.indexOf(SERVING('1'))).toBeGreaterThan(err.indexOf('telegram channel: polling as @'))
    await s.close()
  }, 20000)

  // The private chat's event of each kind that moves the chat, from topic 7.
  const inTopic7 = (u: Update): Update => {
    Object.assign(u.message ?? u.edited_message ?? u.callback_query.message, { message_thread_id: 7, is_topic_message: true })
    return u
  }
  const topicEvent: [string, (dir: string, s: Server) => Promise<Update>][] = [
    ['a message', async () => inTopic7(message(1, OWNER, 'in topic 7'))],
    ['an edit', async () => inTopic7(edited(1, OWNER, 'in topic 7, edited'))],
    ['an answer-button press', async (dir, s) => inTopic7(await buttonPress(dir, s, 1, OWNER, dmOf(OWNER)))],
  ]
  test.each(topicEvent)('after a restart, typing for a turn no message started goes to the topic the private chat last wrote from by %s, and the subagents message to the chat with no topic', async (_, event) => {
    const dir = state(ONE)
    const s1 = await polling(dir)
    deliver(dir, [await event(dir, s1)])
    await until(() => done(dir, 1), 6000)
    await s1.close()
    expect(kept(dir)).toMatchObject({ chat_id: '1', topic: '7', update_id: 1 })
    const s = await polling(dir)
    expect(await served(dir, s, '1')).toEqual({ typed: ['1'], panels: ['1'] })
    const typed = calls(dir).filter(c => c.pid === s.serverPid() && c.method === 'sendChatAction')
    expect(new Set(typed.map(c => c.payload.message_thread_id))).toEqual(new Set([7]))
    expect(panelSends(dir, s).map(c => c.payload.message_thread_id)).toEqual([undefined])
    expect(s.stderr()).toContain(`${SERVING('1')}, typing in its topic 7\n`)
    await s.close()
  }, 20000)

  test('a first start with no chat kept types nowhere and streams nowhere, as before', async () => {
    const dir = state(ONE)
    const s = await polling(dir)
    busy(dir, s)
    const base = join(dir, 'transcripts')
    mkdirSync(base)
    writeFileSync(join(base, 'agent-a1.meta.json'), JSON.stringify({ description: 'Quick job' }))
    const events = agentEventFile(dir, s.child.pid!)
    appendAgentEvent(events, { t: Date.now(), event: 'start', agent_id: 'a1', agent_type: 'general-purpose', agent_base: join(base, 'agent-a1') })
    await wait(AGENT_TICK_MS + 100)
    appendAgentEvent(events, { t: Date.now(), event: 'stop', agent_id: 'a1' })
    await wait(AGENT_TICK_MS + 100)
    expect(typing(dir, s)).toEqual([])
    expect(sendsOf(dir, s)).toEqual([])
    expect(s.stderr()).toContain(`telegram channel: ${NO_CHAT_YET}\n`)
    expect(kept(dir)).toBeUndefined()
    await s.close()
  }, 20000)

  // Chat 2's event of each kind on the first server, after chat 1's message.
  const laterEvent: [string, (dir: string, s: Server) => Promise<Update>][] = [
    ['a message', async () => message(2, PERSON, 'later')],
    ['an edit', async () => edited(2, PERSON, 'later, edited')],
    ['a reaction', async () => reacted(2, PERSON)],
    ['an answer-button press', async (dir, s) => buttonPress(dir, s, 2, PERSON, dmOf(PERSON))],
  ]
  test.each(laterEvent)('of two people allowed, the later writer by %s keeps typing and the subagents message after a restart', async (_, event) => {
    const dir = state(BOTH)
    const s1 = await polling(dir)
    deliver(dir, [message(1, OWNER, 'first')])
    await until(() => done(dir, 1), 6000)
    const later = await event(dir, s1)
    deliver(dir, [later])
    await until(() => done(dir, 2), 6000)
    await s1.close()
    expect(kept(dir)).toMatchObject({ chat_id: '5', update_id: 2 })
    const s = await polling(dir)
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    await s.close()
  }, 20000)

  // Chat 2's older event of each kind, which the record of arrivals holds
  // unfinished. A replayed press goes on whatever the record of buttons holds,
  // so its keyboard need only be on its message.
  const PRESSED = buttonData(1, 0)
  const olderEvent: [string, () => Update][] = [
    ['message', () => message(10, PERSON, 'cut by the restart')],
    ['edit', () => edited(10, PERSON, 'cut by the restart, edited')],
    ['reaction', () => reacted(10, PERSON)],
    ['answer-button press', () => ({ update_id: 10, callback_query: { id: 'cb10', chat_instance: 'c', data: PRESSED, from: PERSON,
      message: { message_id: 90, date: seconds(), chat: dmOf(PERSON), text: 'Pick one', reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: PRESSED }]] } } } })],
  ]
  test.each(olderEvent)('an older %s of another chat, replayed at a restart, reaches the session and leaves the later writer served', async (_, event) => {
    const dir = state(BOTH)
    await first(dir, [message(20, OWNER, 'the later writer')])
    unfinished(dir, event())
    const s = await polling(dir)
    await until(() => s.inbound().some(n => n.meta.chat_id === '5'), 6000)
    // Typed for in its own chat, as any event handed on.
    await until(() => typing(dir, s).includes('5'), 1000)
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 20 })
    expect(await served(dir, s, '1')).toEqual({ typed: ['5', '1'], panels: ['1'] })
    await s.close()
  }, 20000)

  // onStart runs again on every poll retry, as after a 409 while the old
  // server still polls.
  test('a first poll answered 409 runs the poll start again, and the kept chat is read and served once', async () => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before')])
    const s = await polling(dir, { TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'getUpdates', times: 1, error: CONFLICT }]) })
    await until(() => s.stderr().split('telegram channel: polling as @').length - 1 === 2, 4000)
    expect(s.stderr().split(`${SERVING('1')}\n`).length - 1).toBe(1)
    expect(await served(dir, s, '1')).toEqual({ typed: ['1'], panels: ['1'] })
    expect(s.stderr().split(`${SERVING('1')}\n`).length - 1).toBe(1)
    await s.close()
  }, 20000)

  // An admitted group that needs no mention, and the events of each kind that
  // come in it after the private chat wrote: a message; the same message, then
  // its edit to new text; a press on a reply with buttons sent to the group.
  const GROUP = { id: -100, type: 'supergroup', title: 'g' }
  const inGroup = (update_id: number, text: string): Update => ({ update_id, message: { message_id: 102, date: seconds(), from: OWNER, chat: GROUP, text } })
  const groupEvents: [string, (dir: string, s: Server) => Promise<Update[]>][] = [
    ['a message', async () => [inGroup(2, 'in the group')]],
    ['an edit', async () => [inGroup(2, 'in the group'), { update_id: 3, edited_message: { message_id: 102, date: seconds() - 60, edit_date: seconds(), from: OWNER, chat: GROUP, text: 'in the group, edited' } }]],
    ['an answer-button press', async (dir, s) => [await buttonPress(dir, s, 2, OWNER, GROUP)]],
  ]
  test.each(groupEvents)('%s in a group after the private chat wrote moves no chat: after a restart, typing and the subagents message go to the private chat alone', async (kind, events) => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: false } } })
    const s1 = await polling(dir)
    deliver(dir, [message(1, OWNER, 'in private')])
    await until(() => done(dir, 1), 6000)
    for (const update of await events(dir, s1)) {
      deliver(dir, [update])
      await until(() => done(dir, update.update_id), 6000)
    }
    // The group's event reached the session from the group, so it passed the
    // gate to its setter's line.
    expect(s1.inbound().map(n => n.meta.chat_id)).toEqual(kind === 'an edit' ? ['1', '-100', '-100'] : ['1', '-100'])
    await s1.close()
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 1 })
    const s = await polling(dir)
    expect(await served(dir, s, '1')).toEqual({ typed: ['1'], panels: ['1'] })
    await s.close()
  }, 20000)

  test.each([
    ['its removal from allowFrom', { dmPolicy: 'allowlist', allowFrom: ['5'] }],
    ['the DM policy disabled', { dmPolicy: 'disabled', allowFrom: ['1', '5'] }],
  ])('after a restart, a chat that last wrote and is now shut out by %s gets nothing, and neither does anyone else', async (_, access) => {
    const dir = state(BOTH)
    await first(dir, [message(1, PERSON, 'earlier'), message(2, OWNER, 'last')])
    writeFileSync(join(dir, 'access.json'), JSON.stringify(access))
    const s = await polling(dir)
    await servesNone(dir, s)
    expect(s.stderr()).toContain('telegram channel: chat 1 last wrote but is no longer on allowFrom (or DM policy is disabled): typing and the subagents message wait for a private chat to write\n')
    // The file stays, for a restart once the chat is let back in.
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 2 })
    await s.close()
  }, 20000)

  test('when another bot wrote last, typing goes to its chat and the subagents message and stuck notice to TELEGRAM_ALERT_CHAT after a restart', async () => {
    const dir = state(WITH_PEER)
    const env = { TELEGRAM_ALERT_CHAT: '1' }
    await first(dir, [message(1, PEER, 'from the other bot')], env)
    expect(kept(dir)).toMatchObject({ chat_id: String(PEER.id), is_bot: true })
    const s = await polling(dir, { ...env, TELEGRAM_STUCK_MINUTES: '0.1', TELEGRAM_TEST_USERS: JSON.stringify({ [PEER.id]: PEER }) })
    expect(await served(dir, s, String(PEER.id))).toEqual({ typed: [String(PEER.id)], panels: ['1'] })
    await until(() => sendsOf(dir, s).some(c => c.payload.text === stuckText(6000)), 2 * REFRESH_MS + 1000)
    expect(sendsOf(dir, s).filter(c => c.payload.text === stuckText(6000)).map(c => c.payload.chat_id)).toEqual(['1'])
    // A reply to the bot asks Telegram who it is, and goes by the username
    // Telegram gives.
    const r = (await s.request('tools/call', { name: 'reply', arguments: { chat_id: String(PEER.id), text: 'to the bot' } })).result
    expect(r.isError).toBeFalsy()
    const lookup = calls(dir).findIndex(c => c.pid === s.serverPid() && c.method === 'getChatMember')
    const reply = calls(dir).findIndex(c => c.method === 'sendMessage' && c.payload.text === 'to the bot')
    expect(lookup).toBeGreaterThanOrEqual(0)
    expect(lookup).toBeLessThan(reply)
    expect(calls(dir)[reply]!.payload.chat_id).toBe(`@${PEER.username}`)
    expect(sendsOf(dir, s).filter(c => c.payload.chat_id === String(PEER.id))).toEqual([])
    await s.close()
  }, 20000)

  // The second server's getMe names another bot; the bridge's folder does not
  // exist, so it hands in no update.
  const newBot = (dir: string) => ({ TELEGRAM_TEST_BRIDGE: JSON.stringify({ dir: join(dir, 'no-bridge'), me: NEW_BOT }) })

  test('a record written under another bot is not served after a restart, and the next private message to the new bot replaces it', async () => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'to the old bot')])
    const s = await polling(dir, newBot(dir))
    expect(s.stderr()).toContain(`polling as @${NEW_BOT.username}`)
    await servesNone(dir, s)
    expect(s.stderr()).toContain(`telegram channel: ${LAST_CHAT_FILE} was written under another bot: typing and the subagents message wait for a private chat to write\n`)
    expect(kept(dir)).toMatchObject({ chat_id: '1', bot_id: SELF_ID })
    deliver(dir, [message(2, OWNER, 'to the new bot')])
    await until(() => done(dir, 2), 6000)
    expect(kept(dir)).toMatchObject({ chat_id: '1', bot_id: NEW_BOT.id, update_id: 2 })
    await s.close()
  }, 20000)

  test('a record written under another bot does not keep an older replayed message of an allowed chat from taking the chat', async () => {
    const dir = state(BOTH)
    await first(dir, [message(50, OWNER, 'to the old bot')])
    unfinished(dir, message(10, PERSON, 'cut by the restart'))
    const s = await polling(dir, newBot(dir))
    await until(() => s.inbound().some(n => n.content === 'cut by the restart'), 6000)
    expect(kept(dir)).toMatchObject({ chat_id: '5', bot_id: NEW_BOT.id, update_id: 10 })
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    await s.close()
  }, 20000)

  // The permission prompt Claude Code raises, and the owner's tap on its Allow.
  const ASK = { request_id: 'abcde', tool_name: 'Write', description: 'Write a file', input_preview: '{"file_path":"a.txt"}' }
  const answers: [string, (dir: string, s: Server) => Promise<Update>][] = [
    ['typed', async () => message(2, OWNER, 'yes abcde')],
    ['tapped', async (dir, s) => {
      s.notify('notifications/claude/channel/permission_request', ASK)
      await until(() => calls(dir).some(c => c.method === 'sendMessage' && c.payload.text === '🔐 Permission: Write'), 4000)
      const prompt = calls(dir).find(c => c.method === 'sendMessage' && c.payload.text === '🔐 Permission: Write')!
      return { update_id: 2, callback_query: { id: 'cb2', chat_instance: 'c', data: 'perm:allow:abcde', from: OWNER,
        message: { message_id: prompt.message_id, date: seconds(), chat: dmOf(OWNER), text: '🔐 Permission: Write', reply_markup: prompt.payload.reply_markup } } }
    }],
  ]
  test.each(answers)('a permission answer %s moves no chat, before or after a restart', async (_, answer) => {
    const dir = state(BOTH)
    const env = { TELEGRAM_ALERT_CHAT: '1' }
    const s1 = await polling(dir, env)
    deliver(dir, [message(1, PERSON, 'from chat 2')])
    await until(() => done(dir, 1), 6000)
    deliver(dir, [await answer(dir, s1)])
    await until(() => done(dir, 2), 6000)
    expect(s1.notifications.filter(n => n.method === 'notifications/claude/channel/permission').map(n => n.params)).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
    await s1.close()
    expect(kept(dir)).toMatchObject({ chat_id: '5', update_id: 1 })
    const s = await polling(dir, env)
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    await s.close()
  }, 20000)

  test('a server that only sends, on the same state folder, never types or streams into the kept chat', async () => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before')])
    const before = readFileSync(join(dir, LAST_CHAT_FILE), 'utf8')
    const sender = start(dir, ['claude', 'mcp', 'list'])
    await sender.ready()
    busy(dir, sender)
    shell(dir, sender, 'b1', 'Kept job')
    await wait(REFRESH_MS + 500)
    expect(calls(dir).filter(c => c.pid === sender.serverPid())).toEqual([])
    expect(sender.stderr()).not.toContain('typing and the subagents message')
    expect(readFileSync(join(dir, LAST_CHAT_FILE), 'utf8')).toBe(before)
    await sender.close()
  }, 20000)

  test.each([['with a kept chat older than the message', true], ['with no file kept, the first server of the release', false]])('a message the record holds unfinished is replayed at the start and takes the chat, as before, %s', async (_, older) => {
    const dir = state(BOTH)
    if (older) await first(dir, [message(1, OWNER, 'older')])
    unfinished(dir, message(2, PERSON, 'cut by the restart'))
    const s = await polling(dir)
    await until(() => s.inbound().some(n => n.content === 'cut by the restart'), 6000)
    expect(kept(dir)).toMatchObject({ chat_id: '5', update_id: 2 })
    expect(s.stderr()).toContain(older ? SERVING('1') : `telegram channel: ${NO_CHAT_YET}\n`)
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    await s.close()
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('a kept chat Telegram refuses after a restart', () => {
  const BLOCKED = { error_code: 403, description: 'Forbidden: bot was blocked by the user' }
  const NOT_FOUND = { error_code: 400, description: 'Bad Request: chat not found' }
  const rules = (rule: object[]) => ({ TELEGRAM_TEST_RULES: JSON.stringify(rule) })

  test.each([['403', BLOCKED], ['400 chat not found', NOT_FOUND]])('a kept person chat Telegram answers %s after a restart gets one typing call and then none, no subagents message, and its file goes; once it writes again it is served again', async (_, error) => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before')])
    const s = await polling(dir, rules([{ method: 'sendChatAction', error }]))
    busy(dir, s)
    await until(() => typing(dir, s).length > 0, REFRESH_MS + 1000)
    // A shell that starts once the chat is refused: a typing refresh and a
    // stream tick, each at least once.
    shell(dir, s, 'b1', 'Kept job')
    await wait(REFRESH_MS + 500)
    expect(typing(dir, s)).toEqual(['1'])
    expect(panelSends(dir, s)).toEqual([])
    expect(kept(dir)).toBeUndefined()
    expect(s.stderr()).toContain(`telegram channel: chat 1, kept from before this server started, was refused (${error.error_code}: ${error.description}): typing and the subagents message no longer go there, and ${LAST_CHAT_FILE} is removed\n`)
    shellEnds(dir, 'b1')
    // It writes again: served again, its file written again, and typing goes
    // on through Telegram's refusals, as for any chat that wrote.
    deliver(dir, [message(2, OWNER, 'back')])
    await until(() => done(dir, 2), 6000)
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 2 })
    const typed = typing(dir, s).length
    await wait(REFRESH_MS + 500)
    expect(typing(dir, s).length).toBeGreaterThan(typed)
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 2 })
    await s.close()
  }, 20000)

  test('a kept person chat Telegram answers 403 in the topic it last wrote from gets no further typing in that topic or any other, and its file goes', async () => {
    const dir = state(ONE)
    const inTopic = message(1, OWNER, 'in topic 7')
    Object.assign(inTopic.message, { message_thread_id: 7, is_topic_message: true })
    await first(dir, [inTopic])
    const s = await polling(dir, rules([{ method: 'sendChatAction', error: BLOCKED }]))
    busy(dir, s)
    await until(() => typing(dir, s).length > 0, REFRESH_MS + 1000)
    await wait(REFRESH_MS + 500)
    const typed = calls(dir).filter(c => c.pid === s.serverPid() && c.method === 'sendChatAction')
    expect(typed.map(c => [String(c.payload.chat_id), c.payload.message_thread_id])).toEqual([['1', 7]])
    expect(kept(dir)).toBeUndefined()
    expect(s.stderr()).toContain(`telegram channel: chat 1, kept from before this server started, was refused (${BLOCKED.error_code}: ${BLOCKED.description})`)
    await s.close()
  }, 20000)

  test.each([['403', BLOCKED], ['400 chat not found', NOT_FOUND]])('a %s on the first send of the subagents message into a kept person chat ends serving it: no new row takes the chat, and a row that took it before the refusal is tried again at the next slot', async (_, error) => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before')])
    const s = await polling(dir, rules([{ method: 'sendMessage', has: '🐚 Shells', error }]))
    shell(dir, s, 'b1', 'First job')
    await until(() => panelSends(dir, s).length === 1, AGENT_TICK_MS + 1000)
    await wait(100)
    expect(kept(dir)).toBeUndefined()
    shell(dir, s, 'b2', 'Second job')
    await until(() => panelSends(dir, s).length === 2, CHAT_GAP_MS + AGENT_TICK_MS + 1000)
    const [one, two] = panelSends(dir, s)
    expect(two!.at - one!.at).toBeGreaterThanOrEqual(CHAT_GAP_MS - 100)
    expect(two!.payload.chat_id).toBe('1')
    expect(two!.payload.text).toContain('First job')
    expect(two!.payload.text).not.toContain('Second job')
    expect(s.stderr()).toContain(`telegram channel: chat 1, kept from before this server started, was refused (${error.error_code}: ${error.description})`)
    await s.close()
  }, 20000)

  test('a 400 message text is empty on the first send of the subagents message into a kept person chat leaves the chat served, its typing going on', async () => {
    const dir = state(ONE)
    await first(dir, [message(1, OWNER, 'before')])
    const s = await polling(dir, rules([{ method: 'sendMessage', has: '🐚 Shells', times: 1, error: { error_code: 400, description: 'Bad Request: message text is empty' } }]))
    busy(dir, s)
    shell(dir, s, 'b1', 'Kept job')
    // Runs to its limit without failing, so the checks after it name the chat.
    await until(() => typing(dir, s).includes('1') && panelSends(dir, s).length === 1, REFRESH_MS + 1000).catch(() => {})
    expect(kept(dir)?.chat_id).toBe('1')
    expect(panelSends(dir, s).map(c => [String(c.payload.chat_id), c.refused])).toEqual([['1', 'Bad Request: message text is empty']])
    const typed = typing(dir, s).length
    await wait(REFRESH_MS + 500)
    expect(typing(dir, s).slice(typed).length).toBeGreaterThan(0)
    expect(new Set(typing(dir, s))).toEqual(new Set(['1']))
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 1 })
    expect(s.stderr()).not.toContain('was refused')
    await s.close()
  }, 20000)

  test('a chat that wrote to this server keeps typing through a 403, as before', async () => {
    const dir = state(ONE)
    const s = await polling(dir, rules([{ method: 'sendChatAction', error: BLOCKED }]))
    deliver(dir, [message(1, OWNER, 'here')])
    await until(() => done(dir, 1), 6000)
    await wait(2 * REFRESH_MS + 500)
    // Its message's call, and one at each of at least two refreshes.
    expect(typing(dir, s).length).toBeGreaterThanOrEqual(3)
    expect(new Set(typing(dir, s))).toEqual(new Set(['1']))
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 1 })
    expect(s.stderr()).not.toContain('was refused')
    await s.close()
  }, 20000)

  test('a kept bot chat whose typing is answered 403 after a restart keeps sending its subagents message to TELEGRAM_ALERT_CHAT', async () => {
    const dir = state(WITH_PEER)
    const env = { TELEGRAM_ALERT_CHAT: '1' }
    await first(dir, [message(1, PEER, 'from the other bot')], env)
    const s = await polling(dir, { ...env, ...rules([{ method: 'sendChatAction', error: { error_code: 403, description: 'Forbidden: the bot can\'t send messages to the bot' } }]) })
    expect(await served(dir, s, String(PEER.id))).toEqual({ typed: [String(PEER.id)], panels: ['1'] })
    const typed = typing(dir, s).length
    await wait(REFRESH_MS + 500)
    expect(typing(dir, s).slice(typed).length).toBeGreaterThan(0)
    expect(new Set(typing(dir, s))).toEqual(new Set([String(PEER.id)]))
    expect(kept(dir)).toMatchObject({ chat_id: String(PEER.id), is_bot: true })
    expect(s.stderr()).not.toContain('was refused')
    await s.close()
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('the order of the chat against the served record, and the shutdown', () => {
  test('a record naming a chat since taken off allowFrom, with an older unfinished message of another allowed chat replayed at the restart: that chat gets typing for a turn no message started and the subagents message, as today', async () => {
    const dir = state(BOTH)
    await first(dir, [message(20, OWNER, 'later, then taken off')])
    unfinished(dir, message(10, PERSON, 'cut by the restart'))
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['5'] }))
    const s = await polling(dir)
    await until(() => s.inbound().some(n => n.content === 'cut by the restart'), 6000)
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    expect(kept(dir)).toMatchObject({ chat_id: '5', update_id: 10 })
    await s.close()
  }, 20000)

  // A press on a button of a message the record of buttons does not hold. The
  // update loop waits on a press until it is judged, under the button lock, so
  // while the test holds that lock, the message behind it waits too.
  const HELD = buttonData(1, 0)
  const heldPress = (update_id: number): Update => ({ update_id, callback_query: {
    id: `cb${update_id}`, chat_instance: 'c', data: HELD, from: OWNER,
    message: { message_id: 90, date: seconds(), chat: dmOf(OWNER), text: 'held', reply_markup: { inline_keyboard: [[{ text: 'Held', callback_data: HELD }]] } },
  } })

  test('a message handled after shutdown began leaves the file as it was, and the next server replay moves the chat to it', async () => {
    const dir = state(BOTH)
    const s1 = await polling(dir)
    deliver(dir, [message(1, OWNER, 'first')])
    await until(() => done(dir, 1), 6000)
    const release = await lock(join(dir, 'buttons.lock'))
    deliver(dir, [heldPress(2), message(3, PERSON, 'behind the press')])
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(200)
    s1.child.stdin.end()
    await until(() => s1.stderr().includes('telegram channel: shutting down'), 4000)
    release()
    await until(() => s1.child.exitCode !== null, EXIT_MS)
    // The message was handled, and stays unfinished for the next server.
    expect(arrivals(dir).filter(l => l.update_id === 3).map(l => l.line)).toEqual(['start'])
    expect(kept(dir)).toMatchObject({ chat_id: '1', update_id: 1 })
    const s = await polling(dir)
    await until(() => s.inbound().some(n => n.content === 'behind the press'), 6000)
    expect(s.stderr()).toContain(SERVING('1'))
    expect(kept(dir)).toMatchObject({ chat_id: '5', update_id: 3 })
    expect(await served(dir, s, '5')).toEqual({ typed: ['5'], panels: ['5'] })
    await s.close()
  }, 20000)
})
