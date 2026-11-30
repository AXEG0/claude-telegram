// The failure notice beside the stuck notice and the idle alert, in the
// running server with the offline Telegram fake and the hooks hooks.json
// registers: a chat whose turn failed hears of the failure, and back to normal
// once turns end without an error, instead of "Claude is active again"; and
// "Claude is active again" comes only once the model answers (the first tool
// call of a model answer, or a clean turn end), whatever started the turn.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { idleText, RECOVERED_TEXT, stuckText } from './alerts.ts'
import { failing, notice, NOTHING_MS, QUIET_MS, RESTORED_TEXT, type Failing } from './fixtures/failing.ts'
import { calls, cleanup, deliver, driveClock, state, until, wait } from './fixtures/harness.ts'
import { apiError, CREDITS, inTopic, prompt, recorded, reply, upTo } from './fixtures/turns.ts'
import turnHooks from './fixtures/turn-hooks.json'

beforeEach(driveClock)
afterEach(cleanup)

const own = recorded('start-absorbed-own-turns')
const STUCK = { TELEGRAM_STUCK_MINUTES: '0.01' }
const fromOwner = (dir: string, text: string) => deliver(dir, [{
  message: { message_id: 1, date: Math.floor(Date.now() / 1000), text, from: { id: 1, is_bot: false, first_name: 'Owner' }, chat: { id: 1, type: 'private' } },
}])
// A subagent's tool call starting: the model answered, which brings the
// recovery, and it starts no typing that a short stuck time would cap again.
const busy = { session_id: 'sess-1', agent_id: 'a1', agent_type: 'general-purpose', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_sub1' }
// Longer than a tick: typing.ts starts typing for a turn no message started only within the cap.
const STUCK9 = { TELEGRAM_STUCK_MINUTES: '0.15' }
// The main session's tool call starting, and the end of an answer's calls.
const call = (id: string) => ({ ...turnHooks.pre_tool_use, tool_use_id: id })
const batchOf = (...ids: string[]) => ({ ...turnHooks.post_tool_batch, tool_calls: ids.map(id => ({ tool_name: 'Bash', tool_input: {}, tool_use_id: id, tool_response: '' })) })

describe.skipIf(process.platform !== 'linux')('the failure notice and the stuck and idle alerts', () => {
  test('a turn that is stuck, then fails: the stuck notice, the failure notice instead of the recovery, then back to normal', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, then failing')
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    s.recorded(upTo(own, 13), 12)
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 2)).toEqual([stuckText(600), notice()])
    await wait(QUIET_MS)
    s.write(prompt('p2', Date.now() - 500, '1', 2), reply('r2', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 3)).toEqual([stuckText(600), notice(), RESTORED_TEXT])
    await s.channel.close()
  }, 60000)

  test('a turn that is stuck, shows activity, then fails: the stuck notice and its recovery, then the failure notice and back to normal', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, active, then failing')
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.arrived('1', 2)).toEqual([stuckText(600), RECOVERED_TEXT])
    s.recorded(upTo(own, 13), 12)
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 3)).toEqual([stuckText(600), RECOVERED_TEXT, notice()])
    s.write(prompt('p2', Date.now() - 500, '1', 2), reply('r2', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 4)).toEqual([stuckText(600), RECOVERED_TEXT, notice(), RESTORED_TEXT])
    await s.channel.close()
  }, 60000)

  test('a failure nobody was told of, then another turn stuck and active: the stuck notice and its recovery', async () => {
    const s = await failing(STUCK)
    s.recorded(recorded('scheduled-start'), 46)
    expect(s.fail()).toEqual([0, 0])
    await wait(NOTHING_MS)
    expect(s.sent()).toEqual([])
    fromOwner(s.dir, 'stuck after a silent failure')
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.settled('1', 2)).toEqual([stuckText(600), RECOVERED_TEXT])
    await s.channel.close()
  }, 60000)

  test('a stuck turn whose model answers with text alone: its clean end brings "active again" once', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, then a text answer')
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    expect(s.stop('OK')).toEqual([0])
    expect(await s.settled('1', 2)).toEqual([stuckText(600), RECOVERED_TEXT])
    await s.channel.close()
  }, 60000)

  test('a transcript that lags: the error entry lands two ticks after the record, and the notice still comes', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, then failing late')
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    // Chat 1's turn, without its error entry yet.
    const lines = upTo(own, 13)
    const entryAt = Date.now() - 50
    s.recorded(lines.slice(0, 11), 7, 200)
    expect(s.fail()).toEqual([0, 0])
    await wait(2 * 4000)
    expect(s.texts('1')).toEqual([stuckText(600)])
    // Claude Code stamps the entry before its hook runs, and writes it late.
    s.write(apiError('late', entryAt, CREDITS))
    expect(await s.settled('1', 2)).toEqual([stuckText(600), notice()])
    await s.channel.close()
  }, 60000)

  test('the idle alert, then a failed turn of the owner\'s: the failure notice instead of the idle recovery', async () => {
    // Long enough that the next idle alert, 15 s after the failure's turn end, comes after the checks.
    const s = await failing({ TELEGRAM_ALERT_IDLE_MINUTES: '0.25' })
    expect(await s.arrived('1', 1, 15_000 + 3 * 4000)).toEqual([idleText(15_000)])
    s.recorded(upTo(own, 13), 12)
    expect(s.fail()).toEqual([0, 0])
    expect(await s.settled('1', 2)).toEqual([idleText(15_000), notice()])
    await s.channel.close()
  }, 60000)

  test('a stuck turn no message started fails while the run is open: no "active again", and the model\'s answer and a clean end bring only the run\'s back to normal', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, then failing')
    const s = await failing(STUCK9, dir)
    expect(await s.arrived('1', 1, 30000)).toEqual([stuckText(9000)])
    s.recorded(upTo(own, 13), 12)
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 2)).toEqual([stuckText(9000), notice()])
    await wait(QUIET_MS)
    expect(s.hook('UserPromptSubmit', turnHooks.user_prompt_submit)).toEqual([0])
    expect(await s.arrived('1', 3, 30000)).toEqual([stuckText(9000), notice(), stuckText(9000)])
    s.next()
    s.recorded(recorded('scheduled-start'), 46)
    expect(s.fail()).toEqual([0, 0])
    await wait(NOTHING_MS)
    await wait(QUIET_MS)
    expect(s.run().run).not.toBeNull()
    expect(s.texts('1')).toEqual([stuckText(9000), notice(), stuckText(9000)])
    // The model answers and the turn ends clean: the run's back to normal alone.
    expect(new Set(s.hook('PreToolUse', call('toolu_a1')))).toEqual(new Set([0]))
    s.write(prompt('p2', Date.now() - 500, '1', 2), reply('r2', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 4)).toEqual([stuckText(9000), notice(), stuckText(9000), RESTORED_TEXT])
    await s.channel.close()
  }, 120000)

  test('a scheduled turn stuck and failing with nobody told: no "active again" at its failed end nor at the next turn\'s start, one at the model\'s first tool call', async () => {
    const dir = state()
    fromOwner(dir, 'hello')
    const s = await failing(STUCK9, dir)
    expect(s.stop('hi')).toEqual([0])
    await wait(QUIET_MS)
    expect(s.hook('UserPromptSubmit', turnHooks.user_prompt_submit)).toEqual([0])
    expect(await s.arrived('1', 1, 30000)).toEqual([stuckText(9000)])
    s.recorded(recorded('scheduled-start'), 46)
    expect(s.fail()).toEqual([0, 0])
    await wait(NOTHING_MS)
    await wait(QUIET_MS)
    expect(s.texts('1')).toEqual([stuckText(9000)])
    // The next turn's start is no answer either.
    expect(s.hook('UserPromptSubmit', turnHooks.user_prompt_submit)).toEqual([0])
    await wait(QUIET_MS)
    expect(s.texts('1')).toEqual([stuckText(9000)])
    expect(new Set(s.hook('PreToolUse', call('toolu_b1')))).toEqual(new Set([0]))
    expect(await s.arrived('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    // The turn's clean end adds nothing.
    expect(s.stop('done')).toEqual([0])
    expect(await s.settled('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    await s.channel.close()
  }, 120000)

  test('two calls of one answer, the first past the stuck time: nothing at the second call\'s start; the first call of the next answer brings "active again" once', async () => {
    const dir = state()
    fromOwner(dir, 'a long command, then another')
    const s = await failing(STUCK9, dir)
    // The answer's first call starts: the model answered, before the notice.
    expect(new Set(s.hook('PreToolUse', call('toolu_c1')))).toEqual(new Set([0]))
    expect(await s.arrived('1', 1, 30000)).toEqual([stuckText(9000)])
    // It ends, and the same answer's second call starts: no answer since the notice.
    expect(s.hook('PostToolUse', { ...turnHooks.post_tool_use, tool_use_id: 'toolu_c1' })).toEqual([0])
    expect(new Set(s.hook('PreToolUse', call('toolu_c2')))).toEqual(new Set([0]))
    await wait(QUIET_MS)
    expect(s.texts('1')).toEqual([stuckText(9000)])
    // The batch ends, and the model's next answer starts its first call.
    expect(new Set(s.hook('PostToolBatch', batchOf('toolu_c1', 'toolu_c2')))).toEqual(new Set([0]))
    expect(new Set(s.hook('PreToolUse', call('toolu_c3')))).toEqual(new Set([0]))
    expect(await s.arrived('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    // The turn's clean end adds nothing.
    expect(s.stop('done')).toEqual([0])
    expect(await s.settled('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    await s.channel.close()
  }, 120000)

  test('the model answers while a failed turn\'s error entry lags: the recovery waits for its record, and the run stands in for the chat', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, then failing late, then an answer')
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    const lines = upTo(own, 13)
    const entryAt = Date.now() - 50
    s.recorded(lines.slice(0, 11), 7, 200)
    expect(s.fail()).toEqual([0, 0])
    // The model answers before the entry lands: a subagent's first call.
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    await wait(2 * 4000)
    expect(s.texts('1')).toEqual([stuckText(600)])
    s.write(apiError('late', entryAt, CREDITS))
    expect(await s.settled('1', 2)).toEqual([stuckText(600), notice()])
    s.write(prompt('p2', Date.now() - 500, '1', 2), reply('r2', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 3)).toEqual([stuckText(600), notice(), RESTORED_TEXT])
    await s.channel.close()
  }, 60000)

  test('the idle alert, then a failed turn nobody was told of: no "active again" at its failed end; a subagent\'s first tool call brings it once', async () => {
    const s = await failing({ TELEGRAM_ALERT_IDLE_MINUTES: '0.25' })
    expect(await s.arrived('1', 1, 15_000 + 3 * 4000)).toEqual([idleText(15_000)])
    s.recorded(recorded('scheduled-start'), 46)
    expect(s.fail()).toEqual([0, 0])
    await wait(NOTHING_MS)
    expect(s.texts('1')).toEqual([idleText(15_000)])
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.settled('1', 2)).toEqual([idleText(15_000), RECOVERED_TEXT])
    await s.channel.close()
  }, 120000)

  test('a chat told by the open run, then the idle alert, then the model\'s first tool call and a clean end: only the run\'s back to normal, once', async () => {
    const dir = state()
    fromOwner(dir, 'failing, then idle')
    const s = await failing({ TELEGRAM_ALERT_IDLE_MINUTES: '0.25' }, dir)
    s.recorded(upTo(own, 13), 12)
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 1)).toEqual([notice()])
    expect(await s.arrived('1', 2, 15_000 + 3 * 4000)).toEqual([notice(), idleText(15_000)])
    // The model answers: its first tool call. The open run stands in for the chat.
    expect(new Set(s.hook('PreToolUse', call('toolu_e1')))).toEqual(new Set([0]))
    await wait(NOTHING_MS)
    expect(s.texts('1')).toEqual([notice(), idleText(15_000)])
    s.write(prompt('p2', Date.now() - 500, '1', 2), reply('r2', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 3)).toEqual([notice(), idleText(15_000), RESTORED_TEXT])
    await s.channel.close()
  }, 90000)

  test('a long call past the stuck time, the last of its answer: its end and its batch end bring nothing; the next answer\'s first call brings "active again" once', async () => {
    const dir = state()
    fromOwner(dir, 'one long command')
    const s = await failing(STUCK9, dir)
    expect(new Set(s.hook('PreToolUse', call('toolu_l1')))).toEqual(new Set([0]))
    expect(await s.arrived('1', 1, 30000)).toEqual([stuckText(9000)])
    expect(s.hook('PostToolUse', { ...turnHooks.post_tool_use, tool_use_id: 'toolu_l1' })).toEqual([0])
    expect(new Set(s.hook('PostToolBatch', batchOf('toolu_l1')))).toEqual(new Set([0]))
    await wait(QUIET_MS)
    expect(s.texts('1')).toEqual([stuckText(9000)])
    expect(new Set(s.hook('PreToolUse', call('toolu_l2')))).toEqual(new Set([0]))
    expect(await s.arrived('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    expect(s.stop('done')).toEqual([0])
    expect(await s.settled('1', 2)).toEqual([stuckText(9000), RECOVERED_TEXT])
    await s.channel.close()
  }, 120000)

  // The owner's private chat with topics: each message names its topic.
  const fromOwnerIn = (dir: string, text: string, topic: number) => deliver(dir, [{
    message: { message_id: 1, date: Math.floor(Date.now() / 1000), text, from: { id: 1, is_bot: false, first_name: 'Owner' }, chat: { id: 1, type: 'private' }, message_thread_id: topic, is_topic_message: true },
  }])
  // Each message chat 1 took, with the topic it named.
  const placedIn = (s: Failing) => s.sent().filter(c => c.payload.chat_id === '1')
    .map(c => [c.payload.message_thread_id === undefined ? undefined : String(c.payload.message_thread_id), c.payload.text])

  test('a message in a topic types there, and its stuck notice and recovery go there', async () => {
    const dir = state()
    fromOwnerIn(dir, 'stuck in a topic', 7)
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    const typed = calls(dir).filter(c => c.method === 'sendChatAction')
    expect(typed.length).toBeGreaterThan(0)
    expect(new Set(typed.map(c => String(c.payload.message_thread_id)))).toEqual(new Set(['7']))
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.settled('1', 2)).toEqual([stuckText(600), RECOVERED_TEXT])
    expect(placedIn(s)).toEqual([['7', stuckText(600)], ['7', RECOVERED_TEXT]])
    await s.channel.close()
  }, 60000)

  test('a turn from topic 10 stuck while a turn from topic 9 of the same chat fails: topic 9 gets the failure notice and back to normal, and topic 10 still gets its recovery once its model answers', async () => {
    const dir = state()
    fromOwnerIn(dir, 'stuck in topic 10', 10)
    const s = await failing(STUCK, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    s.write(inTopic(prompt('p9', Date.now() - 500, '1', 2), '9'), apiError('e9', Date.now() - 50, CREDITS))
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 2)).toEqual([stuckText(600), notice()])
    // Topic 10's model answers while the run told topic 9 and owes it back to normal.
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.arrived('1', 3)).toEqual([stuckText(600), notice(), RECOVERED_TEXT])
    await wait(QUIET_MS)
    s.write(inTopic(prompt('p9b', Date.now() - 500, '1', 3), '9'), reply('r9b', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 4)).toEqual([stuckText(600), notice(), RECOVERED_TEXT, RESTORED_TEXT])
    expect(placedIn(s)).toEqual([['10', stuckText(600)], ['9', notice()], ['10', RECOVERED_TEXT], ['9', RESTORED_TEXT]])
    await s.channel.close()
  }, 60000)

  // Every message to chat 1, refused or taken, with the topic it named.
  const triedIn = (dir: string) => calls(dir).filter(c => c.method === 'sendMessage' && c.payload.chat_id === '1')
    .map(c => [c.payload.message_thread_id === undefined ? undefined : String(c.payload.message_thread_id), c.payload.text, c.refused ? 'refused' : 'taken'])

  test('topics that refuse every send with a 400, as a closed or deleted topic does: each notice goes once to its topic, then once, the same words, to the chat with no topic', async () => {
    const dir = state()
    fromOwnerIn(dir, 'stuck in topic 10', 10)
    const s = await failing({
      ...STUCK,
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'sendMessage', has: 'message_thread_id', error: { error_code: 400, description: 'Bad Request: message thread not found' } }]),
    }, dir)
    expect(await s.arrived('1', 1)).toEqual([stuckText(600)])
    s.write(inTopic(prompt('p9', Date.now() - 500, '1', 2), '9'), apiError('e9', Date.now() - 50, CREDITS))
    expect(s.fail()).toEqual([0, 0])
    expect(await s.arrived('1', 2)).toEqual([stuckText(600), notice()])
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.arrived('1', 3)).toEqual([stuckText(600), notice(), RECOVERED_TEXT])
    await wait(QUIET_MS)
    s.write(inTopic(prompt('p9b', Date.now() - 500, '1', 3), '9'), reply('r9b', Date.now() - 50, 'OK-later'))
    expect(s.stop('OK-later')).toEqual([0])
    expect(await s.settled('1', 4)).toEqual([stuckText(600), notice(), RECOVERED_TEXT, RESTORED_TEXT])
    expect(triedIn(dir)).toEqual([
      ['10', stuckText(600), 'refused'], [undefined, stuckText(600), 'taken'],
      ['9', notice(), 'refused'], [undefined, notice(), 'taken'],
      ['10', RECOVERED_TEXT, 'refused'], [undefined, RECOVERED_TEXT, 'taken'],
      ['9', RESTORED_TEXT, 'refused'], [undefined, RESTORED_TEXT, 'taken'],
    ])
    await s.channel.close()
  }, 60000)

  test('a stuck notice topic 7 refuses with a 429 goes nowhere else, and its recovery goes to topic 7', async () => {
    const dir = state()
    fromOwnerIn(dir, 'stuck in a topic', 7)
    const s = await failing({
      ...STUCK,
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'sendMessage', has: 'message_thread_id', times: 1, error: { error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } } }]),
    }, dir)
    await until(() => triedIn(dir).length >= 1, 10000)
    await wait(QUIET_MS)
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.settled('1', 1)).toEqual([RECOVERED_TEXT])
    expect(triedIn(dir)).toEqual([['7', stuckText(600), 'refused'], ['7', RECOVERED_TEXT, 'taken']])
    await s.channel.close()
  }, 60000)

  test('a stuck notice with no topic that Telegram refuses with a 400 is tried once', async () => {
    const dir = state()
    fromOwner(dir, 'stuck, refused')
    const s = await failing({
      ...STUCK,
      TELEGRAM_TEST_RULES: JSON.stringify([{ method: 'sendMessage', times: 1, error: { error_code: 400, description: 'Bad Request: chat not found' } }]),
    }, dir)
    await until(() => triedIn(dir).length >= 1, 10000)
    await wait(QUIET_MS)
    expect(new Set(s.hook('PreToolUse', busy))).toEqual(new Set([0]))
    expect(await s.settled('1', 1)).toEqual([RECOVERED_TEXT])
    expect(triedIn(dir)).toEqual([[undefined, stuckText(600), 'refused'], [undefined, RECOVERED_TEXT, 'taken']])
    await s.channel.close()
  }, 60000)
})
