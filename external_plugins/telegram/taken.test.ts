// The server's part of what the session kept (taken.ts): the events it keeps,
// the two rules that send one again, the mark, the gate, the guard, the keys
// its done lines carry and the copies, on an injected clock, fed the hooks
// module's calls with their turn state.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createArrivals, type AwaitingEvent, type AwaitingLine, type DoneSeed, type KeyArray } from './arrivals.ts'
import type { Inbound } from './batch.ts'
import { ABSENT_MS, ANNOUNCE_MS, createTaken, IDLE_MS, KEEP_CAP, KEEP_MS, sentAgainText } from './taken.ts'
import { keyId, type Key } from './tags.ts'

const T0 = Date.parse('2026-11-30T10:00:00.000Z')
const ts = (s: number) => new Date(T0 + s * 1000).toISOString()
const key = (chat: string, id: number, extra: Partial<Key> = {}): Key => ({ chat_id: chat, message_id: String(id), ts: ts(id), ...extra })
const arr = (k: Key): KeyArray => JSON.parse(keyId(k))

let updates = 0
// One item as the batcher hands it: one message, or a burst of several whose
// tag carries the last one's key.
function item(chat: string, ids: number[], extra: Partial<Inbound> = {}, meta: Record<string, string> = {}): Inbound {
  const last = ids.at(-1)!
  return {
    content: ids.map(i => `words ${i}`).join('\n'),
    meta: { chat_id: chat, message_id: String(last), user: 'someone', user_id: chat, ts: ts(last), ...(ids.length > 1 ? { message_ids: ids.join(',') } : {}), ...meta },
    done: ids.map(i => ({ line: 'done', update_id: ++updates, chat_id: chat, message_id: String(i), kind: 'text', arrived: T0, queued: 0, handed: T0, outcome: 'delivered' } satisfies DoneSeed)),
    ...extra,
  }
}

// An earlier server's awaiting event as the record reads it.
function recordEvent(k: Key, members: { update_id: number; message_id: string }[], sent = T0): AwaitingEvent {
  const lines: AwaitingLine[] = members.map(m => ({
    update_id: m.update_id, key: arr(k), keyId: keyId(k), message_id: m.message_id, retried: false,
    start: { line: 'start', update_id: m.update_id, sent, arrived: sent, at: sent, update: { update_id: m.update_id, message: { message_id: Number(m.message_id), chat: { id: Number(k.chat_id) } } } },
  }))
  return { key: arr(k), keyId: keyId(k), lines }
}

// refuse plays the server's path for a copy that sends nothing, as one the
// access check refused: it hands nothing on and answers why.
function setup(o: { record?: AwaitingEvent[]; awaiting?: () => AwaitingEvent[]; takenLine?: (id: number, k: KeyArray) => void; lateGone?: (id: number) => boolean; refuse?: (copy: Inbound | AwaitingLine) => string | undefined } = {}) {
  let t = T0
  const logs: string[] = []
  const lines: [number, KeyArray][] = []
  const resent: Inbound[] = []
  const replayed: AwaitingLine[] = []
  // The one timer the tracker arms, as the server's setTimeout would run it.
  let armed: { at: number; fn: () => void } | undefined
  let arms = 0
  const tr = createTaken({
    now: () => t, log: l => logs.push(l),
    taken: (id, k) => { lines.push([id, k]); o.takenLine?.(id, k) },
    awaiting: o.awaiting ?? (() => []),
    resend: i => { const why = o.refuse?.(i); if (why) return why; resent.push(i) },
    replay: l => { const why = o.refuse?.(l); if (why) return why; replayed.push(l) },
    ...(o.lateGone ? { lateGone: o.lateGone } : {}),
    timer: {
      set: (fn, ms) => { arms++; armed = { at: t + ms, fn }; return armed },
      clear: h => { if (armed === h) armed = undefined },
    },
  })
  tr.load(o.record ?? [])
  return {
    tr, logs, lines, resent, replayed,
    now: () => t,
    // deliver's two steps around the notification: the keys its done lines
    // carry.
    hand(i: Inbound): (KeyArray | undefined)[] {
      const plan = tr.plan(i)
      const keyFor = tr.handed(i, plan)
      return (i.done ?? []).map(s => keyFor(s))
    },
    call: (keys: Key[], turn: 'running' | 'idle' = 'idle') => tr.call(keys, turn),
    // The clock moves on, the armed timer firing at its moment on the way.
    // A read that does not settle the moment it was armed for would arm it
    // again and again, which fails here rather than spinning.
    pass(ms: number) {
      const end = t + ms
      let again = 0
      while (armed && armed.at <= end) {
        const { at, fn } = armed
        armed = undefined
        again = at === t ? again + 1 : 0
        if (again > 100) throw new Error(`the tracker's timer fires again and again at ${new Date(at).toISOString()}: the read it was armed for did not settle it`)
        t = Math.max(t, at)
        fn()
      }
      t = end
    },
    // When the armed timer fires, or none, and how many times one was set.
    armedAt: () => armed?.at,
    arms: () => arms,
  }
}

describe('Rule 1, in order', () => {
  test('8. a report at p sends again each unreported event before p, in order, once; one after p is left; p+1 and p in one call send nothing; one report of a shared key closes the older alone; an earlier server\'s burst is one event, two edits two', () => {
    const s = setup()
    const items = [1, 2, 3, 4].map(i => item('5', [i]))
    for (const i of items) s.hand(i)
    s.call([key('5', 3)])
    expect(s.resent.map(i => i.meta.message_id)).toEqual(['1', '2'])
    s.call([key('5', 3), key('5', 4)])
    s.call([key('5', 4)])
    expect(s.resent.length).toBe(2)
    expect(s.tr.kept().map(k => k.key.message_id)).toEqual(['1', '2'])

    const t = setup()
    t.hand(item('5', [1])); t.hand(item('5', [2]))
    t.call([key('5', 2), key('5', 1)])
    expect(t.resent).toEqual([])

    const e = setup()
    const edit = (words: string) => item('5', [7], { content: words }, { edited: 'true' })
    e.hand(edit('v1')); e.hand(edit('v2'))
    e.call([key('5', 7, { edited: 'true' })])
    expect(e.tr.kept().length).toBe(1)
    expect(e.lines.length).toBe(1)

    const burst = recordEvent(key('5', 21), [{ update_id: 90, message_id: '20' }, { update_id: 91, message_id: '21' }])
    const r = setup({ record: [burst] })
    expect(r.tr.kept().map(k => k.updateIds)).toEqual([[90, 91]])
    r.call([key('5', 21)])
    expect(r.lines.map(l => l[0])).toEqual([90, 91])
    expect(r.replayed).toEqual([])
    const edits = recordEvent(key('5', 30, { edited: 'true' }), [{ update_id: 92, message_id: '30' }])
    const edits2 = recordEvent(key('5', 30, { edited: 'true' }), [{ update_id: 93, message_id: '30' }])
    const two = setup({ record: [edits, edits2] })
    expect(two.tr.kept().length).toBe(2)
    two.call([key('5', 30, { edited: 'true' })])
    expect(two.lines.map(l => l[0])).toEqual([92])
  })
})

describe('Rule 2, idle', () => {
  test('9. an event unreported through 30 s of idle by the module\'s turn goes again, once; a running turn, eleven minutes with no call but the module\'s minute calls included, counts nothing; a turn end, an interrupted one\'s too, opens the count; an earlier server\'s event goes 30 s after the first call, not at it', () => {
    const s = setup()
    s.call([], 'idle')
    s.hand(item('5', [1]))
    s.pass(IDLE_MS - 1000)
    expect(s.resent).toEqual([])
    s.pass(1000)
    expect(s.resent.length).toBe(1)
    s.pass(5 * IDLE_MS)
    expect(s.resent.length).toBe(1)

    // After a report, a later event's read leaves the earlier copy alone.
    const o = setup()
    o.hand(item('5', [1]))
    o.call([key('5', 1)])
    o.hand(item('5', [2]))
    o.pass(IDLE_MS)
    o.hand(item('5', [3]))
    o.pass(IDLE_MS)
    expect(o.resent.map(i => i.meta.message_id)).toEqual(['2', '3'])

    const r = setup()
    r.call([], 'running')
    r.hand(item('5', [1]))
    for (let m = 0; m < 11; m++) { r.pass(60_000); r.call([], 'running') }
    expect(r.resent).toEqual([])
    // The turn ends, interrupted or not: the count opens there.
    r.call([], 'idle')
    r.pass(IDLE_MS - 1000)
    expect(r.resent).toEqual([])
    r.pass(1000)
    expect(r.resent.length).toBe(1)

    const old = recordEvent(key('5', 40), [{ update_id: 80, message_id: '40' }], T0 - 3 * 60_000)
    const e = setup({ record: [old] })
    e.call([], 'idle')
    expect(e.replayed).toEqual([])
    e.pass(IDLE_MS - 1000)
    expect(e.replayed).toEqual([])
    e.pass(1000)
    expect(e.replayed.map(l => l.update_id)).toEqual([80])
  })
})

describe('the mark', () => {
  test('10. an in-order copy names the later event of its chat and keeps its own words and attributes; an idle copy with none carries nothing; another chat\'s event adds nothing; six name five and one more; an earlier server\'s copy names every event this server had reported in its chat', () => {
    const s = setup()
    const first = item('5', [1], {}, { reply_to_message_id: '0' })
    s.hand(item('6', [3])); s.hand(first); s.hand(item('5', [2]))
    s.call([key('6', 3)])
    expect(s.resent).toEqual([])
    s.call([key('5', 2)])
    const copy = s.resent[0]!
    const { sent_again, ...rest } = copy.meta
    expect(rest).toEqual(first.meta)
    expect(copy.content).toBe(first.content)
    expect(sent_again).toBe(`this event came before message_id 2 at ${ts(2)}, which already reached you; the plugin sent it again because it saw no sign the session got it`)

    const i = setup()
    i.call([], 'idle')
    i.hand(item('5', [1]))
    i.pass(IDLE_MS)
    expect(i.resent[0]!.meta.sent_again).toBeUndefined()

    const newer = [2, 3, 4, 5, 6, 7].map(n => key('5', n))
    expect(sentAgainText(newer)).toBe(`this event came before ${newer.slice(0, 5).map(k => `message_id ${k.message_id} at ${k.ts}`).join('; ')}; and 1 more, which already reached you; the plugin sent it again because it saw no sign the session got it`)

    const e = setup({ record: [recordEvent(key('5', 40), [{ update_id: 80, message_id: '40' }])] })
    e.hand(item('5', [41])); e.hand(item('5', [43]))
    e.call([key('5', 41), key('5', 43)])
    expect(e.replayed.map(l => l.update_id)).toEqual([80])
    // The copy through its handler carries the mark deliver adds.
    const plan = e.tr.plan({ ...item('5', [40]), done: [{ line: 'done', update_id: 80, chat_id: '5', message_id: '40', kind: 'text', arrived: T0, queued: 0, handed: T0, outcome: 'delivered' }] })
    expect(plan).toEqual(expect.objectContaining({ kind: 'handler', mark: sentAgainText([key('5', 41), key('5', 43)]) }))
  })
})

describe('the gate and the guard', () => {
  test('11. with no sign of life nothing is ever sent again, by either rule; a call of arrivals_taken opens it; three minutes after the module\'s last call, read on the tracker\'s timer, the absence is logged once, this server\'s kept events go, nothing new is kept and no done line carries key, while an earlier server\'s event stays kept; the next call logs the return, its first report sends nothing from the absence, and an earlier server\'s event still kept goes 30 s after the return, not at it', () => {
    const s = setup()
    s.hand(item('5', [1])); s.hand(item('5', [2]))
    s.pass(3 * IDLE_MS)
    expect(s.resent).toEqual([])
    expect(s.tr.alive()).toBe(false)
    s.call([key('5', 2)])
    expect(s.resent.map(i => i.meta.message_id)).toEqual(['1'])

    // Claude Code unloads the module while a turn runs: ten events over ten
    // minutes after its last call.
    const u = setup()
    u.call([key('5', 9)], 'running')
    const keyed: boolean[] = []
    for (let n = 1; n <= 10; n++) {
      u.pass(60_000)
      // The timer reads the absence at its moment, before any event comes.
      if (n === 3) expect(u.logs.filter(l => l.startsWith('the hooks module is absent')).length).toBe(1)
      keyed.push(u.hand(item('5', [n]))[0] !== undefined)
    }
    expect(keyed).toEqual([true, true, false, false, false, false, false, false, false, false])
    expect(u.logs.filter(l => l.startsWith('the hooks module is absent'))).toEqual(['the hooks module is absent: no call for 3 min; let go 2 kept events this server handed'])
    expect(u.tr.kept()).toEqual([])
    // The module comes back: its first report sends nothing from the gap.
    u.call([], 'idle')
    expect(u.logs.filter(l => l.startsWith('the hooks module is back')).length).toBe(1)
    expect(u.hand(item('5', [11]))).toEqual([arr(key('5', 11))])
    u.call([key('5', 11)])
    expect(u.resent).toEqual([])

    // An earlier server's event stays kept through the absence, and goes 30 s
    // after the return, not at it.
    const v = setup({ record: [recordEvent(key('5', 40), [{ update_id: 80, message_id: '40' }])] })
    v.call([key('5', 9)], 'running')
    v.pass(ABSENT_MS + 60_000)
    expect(v.logs.filter(l => l.startsWith('the hooks module is absent')).length).toBe(1)
    expect(v.tr.kept().map(k => k.key.message_id)).toEqual(['40'])
    v.call([], 'idle')
    v.pass(IDLE_MS - 1000)
    expect(v.replayed).toEqual([])
    v.pass(1000)
    expect(v.replayed.map(l => l.update_id)).toEqual([80])
  })

  test('12. with no report yet, a copy followed by 30 s without one stops the idle rule, logged once; a later report turns it back on', () => {
    const s = setup()
    s.call([], 'idle')
    s.hand(item('5', [1]))
    s.pass(IDLE_MS)
    expect(s.resent.length).toBe(1)
    s.pass(IDLE_MS)
    expect(s.logs.filter(l => l.includes('the idle rule stops')).length).toBe(1)
    s.hand(item('5', [2]))
    s.pass(2 * IDLE_MS)
    expect(s.resent.length).toBe(1)
    s.call([key('5', 1)])
    expect(s.logs.some(l => l.includes('the idle rule is on again'))).toBe(true)
    s.pass(1000)
    expect(s.resent.map(i => i.meta.message_id)).toEqual(['1', '2'])
  })

  test('12. a copy the server refused sent nothing, so it starts no guard: with no report yet, a refused same-notification copy and a refused copy rebuilt from the record are each let go and logged as not sent in place of sent again, and a later event\'s idle copy still goes; a refused record member leaves no copy on its way, so a later hand-on of its update is this server\'s own event, sent again in its turn; a burst keeps the member that went, and logs each member that sent nothing with its reason, a stored update that holds no file included, one line per reason; a copy of an earlier server\'s event that went starts the guard, so with no report 30 s on the idle rule stops, logged once', () => {
    // The same notification.
    const s = setup({ refuse: c => 'meta' in c && c.meta.user_id === '7' ? 'its sender is no longer let in' : undefined })
    s.call([], 'idle')
    s.hand(item('7', [1]))
    s.pass(IDLE_MS)
    expect(s.resent).toEqual([])
    expect(s.tr.kept()).toEqual([])
    expect(s.logs.filter(l => l.includes('sent again'))).toEqual([expect.stringMatching(/^not sent again by the idle rule: update \d+ chat 7 message 1: its sender is no longer let in$/)])
    s.hand(item('5', [2]))
    s.pass(IDLE_MS)
    expect(s.resent.map(i => i.meta.message_id)).toEqual(['2'])
    expect(s.logs.some(l => l.includes('the idle rule stops'))).toBe(false)

    // Rebuilt from the record, its sender later let back in.
    let shut = true
    const r = setup({ record: [recordEvent(key('7', 3), [{ update_id: 900, message_id: '3' }])], refuse: c => shut && 'update_id' in c && c.update_id === 900 ? 'its sender is no longer let in' : undefined })
    r.call([], 'idle')
    r.pass(IDLE_MS)
    expect(r.replayed).toEqual([])
    expect(r.tr.kept()).toEqual([])
    expect(r.logs.filter(l => l.includes('sent again'))).toEqual(['not sent again by the idle rule: update 900 chat 7 message 3: its sender is no longer let in'])
    shut = false
    const late: Inbound = {
      ...item('7', [3], {}, { late: 'true' }),
      done: [{ line: 'late', update_id: 900, chat_id: '7', message_id: '3', kind: 'voice', arrived: T0, queued: 0, handed: T0, outcome: 'transcribed' }],
    }
    r.hand(late)
    expect(r.tr.kept().map(k => [k.updateIds, k.sentAgain, k.own])).toEqual([[[900], false, true]])
    r.pass(IDLE_MS)
    expect(r.resent.map(i => [i.meta.message_id, i.meta.late])).toEqual([['3', 'true']])

    // A burst of three: its first member refused, its second rebuilt from a
    // stored update that holds no file, each logged with its reason.
    const why: Record<number, string> = { 950: 'its sender is no longer let in', 951: 'the stored update holds no file' }
    const b = setup({
      record: [recordEvent(key('7', 5), [{ update_id: 950, message_id: '3' }, { update_id: 951, message_id: '4' }, { update_id: 952, message_id: '5' }])],
      refuse: c => 'update_id' in c ? why[c.update_id] : undefined,
    })
    b.call([], 'idle')
    b.pass(IDLE_MS)
    expect(b.replayed.map(l => l.update_id)).toEqual([952])
    expect(b.logs.filter(l => l.includes('sent again'))).toEqual([
      'not sent again by the idle rule: update 950 chat 7 message 5: its sender is no longer let in',
      'not sent again by the idle rule: update 951 chat 7 message 5: the stored update holds no file',
      'sent again by the idle rule through its handler: update 952 chat 7 message 5',
    ])
    expect(b.tr.kept().map(k => k.updateIds)).toEqual([[952]])

    // A copy of an earlier server's event that went starts the guard: with
    // still no report 30 s on, the idle rule stops, logged once.
    const g = setup({ record: [recordEvent(key('7', 6), [{ update_id: 960, message_id: '6' }])] })
    g.call([], 'idle')
    g.pass(IDLE_MS)
    expect(g.replayed.map(l => l.update_id)).toEqual([960])
    expect(g.logs.some(l => l.includes('the idle rule stops'))).toBe(false)
    g.pass(IDLE_MS)
    expect(g.logs.filter(l => l.includes('the idle rule stops')).length).toBe(1)
  })
})

describe('what is kept, and the key on a done line', () => {
  test('13. an item with no done seeds is never kept; a done line carries key only while the module is present and after the first report, three minutes with no call, read on the tracker\'s timer, taking it off; with no sign of life only the first two minutes are kept, and let go then; the 1,001st lets the oldest go with a log line; an earlier server\'s event stays with no sign of life and leaves at 24 hours', () => {
    const s = setup()
    s.hand({ content: 'a notice', meta: { chat_id: '5' } })
    expect(s.tr.kept()).toEqual([])
    expect(s.hand(item('5', [1]))).toEqual([undefined])
    s.call([key('5', 1)])
    expect(s.hand(item('5', [2]))).toEqual([arr(key('5', 2))])
    s.pass(ABSENT_MS)
    expect(s.logs.filter(l => l.startsWith('the hooks module is absent')).length).toBe(1)
    expect(s.hand(item('5', [3]))).toEqual([undefined])
    expect(s.tr.kept()).toEqual([])

    const g = setup()
    g.hand(item('5', [1]))
    g.pass(ANNOUNCE_MS - 1000)
    expect(g.tr.kept().length).toBe(1)
    g.pass(1000)
    expect(g.tr.kept()).toEqual([])
    g.hand(item('5', [2]))
    expect(g.tr.kept()).toEqual([])

    const cap = setup()
    for (let n = 1; n <= KEEP_CAP + 1; n++) cap.hand(item('5', [n]))
    expect(cap.tr.kept().length).toBe(KEEP_CAP)
    expect(cap.tr.kept()[0]!.key.message_id).toBe('2')
    expect(cap.logs.filter(l => l.includes('let go past the cap')).length).toBe(1)

    const e = setup({ record: [recordEvent(key('5', 40), [{ update_id: 80, message_id: '40' }])] })
    e.hand(item('5', [1]))
    e.pass(ANNOUNCE_MS + 1000)
    expect(e.tr.kept().map(k => k.key.message_id)).toEqual(['40'])
    e.pass(KEEP_MS - ANNOUNCE_MS - 2000)
    expect(e.tr.kept().length).toBe(1)
    e.pass(1000)
    expect(e.tr.kept()).toEqual([])
  })

  test('14. a same-notification copy keeps the item\'s own words of the owner, so deliver registers them at the copy\'s time; a copy through a handler is the handler\'s own item', () => {
    const s = setup()
    s.hand(item('5', [1], { ownWords: 'merge it' }))
    s.call([], 'idle')
    s.pass(IDLE_MS)
    expect(s.resent[0]!.ownWords).toBe('merge it')
    expect(s.resent[0]!.resend).toBeDefined()
    expect(s.resent[0]!.done!.every(d => d.handed === s.now())).toBe(true)
  })
})

describe('a copy takes the place of what it copies', () => {
  test('34. same-notification, handler and burst copies, reported in either order, leave nothing kept and nothing to send; a same-notification copy writes a hand-on line per update id with key; one whose event was reported first carries none; a copy keeps the place of its key\'s first notification, a burst member other than its last its own', () => {
    for (const order of ['original first', 'copy first']) {
      const s = setup()
      s.call([], 'idle')
      s.hand(item('5', [1]))
      s.call([key('5', 9)])
      s.pass(IDLE_MS)
      const copy = s.resent[0]!
      expect(s.hand(copy)).toEqual([arr(key('5', 1))])
      s.call([key('5', 1)])
      if (order === 'copy first') s.call([key('5', 1)])
      expect(s.tr.kept()).toEqual([])
      s.hand(item('5', [2]))
      s.call([key('5', 2)])
      s.pass(3 * IDLE_MS)
      expect(s.resent.length).toBe(1)
      expect(new Set(s.lines.map(l => JSON.stringify(l[1])))).toEqual(new Set([arr(key('5', 1)), arr(key('5', 2))].map(k => JSON.stringify(k))))
    }

    // Reported before the copy was handed: kept by nothing, no key.
    const r = setup()
    r.call([], 'idle')
    r.hand(item('5', [1]))
    r.call([key('5', 9)])
    r.pass(IDLE_MS)
    r.call([key('5', 1)])
    expect(r.hand(r.resent[0]!)).toEqual([undefined])
    expect(r.tr.kept()).toEqual([])

    // A handler copy of an earlier server's event, and a burst's two copies.
    const burst = recordEvent(key('5', 21), [{ update_id: 90, message_id: '20' }, { update_id: 91, message_id: '21' }])
    const h = setup({ record: [burst] })
    h.call([], 'idle')
    h.pass(IDLE_MS)
    expect(h.replayed.map(l => l.update_id)).toEqual([90, 91])
    const copyOf = (update_id: number, id: number) => ({ ...item('5', [id]), done: [{ line: 'done', update_id, chat_id: '5', message_id: String(id), kind: 'text', arrived: T0, queued: 0, handed: T0, outcome: 'delivered' }] })
    // This server's own event, handed after the burst and before its copies.
    h.hand(item('5', [30]))
    expect(h.hand(copyOf(90, 20))).toEqual([arr(key('5', 20))])
    expect(h.hand(copyOf(91, 21))).toEqual([arr(key('5', 21))])
    expect(h.tr.kept().map(k => [k.key.message_id, k.sentAgain])).toEqual([['21', true], ['30', false], ['20', true]])
    // The last message's copy holds the burst's place, before the event
    // handed between: its report sends that one nothing.
    h.call([key('5', 21)])
    expect(h.resent).toEqual([])
    // The first message's copy holds its own place, after the event handed
    // between: its report sends that one again at once.
    h.call([key('5', 20)])
    expect(h.resent.map(i => i.meta.message_id)).toEqual(['30'])
    expect(h.replayed.length).toBe(2)
    h.pass(3 * IDLE_MS)
    expect(h.replayed.length).toBe(2)
    expect(h.lines.map(l => [l[0], l[1][1]])).toEqual([[91, '21'], [90, '20']])
  })

  test('34. a same-notification copy of a first event handed while its file work still ran promises a late event only for the messages whose late event has not gone, read as the copy is built: a note whose late event went carries neither retrying_ids nor retrying_until, on the event or its line; of a burst of two photos still trying, one gone lists only the other, with its retrying_until, and both gone carry neither', () => {
    const until = (s: number) => T0 + s * 1000
    const trying = (chat: string, ids: number[], untils: number[]) => {
      const i = item(chat, ids, {}, { retrying_ids: ids.join(','), retrying_until: new Date(Math.max(...untils)).toISOString() })
      i.done = i.done!.map((d, n) => ({ ...d, kind: 'photo', outcome: 'photo missing', retrying_until: untils[n] }))
      return i
    }
    const copyOf = (gone: Set<number>, it: Inbound) => {
      const s = setup({ lateGone: id => gone.has(id) })
      s.call([], 'idle')
      s.hand(it)
      s.call([key(it.meta.chat_id!, 99)])
      s.pass(IDLE_MS)
      return s.resent[0]!
    }
    const note = trying('5', [1], [until(3600)])
    const noteId = note.done![0]!.update_id
    const gone = copyOf(new Set([noteId]), note)
    expect(gone.meta.retrying_ids).toBeUndefined()
    expect(gone.meta.retrying_until).toBeUndefined()
    expect(gone.done![0]!.retrying_until).toBeUndefined()
    const still = copyOf(new Set(), trying('5', [1], [until(3600)]))
    expect([still.meta.retrying_ids, still.meta.retrying_until, still.done![0]!.retrying_until]).toEqual(['1', new Date(until(3600)).toISOString(), until(3600)])

    const burst = trying('6', [10, 11], [until(3000), until(3600)])
    const [first, second] = burst.done!.map(d => d.update_id)
    const one = copyOf(new Set([second!]), burst)
    expect([one.meta.retrying_ids, one.meta.retrying_until]).toEqual(['10', new Date(until(3000)).toISOString()])
    expect(one.done!.map(d => d.retrying_until)).toEqual([until(3000), undefined])
    const again = trying('6', [10, 11], [until(3000), until(3600)])
    const both = copyOf(new Set(again.done!.map(d => d.update_id)), again)
    expect(first).not.toBe(again.done![0]!.update_id)
    expect([both.meta.retrying_ids, both.meta.retrying_until]).toEqual([undefined, undefined])
    expect(both.done!.map(d => d.retrying_until)).toEqual([undefined, undefined])
  })

  test('36. a report that matches no kept event closes the oldest awaiting event of the live record with its key, grouped as at start: the older of two edits alone, then the newer, and both entries of a burst', () => {
    const dir = mkdtempSync(join(tmpdir(), 'taken-'))
    made.push(dir)
    const file = join(dir, 'arrivals.jsonl')
    let t = T0
    const record = createArrivals(file, { now: () => t, log: () => {} })
    const s = setup({ awaiting: () => record.awaiting(), takenLine: (id, k) => record.taken(id, k) })
    // A report shows the module's reports work here, so done lines carry key.
    s.call([key('9', 1)])
    // Each item handed writes its start and done lines as the server does.
    const handWritten = (i: Inbound) => {
      for (const d of i.done!) record.start({ update_id: d.update_id }, T0, T0)
      const keys = s.hand(i)
      i.done!.forEach((d, n) => record.write({ ...d, ...(keys[n] ? { key: keys[n] } : {}) }))
    }
    const edit = (words: string) => item('5', [7], { content: words }, { edited: 'true' })
    const older = edit('v1'), newer = edit('v2')
    handWritten(older); handWritten(newer)
    handWritten(item('5', [10, 11]))
    for (let n = 100; n < 100 + KEEP_CAP; n++) handWritten(item('6', [n]))
    expect(s.tr.kept().some(k => k.key.chat_id === '5')).toBe(false)
    s.call([key('5', 7, { edited: 'true' })])
    expect(s.lines.map(l => l[0])).toEqual([older.done![0]!.update_id])
    expect(record.awaiting().filter(a => a.key[0] === '5').map(a => a.lines.length)).toEqual([1, 2])
    s.call([key('5', 7, { edited: 'true' })])
    expect(s.lines.map(l => l[0])).toEqual([older.done![0]!.update_id, newer.done![0]!.update_id])
    s.call([key('5', 11)])
    expect(record.awaiting().filter(a => a.key[0] === '5')).toEqual([])
    expect(s.lines.length).toBe(4)
  })
})

describe('when the tracker reads', () => {
  test('one timer, armed for the moment the next read falls due: the two-minute let-go, an idle deadline, the guard, the module\'s absence, the 24-hour let-go; none while nothing is due', () => {
    // An earlier server's event with no call: only its 24 hours.
    const d = setup({ record: [recordEvent(key('5', 40), [{ update_id: 80, message_id: '40' }])] })
    expect(d.armedAt()).toBe(T0 + KEEP_MS)

    const s = setup()
    expect(s.armedAt()).toBeUndefined()
    // Before the module's first call: the two-minute let-go.
    s.hand(item('5', [1]))
    expect(s.armedAt()).toBe(T0 + ANNOUNCE_MS)
    // The first call: the idle deadline, 30 s from it.
    s.pass(5000)
    s.call([])
    expect(s.armedAt()).toBe(T0 + 5000 + IDLE_MS)
    // A running turn: only the module's absence, three minutes after its
    // last call.
    s.call([], 'running')
    expect(s.armedAt()).toBe(T0 + 5000 + ABSENT_MS)
    // Idle again: the deadline counts from the turn's end.
    s.pass(5000)
    s.call([], 'idle')
    expect(s.armedAt()).toBe(T0 + 10_000 + IDLE_MS)
    // The copy goes at that moment, and the guard's 30 s follow it.
    s.pass(IDLE_MS)
    expect(s.resent.length).toBe(1)
    expect(s.armedAt()).toBe(T0 + 10_000 + 2 * IDLE_MS)
    // The guard stops the idle rule: only the module's absence.
    s.pass(IDLE_MS)
    expect(s.logs.filter(l => l.startsWith('the idle rule stops')).length).toBe(1)
    expect(s.armedAt()).toBe(T0 + 10_000 + ABSENT_MS)
    // With the module silent, its absence is read at that moment; then only
    // the event's 24 hours.
    s.pass(ABSENT_MS - 2 * IDLE_MS - 1)
    expect(s.logs.filter(l => l.startsWith('the hooks module is absent')).length).toBe(0)
    s.pass(1)
    expect(s.logs.filter(l => l.startsWith('the hooks module is absent')).length).toBe(1)
    expect(s.armedAt()).toBeUndefined()
    // Its call: the module is back, its absence three minutes on.
    s.call([], 'idle')
    expect(s.armedAt()).toBe(s.now() + ABSENT_MS)
    // Its report of a kept event closes it: only the absence is due.
    s.hand(item('5', [1]))
    s.call([key('5', 1)])
    expect(s.armedAt()).toBe(s.now() + ABSENT_MS)
    // A call that changes no deadline sets no new timer.
    const arms = s.arms()
    s.hand(item('5', [2]))
    s.call([])
    s.call([])
    expect(s.arms()).toBe(arms + 1)
  })
})

const made: string[] = []
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }) })
