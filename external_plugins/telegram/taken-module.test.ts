// The hooks module's report of what the session kept, its repeat rule, its
// sign of life with each call's turn state and its own chain of calls
// (hooks/taken.ts, registered in hooks/owner-words.ts), loaded whole against
// the stand-in for the mods API (fixtures/mods.ts).
import { describe, expect, test } from 'bun:test'
import { loadModule } from './fixtures/mods.ts'
import { PRESENCE_EVERY_MS, REPEAT_LINE, SIGN_OF_LIFE_EVERY_MS } from './hooks/taken.ts'

const SRC = 'plugin:telegram:telegram'
const key = (id: number, extra: Record<string, string> = {}) => ({ chat_id: '5', message_id: String(id), ts: `2026-11-30T10:00:0${id}.000Z`, ...extra })
const attrs = (k: Record<string, string>, more = '') =>
  `source="${SRC}" chat_id="${k.chat_id}" message_id="${k.message_id}" user="someone" user_id="5" ts="${k.ts}"${k.edited ? ` edited="${k.edited}"` : ''}${more}`
const tag = (k: Record<string, string>, words: string, more = '') => `<channel ${attrs(k, more)}>\n${words}\n</channel>`
const channel = { kind: 'channel', server: SRC }
const prompt = (text: string, origin: object | undefined = channel) => ({ door: 'prompt', ...(origin ? { origin: origin as never } : {}), message: { role: 'user', content: text } })
const fold = (text: string) => ({ door: 'delivery', origin: channel, message: { type: 'attachment', name: 'queued_command', content: [{ type: 'text', text }] } })
const passed = (r: unknown) => (r as { passed: { message: { content: unknown } } }).passed
const textOf = (r: unknown) => {
  const c = passed(r).message.content
  return typeof c === 'string' ? c : (c as { type: string; text?: string }[]).filter(b => b.type === 'text').map(b => b.text).join('\n')
}
const reported = (m: Awaited<ReturnType<typeof loadModule>>) => m.taken.flatMap(c => c.args.keys)

describe('which rows report', () => {
  test('1. a prompt row and a delivery row each report both their tags, in row order; other doors, a row with no door, another source, a tool_result block and an answer report nothing and pass on unchanged', async () => {
    const m = await loadModule()
    await m.append(prompt(`${tag(key(1), 'one')}\n${tag(key(2), 'two')}`))
    await m.append(fold(`${tag(key(3), 'three')}\n${tag(key(4), 'four')}`))
    await m.settle()
    expect(m.taken.map(c => c.args.keys)).toEqual([[key(1), key(2)], [key(3), key(4)]])
    const before = m.taken.length
    for (const door of ['queue', 'compaction', 'note', 'tool-message', 'tool-result', 'response', undefined]) {
      const row = { ...(door ? { door } : {}), origin: channel, message: { content: tag(key(6), 'six') } }
      expect(await m.append(row)).toEqual({ passed: expect.objectContaining({ message: row.message }) })
    }
    await m.append(prompt(`<channel source="plugin:slack:slack" chat_id="5" message_id="7" ts="${key(7).ts}">\nx\n</channel>`))
    await m.append({ door: 'prompt', origin: channel, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: tag(key(8), 'eight') }] } })
    await m.settle()
    expect(m.taken.length).toBe(before)
  })
})

describe('the repeat rule', () => {
  test('2. a channel row repeating a tag the API form holds, in a text or a tool result, keeps the tag and its attributes and has its words replaced, and still reports it; a repeat within the row is replaced with no read; two tags of one key with different words are both kept; a row with no channel origin is never rewritten', async () => {
    const m = await loadModule()
    await m.append(prompt(tag(key(1), 'first')))
    m.conversation.api = [{ role: 'user', content: [{ type: 'text', text: tag(key(1), 'first') }] }]
    const copy = tag(key(1), 'first', ' text_path="/x" sent_again="this event came before message_id 2"')
    const r = await m.append(prompt(copy))
    expect(textOf(r)).toBe(`<channel ${attrs(key(1), ' text_path="/x" sent_again="this event came before message_id 2"')}>\n${REPEAT_LINE}\n</channel>`)
    // In a tool result's text.
    await m.append(prompt(tag(key(2), 'second')))
    m.conversation.api = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: `quoted: ${tag(key(2), 'second')}` }] }] }]
    expect(textOf(await m.append(fold(tag(key(2), 'second'))))).toBe(`<channel ${attrs(key(2))}>\n${REPEAT_LINE}\n</channel>`)
    // Within one row, with no read.
    const reads = m.reads.length
    const both = await m.append(prompt(`${tag(key(3), 'third')}\n${tag(key(3), 'third')}`))
    expect(textOf(both)).toBe(`${tag(key(3), 'third')}\n<channel ${attrs(key(3))}>\n${REPEAT_LINE}\n</channel>`)
    expect(m.reads.length).toBe(reads)
    // One key, different words: two edits of one message within a second.
    const edits = `${tag(key(4, { edited: 'true' }), 'v1')}\n${tag(key(4, { edited: 'true' }), 'v2')}`
    expect(textOf(await m.append(prompt(edits)))).toBe(edits)
    // No channel origin: a person's typed text quoting a tag.
    m.conversation.api = [{ role: 'user', content: tag(key(1), 'first') }]
    const typed = prompt(tag(key(1), 'first'), { kind: 'person' })
    expect(passed(await m.append(typed)).message).toEqual(typed.message)
    await m.settle()
    expect(reported(m).filter(k => k.message_id === '1').length).toBe(3)
  })

  test('3. a met key makes one read for its row, a key never met none; a met tag the API form no longer holds keeps its words; a seed or a read that throws or is refused replaces nothing and the module goes on', async () => {
    const m = await loadModule()
    m.conversation.api = [{ role: 'user', content: tag(key(1), 'seeded') }]
    await m.sessionStart()
    expect(m.reads).toEqual([{ as: 'api' }])
    const r1 = await m.append(prompt(tag(key(1), 'seeded')))
    expect(textOf(r1)).toContain(REPEAT_LINE)
    expect(m.reads.length).toBe(2)
    await m.append(prompt(tag(key(9), 'never met')))
    expect(m.reads.length).toBe(2)
    // After a compaction, a /clear or a /resume the form no longer holds it.
    m.conversation.api = []
    expect(textOf(await m.append(prompt(tag(key(1), 'seeded'))))).toBe(tag(key(1), 'seeded'))
    for (const how of ['throw', 'deny'] as const) {
      m.setRead(how)
      m.conversation.api = [{ role: 'user', content: tag(key(9), 'never met') }]
      expect(textOf(await m.append(prompt(tag(key(9), 'never met'))))).toBe(tag(key(9), 'never met'))
    }
    m.setRead('throw')
    const fresh = await loadModule()
    fresh.setRead('throw')
    await fresh.sessionStart()
    fresh.setRead('ok')
    fresh.conversation.api = [{ role: 'user', content: tag(key(2), 'two') }]
    await fresh.append(prompt(tag(key(2), 'two')))
    expect(textOf(await fresh.append(prompt(tag(key(2), 'two'))))).toContain(REPEAT_LINE)
  })

  test('4. a fold the API form holds and the plain form lacks: its copy is replaced, also when met only in the seed; with the form cut back as a /rewind leaves it, a copy of a cut event keeps its words', async () => {
    const m = await loadModule()
    await m.append(fold(tag(key(1), 'folded')))
    m.conversation.rows = [{ type: 'user', message: { content: 'hello' } }]
    m.conversation.api = [{ role: 'user', content: [{ type: 'text', text: tag(key(1), 'folded') }] }]
    expect(textOf(await m.append(prompt(tag(key(1), 'folded'))))).toContain(REPEAT_LINE)
    const reloaded = await loadModule()
    reloaded.conversation.api = m.conversation.api
    await reloaded.sessionStart()
    expect(textOf(await reloaded.append(prompt(tag(key(1), 'folded'))))).toContain(REPEAT_LINE)
    // A rewind cuts the fold out of the form.
    reloaded.conversation.api = []
    expect(textOf(await reloaded.append(prompt(tag(key(1), 'folded'))))).toBe(tag(key(1), 'folded'))
  })
})

describe('the sign of life and the turn state', () => {
  test('5. one call at session.start, the hook returning before it settles; one a second while calls fail, none after one succeeds, none past two minutes; from a timer of its own one a minute with the turn state, from session.start on, whether calls fail or succeed, none while an earlier call has not settled, none once the module is unloaded; one at each main turn start and end, an aborted one included, none for a subagent; turn reads running while a main turn is open', async () => {
    const m = await loadModule()
    const release = m.holdCalls()
    m.failTaken(3)
    await m.sessionStart()
    expect(m.taken.length).toBe(1)
    // The first call has not settled: the minute timer skips its call.
    await m.tick(PRESENCE_EVERY_MS)
    expect(m.taken.length).toBe(1)
    release()
    await m.settle()
    // The skipped minute call left nothing queued behind the first.
    expect(m.taken.length).toBe(1)
    expect(m.taken[0]!.args).toEqual({ keys: [], turn: 'idle' })
    for (let i = 0; i < 5; i++) { await m.tick(SIGN_OF_LIFE_EVERY_MS); await m.settle() }
    // Three failures, then the fourth call succeeds and the timer stops.
    expect(m.taken.length).toBe(4)
    expect(m.liveTimers(SIGN_OF_LIFE_EVERY_MS)).toBe(0)
    // The minute call goes on after the first success, with the turn state.
    await m.tick(PRESENCE_EVERY_MS); await m.settle()
    expect(m.taken.length).toBe(5)
    await m.turnStart({ turnId: 'm' }); await m.settle()
    await m.tick(PRESENCE_EVERY_MS); await m.settle()
    expect(m.taken.slice(4).map(c => c.args)).toEqual([{ keys: [], turn: 'idle' }, { keys: [], turn: 'running' }, { keys: [], turn: 'running' }])
    // Unloaded: no timer runs, so no call goes.
    m.unload()
    await m.tick(); await m.settle()
    expect(m.taken.length).toBe(7)
    const never = await loadModule()
    never.failTaken(1000)
    await never.sessionStart()
    for (let i = 0; i < 130; i++) { await never.tick(SIGN_OF_LIFE_EVERY_MS); await never.settle() }
    expect(never.taken.length).toBe(121)
    expect(never.liveTimers(SIGN_OF_LIFE_EVERY_MS)).toBe(0)
    // With no call ever succeeding, as for a server that connects late, the
    // minute call still goes.
    await never.tick(PRESENCE_EVERY_MS); await never.settle()
    expect(never.taken.length).toBe(122)
    expect(never.liveTimers(PRESENCE_EVERY_MS)).toBe(1)

    const t = await loadModule()
    await t.turnStart({ turnId: 'a', agentId: 'sub' })
    await t.turnComplete({ durationMs: 10, turnId: 'a', agentId: 'sub' })
    await t.settle()
    expect(t.taken).toEqual([])
    await t.turnStart({ turnId: 'm1' })
    await t.settle()
    await t.append(prompt(tag(key(1), 'x')))
    await t.turnComplete({ durationMs: 10, turnId: 'm1', isAborted: true })
    await t.settle()
    expect(t.taken.map(c => c.args)).toEqual([{ keys: [], turn: 'running' }, { keys: [key(1)], turn: 'running' }, { keys: [], turn: 'idle' }])
    // A main turn closed by a turn.complete carrying an agentId reads idle.
    await t.turnStart({ turnId: 'm2' })
    await t.turnComplete({ durationMs: 10, turnId: 'm2', agentId: 'sub' })
    await t.append(prompt(tag(key(2), 'y')))
    await t.settle()
    expect(t.taken.at(-1)!.args).toEqual({ keys: [key(2)], turn: 'idle' })
  })
})

describe('the reports\' chain', () => {
  test('6. one call at a time in the order queued; a failed call\'s keys go with the next; the hook returns before its call settles; with a submit held, a row\'s keys and the turn end still reach the server', async () => {
    const m = await loadModule()
    const release = m.holdCalls()
    const r = await m.append(prompt(tag(key(1), 'a')))
    expect(r).toEqual({ passed: expect.anything() })
    await m.append(prompt(tag(key(2), 'b')))
    await m.settle()
    // The first call waits; the second waits behind it.
    expect(m.taken.length).toBe(1)
    release()
    await m.settle()
    expect(m.taken.map(c => c.args.keys)).toEqual([[key(1)], [key(2)]])
    m.failTaken(1)
    await m.append(prompt(tag(key(3), 'c')))
    await m.append(prompt(tag(key(4), 'd')))
    await m.settle()
    expect(m.taken.slice(2).map(c => c.args.keys)).toEqual([[key(3)], [key(3), key(4)]])

    const s = await loadModule()
    const free = s.holdSubmits()
    s.answers.push({ user_id: '2', due: [{ key: key(1), words: 'merge it' }], keys: [key(1)] })
    await s.turnStart({ turnId: 'm' })
    await s.turnComplete({ durationMs: 10, turnId: 'm' })
    await s.settle()
    expect(s.submits.length).toBe(1)
    await s.append(fold(tag(key(5), 'e')))
    await s.turnStart({ turnId: 'n' })
    await s.turnComplete({ durationMs: 10, turnId: 'n' })
    await s.settle()
    expect(s.taken.map(c => c.args)).toEqual([
      { keys: [], turn: 'running' }, { keys: [], turn: 'idle' }, { keys: [key(5)], turn: 'idle' }, { keys: [], turn: 'running' }, { keys: [], turn: 'idle' },
    ])
    free()
    await s.settle()
  })
})

describe('one registration per event', () => {
  test('7. the stand-in refuses the module with a second on(\'turn.complete\'), and loads it as shipped', async () => {
    const m = await loadModule()
    expect([...m.hooks.keys()].sort()).toEqual(['session.append', 'session.start', 'turn.complete', 'turn.start'])
    await expect(loadModule({ also: on => on('turn.complete', async ($: unknown, e: unknown, next: (x: unknown) => unknown) => next(e)) })).rejects.toThrow('on("turn.complete") is registered twice without a matcher')
    // With a matcher, a second registration loads.
    await loadModule({ also: on => on('turn.complete', {}, async ($: unknown, e: unknown, next: (x: unknown) => unknown) => next(e)) })
  })
})
