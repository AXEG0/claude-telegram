// Topics in the running server: what a message in a topic carries, the record
// of topics (topics.ts) and what fills it, reply's topic on every send it
// makes, the lane per topic, the mention rule in a topic and list_topics. Only
// Telegram's HTTP, its file host and the transcription endpoint are fake
// (fixtures/telegram-preload.ts), which answers a send naming a topic as
// Telegram does, and, by a rule, a send naming none as one Telegram put in a
// topic or in a reply thread.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { SENDS } from './fixtures/sends.ts'
import { calls, cleanup, deliver, driveClock, start, state, until, wait, type Call, type Server } from './fixtures/harness.ts'
import { buttonData } from './buttons.ts'
import { PHOTO_MAX_BYTES } from './photo.ts'
import { metaText } from './reply.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const MEMBER = { id: 5, is_bot: false, first_name: 'Member', username: 'member' }
const OTHER = { id: 6, is_bot: false, first_name: 'Other', username: 'other' }
const THIRD = { id: 7, is_bot: false, first_name: 'Third', username: 'third' }
// The bot the stand-in's getMe names: the receiving bot itself.
const SELF = { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' }
const HANDLE = `@${SELF.username}`
// Another bot on the allowlist, which the stand-in's getChatMember names.
const PEER = { id: 7080, is_bot: true, first_name: 'Peer', username: 'peer_eighty_bot' }
const DM = { id: 1, type: 'private' }
// A group with topics, by id: -100 needs a mention, -200 takes every message,
// -300 is on no list.
const forum = (id: number) => ({ id, type: 'supergroup', title: 'g', is_forum: true })
const ACCESS = {
  dmPolicy: 'allowlist', allowFrom: ['1', String(PEER.id)],
  groups: { '-100': { requireMention: true, allowFrom: [] }, '-200': { requireMention: false, allowFrom: [] } },
}
const seconds = () => Math.floor(Date.now() / 1000)
const notice = (kind: string) => `(unsupported message: ${kind})`
const REJECTED = { error_code: 400, description: 'Bad Request: RICH_MESSAGE_MARKDOWN_INVALID' }
const NO_PHOTO = { error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }
const NO_ANIMATIONS = { error_code: 400, description: 'Bad Request: not enough rights to send animations to the chat' }

// Update and message ids grow across the file; each test has a state folder
// of its own.
let updates = 0
let messages = 300
const up = (message: object) => ({ update_id: ++updates, message })
// A topic's creation message: Telegram numbers the topic by its id.
const creation = (chat: object, topic: number, name: string, from: object = MEMBER, date = seconds()) =>
  ({ message_id: topic, date, from, chat, message_thread_id: topic, is_topic_message: true, forum_topic_created: { name, icon_color: 7322096 } })
// A message in a topic, replying to the topic's creation message or another.
const inTopic = (chat: object, topic: number, from: object, extra: object, replied?: object, date = seconds()) =>
  ({ message_id: ++messages, date, from, chat, message_thread_id: topic, is_topic_message: true, ...(replied ? { reply_to_message: replied } : {}), ...extra })
// A service message of a topic, or of General when topic is undefined.
const service = (chat: object, topic: number | undefined, extra: object, date = seconds()) =>
  ({ message_id: ++messages, date, from: MEMBER, chat, ...(topic !== undefined ? { message_thread_id: topic, is_topic_message: true } : {}), ...extra })
const sentinel = () => up({ message_id: ++messages, date: seconds(), from: OWNER, chat: DM, text: 'sentinel' })
const sawSentinel = (s: Server) => until(() => s.inbound().some(n => n.content === 'sentinel'), 8000)

const topicsOf = (dir: string): Record<string, Record<string, any>> =>
  existsSync(join(dir, 'topics.json')) ? JSON.parse(readFileSync(join(dir, 'topics.json'), 'utf8')) : {}
const arrivals = (dir: string): any[] => existsSync(join(dir, 'arrivals.jsonl'))
  ? readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  : []
const startLine = (update: { update_id: number }) => ({ line: 'start', update_id: update.update_id, sent: Date.now(), arrived: Date.now(), at: Date.now(), update })
const tool = async (s: Server, name: string, args: object, timeout?: number) =>
  (await s.request('tools/call', { name, arguments: args }, timeout)).result
const said = (r: any): string => r.content[0].text
const ok = (r: any): string => {
  if (r.isError) throw new Error(`tool failed: ${said(r)}`)
  return said(r)
}
const byContent = (s: Server, content: string) => s.inbound().find(n => n.content === content)
// The sends Telegram was asked for since a call, each with the topic it
// named, which a send with files gives as a form field's text.
const sendsSince = (dir: string, from: number) => calls(dir).slice(from).filter(c => SENDS.includes(c.method))
const topicOfCall = (c: Call) => c.payload.message_thread_id === undefined ? undefined : String(c.payload.message_thread_id)
const placed = (cs: Call[]) => cs.map(c => [c.method, topicOfCall(c)])

function polling(dir: string, env: Record<string, string> = {}): Server {
  return start(dir, fixture.argv, { TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 100 }), ...env })
}
// A server of a session that does not poll: it calls Telegram only for what
// a tool asks.
async function sendOnly(dir: string, rules: object[] = [], env: Record<string, string> = {}): Promise<Server> {
  const s = start(dir, ['claude', '-p', 'hello'], {
    TELEGRAM_TEST_USERS: JSON.stringify({ [PEER.id]: PEER }),
    TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 100 }),
    TELEGRAM_TEST_RULES: JSON.stringify(rules),
    ...env,
  })
  await s.ready()
  return s
}
// Files in the state folder's inbox: a small picture, a text, a .gif, one
// over the size Telegram takes as a photo, one Telegram refuses as a photo
// and a .gif it refuses as an animation (by the rules below).
function inbox(dir: string): Record<string, string> {
  mkdirSync(join(dir, 'inbox'), { recursive: true })
  const at = (name: string) => join(dir, 'inbox', name)
  for (const name of ['pic.png', 'notes.txt', 'demo.gif', 'big.png', 'thin.png', 'still.gif']) writeFileSync(at(name), name)
  truncateSync(at('big.png'), PHOTO_MAX_BYTES + 1)
  return { pic: at('pic.png'), notes: at('notes.txt'), gif: at('demo.gif'), big: at('big.png'), thin: at('thin.png'), still: at('still.gif') }
}
const REFUSALS = [
  { method: 'sendPhoto', has: 'thin.png', error: NO_PHOTO },
  { method: 'sendAnimation', has: 'still.gif', error: NO_ANIMATIONS },
]
// Telegram puts a message sent as a reply, and no topic named, in the replied
// message's topic: the stand-in answers each send carrying reply_parameters
// as one in topic 7.
const FOLLOW = { method: SENDS, has: 'reply_parameters', topic: 7 }
// Three rich parts: each paragraph is too big to share a part.
const THREE = ['a', 'b', 'c'].map(c => c.repeat(20_000)).join('\n\n')

describe.skipIf(process.platform !== 'linux')('a chat with topics', () => {
  test('a message in a topic carries its number and the name the record holds; General carries neither; a private chat\'s topic its number; a topic the record holds no name for the name of the creation message it replies to', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    const g = forum(-200)
    deliver(dir, [up(creation(g, 7, 'Health', MEMBER, seconds() - 60))])
    await until(() => topicsOf(dir)['-200']?.['7']?.name === 'Health', 6000)
    // A reply to another message in the topic, so the name can only come from the record.
    const earlier = inTopic(g, 7, OTHER, { text: 'earlier words' })
    deliver(dir, [
      up({ ...inTopic(g, 7, MEMBER, { text: 'in health' }), reply_to_message: earlier }),
      up({ message_id: ++messages, date: seconds(), from: OTHER, chat: g, text: 'in general' }),
      up(inTopic(DM, 8, OWNER, { text: 'in a private topic' })),
      up(inTopic(g, 9, THIRD, { text: 'in jobs' }, creation(g, 9, 'Jobs'))),
    ])
    await until(() => ['in health', 'in general', 'in a private topic', 'in jobs'].every(c => byContent(channel, c)), 8000)
    expect(byContent(channel, 'in health')!.meta).toMatchObject({ chat_id: '-200', message_thread_id: '7', topic_name: 'Health', reply_to_text: 'earlier words' })
    const general = byContent(channel, 'in general')!.meta
    expect(general.chat_id).toBe('-200')
    expect('message_thread_id' in general || 'topic_name' in general).toBe(false)
    const own = byContent(channel, 'in a private topic')!.meta
    expect(own).toMatchObject({ chat_id: '1', message_thread_id: '8' })
    expect('topic_name' in own).toBe(false)
    expect(byContent(channel, 'in jobs')!.meta).toMatchObject({ chat_id: '-200', message_thread_id: '9', topic_name: 'Jobs' })
    await channel.close()
  }, 30000)

  test('a topic\'s four notices reach Claude as today, each with its topic and a creation or a rename with its own name, and teach the record; a group that needs a mention records and drops them; a group on no list records nothing; General\'s notices change nothing; a replayed creation keeps a later rename', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    const g = forum(-200)
    const t = seconds()
    const made = up(creation(g, 7, 'Health', MEMBER, t - 30))
    const renamed = up(service(g, 7, { forum_topic_edited: { name: 'Health checks' } }, t - 20))
    const closed = up(service(g, 7, { forum_topic_closed: {} }, t - 10))
    deliver(dir, [made, renamed, closed, sentinel()])
    await sawSentinel(channel)
    await until(() => topicsOf(dir)['-200']?.['7']?.closed === true && topicsOf(dir)['-200']?.['7']?.name === 'Health checks', 6000)
    const notices = channel.inbound().filter(n => n.meta.chat_id === '-200')
    expect(notices.map(n => [n.content, n.meta.unsupported, n.meta.message_thread_id])).toEqual([
      [notice('forum_topic_created'), 'forum_topic_created', '7'],
      [notice('forum_topic_edited'), 'forum_topic_edited', '7'],
      [notice('forum_topic_closed'), 'forum_topic_closed', '7'],
    ])
    expect(notices.slice(0, 2).map(n => n.meta.topic_name)).toEqual(['Health', 'Health checks'])
    for (const [u, kind] of [[made, 'forum_topic_created'], [renamed, 'forum_topic_edited'], [closed, 'forum_topic_closed']] as const) {
      expect(arrivals(dir).find(l => l.line === 'done' && l.update_id === u.update_id)).toMatchObject({ kind, outcome: 'unsupported' })
    }
    expect(topicsOf(dir)['-200']!['7']).toMatchObject({ name: 'Health checks', source: 'edited', closed: true })
    deliver(dir, [up(service(g, 7, { forum_topic_reopened: {} }, t - 5))])
    await until(() => channel.inbound().some(n => n.meta.unsupported === 'forum_topic_reopened'), 6000)
    expect(channel.inbound().at(-1)!.meta.message_thread_id).toBe('7')
    await until(() => topicsOf(dir)['-200']?.['7']?.closed === false, 6000)
    // A rename of the icon alone carries no name, and changes none.
    deliver(dir, [up(service(g, 7, { forum_topic_edited: { icon_custom_emoji_id: 'icon' } }, t - 3))])
    await until(() => channel.inbound().filter(n => n.meta.unsupported === 'forum_topic_edited').length === 2, 6000)
    await wait(1000)
    expect(topicsOf(dir)['-200']!['7']).toMatchObject({ name: 'Health checks', source: 'edited' })

    // A group that needs a mention: the record learns, nothing reaches Claude
    // and no line is written. A group on no list: nothing at all.
    const before = channel.inbound().length
    const quiet = up(creation(forum(-100), 10, 'Quiet room'))
    const stranger = up(creation(forum(-300), 11, 'Elsewhere'))
    deliver(dir, [quiet, stranger, sentinel()])
    await until(() => channel.inbound().length === before + 1, 8000)
    await until(() => topicsOf(dir)['-100']?.['10']?.name === 'Quiet room', 6000)
    await wait(500)
    expect(channel.inbound().slice(before).map(n => n.content)).toEqual(['sentinel'])
    expect(arrivals(dir).filter(l => l.update_id === quiet.update_id || l.update_id === stranger.update_id)).toEqual([])
    expect(topicsOf(dir)['-300']).toBeUndefined()

    // General's rename, close and reopen, which carry no topic.
    const held = JSON.stringify(topicsOf(dir))
    const ahead = channel.inbound().length
    deliver(dir, [
      up(service(g, undefined, { forum_topic_edited: { name: 'Lobby' } })),
      up(service(g, undefined, { forum_topic_closed: {} })),
      up(service(g, undefined, { forum_topic_reopened: {} })),
      sentinel(),
    ])
    await until(() => channel.inbound().slice(ahead).some(n => n.content === 'sentinel'), 8000)
    await wait(1000)
    expect(JSON.stringify(topicsOf(dir))).toBe(held)
    await channel.close()
  }, 60000)

  test('a creation notice the replay at start hands in again leaves the later rename the record holds', async () => {
    const dir = state(ACCESS)
    const g = forum(-200)
    const t = seconds()
    writeFileSync(join(dir, 'topics.json'), JSON.stringify({ '-200': { '11': { name: 'Final', source: 'edited', named: t - 30, seen: Date.now() - 30_000 } } }))
    const made = up(creation(g, 11, 'Draft', MEMBER, t - 60))
    writeFileSync(join(dir, 'arrivals.jsonl'), `${JSON.stringify(startLine(made))}\n`)
    const channel = polling(dir)
    await channel.ready()
    await until(() => channel.inbound().length === 1, 8000)
    expect(channel.inbound()[0]!.meta).toMatchObject({ unsupported: 'forum_topic_created', message_thread_id: '11', topic_name: 'Draft' })
    await until(() => topicsOf(dir)['-200']!['11']!.seen > Date.now() - 20_000, 6000)
    expect(topicsOf(dir)['-200']!['11']).toMatchObject({ name: 'Final', source: 'edited', named: t - 30 })
    await channel.close()
  }, 30000)

  test('with every write of the record failing, a creation and then a text in its topic bring the text at once with its topic, and the log names the failed write', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    await until(() => channel.stderr().includes('polling as '), 6000)
    // The temporary file a write of this server goes through, taken by a folder.
    mkdirSync(join(dir, `topics.json.${channel.serverPid()}.tmp`))
    const g = forum(-200)
    deliver(dir, [up(creation(g, 7, 'Health'))])
    await until(() => channel.inbound().length === 1, 6000)
    const from = Date.now()
    deliver(dir, [up(inTopic(g, 7, MEMBER, { text: 'still here' }))])
    await until(() => !!byContent(channel, 'still here'), 6000)
    expect(Date.now() - from).toBeLessThan(2000)
    expect(byContent(channel, 'still here')!.meta).toMatchObject({ message_thread_id: '7' })
    await until(() => channel.stderr().includes('topics.json not written: '), 6000)
    expect(existsSync(join(dir, 'topics.json'))).toBe(false)
    await channel.close()
  }, 30000)

  test('reply naming a topic sends every message of the call there, on every path, and an edit names none', async () => {
    const dir = state(ACCESS)
    const f = inbox(dir)
    const s = await sendOnly(dir, [{ method: 'sendRichMessage', has: 'bbbbbbbbbb', error: REJECTED }, ...REFUSALS], { TELEGRAM_RICH_MESSAGES: 'true' })
    const cases: [string, object, string[]][] = [
      ['a long plain text in chunks', { text: 'x'.repeat(5000), format: 'text' }, ['sendMessage', 'sendMessage']],
      ['three rich parts, one refused and sent plain', { text: THREE }, ['sendRichMessage', 'sendRichMessage', ...Array(5).fill('sendMessage'), 'sendRichMessage']],
      ['every kind of file', { text: 'files', format: 'text', files: [f.pic, f.notes, f.gif, f.big, f.thin, f.still] },
        ['sendMessage', 'sendPhoto', 'sendDocument', 'sendAnimation', 'sendDocument', 'sendPhoto', 'sendDocument', 'sendAnimation', 'sendPhoto']],
      ['files alone', { files: [f.pic, f.notes] }, ['sendPhoto', 'sendDocument']],
    ]
    for (const [name, args, methods] of cases) {
      const from = calls(dir).length
      const r = await tool(s, 'reply', { chat_id: '1', message_thread_id: '7', ...args }, 20_000)
      expect({ name, answer: ok(r).includes('; in topic 7') }).toEqual({ name, answer: true })
      const made = sendsSince(dir, from)
      expect({ name, made: placed(made) }).toEqual({ name, made: methods.map(m => [m, '7']) })
      expect(made.filter(c => c.refused).map(c => c.method)).toEqual(name === 'three rich parts, one refused and sent plain' ? ['sendRichMessage'] : name === 'every kind of file' ? ['sendPhoto', 'sendAnimation'] : [])
    }
    // Another bot's chat: an album of documents, then two text pieces.
    const from = calls(dir).length
    ok(await tool(s, 'reply', { chat_id: String(PEER.id), message_thread_id: '7', text: 'y'.repeat(5000), files: [f.notes, f.pic] }, 20_000))
    expect(placed(sendsSince(dir, from))).toEqual([['sendMediaGroup', '7'], ['sendMessage', '7'], ['sendMessage', '7']])
    // An edit lands where its message is.
    const id = calls(dir).find(c => c.method === 'sendMessage' && !c.refused && String(c.payload.chat_id) === '1')!.message_id!
    const at = calls(dir).length
    ok(await tool(s, 'edit_message', { chat_id: '1', message_id: String(id), text: 'edited', format: 'text' }))
    expect(calls(dir).slice(at).filter(c => c.method.startsWith('edit')).map(c => [c.method, topicOfCall(c)])).toEqual([['editMessageText', undefined]])
    await s.close()
  }, 60000)

  test('reply naming reply_to and no topic sends every later message where Telegram put its first, on every path', async () => {
    const dir = state(ACCESS)
    const f = inbox(dir)
    const run = async (s: Server, args: object) => {
      const from = calls(dir).length
      const answer = ok(await tool(s, 'reply', { reply_to: '5', ...args }, 20_000))
      return { answer, made: sendsSince(dir, from) }
    }
    const tail = (made: Call[]) => made.filter(c => !c.refused).slice(1).map(topicOfCall)

    // Plain: the first chunk Telegram put in topic 7; the second and the file follow.
    const plain = await sendOnly(dir, [...REFUSALS, FOLLOW])
    let r = await run(plain, { chat_id: '1', text: 'x'.repeat(5000), files: [f.pic] })
    expect(placed(r.made)).toEqual([['sendMessage', undefined], ['sendMessage', '7'], ['sendPhoto', '7']])
    expect(r.answer).toContain('; in topic 7')
    // Files alone: the first, a photo Telegram refuses, goes once more as a
    // document, which Telegram puts in topic 7; the second file follows.
    r = await run(plain, { chat_id: '1', files: [f.thin, f.notes] })
    expect(placed(r.made)).toEqual([['sendPhoto', undefined], ['sendDocument', undefined], ['sendDocument', '7']])
    expect(r.answer).toContain('; in topic 7')
    // Another bot's chat: its document first, then both pieces follow.
    r = await run(plain, { chat_id: String(PEER.id), text: 'y'.repeat(5000), files: [f.notes] })
    expect(placed(r.made)).toEqual([['sendDocument', undefined], ['sendMessage', '7'], ['sendMessage', '7']])
    await plain.close()

    // Rich: the first part refused and sent plain, its first message placed.
    const refused = await sendOnly(dir, [{ method: 'sendRichMessage', has: 'aaaaaaaaaa', error: REJECTED }, FOLLOW], { TELEGRAM_RICH_MESSAGES: 'true' })
    r = await run(refused, { chat_id: '1', text: THREE })
    expect(r.made.filter(c => !c.refused)[0]!.method).toBe('sendMessage')
    expect(topicOfCall(r.made.filter(c => !c.refused)[0]!)).toBeUndefined()
    expect(tail(r.made)).toEqual(Array(6).fill('7'))
    expect(r.answer).toContain('; in topic 7')
    await refused.close()

    // Rich: the first part taken and placed; and a first part Telegram would
    // find blank, which goes as no message, so the second part's answer places
    // the file after it.
    const rich = await sendOnly(dir, [FOLLOW], { TELEGRAM_RICH_MESSAGES: 'true' })
    r = await run(rich, { chat_id: '1', text: `${'a'.repeat(20_000)}\n\n${'b'.repeat(20_000)}`, files: [f.pic] })
    expect(placed(r.made)).toEqual([['sendRichMessage', undefined], ['sendRichMessage', '7'], ['sendPhoto', '7']])
    r = await run(rich, { chat_id: '1', text: `${' '.repeat(12_000)}\n\n${'b'.repeat(20_000)}`, files: [f.pic] })
    expect(placed(r.made)).toEqual([['sendRichMessage', undefined], ['sendPhoto', '7']])
    expect(r.answer).toContain('; in topic 7')
    // Neither reply_to nor a topic: no send names one.
    const from = calls(dir).length
    const none = ok(await tool(rich, 'reply', { chat_id: '1', text: 'x'.repeat(5000), files: [f.pic], format: 'text' }, 20_000))
    expect(sendsSince(dir, from).map(topicOfCall)).toEqual([undefined, undefined, undefined])
    expect(none).not.toContain('in topic')
    await rich.close()
  }, 90000)

  test('with replyToMode off no send names a topic, and in a supergroup without topics a reply thread is never followed', async () => {
    const dir = state({ ...ACCESS, replyToMode: 'off', groups: { '-500': { requireMention: false, allowFrom: [] } } })
    const f = inbox(dir)
    const off = await sendOnly(dir, [FOLLOW])
    let from = calls(dir).length
    let answer = ok(await tool(off, 'reply', { chat_id: '1', reply_to: '5', text: 'x'.repeat(5000), files: [f.pic] }, 20_000))
    expect(sendsSince(dir, from).map(topicOfCall)).toEqual([undefined, undefined, undefined])
    expect(answer).not.toContain('in topic')
    await off.close()

    // Telegram answers a reply in a reply thread with its number and no
    // is_topic_message.
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ ...ACCESS, groups: { '-500': { requireMention: false, allowFrom: [] } } }))
    const thread = await sendOnly(dir, [{ method: SENDS, has: 'reply_parameters', thread: 5 }])
    from = calls(dir).length
    answer = ok(await tool(thread, 'reply', { chat_id: '-500', reply_to: '5', text: 'x'.repeat(5000), files: [f.pic] }, 20_000))
    expect(sendsSince(dir, from).map(topicOfCall)).toEqual([undefined, undefined, undefined])
    expect(answer).not.toContain('in topic')
    await thread.close()
  }, 60000)

  test('a message_thread_id that is no topic\'s number is refused, with nothing read, reserved or sent', async () => {
    const dir = state(ACCESS)
    const s = await sendOnly(dir)
    const missing = join(dir, 'missing.md')
    for (const value of ['abc', '0', '-3', '1.5']) {
      const from = calls(dir).length
      const r = await tool(s, 'reply', { chat_id: '1', message_thread_id: value, text_files: [missing], buttons: [['Yes']] })
      expect(r.isError).toBe(true)
      expect(said(r)).toStartWith(`reply failed: message_thread_id "${value}" is not a topic's number, a string of a positive whole number, so nothing was sent.`)
      expect(calls(dir).slice(from)).toEqual([])
    }
    expect(existsSync(join(dir, 'buttons.json'))).toBe(false)
    await s.close()
  }, 30000)

  test('a sender\'s messages in two topics are two events, and a held voice note holds that sender\'s next text in its own topic alone, an edit of it coming after both', async () => {
    const FILES = { v1: { path: 'voice/file_1.oga', text: 'the first note' } }
    const dir = state(ACCESS)
    const channel = polling(dir, {
      TELEGRAM_STT_OPENAI_KEY: 'test-key',
      TELEGRAM_TEST_FILES: JSON.stringify(FILES),
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'getFile', holdMs: 3000 }]),
    })
    await channel.ready()
    deliver(dir, [up(inTopic(DM, 7, OWNER, { text: 'seven' })), up(inTopic(DM, 8, OWNER, { text: 'eight' }))])
    await until(() => channel.inbound().length === 2, 6000)
    await wait(500)
    expect(channel.inbound().map(n => [n.content, n.meta.message_thread_id])).toEqual([['seven', '7'], ['eight', '8']])

    const later = inTopic(DM, 7, OWNER, { text: 'seven again' })
    deliver(dir, [
      up(inTopic(DM, 7, OWNER, { voice: { file_id: 'v1', file_unique_id: 'u-v1', duration: 3, mime_type: 'audio/ogg', file_size: 14 } })),
      up(inTopic(DM, 8, OWNER, { text: 'eight again' })),
      up(later),
      { update_id: ++updates, edited_message: { ...later, edit_date: seconds() + 1, text: 'seven edited' } },
    ])
    await until(() => channel.inbound().length === 6, 15_000)
    expect(channel.inbound().slice(2).map(n => [n.content, n.meta.message_thread_id])).toEqual([
      ['eight again', '8'],
      ['[transcript] heard: the first note', '7'],
      ['seven again', '7'],
      ['seven edited', '7'],
    ])
    await channel.close()
  }, 40000)

  test('an edit and a press in a topic carry it; a reaction carries none', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    await until(() => channel.stderr().includes('polling as '), 6000)
    const r = ok(await tool(channel, 'reply', { chat_id: '1', message_thread_id: '7', text: 'Merge now?', buttons: [['Yes', 'No']] }))
    const asked = Number(/; buttons on message (\d+)/.exec(r)![1])
    const sent = calls(dir).find(c => c.method === 'sendMessage' && c.message_id === asked)!
    const markup = typeof sent.payload.reply_markup === 'string' ? JSON.parse(sent.payload.reply_markup) : sent.payload.reply_markup
    const yes = markup.inline_keyboard.flat().find((b: { text: string }) => b.text === 'Yes').callback_data
    const draft = inTopic(DM, 7, OWNER, { text: 'draft' })
    deliver(dir, [up(draft)])
    await until(() => channel.inbound().length === 1, 6000)
    deliver(dir, [
      { update_id: ++updates, edited_message: { ...draft, edit_date: seconds() + 1, text: 'final' } },
      { update_id: ++updates, callback_query: { id: 'cb1', chat_instance: 'c', data: yes, from: OWNER, message: { message_id: asked, date: seconds(), chat: DM, message_thread_id: 7, is_topic_message: true, text: 'Merge now?', reply_markup: markup } } },
      { update_id: ++updates, message_reaction: { chat: DM, message_id: asked, user: OWNER, date: seconds(), old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } },
    ])
    await until(() => channel.inbound().length === 4, 8000)
    const [, edit, press, reaction] = channel.inbound()
    expect(edit!.meta).toMatchObject({ edited: 'true', message_thread_id: '7' })
    expect(press!.meta).toMatchObject({ button: 'Yes', message_thread_id: '7' })
    expect(reaction!.meta.reaction).toBe('👍')
    expect('message_thread_id' in reaction!.meta).toBe(false)
    await channel.close()
  }, 30000)

  test('list_topics names the topics the record holds, newest first, with their names cleaned, the mark on a name at creation until a rename, closed topics marked, the General line first; a chat on no list is refused; a server that polls nothing reads the same', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    const g = forum(-200)
    const t = seconds()
    const ODD = 'Ops "team" <x>]; y\nz'
    deliver(dir, [up(creation(g, 7, 'Health', MEMBER, t - 60))])
    await until(() => topicsOf(dir)['-200']?.['7']?.name === 'Health', 6000)
    await wait(1000)
    deliver(dir, [up(creation(g, 8, ODD, MEMBER, t - 50)), up(service(g, 8, { forum_topic_closed: {} }, t - 40))])
    await until(() => topicsOf(dir)['-200']?.['8']?.closed === true, 6000)
    await wait(1000)
    deliver(dir, [up(inTopic(g, 9, THIRD, { text: 'in jobs' }, creation(g, 9, 'Jobs')))])
    await until(() => topicsOf(dir)['-200']?.['9']?.name === 'Jobs', 6000)
    const seen = (id: string) => new Date(topicsOf(dir)['-200']![id]!.seen).toISOString()
    const GENERAL = 'A message sent with no message_thread_id goes to General. The list holds only the topics this bot has seen since its record began.'
    expect(ok(await tool(channel, 'list_topics', { chat_id: '-200' }))).toBe([
      GENERAL,
      `message_thread_id 9: "Jobs" (name at creation, a later rename may be unseen), last seen ${seen('9')}`,
      `message_thread_id 8: "${metaText(ODD, 128)}", last seen ${seen('8')}, closed`,
      `message_thread_id 7: "Health", last seen ${seen('7')}`,
    ].join('\n'))
    expect(metaText(ODD, 128)).not.toContain('\n')

    deliver(dir, [up(service(g, 9, { forum_topic_edited: { name: 'Jobs board' } }, t))])
    await until(() => topicsOf(dir)['-200']?.['9']?.name === 'Jobs board', 6000)
    const now = ok(await tool(channel, 'list_topics', { chat_id: '-200' }))
    expect(now.split('\n')[1]).toBe(`message_thread_id 9: "Jobs board", last seen ${seen('9')}`)

    const refused = await tool(channel, 'list_topics', { chat_id: '-300' })
    expect(refused.isError).toBe(true)
    expect(said(refused)).toContain('-300')
    expect(said(refused)).toContain('/telegram:access')

    const reader = await sendOnly(dir)
    expect(ok(await tool(reader, 'list_topics', { chat_id: '-200' }))).toBe(now)
    await reader.close()
    await channel.close()
  }, 40000)

  test('a message in a topic and a press under a reply in a topic, cut off by a restart, are replayed with their topic', async () => {
    const dir = state(ACCESS)
    const markup = { inline_keyboard: [[{ text: 'Yes', callback_data: buttonData(40, 0) }, { text: 'No', callback_data: buttonData(40, 1) }]] }
    writeFileSync(join(dir, 'buttons.json'), JSON.stringify({ next: 50, entries: [{ chat: '1', message: 77, keyboard: 40, taken: 'Yes' }] }))
    const words = up(inTopic(DM, 7, OWNER, { text: 'cut off' }))
    const press = { update_id: ++updates, callback_query: { id: 'cb-replay', chat_instance: 'c', data: buttonData(40, 0), from: OWNER, message: { message_id: 77, date: seconds() - 600, chat: DM, message_thread_id: 7, is_topic_message: true, text: 'Merge now?', reply_markup: markup } } }
    writeFileSync(join(dir, 'arrivals.jsonl'), `${JSON.stringify(startLine(words))}\n${JSON.stringify(startLine(press))}\n`)
    const channel = polling(dir)
    await channel.ready()
    await until(() => channel.inbound().length === 2, 8000)
    expect(channel.inbound().map(n => [n.content === 'cut off' ? 'text' : n.meta.button, n.meta.message_thread_id]).sort()).toEqual([['Yes', '7'], ['text', '7']])
    await channel.close()
  }, 30000)

  test('in a group that needs a mention, a reply to the bot\'s own topic creation message is no mention while a real reply to the bot is; a dropped message teaches the record nothing and the next mention there does', async () => {
    const dir = state(ACCESS)
    const channel = polling(dir)
    await channel.ready()
    const g = forum(-100)
    const bots = creation(g, 9, 'Bot topic', SELF)
    const said = { message_id: ++messages, date: seconds(), from: SELF, chat: g, message_thread_id: 9, is_topic_message: true, text: 'the bot said' }
    const theirs = creation(g, 10, 'Quiet', MEMBER)
    deliver(dir, [
      up(inTopic(g, 9, MEMBER, { text: 'no mention here' }, bots)),
      up(inTopic(g, 9, OTHER, { text: 'a real reply' }, said)),
      up(inTopic(g, 10, THIRD, { text: 'quiet words' }, theirs)),
      sentinel(),
    ])
    await sawSentinel(channel)
    await wait(1000)
    expect(channel.inbound().map(n => [n.content, n.meta.message_thread_id])).toEqual([['a real reply', '9'], ['sentinel', undefined]])
    expect(topicsOf(dir)['-100']?.['10']?.name).toBeUndefined()
    const text = `${HANDLE} hello`
    deliver(dir, [up(inTopic(g, 10, THIRD, { text, entities: [{ type: 'mention', offset: 0, length: HANDLE.length }] }, theirs))])
    await until(() => !!byContent(channel, text), 6000)
    expect(byContent(channel, text)!.meta).toMatchObject({ message_thread_id: '10', topic_name: 'Quiet' })
    await until(() => topicsOf(dir)['-100']?.['10']?.name === 'Quiet', 6000)
    expect(topicsOf(dir)['-100']!['10']!.source).toBe('message')
    await channel.close()
  }, 30000)
})
