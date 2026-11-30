import { describe, expect, test } from 'bun:test'
import type { Message } from 'grammy/types'
import { replyMeta, topicMeta } from './reply.ts'

const user = (id: number, username?: string) => ({ id, is_bot: false, first_name: 'x', ...(username ? { username } : {}) })
const bot = { id: 7, is_bot: true, first_name: 'Helper', username: 'helper_bot' }
const chat = { id: 1, type: 'private' as const, first_name: 'x' }
const msg = (extra: Record<string, unknown>) => ({ message_id: 50, date: 0, chat, from: user(1, 'owner'), text: 'what about this?', ...extra }) as unknown as Message

describe('replyMeta', () => {
  test('nothing for a message that replies to nothing', () => {
    expect(replyMeta(msg({}), 'helper_bot')).toEqual({})
    expect(replyMeta(undefined)).toEqual({})
  })

  test('a reply to the bot: id, sender, text', () => {
    const m = msg({ reply_to_message: { message_id: 40, date: 0, chat, from: bot, text: 'Deploy is done.\nAll green.' } })
    expect(replyMeta(m, 'helper_bot')).toEqual({ reply_to_message_id: '40', reply_to_user: 'this bot', reply_to_text: 'Deploy is done. All green.' })
  })

  test('the part quoted, as well as the whole', () => {
    const m = msg({
      reply_to_message: { message_id: 40, date: 0, chat, from: user(2, 'peer'), text: 'one two three' },
      quote: { text: 'two', position: 4 },
    })
    expect(replyMeta(m)).toEqual({ reply_to_message_id: '40', reply_to_user: 'peer', reply_to_text: 'one two three', reply_quote: 'two' })
  })

  test('a reply to one of the bot\'s rich messages reads its blocks', () => {
    const rich = { blocks: [
      { type: 'heading', text: 'Status', size: 2 },
      { type: 'paragraph', text: ['path ', { type: 'cashtag', text: '$HOME', cashtag: 'HOME' }, ' ok'] },
      { type: 'table', cells: [[{ text: 'a' }, { text: 'b' }]] },
      { type: 'list', items: [{ label: '•', blocks: [{ type: 'paragraph', text: 'item' }] }] },
      { type: 'details', summary: 'More', blocks: [{ type: 'pre', text: 'echo hi' }] },
    ] }
    const m = msg({ reply_to_message: { message_id: 40, date: 0, chat, from: bot, rich_message: rich } })
    expect(replyMeta(m, 'helper_bot').reply_to_text).toBe('Status path $HOME ok a b item More echo hi')
  })

  const replyTextOf = (blocks: unknown[]) => replyMeta(msg({ reply_to_message: { message_id: 40, date: 0, chat, from: bot, rich_message: { blocks } } }), 'helper_bot').reply_to_text

  test('a reply to a rich message whose only text is a media caption reads the caption', () => {
    expect(replyTextOf([{ type: 'photo', photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }], caption: { text: 'the chart' } }])).toBe('the chart')
  })

  test('a reply to a rich message reads a quotation\'s credit', () => {
    expect(replyTextOf([{ type: 'blockquote', blocks: [{ type: 'paragraph', text: 'Be brief.' }], credit: 'A style guide' }])).toBe('Be brief. A style guide')
  })

  test('a reply to a 10.5 expandable quotation reads its words once', () => {
    expect(replyTextOf([{ type: 'expandable_blockquote', blocks: [{ type: 'paragraph', text: 'once' }], text: 'once' }])).toBe('once')
    expect(replyTextOf([{ type: 'expandable_blockquote', blocks: [{ type: 'paragraph', text: 'one' }, { type: 'paragraph', text: 'two' }], text: '' }])).toBe('one two')
  })

  test('a reply to media without a caption names its kind', () => {
    const m = msg({ reply_to_message: { message_id: 40, date: 0, chat, from: user(1, 'owner'), photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] } })
    expect(replyMeta(m)).toEqual({ reply_to_message_id: '40', reply_to_user: 'owner', reply_to_kind: 'photo' })
  })

  test('a reply to a message in another chat keeps its quote and sender', () => {
    const m = msg({ external_reply: { origin: { type: 'user', date: 0, sender_user: user(3, 'far') } }, quote: { text: 'that line', position: 0 } })
    expect(replyMeta(m)).toEqual({ reply_to_user: 'far', reply_quote: 'that line' })
  })

  test('text that could break the tag becomes lookalikes, and long text is cut', () => {
    const m = msg({ reply_to_message: { message_id: 40, date: 0, chat, from: user(2), text: 'a "b" <c> [d]; e' + 'ж'.repeat(400) } })
    const meta = replyMeta(m)
    expect(meta.reply_to_user).toBe('2')
    expect(meta.reply_to_text!.startsWith("a 'b' ‹c› (d), e")).toBe(true)
    expect([...meta.reply_to_text!].length).toBe(300)
    expect(meta.reply_to_text!.endsWith('…')).toBe(true)
  })

  test('a forum topic\'s first message is not a reply', () => {
    const m = msg({ reply_to_message: { message_id: 2, date: 0, chat, forum_topic_created: { name: 't', icon_color: 1 } } })
    expect(replyMeta(m)).toEqual({})
  })

  // A quote a person chose from a rich message: Telegram leaves its text
  // empty and sends the quoted texts in rich_texts, one element each.
  const richReply = { message_id: 40, date: 0, chat, from: bot, rich_message: { blocks: [{ type: 'paragraph', text: 'Deploy is done. the sentence the user highlighted' }] } }
  const richQuote = (rich_texts: unknown[], extra: Record<string, unknown> = {}) => ({ quote: { text: '', rich_texts, position: 0, is_manual: true }, ...extra })

  test('a quote from a rich message carries the words highlighted, beside the reply fields', () => {
    const m = msg({ reply_to_message: richReply, quote: { text: '', rich_texts: [' the sentence the user highlighted'], position: 199, is_manual: true } })
    expect(replyMeta(m, 'helper_bot')).toEqual({
      reply_to_message_id: '40', reply_to_user: 'this bot',
      reply_to_text: 'Deploy is done. the sentence the user highlighted',
      reply_quote: 'the sentence the user highlighted',
    })
  })

  test('a quote across two paragraphs gives both, with one space between', () => {
    const m = msg(richQuote(['end of the first paragraph.', 'Start of the second'], { reply_to_message: richReply }))
    expect(replyMeta(m, 'helper_bot').reply_quote).toBe('end of the first paragraph. Start of the second')
  })

  test('a quoted text of several pieces reads them with nothing between: a bold word, a custom emoji as its emoji, a formula as its source', () => {
    const pieces = ['costs ', { type: 'bold', text: 'about' }, ' ', { type: 'custom_emoji', custom_emoji_id: 'e1', alternative_text: '💰' }, ' or ', { type: 'mathematical_expression', expression: 'x^2' }, '.']
    expect(replyMeta(msg(richQuote([pieces], { reply_to_message: richReply })), 'helper_bot').reply_quote).toBe('costs about 💰 or x^2.')
  })

  test('a quoted spoiler gives its words, and a piece of a kind not known yet the text it holds', () => {
    expect(replyMeta(msg(richQuote([{ type: 'spoiler', text: 'hidden words' }], { reply_to_message: richReply }))).reply_quote).toBe('hidden words')
    expect(replyMeta(msg(richQuote([{ type: 'some_later_kind', text: 'kept words' }], { reply_to_message: richReply }))).reply_quote).toBe('kept words')
  })

  test('a quote from a rich message in another chat keeps its words and sender', () => {
    const m = msg(richQuote(['that line'], { external_reply: { origin: { type: 'user', date: 0, sender_user: user(3, 'far') } } }))
    expect(replyMeta(m)).toEqual({ reply_to_user: 'far', reply_quote: 'that line' })
  })

  test('a rich quote with neither a reply nor an external reply still gives its words', () => {
    expect(replyMeta(msg(richQuote(['alone'])))).toEqual({ reply_quote: 'alone' })
  })

  test('a long rich quote is cut at 500 code points and its tag breakers become lookalikes, as a plain quote\'s', () => {
    const meta = replyMeta(msg(richQuote(['a "b" <c> [d]; e' + 'ж'.repeat(600)], { reply_to_message: richReply })))
    expect(meta.reply_quote!.startsWith("a 'b' ‹c› (d), e")).toBe(true)
    expect([...meta.reply_quote!].length).toBe(500)
    expect(meta.reply_quote!.endsWith('…')).toBe(true)
  })

  test('a rich quote of nothing but spaces gives no quote', () => {
    expect(replyMeta(msg(richQuote(['  ', ' \n '], { reply_to_message: richReply })), 'helper_bot')).toEqual({
      reply_to_message_id: '40', reply_to_user: 'this bot', reply_to_text: 'Deploy is done. the sentence the user highlighted',
    })
    expect(replyMeta(msg(richQuote(['  ', ' \n '])))).toEqual({})
  })

  test('a quote whose text Telegram fills keeps that text, and a text of spaces gives way to its rich texts', () => {
    const m = msg({ reply_to_message: richReply, quote: { text: 'Deploy is done.', rich_texts: ['other words'], position: 0 } })
    expect(replyMeta(m).reply_quote).toBe('Deploy is done.')
    expect(replyMeta(msg({ reply_to_message: richReply, quote: { text: ' ', rich_texts: ['other words'], position: 0 } })).reply_quote).toBe('other words')
  })

  test('a reply to a rich message reads a custom emoji as its emoji and a button piece as its whole label', () => {
    const label = ['Merge ', { type: 'custom_emoji', custom_emoji_id: 'e2', alternative_text: '✅' }]
    const rich = { blocks: [{ type: 'paragraph', text: ['Ready ', { type: 'custom_emoji', custom_emoji_id: 'e1', alternative_text: '🚀' }, ' ', { type: 'button', button: { text: label, callback_data: 'merge' } }] }] }
    const m = msg({ reply_to_message: { message_id: 40, date: 0, chat, from: bot, rich_message: rich } })
    expect(replyMeta(m, 'helper_bot').reply_to_text).toBe('Ready 🚀 Merge ✅')
  })
})

describe('topicMeta', () => {
  const forum = { id: -1001, type: 'supergroup' as const, title: 'g', is_forum: true }
  const inTopic = (extra: Record<string, unknown>) => msg({ chat: forum, ...extra })

  test('a topic message gives its message_thread_id; General, and a reply thread in a supergroup without topics, give none', () => {
    expect(topicMeta(inTopic({ message_thread_id: 7, is_topic_message: true }))).toEqual({ message_thread_id: '7' })
    expect(topicMeta(inTopic({}))).toEqual({})
    expect(topicMeta(msg({ chat: { id: -1002, type: 'supergroup', title: 'g' }, message_thread_id: 7 }))).toEqual({})
    expect(topicMeta(undefined, 'Health')).toEqual({})
    expect(topicMeta(inTopic({}), 'Health')).toEqual({})
  })

  test('a known name gives topic_name, cleaned onto one line with lookalikes', () => {
    const m = inTopic({ message_thread_id: 7, is_topic_message: true })
    expect(topicMeta(m, 'Health')).toEqual({ message_thread_id: '7', topic_name: 'Health' })
    expect(topicMeta(m, 'a "b" <c> [d];\nnext')).toEqual({ message_thread_id: '7', topic_name: "a 'b' ‹c› (d), next" })
  })

  test('with no known name, the topic\'s creation message the message replies to names it; a creation or rename notice names its own', () => {
    const created = { message_id: 7, date: 0, chat: forum, forum_topic_created: { name: 'Jobs', icon_color: 0 } }
    expect(topicMeta(inTopic({ message_thread_id: 7, is_topic_message: true, reply_to_message: created }))).toEqual({ message_thread_id: '7', topic_name: 'Jobs' })
    expect(topicMeta(inTopic({ message_thread_id: 7, is_topic_message: true, reply_to_message: created }), 'Work')).toEqual({ message_thread_id: '7', topic_name: 'Work' })
    expect(topicMeta(inTopic({ message_thread_id: 7, is_topic_message: true, forum_topic_edited: { name: 'Newest' } }), 'Work'))
      .toEqual({ message_thread_id: '7', topic_name: 'Newest' })
    expect(topicMeta(inTopic({ message_thread_id: 7, is_topic_message: true, forum_topic_edited: { icon_custom_emoji_id: '' } }), 'Work'))
      .toEqual({ message_thread_id: '7', topic_name: 'Work' })
  })
})
