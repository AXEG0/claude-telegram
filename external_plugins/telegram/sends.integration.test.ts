// What a send or an edit that Telegram refused, or left unanswered, tells
// Claude (outcome.ts), and the Telegram calls made after an update is handled,
// which run beside polling, in the running server. Only Telegram's HTTP is
// fake.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'fs'
import { join } from 'path'
import fixture from './fixtures/channel-argv.json'
import { SENDS } from './fixtures/sends.ts'
import { calls, cleanup, deliver, driveClock, start, state, until, wait, type Call, type Server } from './fixtures/harness.ts'
import { CLOSED, lock } from './buttons.ts'
import { PHOTO_MAX_BYTES } from './photo.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const STRANGER = { id: 3, is_bot: false, first_name: 'Stranger' }
const PEER = { id: 7080, is_bot: true, first_name: 'Peer', username: 'peer_eighty_bot' }
const DM = { id: 1, type: 'private' }
const now = () => Math.floor(Date.now() / 1000)
const EDITS = ['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup']
const UNKNOWN = 'delivery unknown: Telegram may still deliver it, even minutes later; do not resend unless the recipient says it did not arrive'
// On a server that polls the bot, a send or edit whose outcome is unknown
// joins the record of sends Telegram left unanswered, and its result names
// since when, which the tests read as <since> (stall.ts).
const STALLED = "delivery unknown: Telegram has left this bot's sends unanswered since <since>; do not send it again yet: once Telegram answers a write again, one event names this send and says what to do"
const STALLED_EDIT = STALLED.replace('delivery unknown', 'edit outcome unknown')
const sinceless = (t: string) => t.replace(/since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z;/, 'since <since>;')
const GATEWAY = { error_code: 504, description: 'Gateway Timeout' }
const ANSWERED_504 = '(Telegram answered 504: Gateway Timeout)'

type Options = { rules?: object[]; env?: Record<string, string>; argv?: string[] }
async function server(dir: string, o: Options = {}): Promise<Server> {
  const polling = !o.argv
  const srv = start(dir, o.argv ?? fixture.argv, {
    TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 100 }),
    TELEGRAM_TEST_RULES: JSON.stringify(o.rules ?? []),
    ...o.env,
  })
  await srv.ready()
  if (polling) await until(() => srv.stderr().includes('polling as '), 6000)
  return srv
}
const tool = async (srv: Server, name: string, args: object, timeout?: number) =>
  (await srv.request('tools/call', { name, arguments: args }, timeout)).result
const text = (r: any): string => r.content[0].text
const ok = (r: any): string => {
  if (r.isError) throw new Error(`tool failed: ${text(r)}`)
  return text(r)
}
const failed = (r: any): string => {
  expect(r.isError).toBe(true)
  return text(r)
}
const sends = (dir: string) => calls(dir).filter(c => SENDS.includes(c.method))
const record = (dir: string) => JSON.parse(readFileSync(join(dir, 'buttons.json'), 'utf8'))
const markupOf = (c: Call) => typeof c.payload.reply_markup === 'string' ? JSON.parse(c.payload.reply_markup) : c.payload.reply_markup
// The keyboard a message shows now, by the fake's log: the send that gave it
// its id, then every edit Telegram took.
function shown(dir: string, message: number): any {
  let markup: any
  for (const c of calls(dir)) {
    if (c.refused || String(c.payload.chat_id) !== '1') continue
    if (SENDS.includes(c.method) && c.message_id === message) markup = markupOf(c)
    if (EDITS.includes(c.method) && c.payload.message_id === message) markup = markupOf(c)
  }
  return markup
}
let seq = 0
function press(message: number, label: string, markup: any) {
  const data = markup.inline_keyboard.flat().find((b: any) => b.text === label).callback_data
  const id = `cb${++seq}`
  return { id, update: { callback_query: { id, chat_instance: 'c', data, from: OWNER, message: { message_id: message, date: now(), chat: DM, reply_markup: markup } } } }
}
const answerOf = (dir: string, id: string) => calls(dir).find(c => c.method === 'answerCallbackQuery' && c.payload.callback_query_id === id)
const pressed = (srv: Server) => srv.inbound().filter(n => n.meta.button !== undefined).map(n => n.meta.button)
const dm = (update_id: number, from: { id: number }, words: string, extra: object = {}) =>
  ({ update_id, message: { message_id: 500 + update_id, date: now(), from, chat: { id: from.id, type: 'private' }, text: words, ...extra } })

describe.skipIf(process.platform !== 'linux')('what a refused or unanswered send tells Claude', () => {
  test.each([
    ['a 429', { error: { error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } },
      'reply failed: not sent; Telegram asks to wait 7 s (Telegram answered 429: Too Many Requests: retry after 7)'],
    ['another 4xx', { error: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } },
      'reply failed: not sent (Telegram answered 403: Forbidden: bot was blocked by the user)'],
    ['a refused connection', { network: 'ECONNREFUSED' },
      'reply failed: not sent (ECONNREFUSED: Unable to connect. Is the computer able to access the url?)'],
  ])('%s on a send says not sent', async (_name, rule, expected) => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendMessage', ...rule }] })
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'hello' }))).toBe(expected)
    await srv.close()
  }, 15000)

  test.each([
    ['a text', 'sendMessage', {}, { text: 'hello', format: 'text' }, `${STALLED} ${ANSWERED_504}`],
    ['a rich text', 'sendRichMessage', { TELEGRAM_RICH_MESSAGES: 'true' }, { text: '**hello**' }, `${STALLED} ${ANSWERED_504}`],
    ['a file after its text', 'sendDocument', {}, { text: 'the notes', files: ['notes.txt'] },
      `part 2 of 2: ${STALLED} ${ANSWERED_504}; sent so far: 1 message(s) (ids: 100); never tried: none`],
    ['a photo', 'sendPhoto', {}, { text: 'the chart', files: ['chart.png'] },
      `part 2 of 2: ${STALLED} ${ANSWERED_504}; sent so far: 1 message(s) (ids: 100); never tried: none`],
    ['an animation', 'sendAnimation', {}, { text: 'the demo', files: ['demo.gif'] },
      `part 2 of 2: ${STALLED} ${ANSWERED_504}; sent so far: 1 message(s) (ids: 100); never tried: none`],
  ])('%s whose send Telegram answers with a 5xx says delivery unknown, and nothing is sent again', async (_name, method, env, args, expected) => {
    const dir = state()
    mkdirSync(join(dir, 'inbox'))
    for (const f of ['notes.txt', 'chart.png', 'demo.gif']) writeFileSync(join(dir, 'inbox', f), f)
    const srv = await server(dir, { env, rules: [{ method, error: GATEWAY }] })
    const files = (args as { files?: string[] }).files?.map(f => join(dir, 'inbox', f))
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', ...args, ...(files ? { files } : {}) })))).toBe(expected)
    await wait(1000)
    expect(sends(dir).filter(c => c.method === method)).toHaveLength(1)
    // The rich part is not sent plain instead.
    expect(sends(dir).map(c => c.method)).toEqual(files ? ['sendMessage', method] : [method])
    await srv.close()
  }, 15000)

  test.each([
    ['the album', 'sendMediaGroup', (ids: number[]) => `part 1 of 3 (an album of 2 documents): ${UNKNOWN} ${ANSWERED_504}; sent so far: none; never tried: parts 2 to 3`],
    ['a text piece after the album', 'sendMessage', (ids: number[]) => `part 2 of 3: ${UNKNOWN} ${ANSWERED_504}; sent so far: 2 message(s) (ids: ${ids.join(', ')}); never tried: part 3`],
  ])('to a bot, %s answered with a 5xx says delivery unknown, and nothing is sent again', async (_name, method, expected) => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1', String(PEER.id)] })
    mkdirSync(join(dir, 'inbox'))
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, 'inbox', f), f)
    const srv = await server(dir, {
      argv: ['claude', '-p', 'hello'],
      env: { TELEGRAM_TEST_USERS: JSON.stringify({ [PEER.id]: PEER }), TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 100 }) },
      rules: [{ method, error: GATEWAY }],
    })
    const r = await tool(srv, 'reply', { chat_id: String(PEER.id), text: 'x'.repeat(5000), files: [join(dir, 'inbox', 'a.txt'), join(dir, 'inbox', 'b.txt')] })
    const album = calls(dir).find(c => c.method === 'sendMediaGroup' && !c.refused) as (Call & { message_ids?: number[] }) | undefined
    expect(ok(r)).toBe(expected(album?.message_ids ?? []))
    await wait(1000)
    expect(sends(dir).filter(c => c.method === method)).toHaveLength(1)
    await srv.close()
  }, 15000)

  test('a send whose connection drops before Telegram answers says delivery unknown', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendMessage', drop: true }] })
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', text: 'hello' })))).toBe(`${STALLED} (fetch failed: the connection was reset)`)
    expect(sends(dir)).toHaveLength(1)
    await srv.close()
  }, 15000)

  test('a reply of several parts names the parts sent with their ids, the part whose outcome is unknown and the parts never tried, and drops buttons that part did not carry', async () => {
    const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'], textChunkLimit: 3 })
    const srv = await server(dir, { rules: [{ method: 'sendMessage', has: 'bbb', error: GATEWAY }] })
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', text: 'aaabbbccc', buttons: [['Yes']] })))).toBe(
      `part 2 of 3: ${STALLED} ${ANSWERED_504}; sent so far: 1 message(s) (ids: 100); never tried: part 3`)
    await wait(1000)
    expect(sends(dir).map(c => c.payload.text)).toEqual(['aaa', 'bbb'])
    expect(record(dir).entries).toEqual([])
    await srv.close()
  }, 15000)

  test('when the part whose outcome is unknown carries the buttons, they are kept, the result says so, and a press on that message once it lands counts', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendMessage', markup: true, times: 1, error: GATEWAY, lands: true }] })
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] })))).toBe(
      `${STALLED} ${ANSWERED_504}; its buttons are kept, so a press on them counts if it arrives`)
    const landed = sends(dir)[0]!
    expect(landed.message_id).toBe(100)
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', rows: [['Yes', 'No']] })])
    expect(record(dir).entries[0].message).toBeUndefined()
    const p = press(100, 'Yes', markupOf(landed))
    deliver(dir, [p.update])
    await until(() => pressed(srv).length === 1)
    await wait(500)
    expect(pressed(srv)).toEqual(['Yes'])
    expect(answerOf(dir, p.id)?.payload.text).toBeUndefined()
    await srv.close()
  }, 15000)
})

describe.skipIf(process.platform !== 'linux')('each file goes by its kind: a photo, an animation or a document', () => {
  const NO_ANIMATIONS = 'Bad Request: not enough rights to send animations to the chat'
  const NO_PHOTOS = 'Bad Request: not enough rights to send photos to the chat'
  const NO_DOCUMENTS = 'Bad Request: not enough rights to send documents to the chat'
  const refuse = (method: string, description: string, code = 400) => ({ method, error: { error_code: code, description } })
  const inbox = (dir: string) => {
    mkdirSync(join(dir, 'inbox'), { recursive: true })
    for (const f of ['demo.gif', 'chart.png', 'notes.txt']) writeFileSync(join(dir, 'inbox', f), f)
    return (f: string) => join(dir, 'inbox', f)
  }
  const threadOf = (c: Call) => typeof c.payload.reply_parameters === 'string' ? JSON.parse(c.payload.reply_parameters) : c.payload.reply_parameters
  const fileOf = (c: Call) => c.payload.photo ?? c.payload.animation ?? c.payload.document

  test('a .gif goes as an animation with the reply target, between a text, a photo and a document, and the buttons ride the last file', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir)
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'the files', reply_to: '9', files: [file('demo.gif'), file('chart.png'), file('notes.txt')], buttons: [['Yes', 'No']] }))
    expect(answer).toBe('sent 4 parts (ids: 100, 101, 102, 103); buttons on message 103; what each holds: 100 text, 101 file, 102 file, 103 file')
    const sent = sends(dir)
    expect(sent.map(c => [c.method, fileOf(c), threadOf(c)])).toEqual([
      ['sendMessage', undefined, { message_id: 9 }],
      ['sendAnimation', 'file:demo.gif', { message_id: 9 }],
      ['sendPhoto', 'file:chart.png', { message_id: 9 }],
      ['sendDocument', 'file:notes.txt', { message_id: 9 }],
    ])
    expect(sent.slice(0, 3).map(c => c.payload.reply_markup)).toEqual([undefined, undefined, undefined])
    expect(markupOf(sent[3]!).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
    expect(calls(dir).filter(c => c.method === 'sendPhoto' && c.payload.photo === 'file:demo.gif')).toEqual([])
    await srv.close()
  }, 15000)

  test('with the .gif last, the buttons ride the animation, the answer names its message, and the record keeps it as theirs', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir)
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', files: [file('chart.png'), file('demo.gif')], buttons: [['Yes', 'No']] }))
    expect(answer).toBe('sent 3 parts (ids: 100, 101, 102); buttons on message 102; what each holds: 100 text, 101 file, 102 file')
    const animation = sends(dir).at(-1)!
    expect([animation.method, animation.message_id]).toEqual(['sendAnimation', 102])
    expect(markupOf(animation).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', message: 102, rows: [['Yes', 'No']] })])
    await srv.close()
  }, 15000)

  test('a .gif Telegram refuses as an animation with a 400 goes once more as a photo, with the reply target and the buttons, and the answer names it with the refusal', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir, { rules: [refuse('sendAnimation', NO_ANIMATIONS)] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', reply_to: '9', files: [file('demo.gif')], buttons: [['Yes', 'No']] }))
    expect(answer).toBe(`sent 2 parts (ids: 100, 101); buttons on message 101; what each holds: 100 text, 101 file; went in another form: 101 demo.gif as a photo (as an animation, Telegram answered 400: ${NO_ANIMATIONS})`)
    const sent = sends(dir)
    expect(sent.map(c => [c.method, fileOf(c), threadOf(c), c.refused])).toEqual([
      ['sendMessage', undefined, { message_id: 9 }, undefined],
      ['sendAnimation', 'file:demo.gif', { message_id: 9 }, NO_ANIMATIONS],
      ['sendPhoto', 'file:demo.gif', { message_id: 9 }, undefined],
    ])
    expect(markupOf(sent[1]!).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
    expect(markupOf(sent[2]!)).toEqual(markupOf(sent[1]!))
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', message: 101, rows: [['Yes', 'No']] })])
    await srv.close()
  }, 15000)

  test('a .gif Telegram refuses as an animation and then as a photo goes once more as a document, its content type detection off, with the reply target and the buttons, and the answer names both refusals in order', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir, { rules: [refuse('sendAnimation', NO_ANIMATIONS), refuse('sendPhoto', NO_PHOTOS)] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', reply_to: '9', files: [file('demo.gif')], buttons: [['Yes', 'No']] }))
    expect(answer).toBe(`sent 2 parts (ids: 100, 101); buttons on message 101; what each holds: 100 text, 101 file; went in another form: 101 demo.gif as a document (as an animation, Telegram answered 400: ${NO_ANIMATIONS}; as a photo, Telegram answered 400: ${NO_PHOTOS})`)
    const sent = sends(dir)
    expect(sent.map(c => [c.method, fileOf(c), threadOf(c), c.refused, c.payload.disable_content_type_detection])).toEqual([
      ['sendMessage', undefined, { message_id: 9 }, undefined, undefined],
      ['sendAnimation', 'file:demo.gif', { message_id: 9 }, NO_ANIMATIONS, undefined],
      ['sendPhoto', 'file:demo.gif', { message_id: 9 }, NO_PHOTOS, undefined],
      ['sendDocument', 'file:demo.gif', { message_id: 9 }, undefined, 'true'],
    ])
    expect(markupOf(sent[3]!).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', message: 101, rows: [['Yes', 'No']] })])
    await srv.close()
  }, 15000)

  test('a .gif Telegram refuses as an animation, as a photo and as a document stops the reply at its part, naming the three refusals in order, and drops the buttons', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir, { rules: [refuse('sendAnimation', NO_ANIMATIONS), refuse('sendPhoto', NO_PHOTOS), refuse('sendDocument', NO_DOCUMENTS)] })
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', files: [file('demo.gif')], buttons: [['Yes', 'No']] }))).toBe(
      `reply failed: part 2 of 2: not sent (as an animation, Telegram answered 400: ${NO_ANIMATIONS}; as a photo, Telegram answered 400: ${NO_PHOTOS}; as a document, Telegram answered 400: ${NO_DOCUMENTS}); sent so far: 1 message(s) (ids: 100); never tried: none`)
    expect(sends(dir).map(c => [c.method, fileOf(c), !!c.refused])).toEqual([
      ['sendMessage', undefined, false], ['sendAnimation', 'file:demo.gif', true], ['sendPhoto', 'file:demo.gif', true], ['sendDocument', 'file:demo.gif', true],
    ])
    expect(record(dir).entries).toEqual([])
    await srv.close()
  }, 15000)

  test('a .gif over the size Telegram takes as a photo, refused as an animation, goes once more as a document, its content type detection off, with no photo', async () => {
    const dir = state()
    const file = inbox(dir)
    truncateSync(file('demo.gif'), PHOTO_MAX_BYTES + 1)
    const srv = await server(dir, { rules: [refuse('sendAnimation', NO_ANIMATIONS)] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', files: [file('demo.gif')] }, 30_000))
    expect(sends(dir).map(c => [c.method, fileOf(c), c.payload.disable_content_type_detection])).toEqual([
      ['sendMessage', undefined, undefined], ['sendAnimation', 'file:demo.gif', undefined], ['sendDocument', 'file:demo.gif', 'true'],
    ])
    expect(calls(dir).filter(c => c.method === 'sendPhoto')).toEqual([])
    expect(answer).toBe(`sent 2 parts (ids: 100, 101); what each holds: 100 text, 101 file; went in another form: 101 demo.gif as a document (as an animation, Telegram answered 400: ${NO_ANIMATIONS})`)
    await srv.close()
  }, 40000)

  test('a reply that stops on a later file names the .gif that went as a photo before it, at the end of its stop text', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir, { rules: [refuse('sendAnimation', NO_ANIMATIONS), { method: 'sendDocument', error: GATEWAY }] })
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', text: 'the files', files: [file('demo.gif'), file('notes.txt')] })))).toBe(
      `part 3 of 3: ${STALLED} ${ANSWERED_504}; sent so far: 2 message(s) (ids: 100, 101); never tried: none; went in another form: 101 demo.gif as a photo (as an animation, Telegram answered 400: ${NO_ANIMATIONS})`)
    expect(sends(dir).map(c => [c.method, fileOf(c), !!c.refused])).toEqual([
      ['sendMessage', undefined, false], ['sendAnimation', 'file:demo.gif', true], ['sendPhoto', 'file:demo.gif', false], ['sendDocument', 'file:notes.txt', true],
    ])
    await srv.close()
  }, 15000)

  test('a .gif whose animation Telegram refuses with a 403 makes one call and says not sent', async () => {
    const dir = state()
    const file = inbox(dir)
    const srv = await server(dir, { rules: [refuse('sendAnimation', 'Forbidden: bot was blocked by the user', 403)] })
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'the demo', files: [file('demo.gif')] }))).toBe(
      'reply failed: part 2 of 2: not sent (Telegram answered 403: Forbidden: bot was blocked by the user); sent so far: 1 message(s) (ids: 100); never tried: none')
    expect(sends(dir).map(c => c.method)).toEqual(['sendMessage', 'sendAnimation'])
    await srv.close()
  }, 15000)
})

describe.skipIf(process.platform !== 'linux')('what a refused or unanswered edit tells Claude', () => {
  test('a text edit whose outcome is unknown says so and that repeating it is safe, the repeat goes through, and one Telegram refuses says not edited', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [
      { method: 'editMessageText', has: 'done', times: 1, error: GATEWAY },
      { method: 'editMessageText', has: 'later', error: { error_code: 429, description: 'Too Many Requests: retry after 5', parameters: { retry_after: 5 } } },
    ] })
    const m = Number(/^sent \(id: (\d+)\)$/.exec(ok(await tool(srv, 'reply', { chat_id: '1', text: 'working' })))![1])
    expect(sinceless(ok(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), text: 'done' })))).toBe(`${STALLED_EDIT} ${ANSWERED_504}`)
    expect(ok(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), text: 'done' }))).toBe(`edited (id: ${m})`)
    expect(failed(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), text: 'later' }))).toBe(
      'edit_message failed: not edited; Telegram asks to wait 5 s (Telegram answered 429: Too Many Requests: retry after 5)')
    await srv.close()
  }, 15000)

  test('a buttons edit Telegram took but answered with a 5xx keeps its new keyboard current, so a press on it counts', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'editMessageReplyMarkup', has: 'Ship', times: 1, error: GATEWAY, lands: true }] })
    const m = Number(/; buttons on message (\d+)$/.exec(ok(await tool(srv, 'reply', { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] })))![1])
    expect(sinceless(ok(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), buttons: [['Ship', 'Hold']] })))).toBe(`${STALLED_EDIT} ${ANSWERED_504}`)
    expect(shown(dir, m).inline_keyboard[0].map((b: any) => b.text)).toEqual(['Ship', 'Hold'])
    const p = press(m, 'Ship', shown(dir, m))
    deliver(dir, [p.update])
    await until(() => pressed(srv).length === 1)
    expect(pressed(srv)).toEqual(['Ship'])
    await srv.close()
  }, 15000)

  // The first copy of a buttons edit reaches Telegram 12 s late, after the
  // 10-second limit gave up on it and after the repeat.
  const LATE = { method: 'editMessageReplyMarkup', has: 'Hold', times: 1, preMs: 12_000 }
  async function lateFirstCopy(repeat: string[][]) {
    const dir = state()
    const srv = await server(dir, { rules: [LATE] })
    const m = Number(/; buttons on message (\d+)$/.exec(ok(await tool(srv, 'reply', { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] })))![1])
    expect(sinceless(ok(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), buttons: [['Ship', 'Hold']] }, 15_000)))).toBe(
      `${STALLED_EDIT} (Telegram did not answer within 10 s)`)
    expect(ok(await tool(srv, 'edit_message', { chat_id: '1', message_id: String(m), buttons: repeat }))).toBe(`edited (id: ${m})`)
    const edits = () => calls(dir).filter(c => c.method === 'editMessageReplyMarkup' && c.payload.message_id === m)
    await until(() => edits().length === 2, 6000)
    // The late first copy landed last, so the message shows it.
    const [repeated, first] = edits() as [Call, Call]
    expect(markupOf(first).inline_keyboard[0].map((b: any) => b.text)).toEqual(['Ship', 'Hold'])
    expect(shown(dir, m)).toEqual(markupOf(first))
    const p = press(m, 'Ship', markupOf(first))
    deliver(dir, [p.update])
    await until(() => answerOf(dir, p.id) !== undefined)
    await wait(500)
    return { srv, dir, first, repeated, p, pressed: pressed(srv) }
  }

  test('a repeated buttons edit with the same buttons, whose first copy lands late, carries the same keyboard, so a press on the late copy counts', async () => {
    const t = await lateFirstCopy([['Ship', 'Hold']])
    expect(markupOf(t.repeated)).toEqual(markupOf(t.first))
    expect(t.pressed).toEqual(['Ship'])
    expect(answerOf(t.dir, t.p.id)?.payload.text).toBeUndefined()
    await t.srv.close()
  }, 40000)

  test('a repeat with other buttons takes a new keyboard, so a press on the late first copy is refused as closed', async () => {
    const t = await lateFirstCopy([['Ship', 'Wait']])
    expect(markupOf(t.repeated)).not.toEqual(markupOf(t.first))
    expect(t.pressed).toEqual([])
    expect(answerOf(t.dir, t.p.id)?.payload.text).toBe(CLOSED)
    await t.srv.close()
  }, 40000)
})

describe.skipIf(process.platform !== 'linux')('calls after an update run beside polling', () => {
  const LONG_POLL = { TELEGRAM_TEST_LONG_POLL: '1' }
  const polls = (dir: string) => calls(dir).filter(c => c.method === 'getUpdates' && c.payload.timeout !== undefined)
  // The poll that asks past update id, which confirms it to Telegram.
  const confirming = (dir: string, id: number) => polls(dir).find(c => (c.payload.offset ?? 0) > id)

  // After a round whose Telegram call never gets an answer, the next poll
  // comes at once, and a text in the round after it reaches Claude.
  async function stillPolling(srv: Server, dir: string, round: object[], id: number) {
    const at = Date.now()
    if (round.length) deliver(dir, round)
    await until(() => confirming(dir, id) !== undefined, 1000)
    expect(confirming(dir, id)!.at - at).toBeLessThan(1000)
    deliver(dir, [dm(id + 1, OWNER, 'still heard')])
    await until(() => srv.inbound().some(n => n.content === 'still heard'), 2000)
  }

  test('a press whose answer and swap Telegram never answers leaves polling running, recorded before the next poll confirms it', async () => {
    const dir = state()
    const srv = await server(dir, { env: LONG_POLL, rules: [
      { method: 'answerCallbackQuery', hang: true },
      { method: 'editMessageReplyMarkup', has: 'disabled', hang: true },
    ] })
    const m = Number(/; buttons on message (\d+)$/.exec(ok(await tool(srv, 'reply', { chat_id: '1', text: 'Merge now?', buttons: [['Yes', 'No']] })))![1])
    const p = press(m, 'Yes', shown(dir, m))
    // While the test holds the button lock, the press cannot be recorded, so
    // no poll confirms it.
    const release = await lock(join(dir, 'buttons.lock'))
    deliver(dir, [{ update_id: 1, ...p.update }])
    await until(() => !existsSync(join(dir, 'inbound.json')), 1000)
    await wait(500)
    expect(confirming(dir, 1)).toBeUndefined()
    release()
    await stillPolling(srv, dir, [], 1)
    expect(confirming(dir, 1)!.taken).toEqual([`${m}:Yes`])
    expect(pressed(srv)).toEqual(['Yes'])
    expect(answerOf(dir, p.id)).toBeDefined()
    await srv.close()
  }, 20000)

  test('a command reply Telegram never answers leaves polling running', async () => {
    const dir = state()
    const srv = await server(dir, { env: LONG_POLL, rules: [{ method: 'sendMessage', has: 'bridges Telegram', hang: true }] })
    await stillPolling(srv, dir, [dm(1, OWNER, '/start', { entities: [{ type: 'bot_command', offset: 0, length: 6 }] })], 1)
    expect(sends(dir).some(c => String(c.payload.text).includes('bridges Telegram'))).toBe(true)
    await srv.close()
  }, 20000)

  test('a pairing reply Telegram never answers leaves polling running', async () => {
    const dir = state({ dmPolicy: 'pairing', allowFrom: ['1'], groups: {}, pending: {} })
    const srv = await server(dir, { env: { ...LONG_POLL, TELEGRAM_ACCESS_MODE: '' }, rules: [{ method: 'sendMessage', has: 'Pairing required', hang: true }] })
    await stillPolling(srv, dir, [dm(1, STRANGER, 'let me in')], 1)
    expect(sends(dir).some(c => String(c.payload.text).startsWith('Pairing required'))).toBe(true)
    await srv.close()
  }, 20000)

  test('See more then Allow: the two edits of one permission message reach Telegram in the order of their presses, while the answers and the decision wait for neither', async () => {
    const dir = state()
    const srv = await server(dir, { env: { ...LONG_POLL, TELEGRAM_ALERT_CHAT: '1' }, rules: [{ method: 'editMessageText', has: 'input_preview', holdMs: 3000 }] })
    srv.notify('notifications/claude/channel/permission_request', { request_id: 'abcde', tool_name: 'Write', description: 'Write a file', input_preview: '{"file_path":"/w/a.txt"}' })
    await until(() => sends(dir).some(c => c.payload.text === '🔐 Permission: Write'))
    const prompt = sends(dir).find(c => c.payload.text === '🔐 Permission: Write')!
    const tap = (id: string, data: string, keyboard: any) => ({ callback_query: { id, chat_instance: 'c', data, from: OWNER,
      message: { message_id: prompt.message_id, date: now(), chat: DM, text: '🔐 Permission: Write', reply_markup: keyboard } } })
    deliver(dir, [{ update_id: 1, ...tap('more', 'perm:more:abcde', markupOf(prompt)) }])
    const edits = () => calls(dir).filter(c => c.method === 'editMessageText' && c.payload.message_id === prompt.message_id)
    await until(() => edits().length === 1)
    const expanded = edits()[0]!
    const allow = { inline_keyboard: [[{ text: '✅ Allow', callback_data: 'perm:allow:abcde' }, { text: '❌ Deny', callback_data: 'perm:deny:abcde' }]] }
    const sent = Date.now()
    deliver(dir, [{ update_id: 2, ...tap('allow', 'perm:allow:abcde', allow) }])
    const decided = () => srv.notifications.some(n => n.method === 'notifications/claude/channel/permission' && n.params.behavior === 'allow')
    await until(() => decided() && answerOf(dir, 'allow') !== undefined, 1000)
    expect(answerOf(dir, 'allow')!.payload.text).toBe('✅ Allowed')
    expect(answerOf(dir, 'allow')!.at - sent).toBeLessThan(1000)
    await until(() => edits().length === 2, 6000)
    // Allow's edit goes once See more's edit has its answer, 3 s after it came.
    expect(edits()[1]!.payload.text).toBe('🔐 Permission: Write\n\n✅ Allowed')
    expect(edits()[1]!.at - expanded.at).toBeGreaterThanOrEqual(3000)
    await srv.close()
  }, 20000)
})

describe.skipIf(process.platform !== 'linux')('a long or blank reply to a person', () => {
  const BLANKS = ['', ' \n ']
  const NBSP_GAP = `a\n\n${'\u00a0'.repeat(15_001)}\n\nb`
  // The words a send carries: a rich message's Markdown or a plain text.
  const words = (c: Call) => (c.payload.rich_message as { markdown?: string } | undefined)?.markdown ?? c.payload.text
  // Whether Telegram would find a text blank: nothing but the characters its
  // rule drops, turns into spaces, trims or holds blank (see telegramTrim).
  const blank = (s: unknown) => typeof s === 'string' && /^[\s\u00a0\u200b-\u200f\u2028-\u202f\ufeff]*$/u.test(s)
  const withFile = (dir: string) => {
    mkdirSync(join(dir, 'inbox'), { recursive: true })
    writeFileSync(join(dir, 'inbox', 'notes.txt'), 'notes')
    return [join(dir, 'inbox', 'notes.txt')]
  }

  test('cuts between whole characters: 4,095 x, U+1F600 and 10 y go as 4,095 x and then the emoji with the y, in text and in markdownv2, and 4,096 x then CRLF with a file sends the text and the file', async () => {
    const dir = state()
    const srv = await server(dir)
    for (const format of ['text', 'markdownv2']) {
      const from = sends(dir).length
      ok(await tool(srv, 'reply', { chat_id: '1', text: 'x'.repeat(4095) + '\u{1F600}' + 'y'.repeat(10), format }))
      expect(sends(dir).slice(from).map(c => c.payload.text)).toEqual(['x'.repeat(4095), '\u{1F600}' + 'y'.repeat(10)])
    }
    const from = sends(dir).length
    ok(await tool(srv, 'reply', { chat_id: '1', text: 'x'.repeat(4096) + '\r\n', files: withFile(dir) }))
    expect(sends(dir).slice(from).map(c => [c.method, c.payload.text, c.refused])).toEqual([['sendMessage', 'x'.repeat(4096), undefined], ['sendDocument', undefined, undefined]])
    await srv.close()
  }, 20000)

  test('an empty or blank text with one file and buttons sends the file alone with the buttons on it, in text and in markdownv2, and in rich with rich messages on no rich or text message goes', async () => {
    const dir = state()
    const srv = await server(dir, { env: { TELEGRAM_RICH_MESSAGES: 'true' } })
    const files = withFile(dir)
    for (const format of ['text', 'markdownv2', 'rich']) {
      for (const text of BLANKS) {
        const from = sends(dir).length
        const buttons = format === 'rich' ? undefined : [['Yes', 'No']]
        const answer = ok(await tool(srv, 'reply', { chat_id: '1', text, files, format, ...(buttons ? { buttons } : {}) }))
        const sent = sends(dir).slice(from)
        expect({ format, text, methods: sent.map(c => c.method) }).toEqual({ format, text, methods: ['sendDocument'] })
        if (buttons) {
          expect(markupOf(sent[0]!).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
          expect(answer).toStartWith(`sent (id: ${sent[0]!.message_id}); buttons on message ${sent[0]!.message_id}`)
        } else expect(answer).toStartWith(`sent (id: ${sent[0]!.message_id})`)
      }
    }
    await srv.close()
  }, 20000)

  test('a reply with a document, a photo and buttons and neither text nor text_files sends the two files alone, the buttons on the photo, with no format and in text, markdownv2 and rich with rich messages on', async () => {
    const dir = state()
    const srv = await server(dir, { env: { TELEGRAM_RICH_MESSAGES: 'true' } })
    mkdirSync(join(dir, 'inbox'), { recursive: true })
    const files = ['report.pdf', 'chart.png'].map(f => { writeFileSync(join(dir, 'inbox', f), f); return join(dir, 'inbox', f) })
    for (const format of [undefined, 'text', 'markdownv2', 'rich']) {
      const from = sends(dir).length
      const answer = ok(await tool(srv, 'reply', { chat_id: '1', files, buttons: [['Yes', 'No']], ...(format ? { format } : {}) }))
      const sent = sends(dir).slice(from)
      expect({ format, sent: sent.map(c => [c.method, c.payload.caption]) }).toEqual({ format, sent: [['sendDocument', undefined], ['sendPhoto', undefined]] })
      expect(sent.map(c => markupOf(c)?.inline_keyboard.flat().map((b: any) => b.text))).toEqual([undefined, ['Yes', 'No']])
      const [a, b] = sent.map(c => c.message_id)
      expect(answer).toBe(`sent 2 parts (ids: ${a}, ${b}); buttons on message ${b}; what each holds: ${a} file, ${b} file`)
    }
    await srv.close()
  }, 20000)

  test('a reply with none of text, text_files and files, an empty files list or an empty string, or files as one path, is refused with no call and no reservation, while an empty string beside a text sends the text', async () => {
    const dir = state()
    const srv = await server(dir)
    const [file] = withFile(dir)
    const buttons = [['Yes', 'No']]
    const nothing = 'reply failed: pass text, text_files or files, so nothing was sent'
    const cases: [object, string][] = [
      [{ chat_id: '1', buttons }, nothing],
      [{ chat_id: '1', files: [], buttons }, nothing],
      [{ chat_id: '1', files: '', buttons }, nothing],
      [{ chat_id: '1', files: file, buttons }, 'reply failed: files must be a list of absolute paths, such as ["/tmp/chart.png"], so nothing was sent'],
    ]
    for (const [args, says] of cases) expect(failed(await tool(srv, 'reply', args))).toBe(says)
    expect(sends(dir)).toEqual([])
    expect(existsSync(join(dir, 'buttons.json')) ? record(dir).entries : []).toEqual([])
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'hello', files: '' }))
    const sent = sends(dir)
    expect(sent.map(c => [c.method, c.payload.text])).toEqual([['sendMessage', 'hello']])
    expect(answer).toBe(`sent (id: ${sent[0]!.message_id})`)
    await srv.close()
  }, 20000)

  test('an empty or blank text with no files goes as one plain message Telegram refuses in its own words, in text, markdownv2 and rich, and with buttons leaves no reservation', async () => {
    const dir = state()
    const srv = await server(dir, { env: { TELEGRAM_RICH_MESSAGES: 'true' } })
    for (const format of ['text', 'markdownv2', 'rich']) {
      for (const [text, says] of [['', 'message text is empty'], [' \n ', 'text must be non-empty']]) {
        const from = sends(dir).length
        expect(failed(await tool(srv, 'reply', { chat_id: '1', text, format, buttons: [['Yes']] }))).toContain(says)
        const sent = sends(dir).slice(from)
        expect({ format, text, sent: sent.map(c => [c.method, c.payload.text]) }).toEqual({ format, text, sent: [['sendMessage', text]] })
        expect(record(dir).entries).toEqual([])
      }
    }
    await srv.close()
  }, 20000)

  test('with rich messages on, a rich reply with a paragraph of 15,001 no-break spaces between two words, a file and buttons sends the two words and the file, the buttons on the file, and no blank text', async () => {
    const dir = state()
    const srv = await server(dir, { env: { TELEGRAM_RICH_MESSAGES: 'true' } })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: NBSP_GAP, files: withFile(dir), buttons: [['Yes', 'No']] }))
    const sent = sends(dir)
    expect(sent.map(c => [c.method, words(c)])).toEqual([['sendRichMessage', 'a'], ['sendRichMessage', 'b'], ['sendDocument', undefined]])
    expect(sent.filter(c => blank(words(c)))).toEqual([])
    expect(markupOf(sent[2]!).inline_keyboard.flat().map((b: any) => b.text)).toEqual(['Yes', 'No'])
    expect(sent.slice(0, 2).map(c => c.payload.reply_markup)).toEqual([undefined, undefined])
    expect(answer).toStartWith(`sent 3 parts (ids: ${sent.map(c => c.message_id).join(', ')}); buttons on message ${sent[2]!.message_id}`)
    await srv.close()
  }, 20000)
})

// An image goes as a photo unless it is over PHOTO_MAX_BYTES, or Telegram
// refuses it as a photo with a 400, in either case as a document in its place,
// its content type detection off (photo.ts, photoRefused in outcome.ts).
describe.skipIf(process.platform !== 'linux')('an image Telegram will not take as a photo goes as a document', () => {
  const DIMENSIONS = { error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }
  const AS_PHOTO = '(as a photo, Telegram answered 400: Bad Request: PHOTO_INVALID_DIMENSIONS)'
  const BLOCKED = { error_code: 403, description: 'Forbidden: bot was blocked by the user' }
  const REFUSE_THIN = { method: 'sendPhoto', has: 'thin.png', error: DIMENSIONS }
  // Each file in the state folder's inbox, its name as its bytes.
  const inbox = (dir: string, ...names: string[]) => {
    mkdirSync(join(dir, 'inbox'), { recursive: true })
    return names.map(name => { const path = join(dir, 'inbox', name); writeFileSync(path, name); return path })
  }
  // Each send as its method, its file and Telegram's refusal.
  const shape = (c: Call) => [c.method, c.payload.photo ?? c.payload.document ?? null, c.refused ?? null]
  const labels = (c: Call) => markupOf(c).inline_keyboard.flat().map((b: any) => b.text)
  const SAVED = /^; the words sent are saved in \/\S+\.jsonl$/

  test('the files description names the photo extensions and Telegram\'s limits, between its sentence on when files go and the state folder\'s rule', async () => {
    const dir = state()
    const srv = await server(dir)
    const { tools } = (await srv.request('tools/list', {})).result
    const files = tools.find((t: any) => t.name === 'reply').inputSchema.properties.files.description
    expect(files).toBe(
      'Absolute file paths to attach, after the text, or alone when the reply leaves out both text and text_files, the buttons then on the last file. ' +
      'Images (.jpg, .jpeg, .png, .webp) send as photos (inline preview); one over 10 MB, or one Telegram refuses as a photo, such as one whose width and height pass 10000 in total or whose width and height ratio passes 20, goes as a document in its place, and the answer names it. ' +
      'A .gif sends as an animation, which plays in the chat; one Telegram does not take as moving, such as a GIF of one picture, arrives as a GIF file instead, and one Telegram refuses as an animation, such as in a group that keeps out GIFs, goes once more as the images above do, and the answer names it. ' +
      'Other types go as documents. To a bot, every file goes as a document, before the text. Max 50MB each. ' +
      `A file in the channel's state directory, ${dir}, outside its inbox is refused, a link into it included.`,
    )
    await srv.close()
  }, 15000)

  test('a photo Telegram refuses with a 400 goes once as a document, its content type detection off, the reply goes on, and its answer names it', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'two screenshots', files: inbox(dir, 'thin.png', 'square.png'), buttons: [['Yes', 'No']] }))
    const sent = sends(dir)
    expect(sent.map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendPhoto', 'file:thin.png', 'Bad Request: PHOTO_INVALID_DIMENSIONS'],
      ['sendDocument', 'file:thin.png', null],
      ['sendPhoto', 'file:square.png', null],
    ])
    expect(sent[2]!.payload.disable_content_type_detection).toBe('true')
    expect(sent[2]!.payload.reply_markup).toBeUndefined()
    expect(labels(sent[3]!)).toEqual(['Yes', 'No'])
    expect(answer).toBe(`sent 3 parts (ids: 100, 101, 102); buttons on message 102; what each holds: 100 text, 101 file, 102 file; went in another form: 101 thin.png as a document ${AS_PHOTO}`)
    await srv.close()
  }, 15000)

  test('with the refused photo last, its document carries the photo call\'s options, the buttons and the reply target, and the button record holds it', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'two screenshots', reply_to: '77', files: inbox(dir, 'square.png', 'thin.png'), buttons: [['Yes', 'No']] }))
    const sent = sends(dir)
    expect(sent.map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendPhoto', 'file:square.png', null],
      ['sendPhoto', 'file:thin.png', 'Bad Request: PHOTO_INVALID_DIMENSIONS'],
      ['sendDocument', 'file:thin.png', null],
    ])
    const [refused, doc] = [sent[2]!, sent[3]!]
    expect(labels(doc)).toEqual(['Yes', 'No'])
    expect(JSON.parse(doc.payload.reply_parameters)).toEqual({ message_id: 77 })
    expect([doc.payload.reply_parameters, doc.payload.reply_markup]).toEqual([refused.payload.reply_parameters, refused.payload.reply_markup])
    expect(doc.payload.disable_content_type_detection).toBe('true')
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', message: 102, rows: [['Yes', 'No']] })])
    expect(answer).toBe(`sent 3 parts (ids: 100, 101, 102); buttons on message 102; what each holds: 100 text, 101 file, 102 file; went in another form: 102 thin.png as a document ${AS_PHOTO}`)
    await srv.close()
  }, 15000)

  test('through text_files, the answer names what each holds, then each image that went as a document, then the saved copy of the words', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN] })
    const [words, ...files] = inbox(dir, 'words.md', 'thin.png', 'square.png')
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text_files: [words], files }))
    const head = `sent 3 parts (ids: 100, 101, 102); what each holds: 100 text, 101 file, 102 file; went in another form: 101 thin.png as a document ${AS_PHOTO}`
    expect(answer.slice(0, head.length)).toBe(head)
    expect(answer.slice(head.length)).toMatch(SAVED)
    await srv.close()
  }, 15000)

  test('a photo a group\'s settings bar goes as a document, which the answer names; with documents barred too, the reply stops at that part naming both refusals', async () => {
    const PHOTOS = { error_code: 400, description: 'Bad Request: not enough rights to send photos to the chat' }
    const DOCUMENTS = { error_code: 400, description: 'Bad Request: not enough rights to send documents to the chat' }
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendPhoto', error: PHOTOS }, { method: 'sendDocument', has: 'second.png', error: DOCUMENTS }] })
    const [first, second] = inbox(dir, 'first.png', 'second.png')
    expect(ok(await tool(srv, 'reply', { chat_id: '1', text: 'a picture', files: [first] }))).toBe(
      'sent 2 parts (ids: 100, 101); what each holds: 100 text, 101 file; went in another form: 101 first.png as a document (as a photo, Telegram answered 400: Bad Request: not enough rights to send photos to the chat)')
    expect(sends(dir).map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendPhoto', 'file:first.png', PHOTOS.description],
      ['sendDocument', 'file:first.png', null],
    ])
    const from = sends(dir).length
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'another', files: [second] }))).toBe(
      'reply failed: part 2 of 2: not sent (as a photo, Telegram answered 400: Bad Request: not enough rights to send photos to the chat; as a document, Telegram answered 400: Bad Request: not enough rights to send documents to the chat); sent so far: 1 message(s) (ids: 102); never tried: none')
    expect(sends(dir).slice(from).map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendPhoto', 'file:second.png', PHOTOS.description],
      ['sendDocument', 'file:second.png', DOCUMENTS.description],
    ])
    await srv.close()
  }, 15000)

  test.each([
    ['a 429', { error: { error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } },
      'reply failed: part 2 of 2: not sent; Telegram asks to wait 7 s (Telegram answered 429: Too Many Requests: retry after 7); sent so far: 1 message(s) (ids: 100); never tried: none'],
    ['a 403', { error: BLOCKED },
      'reply failed: part 2 of 2: not sent (Telegram answered 403: Forbidden: bot was blocked by the user); sent so far: 1 message(s) (ids: 100); never tried: none'],
    ['a 504', { error: GATEWAY },
      `part 2 of 2: ${STALLED} ${ANSWERED_504}; sent so far: 1 message(s) (ids: 100); never tried: none`],
    ['a dropped connection', { drop: true },
      `part 2 of 2: ${STALLED} (fetch failed: the connection was reset); sent so far: 1 message(s) (ids: 100); never tried: none`],
    ['a refused connection', { network: 'ECONNREFUSED' },
      'reply failed: part 2 of 2: not sent (ECONNREFUSED: Unable to connect. Is the computer able to access the url?); sent so far: 1 message(s) (ids: 100); never tried: none'],
  ])('a photo answered with %s makes one file call and no document, with today\'s answer', async (_name, rule, expected) => {
    const dir = state()
    const srv = await server(dir, { rules: [{ method: 'sendPhoto', ...rule }] })
    const r = await tool(srv, 'reply', { chat_id: '1', text: 'the chart', files: inbox(dir, 'chart.png') })
    expect(sinceless(text(r))).toBe(expected)
    await wait(1000)
    expect(sends(dir).map(c => c.method)).toEqual(['sendMessage', 'sendPhoto'])
    await srv.close()
  }, 15000)

  test('a photo refused with a 400 whose document is refused with a 403 stops the reply at that part, naming both refusals, its buttons dropped', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN, { method: 'sendDocument', error: BLOCKED }] })
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'a screenshot', files: inbox(dir, 'thin.png'), buttons: [['Yes']] }))).toBe(
      `reply failed: part 2 of 2: not sent (as a photo, Telegram answered 400: Bad Request: PHOTO_INVALID_DIMENSIONS; as a document, Telegram answered 403: Forbidden: bot was blocked by the user); sent so far: 1 message(s) (ids: 100); never tried: none`)
    expect(sends(dir).map(c => c.method)).toEqual(['sendMessage', 'sendPhoto', 'sendDocument'])
    expect(record(dir).entries).toEqual([])
    await srv.close()
  }, 15000)

  test('a photo refused with a 400 whose document, carrying the buttons, is answered with a 504 names the photo\'s refusal beside the stall\'s verdict, and keeps the buttons', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN, { method: 'sendDocument', error: GATEWAY }] })
    expect(sinceless(ok(await tool(srv, 'reply', { chat_id: '1', text: 'a screenshot', files: inbox(dir, 'thin.png'), buttons: [['Yes']] })))).toBe(
      `part 2 of 2: ${STALLED} (as a photo, Telegram answered 400: Bad Request: PHOTO_INVALID_DIMENSIONS; as a document, Telegram answered 504: Gateway Timeout); sent so far: 1 message(s) (ids: 100); never tried: none; its buttons are kept, so a press on them counts if it arrives`)
    await wait(1000)
    expect(sends(dir).map(c => c.method)).toEqual(['sendMessage', 'sendPhoto', 'sendDocument'])
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', rows: [['Yes']] })])
    await srv.close()
  }, 15000)

  test('a reply that stops after an image went as a document names that document at the end of its stop text, before the saved copy of the words', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN, { method: 'sendPhoto', has: 'square.png', error: BLOCKED }] })
    const [words, ...files] = inbox(dir, 'words.md', 'thin.png', 'square.png')
    const stop = `reply failed: part 3 of 3: not sent (Telegram answered 403: Forbidden: bot was blocked by the user); sent so far: 2 message(s) (ids: 100, 101); never tried: none; went in another form: 101 thin.png as a document ${AS_PHOTO}`
    expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'two screenshots', files }))).toBe(stop)
    const copied = failed(await tool(srv, 'reply', { chat_id: '1', text_files: [words], files }))
    const head = stop.replace('(ids: 100, 101)', '(ids: 102, 103)').replace('101 thin.png', '103 thin.png')
    expect(copied.slice(0, head.length)).toBe(head)
    expect(copied.slice(head.length)).toMatch(SAVED)
    await srv.close()
  }, 15000)

  test('an image over the size Telegram takes as a photo goes by sendDocument alone, its content type detection off, and one at that size by sendPhoto; any other file\'s document carries no such field', async () => {
    const dir = state()
    const srv = await server(dir)
    const [at, over, notes] = inbox(dir, 'at.png', 'over.png', 'notes.txt')
    truncateSync(at!, PHOTO_MAX_BYTES)
    truncateSync(over!, PHOTO_MAX_BYTES + 1)
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'three files', files: [at, over, notes] }, 30_000))
    const sent = sends(dir)
    expect(sent.map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendPhoto', 'file:at.png', null],
      ['sendDocument', 'file:over.png', null],
      ['sendDocument', 'file:notes.txt', null],
    ])
    expect(sent.map(c => c.payload.disable_content_type_detection)).toEqual([undefined, undefined, 'true', undefined])
    expect(answer).toBe(`sent 4 parts (ids: 100, 101, 102, 103); what each holds: 100 text, 101 file, 102 file, 103 file; went in another form: 102 over.png as a document (${PHOTO_MAX_BYTES + 1} bytes, over the ${PHOTO_MAX_BYTES} Telegram takes as a photo)`)
    await srv.close()
  }, 40000)

  test('an image over the size Telegram takes as a photo, last with buttons and a reply target, goes as a document carrying both, and the button record holds it', async () => {
    const dir = state()
    const srv = await server(dir)
    const [big] = inbox(dir, 'big.png')
    truncateSync(big!, PHOTO_MAX_BYTES + 1)
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'a large picture', reply_to: '77', files: [big], buttons: [['Yes', 'No']] }, 30_000))
    const sent = sends(dir)
    expect(sent.map(shape)).toEqual([
      ['sendMessage', null, null],
      ['sendDocument', 'file:big.png', null],
    ])
    expect(calls(dir).filter(c => c.method === 'sendPhoto')).toEqual([])
    const doc = sent[1]!
    expect(doc.message_id).toBe(101)
    expect(labels(doc)).toEqual(['Yes', 'No'])
    expect(JSON.parse(doc.payload.reply_parameters)).toEqual({ message_id: 77 })
    expect(doc.payload.disable_content_type_detection).toBe('true')
    expect(record(dir).entries).toEqual([expect.objectContaining({ chat: '1', message: doc.message_id, rows: [['Yes', 'No']] })])
    expect(answer).toBe(`sent 2 parts (ids: 100, 101); buttons on message ${doc.message_id}; what each holds: 100 text, 101 file; went in another form: 101 big.png as a document (${PHOTO_MAX_BYTES + 1} bytes, over the ${PHOTO_MAX_BYTES} Telegram takes as a photo)`)
    await srv.close()
  }, 40000)

  test('beside an animation and a plain document, only the document in a refused photo\'s place goes with its content type detection off', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN] })
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'three files', files: inbox(dir, 'thin.png', 'demo.gif', 'notes.txt') }))
    expect(sends(dir).map(c => [c.method, c.payload.photo ?? c.payload.animation ?? c.payload.document ?? null, c.refused ?? null, c.payload.disable_content_type_detection ?? null])).toEqual([
      ['sendMessage', null, null, null],
      ['sendPhoto', 'file:thin.png', 'Bad Request: PHOTO_INVALID_DIMENSIONS', null],
      ['sendDocument', 'file:thin.png', null, 'true'],
      ['sendAnimation', 'file:demo.gif', null, null],
      ['sendDocument', 'file:notes.txt', null, null],
    ])
    expect(answer).toBe(`sent 4 parts (ids: 100, 101, 102, 103); what each holds: 100 text, 101 file, 102 file, 103 file; went in another form: 101 thin.png as a document ${AS_PHOTO}`)
    await srv.close()
  }, 15000)

  test('beside an animation and a plain document, only an image over the size Telegram takes as a photo goes as a document with its content type detection off', async () => {
    const dir = state()
    const srv = await server(dir)
    const [big, demo, notes] = inbox(dir, 'big.png', 'demo.gif', 'notes.txt')
    truncateSync(big!, PHOTO_MAX_BYTES + 1)
    const answer = ok(await tool(srv, 'reply', { chat_id: '1', text: 'three files', files: [big, demo, notes] }, 30_000))
    expect(sends(dir).map(c => [c.method, c.payload.photo ?? c.payload.animation ?? c.payload.document ?? null, c.payload.disable_content_type_detection ?? null])).toEqual([
      ['sendMessage', null, null],
      ['sendDocument', 'file:big.png', 'true'],
      ['sendAnimation', 'file:demo.gif', null],
      ['sendDocument', 'file:notes.txt', null],
    ])
    expect(calls(dir).filter(c => c.method === 'sendPhoto')).toEqual([])
    expect(answer).toBe(`sent 4 parts (ids: 100, 101, 102, 103); what each holds: 100 text, 101 file, 102 file, 103 file; went in another form: 101 big.png as a document (${PHOTO_MAX_BYTES + 1} bytes, over the ${PHOTO_MAX_BYTES} Telegram takes as a photo)`)
    await srv.close()
  }, 40000)

  test('a reply with an empty file, an image or any other, is refused naming it, with no Telegram call and no button record', async () => {
    const dir = state()
    const srv = await server(dir)
    const [blank, notes] = inbox(dir, 'blank.png', 'notes.txt')
    for (const empty of [blank!, notes!]) {
      writeFileSync(empty, '')
      await wait(500)
      const before = calls(dir).filter(c => c.method !== 'getUpdates').length
      expect(failed(await tool(srv, 'reply', { chat_id: '1', text: 'a file', files: [empty], buttons: [['Yes']] }))).toBe(`reply failed: file is empty: ${empty}`)
      await wait(500)
      expect(calls(dir).filter(c => c.method !== 'getUpdates').length).toBe(before)
    }
    expect(existsSync(join(dir, 'buttons.json')) ? record(dir).entries : []).toEqual([])
    await srv.close()
  }, 15000)

  test('a reaction on the document that took a refused photo\'s place reaches Claude with the words (document: thin.png)', async () => {
    const dir = state()
    const srv = await server(dir, { rules: [REFUSE_THIN] })
    ok(await tool(srv, 'reply', { chat_id: '1', text: 'a screenshot', files: inbox(dir, 'thin.png') }))
    const doc = sends(dir).find(c => c.method === 'sendDocument')!
    deliver(dir, [{ update_id: 1, message_reaction: { chat: DM, message_id: doc.message_id, user: OWNER, date: now(), old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } }])
    await until(() => srv.inbound().length === 1, 6000)
    expect(srv.inbound()[0]!.content).toBe(`👍 on message ${doc.message_id}: "(document: thin.png)"`)
    await srv.close()
  }, 15000)
})
