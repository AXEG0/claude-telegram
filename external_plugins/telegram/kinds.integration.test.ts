// Every message the gate admits reaches the session and its line in the record
// of arrivals: a rich message as its words, sent or forwarded, and a message of
// a kind the server cannot show by name, in the running server. Only
// Telegram's HTTP and its file host are fake (fixtures/telegram-preload.ts).
// This file reads the server from outside alone, so it runs as it is against
// a server that has no handler for these kinds.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { calls, cleanup, deliver, driveClock, inTexts, start, state, until, wait, type Server } from './fixtures/harness.ts'
import { buttonData, lock } from './buttons.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const MEMBER = { id: 5, is_bot: false, first_name: 'Member', username: 'member' }
// The bot the stand-in's getMe names: the receiving bot itself.
const SELF = { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' }
const HANDLE = `@${SELF.username}`
const SHOUTED = HANDLE.toUpperCase()
// Another bot, whose rich reply the owner forwards, and which writes to the bot itself.
const OTHER_BOT = { id: 7090, is_bot: true, first_name: 'Other', username: 'other_bot' }
const DM = { id: 1, type: 'private' }
const dmOf = (u: { id: number }) => ({ id: u.id, type: 'private' })
const group = (id: number) => ({ id, type: 'supergroup', title: 'g' })
const seconds = () => Math.floor(Date.now() / 1000)
const PEOPLE = { dmPolicy: 'allowlist', allowFrom: ['1'] }

type Update = { update_id: number } & Record<string, unknown>
const message = (update_id: number, from: object, extra: object, chat: object = DM): Update =>
  ({ update_id, message: { message_id: 100 + update_id, date: seconds(), from, chat, ...extra } })
const text = (id: number, from: object, t: string, chat?: object) => message(id, from, { text: t }, chat)
const p = (t: unknown) => ({ type: 'paragraph', text: t })
const rich = (id: number, from: object, blocks: unknown[], chat?: object, extra: object = {}) => message(id, from, { ...extra, rich_message: { blocks } }, chat)

// A rich reply of another bot, as the owner forwards it: forward_origin, then
// the forward fields the reference dropped, which Telegram's server still
// writes before the content, then the content.
const REPORT = [
  { type: 'heading', text: 'Report', size: 2 },
  p(['All ', { type: 'bold', text: 'green' }, ', see ', { type: 'url', text: 'the run', url: 'https://example.com/run' }]),
  { type: 'table', cells: [[{ text: 'check', is_header: true }, { text: 'result', is_header: true }], [{ text: 'tests' }, { text: 'pass' }]] },
  { type: 'blockquote', blocks: [p('Ship it.')] },
]
const REPORT_MD = '## Report\n\nAll **green**, see [the run](https://example.com/run)\n\n| check | result |\n| --- | --- |\n| tests | pass |\n\n> Ship it.'
const forwarded = (from: object) => ({ forward_origin: { type: 'user', date: seconds() - 60, sender_user: from }, forward_from: from, forward_date: seconds() - 60 })
const POLL = { id: 'p1', question: 'Lunch?', options: [{ text: 'Yes', voter_count: 0 }, { text: 'No', voter_count: 0 }], total_voter_count: 0, is_closed: false, is_anonymous: true, type: 'regular', allows_multiple_answers: false }
const PLACE = { latitude: 41.7, longitude: 44.8 }
const notice = (kind: string) => `(unsupported message: ${kind})`

function server(dir: string, env: Record<string, string> = {}): Server {
  return start(dir, fixture.argv, env)
}
const contents = (s: Server) => s.inbound().map(n => n.content)
const record = (dir: string): any[] => {
  try {
    return readFileSync(join(dir, 'arrivals.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  } catch {
    return []
  }
}
const linesOf = (dir: string, id: number) => record(dir).filter(l => l.update_id === id).map(l => l.line)
const doneLine = (dir: string, id: number) => record(dir).find(l => l.line === 'done' && l.update_id === id)
const startedLine = (dir: string, id: number) => record(dir).some(l => l.line === 'start' && l.update_id === id)
const writeRecord = (dir: string, lines: object[]) =>
  writeFileSync(join(dir, 'arrivals.jsonl'), lines.map(l => `${JSON.stringify(l)}\n`).join(''))
const startLine = (update: Update) => ({ line: 'start', update_id: update.update_id, sent: Date.now(), arrived: Date.now(), at: Date.now(), update })
// The owner's press on a button of a message the record does not hold. grammY's
// update loop waits on a press until it is judged, under the button lock, so
// while the test holds that lock, the poll that would confirm the press's
// round waits too.
const HELD = buttonData(1, 0)
const heldPress = (update_id: number): Update => ({ update_id, callback_query: {
  id: `cb${update_id}`, chat_instance: 'c', data: HELD, from: OWNER,
  message: { message_id: 90, date: seconds(), chat: DM, text: 'held', reply_markup: { inline_keyboard: [[{ text: 'Held', callback_data: HELD }]] } },
} })
const holdLoop = (dir: string) => lock(join(dir, 'buttons.lock'))
const unconfirmed = (dir: string, id: number) => !calls(dir).some(c => c.method === 'getUpdates' && (c.payload.offset ?? 0) > id)
const tool = async (s: Server, name: string, args: object) => (await s.request('tools/call', { name, arguments: args })).result
const answers = (s: Server) => s.notifications.filter(n => n.method === 'notifications/claude/channel/permission').map(n => n.params)
const sends = (dir: string) => calls(dir).filter(c => c.method === 'sendMessage')
const pending = (dir: string) => Object.values(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8')).pending ?? {}) as { senderId: string }[]
const sentinel = (id: number) => text(id, OWNER, 'sentinel')
const until_sentinel = (s: Server) => until(() => contents(s).includes('sentinel'), 8000)

describe.skipIf(process.platform !== 'linux')('every message the gate admits reaches the session', () => {
  test.each([['off', 'false'], ['on', 'true']])('with rich messages %s, a forwarded rich message with no text reaches Claude once as its Markdown form, its start line on disk before its round is confirmed, and its done line delivered', async (_, setting) => {
    const dir = state(PEOPLE)
    const channel = server(dir, { TELEGRAM_RICH_MESSAGES: setting })
    await channel.ready()
    const release = await holdLoop(dir)
    const forward = rich(1, OWNER, REPORT, DM, forwarded(OTHER_BOT))
    deliver(dir, [forward, heldPress(2)])
    await until(() => channel.inbound().length > 0, 4000)
    await wait(1)
    expect(startedLine(dir, 1)).toBe(true)
    expect(unconfirmed(dir, 2)).toBe(true)
    release()
    await until(() => !unconfirmed(dir, 2), 4000)
    await wait(500)
    const sent = (forward.message as { date: number }).date
    expect(channel.inbound()).toEqual([{
      content: REPORT_MD,
      // A forward carries its origin's mark beside rich="true" (see owner-words.ts).
      meta: { chat_id: '1', message_id: '101', user: 'owner', user_id: '1', ts: new Date(sent * 1000).toISOString(), rich: 'true', forwarded_from: `${OTHER_BOT.username} (user)`, text_path: inTexts(dir) },
    }])
    expect(readFileSync(channel.inbound()[0]!.meta.text_path!, 'utf8')).toBe(REPORT_MD)
    expect(record(dir).find(l => l.line === 'start' && l.update_id === 1)).toMatchObject({ sent: sent * 1000 })
    expect(doneLine(dir, 1)).toMatchObject({ chat_id: '1', message_id: '101', kind: 'rich_message', outcome: 'delivered' })
    await channel.close()
  }, 20000)

  test('a text waiting from the same sender goes first, then a rich message alone, its files on the tag in their numbers\' order, each fetched by download_attachment', async () => {
    const dir = state(PEOPLE)
    const FILES = { 'doc-1': { path: 'documents/file_1.pdf', text: 'pdf bytes' }, 'photo-big': { path: 'photos/file_2.jpg', text: 'jpeg bytes' } }
    const channel = server(dir, { TELEGRAM_TEST_FILES: JSON.stringify(FILES) })
    await channel.ready()
    deliver(dir, [
      text(1, OWNER, 'before'),
      rich(2, OWNER, [
        { type: 'document', document: { file_id: 'doc-1', file_unique_id: 'u1', file_name: 'q3, final.pdf', mime_type: 'application/pdf', file_size: 9 } },
        { type: 'photo', photo: [{ file_id: 'photo-small', file_unique_id: 'u2', width: 1, height: 1 }, { file_id: 'photo-big', file_unique_id: 'u3', width: 9, height: 9 }] },
      ]),
      text(3, OWNER, 'after'),
    ])
    await until(() => contents(channel).includes('after'), 6000)
    expect(contents(channel)).toEqual(['before', '(file 1: document q3, final.pdf)\n\n(file 2: photo)', 'after'])
    expect(channel.inbound()[1]!.meta).toMatchObject({
      message_id: '102', rich: 'true', attachment_kind: 'document', attachment_file_id: 'doc-1', attachment_name: 'q3, final.pdf',
      attachment_mime: 'application/pdf', attachment_size: '9', attachment_file_ids: 'doc-1,photo-big', attachment_names: 'q3_ final.pdf,',
    })
    expect(channel.inbound()[1]!.meta.message_ids).toBeUndefined()
    // A rich message of files alone gets its file too: its reading is its
    // numbered file lines (see inbound-text.ts).
    expect(channel.inbound()[1]!.meta.text_path).toEqual(inTexts(dir))
    expect(readFileSync(channel.inbound()[1]!.meta.text_path!).equals(Buffer.from('(file 1: document q3, final.pdf)\n\n(file 2: photo)', 'utf8'))).toBe(true)
    // Nothing downloads on arrival.
    expect(calls(dir).some(c => c.method === 'getFile')).toBe(false)
    for (const [id, file] of Object.entries(FILES)) {
      const result = await tool(channel, 'download_attachment', { file_id: id })
      expect(result.isError).not.toBe(true)
      expect(readFileSync(result.content[0].text, 'utf8')).toBe(file.text)
    }
    expect(calls(dir).filter(c => c.method === 'getFile').map(c => c.payload.file_id)).toEqual(['doc-1', 'photo-big'])
    await channel.close()
  }, 20000)

  test('a rich message from another bot reaches Claude once as its Markdown form, alone between the texts that bot sends before and after it, its done line delivered', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', String(OTHER_BOT.id)] })
    const channel = server(dir)
    await channel.ready()
    const chat = dmOf(OTHER_BOT)
    deliver(dir, [text(1, OTHER_BOT, 'before', chat), rich(2, OTHER_BOT, REPORT, chat), text(3, OTHER_BOT, 'after', chat)])
    await until(() => contents(channel).some(c => c.endsWith('after')), 6000)
    await wait(500)
    expect(channel.inbound().map(n => [n.content, n.meta.message_id, n.meta.rich])).toEqual([
      ['before', '101', undefined],
      [REPORT_MD, '102', 'true'],
      ['after', '103', undefined],
    ])
    for (const n of channel.inbound()) {
      expect(n.meta).toMatchObject({ chat_id: String(OTHER_BOT.id), user: OTHER_BOT.username, user_id: String(OTHER_BOT.id) })
      expect(n.meta.message_ids).toBeUndefined()
    }
    expect(doneLine(dir, 2)).toMatchObject({ chat_id: String(OTHER_BOT.id), message_id: '102', kind: 'rich_message', outcome: 'delivered' })
    await channel.close()
  }, 20000)

  test('a poll, a location, a venue, a contact, a checklist, a story, a pin and a captioned paid media message each reach Claude alone as its caption, if any, and a notice naming its kind, each with a done line of that kind, outcome unsupported', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir)
    await channel.ready()
    const legacy = forwarded(MEMBER)
    const kinds: [Update, string][] = [
      [message(1, OWNER, { poll: POLL }), 'poll'],
      [message(2, OWNER, { location: PLACE }), 'location'],
      // Telegram's server writes a venue's location before the venue.
      [message(3, OWNER, { location: PLACE, venue: { location: PLACE, title: 'Cafe', address: 'Main St' } }), 'venue'],
      [message(4, OWNER, { contact: { phone_number: '555 0100', first_name: 'Ann' } }), 'contact'],
      [message(5, OWNER, { checklist: { title: 'Trip', tasks: [{ id: 1, text: 'Pack' }] } }), 'checklist'],
      [message(6, OWNER, { story: { chat: dmOf(MEMBER), id: 7 } }), 'story'],
      // The owner pins a message in his own chat with the bot, for both sides.
      [message(7, OWNER, { pinned_message: { message_id: 90, date: seconds(), chat: DM, text: 'the plan' } }), 'pinned_message'],
      [message(8, OWNER, { paid_media: { star_count: 1, paid_media: [{ type: 'preview' }] }, caption: 'see this' }), 'paid_media'],
      // A forwarded poll, forward_origin and the older forward fields first.
      [message(9, OWNER, { ...legacy, poll: POLL }), 'poll'],
    ]
    deliver(dir, [...kinds.map(([u]) => u), sentinel(10)])
    await until_sentinel(channel)
    await wait(500)
    expect(channel.inbound().map(n => [n.meta.message_id, n.meta.unsupported, n.content])).toEqual([
      ...kinds.map(([u, kind]) => [String(100 + u.update_id), kind, kind === 'paid_media' ? `see this\n${notice(kind)}` : notice(kind)]),
      ['110', undefined, 'sentinel'],
    ])
    for (const n of channel.inbound()) expect(n.meta.message_ids).toBeUndefined()
    for (const [u, kind] of kinds) {
      expect(linesOf(dir, u.update_id)).toEqual(['start', 'done'])
      expect(doneLine(dir, u.update_id)).toMatchObject({ message_id: String(100 + u.update_id), kind, outcome: 'unsupported' })
    }
    await channel.close()
  }, 20000)

  test('the owner\'s rich message reading yes and a code answers no prompt and arrives as a message, while a caption beside a notice answers one as a photo\'s caption does', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir, { TELEGRAM_ALERT_CHAT: '1' })
    await channel.ready()
    await until(() => channel.stderr().includes(`polling as ${HANDLE}`))
    for (const request_id of ['abcde', 'fghij', 'kmnop']) {
      channel.notify('notifications/claude/channel/permission_request', { request_id, tool_name: 'Write', description: 'Write a file', input_preview: '{}' })
    }
    await until(() => sends(dir).length === 3)
    deliver(dir, [
      rich(1, OWNER, [p('yes abcde')]),
      message(2, OWNER, { paid_media: { star_count: 1, paid_media: [{ type: 'preview' }] }, caption: 'yes fghij' }),
      message(3, OWNER, { photo: [{ file_id: 'ph', file_unique_id: 'u', width: 1, height: 1 }], caption: 'no kmnop' }),
      sentinel(4),
    ])
    await until_sentinel(channel)
    await wait(500)
    expect(answers(channel)).toEqual([{ request_id: 'fghij', behavior: 'allow' }, { request_id: 'kmnop', behavior: 'deny' }])
    expect(channel.inbound().map(n => [n.content, n.meta.rich])).toEqual([['yes abcde', 'true'], ['sentinel', undefined]])
    await channel.close()
  }, 20000)

  test('a stranger\'s rich message or poll gets the pairing reply a stranger\'s text gets', async () => {
    const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], groups: {}, pending: {} })
    const channel = server(dir, { TELEGRAM_ACCESS_MODE: '' })
    await channel.ready()
    const stranger = (id: number) => ({ id, is_bot: false, first_name: `S${id}` })
    deliver(dir, [
      rich(1, stranger(2), [p('let me in')], dmOf(stranger(2))),
      message(2, stranger(3), { poll: POLL }, dmOf(stranger(3))),
      text(3, stranger(4), 'let me in', dmOf(stranger(4))),
      sentinel(4),
    ])
    await until_sentinel(channel)
    await until(() => sends(dir).length === 3)
    await wait(500)
    expect(contents(channel)).toEqual(['sentinel'])
    expect(sends(dir).map(c => [c.payload.chat_id, c.payload.text.split(' — ')[0]])).toEqual([[2, 'Pairing required'], [3, 'Pairing required'], [4, 'Pairing required']])
    expect(pending(dir).map(e => e.senderId).sort()).toEqual(['2', '3', '4'])
    for (const id of [1, 2, 3]) expect(linesOf(dir, id)).toEqual([])
    await channel.close()
  }, 20000)

  test('under the allowlist policy, a stranger\'s rich message or poll gets nothing, as a stranger\'s text does', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir)
    await channel.ready()
    const stranger = { id: 2, is_bot: false, first_name: 'S' }
    deliver(dir, [rich(1, stranger, [p('let me in')], dmOf(stranger)), message(2, stranger, { poll: POLL }, dmOf(stranger)), text(3, stranger, 'hi', dmOf(stranger)), sentinel(4)])
    await until_sentinel(channel)
    await wait(500)
    expect(contents(channel)).toEqual(['sentinel'])
    expect(sends(dir)).toEqual([])
    for (const id of [1, 2, 3]) expect(linesOf(dir, id)).toEqual([])
    await channel.close()
  }, 20000)

  // Each case that expects nothing is a test of its own, so it passes on a
  // server with no handler for these kinds, as it must with them.
  const MENTION_GROUP = { dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: true, allowFrom: [] } }, mentionPatterns: ['\\bclaude\\b'] }

  test('in a group that needs a mention, a rich message is admitted by a mention piece of the bot, a text mention of the bot or a mention pattern', async () => {
    const dir = state(MENTION_GROUP)
    const channel = server(dir)
    await channel.ready()
    const g = group(-100)
    deliver(dir, [
      // A mention piece names the bot in a case of its own.
      rich(1, MEMBER, [p([{ type: 'mention', text: SHOUTED, username: SHOUTED.slice(1) }, ' check this'])], g),
      rich(2, MEMBER, [p('hey claude, look')], g),
      rich(3, MEMBER, [p([{ type: 'text_mention', text: 'Test', user: SELF }, ', are you there'])], g),
      // A mention piece whose username carries its @.
      rich(4, MEMBER, [p([{ type: 'mention', text: HANDLE, username: HANDLE }, ' over here'])], g),
      message(5, MEMBER, { text: `${HANDLE} sentinel`, entities: [{ type: 'mention', offset: 0, length: HANDLE.length }] }, g),
    ])
    await until(() => contents(channel).includes(`${HANDLE} sentinel`), 8000)
    await wait(500)
    expect(contents(channel)).toEqual([`${SHOUTED} check this`, 'hey claude, look', 'Test, are you there', `${HANDLE} over here`, `${HANDLE} sentinel`])
    await channel.close()
  }, 20000)

  test('in a group that needs a mention, a rich message with no mention of the bot, or with a mention of anyone else, writes no line and sends nothing', async () => {
    const dir = state(MENTION_GROUP)
    const channel = server(dir)
    await channel.ready()
    const g = group(-100)
    deliver(dir, [
      rich(1, MEMBER, [p('nobody named here')], g),
      // A mention piece and text mention pieces that name someone other than
      // the bot: a person by handle, another bot, and a person by user.
      rich(2, MEMBER, [p([{ type: 'mention', text: `@${MEMBER.username}`, username: MEMBER.username }, ' check this'])], g),
      rich(3, MEMBER, [p([{ type: 'text_mention', text: OTHER_BOT.first_name, user: OTHER_BOT }, ', are you there'])], g),
      rich(4, MEMBER, [p([{ type: 'text_mention', text: MEMBER.first_name, user: MEMBER }, ', are you there'])], g),
      sentinel(5),
    ])
    await until_sentinel(channel)
    await wait(500)
    expect(contents(channel)).toEqual(['sentinel'])
    for (const id of [1, 2, 3, 4]) expect(linesOf(dir, id)).toEqual([])
    expect(sends(dir)).toEqual([])
    await channel.close()
  }, 20000)

  const joined = { id: 6, is_bot: false, first_name: 'New' }
  // Telegram's server writes the older names of a join before the field.
  const join_ = (id: number, chat: object) => message(id, MEMBER, { new_chat_participant: joined, new_chat_member: joined, new_chat_members: [joined] }, chat)
  const pin = (id: number, chat: { id: number }) => message(id, MEMBER, { pinned_message: { message_id: 80, date: seconds(), chat, text: 'rules' } }, chat)

  test('in a group that needs a mention, a join and a pin write no line and send nothing', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-100': { requireMention: true, allowFrom: [] } } })
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [join_(1, group(-100)), pin(2, group(-100)), sentinel(3)])
    await until_sentinel(channel)
    await wait(500)
    expect(contents(channel)).toEqual(['sentinel'])
    for (const id of [1, 2]) expect(linesOf(dir, id)).toEqual([])
    expect(sends(dir)).toEqual([])
    await channel.close()
  }, 20000)

  test('in a group that takes every message, a join and a pin arrive as notices, each with a done line of its kind', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], groups: { '-200': { requireMention: false, allowFrom: [] } } })
    const channel = server(dir)
    await channel.ready()
    deliver(dir, [join_(1, group(-200)), pin(2, group(-200)), sentinel(3)])
    await until_sentinel(channel)
    await wait(500)
    expect(channel.inbound().map(n => [n.meta.chat_id, n.meta.unsupported, n.content])).toEqual([
      ['-200', 'new_chat_members', notice('new_chat_members')],
      ['-200', 'pinned_message', notice('pinned_message')],
      ['1', undefined, 'sentinel'],
    ])
    expect(doneLine(dir, 1)).toMatchObject({ kind: 'new_chat_members', outcome: 'unsupported' })
    expect(doneLine(dir, 2)).toMatchObject({ kind: 'pinned_message', outcome: 'unsupported' })
    expect(sends(dir)).toEqual([])
    await channel.close()
  }, 20000)

  test('a pin the bot itself made sends nothing, stores no pairing code and writes no line, in a private chat under the pairing policy and in a group that takes every message', async () => {
    const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], pending: {}, groups: { '-200': { requireMention: false, allowFrom: [] } } })
    const channel = server(dir, { TELEGRAM_ACCESS_MODE: '' })
    await channel.ready()
    const pinned = (chat: { id: number }) => ({ pinned_message: { message_id: 70, date: seconds(), chat, from: SELF, text: 'pinned by the bot' } })
    deliver(dir, [message(1, SELF, pinned(DM), DM), message(2, SELF, pinned(group(-200)), group(-200)), sentinel(3)])
    await until_sentinel(channel)
    await wait(500)
    expect(contents(channel)).toEqual(['sentinel'])
    expect(sends(dir)).toEqual([])
    expect(pending(dir)).toEqual([])
    for (const id of [1, 2]) expect(linesOf(dir, id)).toEqual([])
    await channel.close()
  }, 20000)

  test('an edit of a rich message reaches Claude as an edit with its new reading, and an edit with the reading Claude last got sends nothing', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir)
    await channel.ready()
    const edit = (update_id: number, blocks: unknown[], extra: object = {}) =>
      ({ update_id, edited_message: { message_id: 101, date: seconds(), edit_date: seconds() + 5, from: OWNER, chat: DM, rich_message: { blocks, ...extra } } })
    deliver(dir, [
      rich(1, OWNER, [p(['first ', { type: 'bold', text: 'draft' }])]),
      // A change that leaves the reading as the message gave it.
      edit(2, [p(['first ', { type: 'bold', text: 'draft' }])], { is_rtl: false }),
      edit(3, [p(['second ', { type: 'bold', text: 'draft' }])]),
      edit(4, [p(['second ', { type: 'bold', text: 'draft' }])], { is_rtl: false }),
      sentinel(5),
    ])
    await until_sentinel(channel)
    await wait(500)
    expect(channel.inbound().map(n => [n.content, n.meta.edited, n.meta.rich])).toEqual([
      ['first **draft**', undefined, 'true'],
      ['second **draft**', 'true', 'true'],
      ['sentinel', undefined, undefined],
    ])
    expect(doneLine(dir, 3)).toMatchObject({ kind: 'edit', outcome: 'delivered' })
    for (const id of [2, 4]) expect(linesOf(dir, id)).toEqual([])
    await channel.close()
  }, 20000)

  test('an edit of a notice\'s caption reaches Claude as an edit, and an edit with the caption Claude last got sends nothing', async () => {
    const dir = state(PEOPLE)
    const channel = server(dir)
    await channel.ready()
    const PAID = { star_count: 1, paid_media: [{ type: 'preview' }] }
    const edit = (update_id: number, caption: string) =>
      ({ update_id, edited_message: { message_id: 101, date: seconds(), edit_date: seconds() + 5, from: OWNER, chat: DM, paid_media: PAID, caption } })
    deliver(dir, [
      message(1, OWNER, { paid_media: PAID, caption: 'see this' }),
      // A change that leaves the caption as the message gave it.
      edit(2, 'see this'),
      edit(3, 'see that'),
      sentinel(4),
    ])
    await until_sentinel(channel)
    await wait(500)
    expect(channel.inbound().map(n => [n.content, n.meta.edited])).toEqual([
      [`see this\n${notice('paid_media')}`, undefined],
      ['see that', 'true'],
      ['sentinel', undefined],
    ])
    expect(doneLine(dir, 3)).toMatchObject({ kind: 'edit', outcome: 'delivered' })
    expect(linesOf(dir, 2)).toEqual([])
    await channel.close()
  }, 20000)

  test('a rich message and each kind the server cannot show, whose server stopped between their start and done lines, reach the next server once each, and the poll\'s repeat of them hands in nothing', async () => {
    const dir = state(PEOPLE)
    // Ids the record holds, and a fresh one it does not.
    const report = rich(51, OWNER, REPORT)
    const kinds: [Update, string][] = [
      [message(52, OWNER, { poll: POLL }), 'poll'],
      [message(53, OWNER, { location: PLACE }), 'location'],
      [message(54, OWNER, { location: PLACE, venue: { location: PLACE, title: 'Cafe', address: 'Main St' } }), 'venue'],
      [message(55, OWNER, { contact: { phone_number: '555 0100', first_name: 'Ann' } }), 'contact'],
      [message(56, OWNER, { checklist: { title: 'Trip', tasks: [{ id: 1, text: 'Pack' }] } }), 'checklist'],
      [message(57, OWNER, { story: { chat: dmOf(MEMBER), id: 7 } }), 'story'],
      [message(58, OWNER, { pinned_message: { message_id: 90, date: seconds(), chat: DM, text: 'the plan' } }), 'pinned_message'],
      [message(59, OWNER, { paid_media: { star_count: 1, paid_media: [{ type: 'preview' }] }, caption: 'see this' }), 'paid_media'],
    ]
    const stopped = [report, ...kinds.map(([u]) => u)]
    writeRecord(dir, stopped.map(startLine))
    deliver(dir, [...stopped, text(60, OWNER, 'fresh')])
    const channel = server(dir)
    await channel.ready()
    await until(() => contents(channel).includes('fresh'), 8000)
    await until(() => !existsSync(join(dir, 'inbound.json')), 4000)
    await wait(1000)
    expect(contents(channel)).toEqual([
      REPORT_MD,
      ...kinds.map(([, kind]) => kind === 'paid_media' ? `see this\n${notice(kind)}` : notice(kind)),
      'fresh',
    ])
    expect(doneLine(dir, 51)).toMatchObject({ kind: 'rich_message', outcome: 'delivered' })
    for (const [u, kind] of kinds) expect(doneLine(dir, u.update_id)).toMatchObject({ kind, outcome: 'unsupported' })
    await channel.close()
  }, 20000)
})
