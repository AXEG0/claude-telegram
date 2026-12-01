// What the plugin's hooks module (hooks/owner-words.ts) tells the server about
// the Telegram events the session really got: the scan of a row the
// conversation keeps, the rule that replaces a repeat's words, the module's
// word on whether a main-session turn runs, and the queue of reports.
//
// Claude Code sends each row the conversation keeps through the module's
// session.append hook before it is stored. A channel event becomes such a row
// by one of two doors: `prompt`, when it starts a turn, and `delivery`, when
// it is folded into a running turn. So a Telegram tag seen in a row of either
// door is an event the session kept, and the module reports its key to the
// server through the server's arrivals_taken tool. Every other door, and the
// `queue` call Claude Code makes on a prompt's text before the conversation
// keeps anything, reports nothing.
//
// A repeat, an event the server sent again while the session already held it,
// keeps its tag and every attribute, and has its words replaced by one line,
// only where the same row or the conversation as Claude Code lists it at that
// moment in its API form, the messages its next request is built from, holds
// a tag with the same key and the same words. The module keeps no picture of
// the conversation of its own: the keys it has met only say when to read it.
//
// This file holds only functions and factories, no state of its own and no
// mods API call: the entry module makes the one set of met keys, turn state
// and report queue, and makes every call.

import { channelTagSpans, keyId, keyOf, type Key } from '../tags.ts'

// The server's tool the module reports through.
export const TAKEN_TOOL = 'arrivals_taken'
// The words of a repeat the conversation already holds.
export const REPEAT_LINE = 'The Telegram plugin sent this event again; the conversation already holds it above, so nothing here is new.'
// The two doors a channel event's row comes by.
export const COUNTED_DOORS: readonly string[] = ['prompt', 'delivery']
// The sign of life at session.start: once a second until a call succeeds,
// for at most two minutes.
export const SIGN_OF_LIFE_EVERY_MS = 1000
export const SIGN_OF_LIFE_TRIES = 120
// The minute call: from session.start, for as long as the module is loaded,
// whether or not a call has succeeded, so the server can tell it is there.
export const PRESENCE_EVERY_MS = 60_000
// A met key older than this by its ts, against the newest met, leaves the set.
export const MET_KEEP_MS = 24 * 60 * 60 * 1000

export type Turn = 'running' | 'idle'
export type Tag = { key: Key; id: string; words: string }

// The tags of this plugin's server in a text, each with its key and words.
export function tagsIn(text: string): (Tag & { open: number; close: number })[] {
  const out: (Tag & { open: number; close: number })[] = []
  for (const span of channelTagSpans(text)) {
    const key = keyOf(span.attrs)
    if (!key) continue
    out.push({ key, id: keyId(key), words: text.slice(span.open, span.close), open: span.open, close: span.close })
  }
  return out
}

// Each text of a row's content that Claude reads as the row's own words: the
// content when it is text, else each text block, never a tool_result's.
function textBlocks(content: unknown): { text: string; at: number | undefined }[] {
  if (typeof content === 'string') return [{ text: content, at: undefined }]
  if (!Array.isArray(content)) return []
  const out: { text: string; at: number }[] = []
  content.forEach((b, i) => {
    if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string') out.push({ text: (b as { text: string }).text, at: i })
  })
  return out
}

// Every text the conversation's API form holds, a tool result's included:
// words there are words Claude reads too.
export function apiTexts(messages: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v == null) return
    if (typeof v === 'string') { out.push(v); return }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return }
    if (typeof v !== 'object') return
    const o = v as Record<string, unknown>
    if (typeof o.text === 'string') out.push(o.text)
    if (o.content !== undefined) walk(o.content, depth + 1)
  }
  if (Array.isArray(messages)) for (const m of messages) walk(m, 0)
  return out
}

// The key and words of every tag in those texts.
export function heldTags(texts: string[]): Set<string> {
  const out = new Set<string>()
  for (const t of texts) for (const tag of tagsIn(t)) out.add(`${tag.id}\n${tag.words}`)
  return out
}

// A row of the session.append event as the hook reads it: its door, its
// origin and its content.
export type Row = { door?: unknown; origin?: { kind?: unknown } | null; message?: { content?: unknown } | null }

export type Scan = {
  // Every key the row holds, in row order.
  keys: Key[]
  // Whether the repeat rule needs the conversation's API form for this row.
  needsRead: boolean
  // The row's new content with each repeat's words replaced, given what the
  // API form holds, or undefined when nothing is replaced.
  rewrite: (held: Set<string> | undefined) => unknown | undefined
}

// The scan of one row: undefined for a row of a door that is not counted.
export function scanRow(row: Row, met: { has: (id: string) => boolean }): Scan | undefined {
  if (typeof row.door !== 'string' || !COUNTED_DOORS.includes(row.door)) return undefined
  const content = row.message?.content
  const blocks = textBlocks(content).map(b => ({ ...b, tags: tagsIn(b.text) }))
  const keys = blocks.flatMap(b => b.tags.map(t => t.key))
  // Only a row Claude Code marks as a channel's is ever rewritten.
  const channel = row.origin?.kind === 'channel'
  if (!channel) return { keys, needsRead: false, rewrite: () => undefined }
  // A tag the same row settles: an earlier tag of the row with the same key
  // and words.
  const seen = new Set<string>()
  const inRow: boolean[][] = blocks.map(b => b.tags.map(t => {
    const id = `${t.id}\n${t.words}`
    const repeat = seen.has(id)
    seen.add(id)
    return repeat
  }))
  const needsRead = blocks.some((b, i) => b.tags.some((t, j) => !inRow[i]![j] && met.has(t.id)))
  return {
    keys,
    needsRead,
    rewrite(held) {
      let changed = false
      const texts = blocks.map((b, i) => {
        let text = b.text
        // From the last tag back, so each span still points where it did.
        for (let j = b.tags.length - 1; j >= 0; j--) {
          const t = b.tags[j]!
          if (!(inRow[i]![j] || held?.has(`${t.id}\n${t.words}`))) continue
          const lead = /^\s*/.exec(t.words)![0]
          const trail = t.words.length > lead.length ? /\s*$/.exec(t.words)![0] : ''
          text = text.slice(0, t.open) + lead + REPEAT_LINE + trail + text.slice(t.close)
          changed = true
        }
        return text
      })
      if (!changed) return undefined
      if (typeof content === 'string') return texts[0]
      const out = [...(content as unknown[])]
      blocks.forEach((b, i) => { if (b.at !== undefined) out[b.at] = { ...(out[b.at] as object), text: texts[i] } })
      return out
    },
  }
}

// The keys the module has met, in a counted row or in the seed it read at
// session.start: they say only when to read the conversation, never what it
// holds. A key older than a day by its ts, against the newest met, leaves.
export function createMet() {
  const keys = new Map<string, number>()
  let newest = -Infinity
  const time = (k: Key) => { const t = Date.parse(k.ts); return Number.isFinite(t) ? t : -Infinity }
  return {
    has: (id: string) => keys.has(id),
    add(key: Key): void {
      const t = time(key)
      keys.set(keyId(key), t)
      if (t > newest) {
        newest = t
        for (const [id, at] of keys) if (at < newest - MET_KEEP_MS) keys.delete(id)
      }
    },
    size: () => keys.size,
  }
}

// The main session's open turns, by turnId: a turn.start with no agentId adds
// its turn, and a turn.complete takes away the turn its turnId names, whatever
// its agentId, since only a main-session turn is ever added.
export function createTurns() {
  const open = new Set<unknown>()
  return {
    start(e: { turnId?: unknown; agentId?: unknown }): boolean {
      if (e.agentId !== undefined) return false
      open.add(e.turnId)
      return true
    },
    complete(e: { turnId?: unknown }): void { open.delete(e.turnId) },
    state: (): Turn => (open.size > 0 ? 'running' : 'idle'),
  }
}

// The keys still owed to the server, in row order: a call takes them all as
// it goes out, and a failed call gives them back ahead of any queued since.
export function createReports() {
  let owed: Key[] = []
  return {
    queue(keys: Key[]): void { owed.push(...keys) },
    take(): Key[] { const keys = owed; owed = []; return keys },
    giveBack(keys: Key[]): void { owed = [...keys, ...owed] },
    owed: () => [...owed],
  }
}
