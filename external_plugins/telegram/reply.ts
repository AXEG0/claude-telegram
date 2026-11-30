// What a Telegram message replies to, as meta for its <channel> tag: the
// replied message's id, its sender, its text (shortened), and the part the
// sender quoted, if any. Telegram sends these with the message; the Bot API
// keeps no history to look them up later.

import type { Message } from 'grammy/types'
import { quotablePlain, richOf } from './received.ts'

const TEXT_MAX = 300
const QUOTE_MAX = 500
const MEDIA = ['photo', 'video', 'animation', 'voice', 'audio', 'video_note', 'document', 'sticker', 'location', 'poll'] as const

// Meta values land inside the <channel> tag. Characters that could close the
// tag or forge an entry become lookalikes, lines are joined, and long text is
// cut at a code point.
export function metaText(s: string, max: number): string {
  const flat = s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[<>[\];"]/g, c => ({ '<': '‹', '>': '›', '[': '(', ']': ')', ';': ',', '"': "'" })[c]!)
  const points = [...flat]
  return points.length > max ? points.slice(0, max - 1).join('') + '…' : flat
}

// The words of the part the sender quoted: the quote's text, or, for a quote
// chosen from a rich message, whose text Telegram leaves empty, the plain
// words of its rich_texts, one element per quoted text, joined by a line feed
// that metaText turns into a space. The pinned types predate rich_texts, so
// it is read through a cast, as rich_message is.
function quoteText(msg: Message): string {
  const quote = msg.quote as (NonNullable<Message['quote']> & { rich_texts?: unknown }) | undefined
  if (!quote) return ''
  if (quote.text?.trim()) return quote.text
  return quote.rich_texts === undefined ? '' : quotablePlain(quote.rich_texts)
}

// A topic's number from a message: its message_thread_id, only when Telegram
// marks it a topic message, in a group with topics or a private chat with
// topics; a reply thread in a supergroup without topics carries a
// message_thread_id too, and is no topic. General carries none.
export function topicOf(msg: { message_thread_id?: number; is_topic_message?: boolean } | undefined): string | undefined {
  return msg?.is_topic_message === true && typeof msg.message_thread_id === 'number' && msg.message_thread_id > 0
    ? String(msg.message_thread_id) : undefined
}

// A topic name is 1 to 128 characters.
const TOPIC_NAME_MAX = 128

// The tag's topic attributes: the topic's number, and its name when known,
// cleaned as reply_to_text is, since any member allowed to create or rename a
// topic writes it. The name a creation or rename notice holds is the newest;
// else the record's name (known, see topics.ts); else the name of the topic's
// creation message the message replies to, which every message in a topic
// does, the topic's first name.
export function topicMeta(msg: Message | undefined, known?: string): Record<string, string> {
  const topic = topicOf(msg)
  if (!msg || topic === undefined) return {}
  const name = msg.forum_topic_created?.name ?? msg.forum_topic_edited?.name ?? known ?? msg.reply_to_message?.forum_topic_created?.name
  return { message_thread_id: topic, ...(name?.trim() ? { topic_name: metaText(name, TOPIC_NAME_MAX) } : {}) }
}

export function replyMeta(msg: Message | undefined, botUsername?: string): Record<string, string> {
  if (!msg) return {}
  // In a forum topic every message replies to the topic's first message.
  const reply = msg.reply_to_message?.forum_topic_created ? undefined : msg.reply_to_message
  const external = msg.external_reply
  const quote = quoteText(msg)
  if (!reply && !external && !quote.trim()) return {}

  const meta: Record<string, string> = {}
  const id = reply?.message_id ?? external?.message_id
  if (id != null) meta.reply_to_message_id = String(id)
  const from = reply?.from ?? (external?.origin.type === 'user' ? external.origin.sender_user : undefined)
  if (from) meta.reply_to_user = botUsername && from.username === botUsername ? 'this bot' : from.username ?? String(from.id)
  // A rich message carries no text: its plain form, captions and credits
  // included (see received.ts).
  const text = reply ? reply.text ?? reply.caption ?? richOf(reply)?.plain : undefined
  if (text?.trim()) meta.reply_to_text = metaText(text, TEXT_MAX)
  const target = (reply ?? external) as Record<string, unknown> | undefined
  const media = MEDIA.find(k => target?.[k] != null)
  if (media) meta.reply_to_kind = media
  if (quote.trim()) meta.reply_quote = metaText(quote, QUOTE_MAX)
  return meta
}
