// The key of a Telegram event as its channel tag carries it, read the same way
// by the server and by its hooks module: the chat, the message, its time and
// the marks that tell an edit, a late transcript, a reaction or a press from
// the message itself. Two events of one message differ in their marks, so each
// keeps a key of its own.
//
// The hooks module (hooks/owner-words.ts) imports this file, so it holds only
// functions and constants: no state, no Node APIs and no import of its own.

export const MARKS = ['edited', 'late', 'reaction', 'button'] as const
export type Key = { chat_id: string; message_id: string; ts: string } & Partial<Record<(typeof MARKS)[number], string>>

// A tag's key from its attributes, or none when it lacks the chat, the
// message or the time.
export function keyOf(meta: Record<string, string> | Map<string, string>): Key | undefined {
  const get = (k: string) => (meta instanceof Map ? meta.get(k) : meta[k])
  const chat_id = get('chat_id'), message_id = get('message_id'), ts = get('ts')
  if (!chat_id || !message_id || !ts) return undefined
  const key: Key = { chat_id, message_id, ts }
  for (const m of MARKS) {
    const v = get(m)
    if (v !== undefined) key[m] = v
  }
  return key
}

export const keyId = (k: Key) => JSON.stringify([k.chat_id, k.message_id, k.ts, ...MARKS.map(m => k[m] ?? null)])

// An attribute value as Claude Code escapes it, decoded.
export function decode(v: string): string {
  return v.replace(/&(amp|lt|gt|quot|apos);/g, (_, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n]!)
}

// Each channel tag of this plugin's server in a text, its attributes decoded.
export function channelTags(text: string): Map<string, string>[] {
  return channelTagSpans(text).map(t => t.attrs)
}

// Each channel tag of this plugin's server in a text, with where its opening
// ends, where its words end and where its closing ends: the words run from
// the opening's end to the first closing tag after it. A tag with no closing
// has no words of its own and ends at its opening.
export type TagSpan = { attrs: Map<string, string>; start: number; open: number; close: number; end: number }
export function channelTagSpans(text: string): TagSpan[] {
  const out: TagSpan[] = []
  for (const tag of text.matchAll(/<channel\s([^>]*)>/g)) {
    const attrs = new Map<string, string>()
    for (const m of tag[1]!.matchAll(/(\w+)="([^"]*)"/g)) attrs.set(m[1]!, decode(m[2]!))
    if (!/(^|:)telegram$/.test(attrs.get('source') ?? '')) continue
    const start = tag.index!
    const open = start + tag[0].length
    const close = text.indexOf('</channel>', open)
    out.push(close < 0 ? { attrs, start, open, close: open, end: open } : { attrs, start, open, close, end: close + '</channel>'.length })
  }
  return out
}

// A tag holds a key when it carries each of the key's attributes with the same
// value and none of the marks the key lacks.
export function holdsKey(attrs: Map<string, string>, key: Key): boolean {
  if (attrs.get('chat_id') !== key.chat_id || attrs.get('message_id') !== key.message_id || attrs.get('ts') !== key.ts) return false
  return MARKS.every(m => attrs.get(m) === key[m])
}

// A key in words: its message, its time and its mark.
export function describeKey(k: Key): string {
  const mark = k.edited ? ', an edit' : k.late ? ', a late transcript' : k.reaction ? `, reaction ${k.reaction}` : k.button ? `, press "${k.button}"` : ''
  return `message_id ${k.message_id} at ${k.ts}${mark}`
}
