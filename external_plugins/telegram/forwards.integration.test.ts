// Forwards and messages sent through an inline bot: each is marked and goes
// alone, a forwarded album of one origin joining as one forward, and neither
// settles a permission prompt; in the running server with the offline
// Telegram fake. See owner-words.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cleanup, deliver, driveClock, start, state, until, wait } from './fixtures/harness.ts'
import fixture from './fixtures/channel-argv.json'
import { MAX_WAIT_MS } from './batch.ts'

beforeEach(driveClock)
afterEach(cleanup)

const OWNER = { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }
const ALICE = { id: 7, is_bot: false, first_name: 'Alice', username: 'alice' }
const INLINE = { id: 8, is_bot: true, first_name: 'Gif', username: 'gifbot' }
const chat = { id: 1, type: 'private' }
const now = () => Math.floor(Date.now() / 1000)
const text = (message_id: number, t: string, extra: object = {}) => ({ message: { message_id, date: now(), from: OWNER, chat, text: t, ...extra } })
const fromAlice = { forward_origin: { type: 'user', date: 100, sender_user: ALICE } }
const fromBob = { forward_origin: { type: 'hidden_user', date: 100, sender_user_name: 'Bob' } }
const doc = (message_id: number, extra: object) =>
  ({ message: { message_id, date: now(), from: OWNER, chat, document: { file_id: `d${message_id}`, file_unique_id: `u${message_id}`, file_name: `${message_id}.txt` }, ...extra } })

async function channel(env: Record<string, string> = {}) {
  const dir = state({ dmPolicy: 'allowlist', allowFrom: ['1'] })
  const srv = start(dir, fixture.argv, { TELEGRAM_ALERT_CHAT: '1', ...env })
  await srv.ready()
  await until(() => srv.stderr().includes('polling as '))
  return { dir, srv }
}

describe.skipIf(process.platform !== 'linux')('forwards and inline bot messages', () => {
  test('a forwarded text carries forwarded_from and goes alone after the waiting batch; the comment typed beside it arrives as its own', async () => {
    const { dir, srv } = await channel()
    deliver(dir, [text(10, 'look at this'), text(11, 'the forwarded words', fromAlice), text(12, 'what do you think?')])
    await until(() => srv.inbound().length === 3, 6000)
    await wait(MAX_WAIT_MS)
    expect(srv.inbound().map(n => [n.meta.message_ids ?? n.meta.message_id, n.meta.forwarded_from, n.content])).toEqual([
      ['10', undefined, 'look at this'],
      ['11', 'alice (user)', 'the forwarded words'],
      ['12', undefined, 'what do you think?'],
    ])
    // The start line's time stays the message's own date.
    expect(srv.inbound()[1]!.meta.ts).toBe(srv.inbound()[0]!.meta.ts)
    await srv.close()
  }, 20000)

  test('a forwarded file outside an album and a forwarded voice note each carry forwarded_from and go alone after the waiting batch', async () => {
    const FILES = { v1: { path: 'voice/file_1.oga', text: 'the forwarded note' } }
    const { dir, srv } = await channel({ TELEGRAM_STT_OPENAI_KEY: 'test-key', TELEGRAM_TEST_FILES: JSON.stringify(FILES) })
    deliver(dir, [
      text(50, 'two things from alice'),
      doc(51, fromAlice),
      { message: { message_id: 52, date: now(), from: OWNER, chat, voice: { file_id: 'v1', file_unique_id: 'uv1', duration: 3, mime_type: 'audio/ogg', file_size: 11 }, ...fromAlice } },
    ])
    await until(() => srv.inbound().some(n => n.meta.message_id === '52'), 10000)
    await wait(MAX_WAIT_MS)
    expect(srv.inbound().map(n => [n.meta.message_ids ?? n.meta.message_id, n.meta.forwarded_from, n.content])).toEqual([
      ['50', undefined, 'two things from alice'],
      ['51', 'alice (user)', '(document: 51.txt)'],
      ['52', 'alice (user)', '[transcript] heard: the forwarded note'],
    ])
    await srv.close()
  }, 30000)

  test('a message sent through an inline bot carries via_bot and goes alone, and its edit carries the mark', async () => {
    const { dir, srv } = await channel()
    deliver(dir, [text(20, 'here is one'), text(21, 'a gif result', { via_bot: INLINE })])
    await until(() => srv.inbound().length === 2, 6000)
    deliver(dir, [{ edited_message: { message_id: 21, date: now(), edit_date: now() + 1, from: OWNER, chat, text: 'a gif result, changed', via_bot: INLINE } }])
    await until(() => srv.inbound().length === 3, 6000)
    expect(srv.inbound().map(n => [n.meta.message_id, n.meta.via_bot, n.meta.edited])).toEqual([
      ['20', undefined, undefined], ['21', 'gifbot', undefined], ['21', 'gifbot', 'true'],
    ])
    await srv.close()
  }, 20000)

  test('a forwarded album of one origin joins as one forward, two origins stay apart, and his message sent right after arrives as its own', async () => {
    const { dir, srv } = await channel()
    deliver(dir, [
      doc(30, { ...fromAlice, media_group_id: 'g1' }),
      doc(31, { ...fromAlice, media_group_id: 'g1' }),
      doc(32, { ...fromBob, media_group_id: 'g1' }),
      text(33, 'mine, right after'),
    ])
    await until(() => srv.inbound().length === 3, 6000)
    await wait(MAX_WAIT_MS)
    expect(srv.inbound().map(n => [n.meta.message_ids ?? n.meta.message_id, n.meta.forwarded_from])).toEqual([
      ['30,31', 'alice (user)'], ['32', 'Bob (hidden user)'], ['33', undefined],
    ])
    await srv.close()
  }, 20000)

  test('a forwarded "yes <code>" and an inline bot\'s settle no permission prompt and arrive marked; his own typed one settles it', async () => {
    const { dir, srv } = await channel()
    srv.notify('notifications/claude/channel/permission_request', { request_id: 'abcde', tool_name: 'Write', description: 'Write a file', input_preview: '{}' })
    await wait(500)
    deliver(dir, [text(40, 'yes abcde', fromAlice), text(41, 'yes abcde', { via_bot: INLINE }), text(43, 'yes abcde')])
    const answers = () => srv.notifications.filter(n => n.method === 'notifications/claude/channel/permission').map(n => n.params)
    await until(() => answers().length === 1 && srv.inbound().length === 2, 6000)
    await wait(1000)
    expect(answers()).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
    expect(srv.inbound().map(n => [n.meta.message_id, n.meta.forwarded_from, n.meta.via_bot])).toEqual([['40', 'alice (user)', undefined], ['41', undefined, 'gifbot']])
    await srv.close()
  }, 20000)
})
