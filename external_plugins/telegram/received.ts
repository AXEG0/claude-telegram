// What a received message holds, read for Claude: a rich message's blocks in
// two forms, and the name of a message kind the server cannot show.
//
// A rich message (Bot API 10.1 on) carries rich_message.blocks and no text.
// One walk visits its blocks in Telegram's own order of quotable texts (the
// quote_rich_texts rule under ReplyParameters) and gives two forms of it:
//
// - The plain form: Telegram's own plain text of the message, its quotable
//   texts joined by line feeds (TextQuote's position rule). Anchors, dividers
//   and a buttons block give nothing. It serves reply context, a press's
//   opening words and a group's mention patterns.
// - The Markdown form: the GitHub Markdown that renders the blocks, as near as
//   they keep it, the form Claude writes a rich reply in. It is what Claude
//   gets as the message itself.
//
// Files in a rich message are numbered in the Markdown form in block order and
// listed in the same order for the tag; nothing downloads on arrival.
//
// The walk reads plain JSON, never grammY's types alone: a block or a piece of
// a kind it does not know is read by every text it holds, so a later Bot API
// loses no words.

import { fileListMeta } from './batch.ts'

// The plain words of rich content the bot receives: one RichText, such as a
// paragraph of a rich message replied to, or the texts of a quote a person
// chose from a rich message. Lenient on purpose: a piece of a kind this reader
// does not know reads as the text it holds, so a newer Bot API piece keeps
// its words, and a piece with no text reads as nothing while the rest stays.

type Piece = { type?: unknown; text?: unknown; alternative_text?: unknown; expression?: unknown; button?: { text?: unknown } | null }

// The plain form of one RichText: a string as itself; an array, a run of
// pieces, as their plain forms with nothing between; a custom emoji as its
// emoji; a formula as its source; an anchor as nothing; a button piece as its
// button's label, itself rich text; every other piece by the text it holds;
// any other value as nothing. Telegram counts a rich text the same way,
// custom emoji alternative text and formula source included.
export function richPlain(x: unknown): string {
  if (typeof x === 'string') return x
  if (Array.isArray(x)) return x.map(richPlain).join('')
  if (!x || typeof x !== 'object') return ''
  const piece = x as Piece
  switch (piece.type) {
    case 'custom_emoji': return typeof piece.alternative_text === 'string' ? piece.alternative_text : ''
    case 'mathematical_expression': return typeof piece.expression === 'string' ? piece.expression : ''
    case 'anchor': return ''
    case 'button': return richPlain(piece.button?.text)
    default: return richPlain(piece.text)
  }
}

// Quoted texts as one plain text: each through richPlain, joined by line
// feeds, Telegram's own rule for the plain text of a rich message's quotable
// texts. A quote from a rich message holds one element per quoted text, so a
// quote across two paragraphs reads as two lines, never glued. A value that is
// not a list reads as one text.
export function quotablePlain(texts: unknown): string {
  return Array.isArray(texts) ? texts.map(richPlain).join('\n') : richPlain(texts)
}

// A rich message's file, for the tag.
export type RichFile = { kind: string; file_id: string; name?: string; mime?: string; size?: number }
// A piece that may name the bot, for a group's mention check.
export type RichMention = { type: 'mention'; username: string } | { type: 'text_mention'; user?: { is_bot?: boolean; username?: string } }
export type RichReading = { markdown: string; plain: string; files: RichFile[]; mentions: RichMention[] }

type Node = Record<string, unknown>
const isNode = (x: unknown): x is Node => !!x && typeof x === 'object' && !Array.isArray(x)
const str = (x: unknown): string => typeof x === 'string' ? x : ''

// Filenames and titles are uploader-controlled. They land inside the <channel>
// notification — delimiter chars would let the uploader break out of the tag
// or forge a second meta entry.
export function safeName(s: string | undefined): string | undefined {
  return s?.replace(/[<>\[\]\r\n;]/g, '_')
}

// Inline code with as many backticks as it needs.
function code(s: string): string {
  if (!s) return ''
  const run = Math.max(0, ...[...s.matchAll(/`+/g)].map(m => m[0].length))
  const fence = '`'.repeat(run + 1)
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${s}${pad}${fence}`
}

const wrap = (mark: string, inner: string) => inner ? `${mark}${inner}${mark}` : ''

// The Markdown form of one RichText.
function inline(text: unknown): string {
  if (typeof text === 'string') return text
  if (Array.isArray(text)) return text.map(inline).join('')
  if (!isNode(text)) return ''
  switch (text.type) {
    case 'bold': return wrap('**', inline(text.text))
    case 'italic': return wrap('*', inline(text.text))
    case 'strikethrough': return wrap('~~', inline(text.text))
    case 'code': return code(richPlain(text.text))
    case 'spoiler': return wrap('||', inline(text.text))
    case 'marked': return wrap('==', inline(text.text))
    case 'url': {
      const label = inline(text.text)
      const url = str(text.url)
      return !url || richPlain(text.text) === url ? label : `[${label}](${url})`
    }
    case 'mathematical_expression': return `<tg-math>${str(text.expression)}</tg-math>`
    case 'custom_emoji': return str(text.alternative_text)
    case 'anchor': return ''
    case 'button': return isNode(text.button) ? button(text.button) : ''
    default: return inline(text.text)
  }
}

// A button's own text, a URL button's as a link.
function button(b: Node): string {
  const label = inline(b.text)
  return typeof b.url === 'string' && b.url ? `[${label}](${b.url})` : label
}

// The walk's state: the quotable texts in Telegram's order, and the files.
type Walk = { texts: unknown[]; files: RichFile[] }

// A block caption ({ text, credit }) as Markdown lines, its texts collected.
function caption(c: unknown, w: Walk): string[] {
  if (!isNode(c)) return []
  const lines: string[] = []
  if (c.text !== undefined) { w.texts.push(c.text); lines.push(inline(c.text)) }
  if (c.credit !== undefined) { w.texts.push(c.credit); lines.push(`— ${inline(c.credit)}`) }
  return lines.filter(Boolean)
}

const quoted = (md: string) => md.split('\n').map(l => l ? `> ${l}` : '>').join('\n')

// A list label that is a number or a letter keeps its place; any other, such
// as a bullet, reads as -.
function marker(item: Node): string {
  const label = str(item.label).trim()
  return /^(\d+|[A-Za-z]+)[.)]?$/.test(label) ? (/[.)]$/.test(label) ? label : `${label}.`) : '-'
}

const MEDIA: Record<string, string> = {
  photo: 'photo', video: 'video', animation: 'animation', audio: 'audio', voice_note: 'voice_note', document: 'document',
}

// The file a media block holds: a photo's largest size, which comes last.
function fileOf(type: string, b: Node): RichFile | undefined {
  const raw = type === 'photo' ? (Array.isArray(b.photo) ? b.photo.at(-1) : undefined) : b[MEDIA[type]!]
  if (!isNode(raw) || typeof raw.file_id !== 'string') return undefined
  const name = type === 'document' || type === 'audio' ? safeName(typeof raw.file_name === 'string' ? raw.file_name : undefined) : undefined
  return {
    kind: type,
    file_id: raw.file_id,
    ...(name ? { name } : {}),
    ...(typeof raw.mime_type === 'string' ? { mime: raw.mime_type } : {}),
    ...(typeof raw.file_size === 'number' ? { size: raw.file_size } : {}),
  }
}

// Nested blocks, a blank line between two, or a line break inside a list item.
function blocks(list: unknown, w: Walk, between = '\n\n'): string {
  return (Array.isArray(list) ? list : []).map(b => block(b, w)).filter(Boolean).join(between)
}

// A quotation's content: its nested blocks when it holds them, else its text.
// Bot API 10.5 writes an expandable quotation's blocks and beside them a copy
// of the words in text, so each is read once.
function quotation(b: Node, w: Walk): string {
  const lines: string[] = []
  if (Array.isArray(b.blocks) && b.blocks.length > 0) lines.push(blocks(b.blocks, w))
  else if (b.text !== undefined) { w.texts.push(b.text); lines.push(inline(b.text)) }
  if (b.credit !== undefined) { w.texts.push(b.credit); lines.push(`— ${inline(b.credit)}`) }
  return quoted(lines.filter(Boolean).join('\n'))
}

function table(b: Node, w: Walk): string {
  const out: string[] = []
  if (b.caption !== undefined) w.texts.push(b.caption)
  const rows = (Array.isArray(b.cells) ? b.cells : []).map(row => (Array.isArray(row) ? row : []).map(cell => {
    const text = isNode(cell) ? cell.text : undefined
    if (text !== undefined) w.texts.push(text)
    return inline(text).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
  }))
  const columns = Math.max(0, ...rows.map(r => r.length))
  if (columns > 0) {
    const line = (r: string[]) => `| ${Array.from({ length: columns }, (_, i) => r[i] ?? '').join(' | ')} |`
    out.push([line(rows[0]!), line(Array(columns).fill('---')), ...rows.slice(1).map(line)].join('\n'))
  }
  if (b.caption !== undefined && inline(b.caption)) out.push(inline(b.caption))
  return out.join('\n\n')
}

function list(b: Node, w: Walk): string {
  return (Array.isArray(b.items) ? b.items : []).filter(isNode).map(item => {
    const mark = marker(item)
    const box = item.has_checkbox ? (item.is_checked ? ' [x]' : ' [ ]') : ''
    const body = blocks(item.blocks, w, '\n')
    const [first = '', ...rest] = body.split('\n')
    // The item's further lines, a nested list's included, sit one level in.
    const indent = ' '.repeat(mark.length + 1)
    return [`${mark}${box}${first ? ` ${first}` : ''}`, ...rest.map(l => l ? indent + l : l)].join('\n')
  }).join('\n')
}

// A block of a kind the walk does not know: named, then every text, caption,
// credit, summary, cell, item and nested block it holds, in that order, its
// text and its blocks both read, as the two may hold different words.
function unknown(b: Node, w: Walk): string {
  const out = [`(${str(b.type) || 'block'})`]
  const text = (t: unknown) => { if (t !== undefined) { w.texts.push(t); out.push(inline(t)) } }
  text(b.text)
  if (isNode(b.caption) && b.caption.type === undefined) out.push(...caption(b.caption, w))
  else text(b.caption)
  text(b.credit)
  text(b.summary)
  if (Array.isArray(b.cells)) for (const row of b.cells) for (const cell of Array.isArray(row) ? row : []) if (isNode(cell)) text(cell.text)
  if (Array.isArray(b.items)) for (const item of b.items) if (isNode(item)) out.push(blocks(item.blocks, w))
  out.push(blocks(b.blocks, w))
  return out.filter(Boolean).join('\n')
}

function block(b: unknown, w: Walk): string {
  if (!isNode(b)) return ''
  const type = str(b.type)
  const text = () => { w.texts.push(b.text); return inline(b.text) }
  switch (type) {
    case 'paragraph':
    case 'footer':
      return text()
    case 'heading': {
      const size = Math.min(6, Math.max(1, Number(b.size) || 1))
      const t = text()
      return t ? `${'#'.repeat(size)} ${t}` : ''
    }
    case 'pre': {
      w.texts.push(b.text)
      const body = richPlain(b.text)
      const run = Math.max(2, ...[...body.matchAll(/`+/g)].map(m => m[0].length))
      const fence = '`'.repeat(run + 1)
      return `${fence}${str(b.language)}\n${body}\n${fence}`
    }
    case 'mathematical_expression':
      w.texts.push(str(b.expression))
      return `<tg-math>${str(b.expression)}</tg-math>`
    case 'divider': return '---'
    case 'anchor': return ''
    case 'list': return list(b, w)
    case 'blockquote':
    case 'expandable_blockquote':
    case 'pullquote':
      return quotation(b, w)
    case 'table': return table(b, w)
    case 'details': {
      w.texts.push(b.summary)
      return [`<details><summary>${inline(b.summary)}</summary>`, blocks(b.blocks, w), '</details>'].filter(Boolean).join('\n\n')
    }
    case 'collage':
    case 'slideshow':
      return [blocks(b.blocks, w), ...caption(b.caption, w)].filter(Boolean).join('\n')
    case 'map': {
      const at = isNode(b.location) ? `${b.location.latitude}, ${b.location.longitude}` : ''
      return [`(map: ${at})`, ...caption(b.caption, w)].join('\n')
    }
    case 'buttons': {
      const names = (Array.isArray(b.buttons) ? b.buttons : []).filter(isNode).map(button)
      return `(buttons: ${names.join(', ')})`
    }
    default: {
      if (!(type in MEDIA)) return unknown(b, w)
      const file = fileOf(type, b)
      let head = `(${type})`
      if (file) {
        w.files.push(file)
        head = `(file ${w.files.length}: ${type}${file.name ? ` ${file.name}` : ''})`
      }
      return [head, ...caption(b.caption, w)].join('\n')
    }
  }
}

// Every mention piece the texts hold, nested pieces and button labels
// included.
function mentionsIn(texts: unknown[]): RichMention[] {
  const out: RichMention[] = []
  const visit = (t: unknown): void => {
    if (Array.isArray(t)) return t.forEach(visit)
    if (!isNode(t)) return
    if (t.type === 'mention' && typeof t.username === 'string') out.push({ type: 'mention', username: t.username })
    if (t.type === 'text_mention') out.push({ type: 'text_mention', user: isNode(t.user) ? t.user as never : undefined })
    if (t.type === 'button' && isNode(t.button)) visit(t.button.text)
    visit(t.text)
  }
  texts.forEach(visit)
  return out
}

// A rich message read in both forms, with its files and mention pieces.
export function readRich(rich: unknown): RichReading {
  const w: Walk = { texts: [], files: [] }
  const markdown = blocks(isNode(rich) ? rich.blocks : undefined, w)
  return { markdown, plain: quotablePlain(w.texts), files: w.files, mentions: mentionsIn(w.texts) }
}

// The message's rich content read, or undefined when it holds none.
export function richOf(msg: unknown): RichReading | undefined {
  const rich = isNode(msg) ? msg.rich_message : undefined
  return isNode(rich) ? readRich(rich) : undefined
}

// A rich message's files on the tag, as a burst's files go: the first file's
// attachment_* keys, and with two or more files every id and every name in
// attachment_file_ids and attachment_names, in the numbers' order.
export function richFileMeta(files: RichFile[]): Record<string, string> {
  const first = files[0]
  if (!first) return {}
  return {
    attachment_kind: first.kind,
    attachment_file_id: first.file_id,
    ...(first.size != null ? { attachment_size: String(first.size) } : {}),
    ...(first.mime ? { attachment_mime: first.mime } : {}),
    ...(first.name ? { attachment_name: first.name } : {}),
    ...(files.length > 1 ? fileListMeta(files) : {}),
  }
}

// The Message fields that carry a message's content, in the order the Bot API
// 10.5 reference lists them; a message's kind is the first it holds.
export const CONTENT_FIELDS = [
  'rich_message', 'animation', 'audio', 'document', 'live_photo', 'paid_media', 'photo', 'sticker', 'story', 'video',
  'video_note', 'voice', 'widget', 'checklist', 'contact', 'dice', 'game', 'poll', 'venue', 'location',
  'new_chat_members', 'left_chat_member', 'chat_owner_left', 'chat_owner_changed', 'new_chat_title', 'new_chat_photo',
  'delete_chat_photo', 'group_chat_created', 'supergroup_chat_created', 'channel_chat_created',
  'message_auto_delete_timer_changed', 'migrate_to_chat_id', 'migrate_from_chat_id', 'pinned_message', 'invoice',
  'successful_payment', 'refunded_payment', 'users_shared', 'chat_shared', 'gift', 'unique_gift', 'gift_upgrade_sent',
  'connected_website', 'write_access_allowed', 'passport_data', 'proximity_alert_triggered', 'boost_added',
  'chat_background_set', 'checklist_tasks_done', 'checklist_tasks_added', 'community_chat_added',
  'community_chat_joined', 'community_chat_removed', 'direct_message_price_changed', 'forum_topic_created',
  'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened', 'general_forum_topic_hidden',
  'general_forum_topic_unhidden', 'giveaway_created', 'giveaway', 'giveaway_winners', 'giveaway_completed',
  'managed_bot_created', 'paid_message_price_changed', 'paid_messages_waived', 'poll_option_added',
  'poll_option_deleted', 'suggested_post_approved', 'suggested_post_approval_failed', 'suggested_post_declined',
  'suggested_post_paid', 'suggested_post_refunded', 'ton_wallet_transfer', 'video_chat_scheduled',
  'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited', 'web_app_data',
] as const

// The fields that place or describe a message rather than carry its content:
// every other field the reference lists, and the fields Telegram's Bot API
// server writes that the reference does not list and that carry no content
// (receiver_chat, and the forward fields the reference dropped in Bot API 7.0,
// which the server still writes before the content).
export const ENVELOPE_FIELDS = [
  'message_id', 'message_thread_id', 'direct_messages_topic', 'from', 'sender_chat', 'sender_boost_count',
  'sender_business_bot', 'sender_tag', 'receiver_user', 'ephemeral_message_id', 'date', 'guest_query_id',
  'business_connection_id', 'chat', 'forward_origin', 'is_topic_message', 'is_automatic_forward', 'reply_to_message',
  'external_reply', 'quote', 'reply_to_story', 'reply_to_checklist_task_id', 'reply_to_poll_option_id', 'via_bot',
  'guest_bot_caller_user', 'guest_bot_caller_chat', 'edit_date', 'has_protected_content', 'is_from_offline',
  'is_paid_post', 'media_group_id', 'author_signature', 'paid_star_count', 'text', 'entities', 'link_preview_options',
  'suggested_post_info', 'effect_id', 'caption', 'caption_entities', 'show_caption_above_media', 'has_media_spoiler',
  'reply_markup',
  'receiver_chat', 'forward_from', 'forward_from_chat', 'forward_sender_name', 'forward_from_message_id',
  'forward_signature', 'forward_date',
] as const

const CONTENT = new Set<string>(CONTENT_FIELDS)
const ENVELOPE = new Set<string>(ENVELOPE_FIELDS)

// The message's kind, as the Bot API's Message type names it: the first
// content field it holds, in the reference's order, never the order Telegram
// writes the fields in (it writes a venue's location first, and older forward
// fields before any content); else the first field it holds that neither list
// knows, in the order received, for a kind a later Bot API adds; else unknown.
// The server's aliases (new_chat_participant, user_shared, voice_chat_* and
// the rest) are in neither list, so the listed field beside each wins.
export function messageKind(msg: object): string {
  const m = msg as Record<string, unknown>
  const held = (k: string) => m[k] !== undefined && m[k] !== null
  for (const k of CONTENT_FIELDS) if (held(k)) return k
  for (const k of Object.keys(m)) if (held(k) && !CONTENT.has(k) && !ENVELOPE.has(k)) return k
  return 'unknown'
}
