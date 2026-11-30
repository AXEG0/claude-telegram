import { describe, expect, test } from 'bun:test'
import type { Message } from 'grammy/types'
import { batchGap, BOT_FILE_GAP_MS, createBatcher, FRAGMENT_GAP_MS, MAX_MESSAGES, MAX_WAIT_MS, mergeInbound, PHOTO_GAP_MS, TEXT_GAP_MS, type Inbound } from './batch.ts'
import { replyMeta } from './reply.ts'

function harness() {
  let t = 0
  let timers: { at: number; fn: () => void; id: number }[] = []
  let id = 0
  const out: Inbound[] = []
  const b = createBatcher({
    deliver: item => out.push(item),
    now: () => t,
    setTimer: (fn, ms) => { timers.push({ at: t + ms, fn, id: ++id }); return id },
    clearTimer: tid => { timers = timers.filter(x => x.id !== tid) },
  })
  const advance = (ms: number) => {
    const end = t + ms
    for (;;) {
      const next = timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      t = next.at
      timers = timers.filter(x => x !== next)
      next.fn()
    }
    t = end
  }
  return { b, out, advance }
}

const msg = (id: number, content: string, extra: Record<string, string> = {}): Inbound =>
  ({ content, meta: { chat_id: '1', message_id: String(id), user: 'owner', ts: `t${id}`, ...extra } })

describe('createBatcher', () => {
  test('a burst of texts goes out once, joined, with every id', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, 'first'), TEXT_GAP_MS)
    h.advance(200)
    h.b.handOn('k', 'c', msg(2, 'second'), TEXT_GAP_MS)
    h.advance(200)
    h.b.handOn('k', 'c', msg(3, 'third'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS - 1)
    expect(h.out).toEqual([])
    h.advance(1)
    expect(h.out).toEqual([{ content: 'first\nsecond\nthird', meta: { chat_id: '1', message_id: '3', user: 'owner', ts: 't3', message_ids: '1,2,3' } }])
  })

  test('a text after the gap starts a new batch, and a single message goes out as it came', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, 'one'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    h.b.handOn('k', 'c', msg(2, 'two'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out).toEqual([msg(1, 'one'), msg(2, 'two')])
  })

  test('the pieces of a split paste are glued back, waiting longer after a full piece', () => {
    const h = harness()
    const piece = 'x'.repeat(4096)
    h.b.handOn('k', 'c', msg(1, piece), FRAGMENT_GAP_MS)
    h.advance(1000)
    h.b.handOn('k', 'c', msg(2, 'tail'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual([piece + 'tail'])
  })

  test('a batch goes out at the latest MAX_WAIT_MS after its first message, or when full', () => {
    const h = harness()
    // Full at 12, it goes at once, without waiting for a 13th or the gap.
    for (let i = 1; i <= MAX_MESSAGES; i++) h.b.handOn('k', 'c', msg(i, `m${i}`), TEXT_GAP_MS)
    expect(h.out.length).toBe(1)
    expect(h.out[0]!.meta.message_ids!.split(',').length).toBe(MAX_MESSAGES)

    // Pieces 1400 ms apart never leave a 1500 ms gap; the batch closes at 7.5 s.
    const g = harness()
    for (let i = 1; i <= 8; i++) { g.b.handOn('k', 'c', msg(i, `m${i}`), FRAGMENT_GAP_MS); g.advance(1400) }
    g.advance(MAX_WAIT_MS)
    expect(g.out.map(o => o.meta.message_ids)).toEqual(['1,2,3,4,5,6', '7,8'])
  })

  test('photos join the batch, the first as image_path and all in image_paths', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, '(photo)', { image_path: '/in/a.jpg' }), PHOTO_GAP_MS)
    h.advance(400)
    h.b.handOn('k', 'c', msg(2, '(photo)', { image_path: '/in/b.jpg' }), PHOTO_GAP_MS)
    h.advance(100)
    h.b.handOn('k', 'c', msg(3, 'what are these?'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out).toEqual([{
      content: '(photo)\n(photo)\nwhat are these?',
      meta: { chat_id: '1', message_id: '3', user: 'owner', ts: 't3', message_ids: '1,2,3', image_path: '/in/a.jpg', image_paths: '/in/a.jpg,/in/b.jpg' },
    }])
  })

  test('a batch waits while the next message is still being prepared', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, '(photo)', { image_path: '/in/a.jpg' }), PHOTO_GAP_MS)
    h.advance(100)
    h.b.hold('k', 'c')
    h.advance(2000)
    expect(h.out).toEqual([])
    h.b.handOn('k', 'c', msg(2, '(photo)', { image_path: '/in/b.jpg' }), PHOTO_GAP_MS)
    h.advance(PHOTO_GAP_MS)
    expect(h.out.map(o => o.meta.message_ids)).toEqual(['1,2'])
  })

  test('anything else sends the batch first, then goes alone', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, 'listen to this'), TEXT_GAP_MS)
    h.b.handOn('k', 'c', msg(2, '(voice message)', { attachment_kind: 'voice', attachment_file_id: 'v1' }), undefined)
    expect(h.out).toEqual([msg(1, 'listen to this'), msg(2, '(voice message)', { attachment_kind: 'voice', attachment_file_id: 'v1' })])
  })

  test('another bot\'s files wait 3 s for the text sent after them, and go out with it as one message', () => {
    const h = harness()
    const doc = (id: number, name: string, extra: Record<string, string> = {}) =>
      msg(id, `(document: ${name})`, { attachment_kind: 'document', attachment_file_id: `f${id}`, attachment_name: name, ...extra })
    h.b.handOn('k', 'c', doc(1, 'a.txt'), BOT_FILE_GAP_MS)
    h.b.handOn('k', 'c', doc(2, 'b.txt'), BOT_FILE_GAP_MS)
    h.advance(BOT_FILE_GAP_MS - 1)
    expect(h.out).toEqual([])
    h.b.handOn('k', 'c', msg(3, 'both files attached'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => [o.content, o.meta.message_ids, o.meta.attachment_file_ids])).toEqual([
      ['(document: a.txt)\n(document: b.txt)\nboth files attached', '1,2,3', 'f1,f2'],
    ])
  })

  test('in a group, another sender\'s message sends the waiting batch first, so the chat keeps its order', () => {
    const h = harness()
    h.b.handOn('c:x', 'c', msg(1, 'x'.repeat(4096)), FRAGMENT_GAP_MS)
    h.advance(200)
    h.b.hold('c:y', 'c')
    expect(h.out.map(o => o.meta.message_id)).toEqual(['1'])
    h.b.handOn('c:y', 'c', msg(2, 'agreed'), TEXT_GAP_MS)
    h.b.handOn('d:x', 'd', msg(3, 'elsewhere'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.meta.message_id)).toEqual(['1', '2', '3'])
  })

  test('another sender\'s batch goes first even without a hold', () => {
    const h = harness()
    h.b.handOn('c:x', 'c', msg(1, '(photo)', { image_path: '/in/a.jpg' }), PHOTO_GAP_MS)
    h.b.handOn('c:y', 'c', msg(2, 'nice'), TEXT_GAP_MS)
    h.advance(PHOTO_GAP_MS)
    expect(h.out.map(o => o.meta.message_id)).toEqual(['1', '2'])
  })

  test('a message replying to another message than the batch\'s starts a new batch', () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, 'a', { reply_to_message_id: '10' }), TEXT_GAP_MS)
    h.b.handOn('k', 'c', msg(2, 'more on that'), TEXT_GAP_MS)
    h.b.handOn('k', 'c', msg(3, 'b', { reply_to_message_id: '20' }), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => [o.meta.message_ids ?? o.meta.message_id, o.meta.reply_to_message_id])).toEqual([['1,2', '10'], ['3', '20']])
  })

  // The forward's join key and the owner's own words (see owner-words.ts),
  // each item handed on through handOn, the batcher's one way in for a
  // message with a gap.
  const album = (id: number, origin: string, group = 'g1') =>
    ({ ...msg(id, '(photo)', { image_path: `/in/${id}.jpg`, forwarded_from: origin }), join: `${group}\n${origin}` })
  const mine = (id: number, words: string) => ({ ...msg(id, words), ownWords: words })

  test('an item whose join key differs from the waiting batch\'s sends that batch first, a keyless item after a forwarded album\'s and an album item after keyless ones alike', () => {
    const h = harness()
    h.b.handOn('k', 'c', mine(1, 'my text'), TEXT_GAP_MS)
    h.b.handOn('k', 'c', album(2, 'alice (user)'), PHOTO_GAP_MS)
    h.b.handOn('k', 'c', album(3, 'alice (user)'), PHOTO_GAP_MS)
    h.b.handOn('k', 'c', mine(4, 'sent while it downloaded'), TEXT_GAP_MS)
    h.advance(MAX_WAIT_MS)
    expect(h.out.map(o => [o.meta.message_ids ?? o.meta.message_id, o.meta.forwarded_from, o.ownWords])).toEqual([
      ['1', undefined, 'my text'],
      ['2,3', 'alice (user)', undefined],
      ['4', undefined, 'sent while it downloaded'],
    ])
  })

  test('two albums of one origin, or one album split across two origins, stay apart', () => {
    const h = harness()
    h.b.handOn('k', 'c', album(1, 'alice (user)', 'g1'), PHOTO_GAP_MS)
    h.b.handOn('k', 'c', album(2, 'alice (user)', 'g2'), PHOTO_GAP_MS)
    h.b.handOn('k', 'c', album(3, 'bob (user)', 'g2'), PHOTO_GAP_MS)
    h.advance(MAX_WAIT_MS)
    expect(h.out.map(o => [o.meta.message_id, o.meta.forwarded_from])).toEqual([['1', 'alice (user)'], ['2', 'alice (user)'], ['3', 'bob (user)']])
  })

  test('neither the join key nor own words reach the merged meta; the merged item joins the items\' own words in order, an item without them adding none', () => {
    const h = harness()
    h.b.handOn('k', 'c', mine(1, 'first'), TEXT_GAP_MS)
    h.b.handOn('k', 'c', msg(2, '(photo)', { image_path: '/in/2.jpg' }), PHOTO_GAP_MS)
    h.b.handOn('k', 'c', mine(3, 'third'), TEXT_GAP_MS)
    h.advance(MAX_WAIT_MS)
    expect(h.out.length).toBe(1)
    expect(h.out[0]!.ownWords).toBe('first\nthird')
    expect(Object.keys(h.out[0]!.meta)).not.toContain('ownWords')
    expect(Object.keys(h.out[0]!.meta)).not.toContain('join')
    expect(h.out[0]!.content).toBe('first\n(photo)\nthird')
  })

  test('items of one key join, and the reply key\'s rule still splits as before', () => {
    const h = harness()
    h.b.handOn('k', 'c', mine(1, 'a'), TEXT_GAP_MS)
    h.b.handOn('k', 'c', { ...mine(2, 'b'), meta: { ...msg(2, 'b').meta, reply_to_message_id: '10' } }, TEXT_GAP_MS)
    h.b.handOn('k', 'c', { ...mine(3, 'c'), meta: { ...msg(3, 'c').meta, reply_to_message_id: '20' } }, TEXT_GAP_MS)
    h.advance(MAX_WAIT_MS)
    expect(h.out.map(o => o.meta.message_ids ?? o.meta.message_id)).toEqual(['1,2', '3'])
  })

  // Each text built from a raw message through replyMeta, as the server
  // builds it: built for a text, and quoting for one quoting part of a rich
  // message, whose quote's text Telegram leaves empty, sending the quoted
  // words in rich_texts.
  const built = (id: number, content: string, extra: Record<string, unknown> = {}): Inbound => {
    const raw = { message_id: id, date: 0, chat: { id: 1, type: 'private' }, from: { id: 1, is_bot: false, first_name: 'Owner', username: 'owner' }, text: content, ...extra }
    return msg(id, content, replyMeta(raw as unknown as Message, 'helper_bot'))
  }
  const quoting = (id: number, content: string, words: string, replied: Record<string, unknown>): Inbound =>
    built(id, content, { quote: { text: '', rich_texts: [words], position: 0, is_manual: true }, ...replied })
  const richReply = { reply_to_message: { message_id: 40, date: 0, chat: { id: 1, type: 'private' }, from: { id: 7, is_bot: true, first_name: 'Helper', username: 'helper_bot' }, rich_message: { blocks: [{ type: 'paragraph', text: 'first part, second part' }] } } }
  // A message in another chat Telegram gives no id, as in a private chat.
  const farReply = { external_reply: { origin: { type: 'user', date: 0, sender_user: { id: 3, is_bot: false, first_name: 'Far', username: 'far' } } } }

  test('a burst whose first text quotes part of a rich reply goes as one message carrying that quote', () => {
    const h = harness()
    h.b.handOn('k', 'c', quoting(1, 'why this?', 'second part', richReply), TEXT_GAP_MS)
    h.b.handOn('k', 'c', built(2, 'and how long?'), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out).toHaveLength(1)
    expect(h.out[0]!.content).toBe('why this?\nand how long?')
    expect(h.out[0]!.meta).toMatchObject({ message_ids: '1,2', reply_to_message_id: '40', reply_to_user: 'this bot', reply_quote: 'second part' })
  })

  test('two quotes of different words from a rich message in another chat with no id go as two messages, each with its quote, and two of the same words join', () => {
    const h = harness()
    h.b.handOn('k', 'c', quoting(1, 'this one?', 'first part', farReply), TEXT_GAP_MS)
    h.b.handOn('k', 'c', quoting(2, 'or this?', 'second part', farReply), TEXT_GAP_MS)
    h.b.handOn('k', 'c', quoting(3, 'yes, this', 'second part', farReply), TEXT_GAP_MS)
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => [o.meta.message_ids ?? o.meta.message_id, o.meta.reply_quote, o.meta.reply_to_user])).toEqual([
      ['1', 'first part', 'far'],
      ['2,3', 'second part', 'far'],
    ])
    expect(h.out.every(o => o.meta.reply_to_message_id === undefined)).toBe(true)
  })

  test('flushChat sends every batch of the chat, and only that chat\'s', () => {
    const h = harness()
    h.b.handOn('c:x', 'c', msg(1, 'x said'), TEXT_GAP_MS)
    h.b.handOn('d:x', 'd', msg(3, 'elsewhere'), TEXT_GAP_MS)
    h.b.flushChat('c')
    expect(h.out.map(o => o.meta.message_id)).toEqual(['1'])
  })

  test('flushAll sends every waiting batch and waits for the sends', async () => {
    const sent: string[] = []
    const b = createBatcher({ deliver: async item => { await Bun.sleep(5); sent.push(item.meta.message_id!) } })
    b.handOn('a', 'c', msg(1, 'one'), TEXT_GAP_MS)
    b.handOn('b', 'd', msg(2, 'two'), TEXT_GAP_MS)
    await b.flushAll()
    expect(sent.sort()).toEqual(['1', '2'])
  })
})

describe('batchGap', () => {
  test('photos, documents and plain text batch, a bot\'s file waiting longest; voice, other files and a person\'s commands go alone', () => {
    for (const bot of [false, true]) {
      expect(batchGap({ text: 'hi', file: false, other: false, bot })).toBe(TEXT_GAP_MS)
      expect(batchGap({ text: 'x'.repeat(4096), file: false, other: false, bot })).toBe(FRAGMENT_GAP_MS)
      expect(batchGap({ text: '(voice message)', file: false, other: true, bot })).toBeUndefined()
    }
    // A photo, downloaded or not, and a document.
    expect(batchGap({ text: '(photo)', file: true, other: false, bot: false })).toBe(PHOTO_GAP_MS)
    expect(batchGap({ text: '(document: a.pdf)', file: true, other: false, bot: false })).toBe(PHOTO_GAP_MS)
    expect(batchGap({ text: '(document: a.pdf)', file: true, other: false, bot: true })).toBe(BOT_FILE_GAP_MS)
    expect(BOT_FILE_GAP_MS).toBe(3000)
    // A person's command goes alone; a bot's text starting with / is text.
    expect(batchGap({ text: '/compact', file: false, other: false, bot: false })).toBeUndefined()
    expect(batchGap({ text: '/tmp/out.json is attached', file: false, other: false, bot: true })).toBe(TEXT_GAP_MS)
  })
})

describe('mergeInbound', () => {
  test('keeps the first reply context, whichever message carries it', () => {
    const merged = mergeInbound([
      msg(1, 'a'),
      msg(2, 'b', { reply_to_message_id: '40', reply_to_user: 'this bot', reply_quote: 'q' }),
      msg(3, 'c', { reply_to_message_id: '41', reply_to_text: 'other' }),
    ])
    expect(merged.meta).toEqual({ chat_id: '1', message_id: '3', user: 'owner', ts: 't3', message_ids: '1,2,3', reply_to_message_id: '40', reply_to_user: 'this bot', reply_quote: 'q' })
  })

  test('a text and two files: the first file\'s attachment keys and none of the last one\'s, and every file\'s id and name in message order', () => {
    const merged = mergeInbound([
      msg(1, 'the report and its data'),
      msg(2, '(document: report,final.pdf)', { attachment_kind: 'document', attachment_file_id: 'f1', attachment_name: 'report,final.pdf' }),
      msg(3, '(document: file)', { attachment_kind: 'document', attachment_file_id: 'f2', attachment_size: '10', attachment_mime: 'text/csv' }),
    ])
    expect(merged).toEqual({
      content: 'the report and its data\n(document: report,final.pdf)\n(document: file)',
      meta: {
        chat_id: '1', message_id: '3', user: 'owner', ts: 't3', message_ids: '1,2,3',
        attachment_kind: 'document', attachment_file_id: 'f1', attachment_name: 'report,final.pdf',
        attachment_file_ids: 'f1,f2', attachment_names: 'report_final.pdf,',
      },
    })
    // One file: its keys, and no lists.
    const one = mergeInbound([msg(1, 'look'), msg(2, '(document: a.txt)', { attachment_kind: 'document', attachment_file_id: 'f2', attachment_name: 'a.txt' })])
    expect(one.meta).toEqual({ chat_id: '1', message_id: '2', user: 'owner', ts: 't2', message_ids: '1,2', attachment_kind: 'document', attachment_file_id: 'f2', attachment_name: 'a.txt' })
  })

  test('B1 joins every message\'s retrying_ids, the first\'s included when it is not the last, and keeps the latest retrying_until', () => {
    const retrying = (id: string, until: string) => ({ attachment_kind: 'photo', retrying_ids: id, retrying_until: until })
    const merged = mergeInbound([
      msg(1, '(photo)', retrying('1', '2026-11-30T16:00:00.000Z')),
      msg(2, '(photo)', { image_path: '/inbox/2.jpg' }),
      msg(3, '(photo)', retrying('3', '2026-11-30T16:00:05.000Z')),
      msg(4, 'what are these?'),
    ])
    expect(merged.meta.retrying_ids).toBe('1,3')
    expect(merged.meta.retrying_until).toBe('2026-11-30T16:00:05.000Z')
    expect(merged.meta.message_ids).toBe('1,2,3,4')
    // The first alone: its id, though the last message carries none.
    const first = mergeInbound([msg(1, '(photo)', retrying('1', '2026-11-30T16:00:00.000Z')), msg(2, 'and this')])
    expect(first.meta).toMatchObject({ retrying_ids: '1', retrying_until: '2026-11-30T16:00:00.000Z' })
    // None still being tried: neither key, the last message's included.
    const none = mergeInbound([msg(1, 'a'), msg(2, 'b')])
    expect(none.meta.retrying_ids).toBeUndefined()
    expect(none.meta.retrying_until).toBeUndefined()
  })
})

// The per-sender lane: a sender's messages reach the batcher in the order they
// came, whatever each one's file work takes, and nothing else waits for them.
describe('the per-sender lane', () => {
  const flushed = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  const deferred = () => {
    let resolve!: () => void, reject!: (err: unknown) => void
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  test('U1 a text from a sender whose earlier step is pending is handed on after it, in order', async () => {
    const h = harness()
    const work = deferred()
    h.b.inOrder('k', async () => { h.b.hold('k', 'c'); await work.promise; h.b.handOn('k', 'c', msg(1, '(voice message)'), undefined) })
    h.b.inOrder('k', () => { h.b.hold('k', 'c'); h.b.handOn('k', 'c', msg(2, 'after the note'), TEXT_GAP_MS) })
    h.advance(TEXT_GAP_MS * 3)
    expect(h.out).toEqual([])
    work.resolve()
    await flushed()
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual(['(voice message)', 'after the note'])
  })

  test('U3 while one sender\'s step is pending, another sender in the chat and one in another chat go out at their gap', async () => {
    const h = harness()
    const work = deferred()
    h.b.inOrder('c:A', async () => { h.b.hold('c:A', 'c'); await work.promise; h.b.handOn('c:A', 'c', msg(1, '(voice message)'), undefined) })
    h.b.inOrder('c:B', () => { h.b.handOn('c:B', 'c', msg(2, 'from B'), TEXT_GAP_MS) })
    h.b.inOrder('d:C', () => { h.b.handOn('d:C', 'd', msg(3, 'from C'), TEXT_GAP_MS) })
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual(['from B', 'from C'])
    work.resolve()
    await flushed()
    expect(h.out.map(o => o.content)).toEqual(['from B', 'from C', '(voice message)'])
  })

  test('U4 an item handed on alone for a sender whose lane is pending delivers at once', async () => {
    const h = harness()
    const work = deferred()
    h.b.inOrder('k', async () => { await work.promise; h.b.handOn('k', 'c', msg(1, '(voice message)'), undefined) })
    h.b.handOn('k', 'c', msg(2, '👍 on message 9'), undefined)
    expect(h.out.map(o => o.content)).toEqual(['👍 on message 9'])
    work.resolve()
    await flushed()
  })

  test('U5 a step that throws leaves the sender\'s next step running', async () => {
    const errors: unknown[] = []
    const out: Inbound[] = []
    const b = createBatcher({ deliver: item => out.push(item), onError: err => errors.push(err) })
    const work = deferred()
    b.inOrder('k', async () => { await work.promise })
    b.inOrder('k', () => { throw new Error('a broken step') })
    b.inOrder('k', () => { b.handOn('k', 'c', msg(3, 'still here'), undefined) })
    work.resolve()
    await flushed()
    expect(out.map(o => o.content)).toEqual(['still here'])
    expect(String(errors[0])).toContain('a broken step')
  })

  test('U6 on an idle lane a text is in the batcher, its gap timer armed, by the time inOrder returns', () => {
    const h = harness()
    h.b.inOrder('k', () => { h.b.hold('k', 'c'); h.b.handOn('k', 'c', msg(1, 'at once'), TEXT_GAP_MS) })
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual(['at once'])
  })

  test('U7 after flushAll nothing is handed on, a lane\'s message or an item alone after the chat\'s batches, and handOn says so, while batches formed before still go out', async () => {
    const h = harness()
    h.b.handOn('k', 'c', msg(1, 'formed before'), TEXT_GAP_MS)
    void h.b.flushAll()
    expect(h.out.map(o => o.content)).toEqual(['formed before'])
    expect(h.b.handOn('k', 'c', msg(2, 'after the stop'), TEXT_GAP_MS)).toBe(false)
    expect(h.b.handOn('k', 'c', msg(3, 'a note after the stop'), undefined)).toBe(false)
    // A reaction's or a press's hand-on, alone after every batch of the chat.
    expect(h.b.handOn('k', 'c', msg(4, '👍 on message 9'), undefined, true)).toBe(false)
    h.advance(MAX_WAIT_MS)
    expect(h.out.map(o => o.content)).toEqual(['formed before'])
  })

  test('U8 a text sent between two notes\' finishes waits for the second note', async () => {
    const h = harness()
    const n1 = deferred(), n2 = deferred()
    const note = (id: number, work: Promise<void>) => async () => { h.b.hold('k', 'c'); await work; h.b.handOn('k', 'c', msg(id, `note ${id}`), undefined) }
    h.b.inOrder('k', note(1, n1.promise))
    h.b.inOrder('k', note(2, n2.promise))
    h.advance(5000)
    n1.resolve()
    await flushed()
    h.advance(2000)
    h.b.inOrder('k', () => { h.b.hold('k', 'c'); h.b.handOn('k', 'c', msg(3, 'the text'), TEXT_GAP_MS) })
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual(['note 1'])
    h.advance(3000)
    n2.resolve()
    await flushed()
    h.advance(TEXT_GAP_MS)
    expect(h.out.map(o => o.content)).toEqual(['note 1', 'note 2', 'the text'])
  })
})
