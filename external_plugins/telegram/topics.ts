// The record of topics: in a group with topics, or a private chat with
// topics, every message belongs to a topic, which the Bot API names by
// message_thread_id, and no Bot API call lists a chat's topics or reads one.
// So the polling server keeps the names it sees in topics.json in the state
// folder: for each allowlisted chat, each topic's number, its name and where
// the name came from, when the topic was last seen, and whether it is closed.
//
// It learns from Telegram's notices of a topic's creation, rename, close and
// reopen, which every bot gets whatever its privacy mode, and from a
// delivered message that replies to its topic's creation message, which holds
// the topic's first name: that name fills the record only while it holds
// none, so it never undoes a rename. Each change from a notice carries the
// notice's own date, and the record keeps the date its name and its closed
// mark came from, so a notice dated before them changes nothing: two servers
// during a reload may write in either order. Never update_id, which Telegram
// picks at random after a week with no updates.
//
// Every change is one write: the lock on topics.lock, a fresh read of the
// file under it, the change, and the whole file through a temporary file
// named by this server's pid, owner-only. Any server on the state folder
// reads it, a send-only one included. A file that is not a record is moved
// aside with a log line and the record starts empty. At most TOPICS_PER_CHAT
// topics per chat, the least recently seen going first.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { lock } from './buttons.ts'

export const TOPICS_PER_CHAT = 1000

// The topic sentence of the server's instructions, and reply's topic
// argument, which says it whole, since a running session may see the argument
// before the sentence: a changed instructions text reaches it only after a
// compaction.
export const TOPIC_INSTRUCTIONS = 'In a chat with topics, the tag carries message_thread_id and, when known, topic_name: pass message_thread_id back with chat_id to answer in that topic, or omit it for General unless reply_to names a message in a topic; list_topics names a chat\'s known topics.'
export const TOPIC_ARGUMENT = 'The topic to send in: message_thread_id from the inbound <channel> tag, or a number list_topics gives. Omitted, the reply goes where Telegram puts its first message: General, unless reply_to names a message in a topic.'

// Where a topic's name came from: its creation notice, a rename notice, or a
// message replying to its creation message, whose name may be outdated.
export type NameSource = 'created' | 'edited' | 'message'
export type Topic = {
  name?: string
  source?: NameSource
  // The date, in seconds, of the notice the name came from; none for a name
  // from a message.
  named?: number
  // When a message or notice of the topic last came, in milliseconds.
  seen: number
  closed?: boolean
  // The date, in seconds, of the notice the closed mark came from.
  marked?: number
}
export type TopicRecord = Record<string, Record<string, Topic>>

// One thing the record learns about a topic of a chat.
export type Change =
  | { kind: 'created' | 'edited'; topic: string; name: string; date: number }
  | { kind: 'closed' | 'reopened'; topic: string; date: number }
  | { kind: 'message'; topic: string; name?: string }

const obj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
const opt = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v)
function validTopic(t: unknown): boolean {
  return obj(t) && num(t.seen) && opt(t.name, v => typeof v === 'string') && opt(t.source, v => v === 'created' || v === 'edited' || v === 'message')
    && opt(t.named, num) && opt(t.closed, v => typeof v === 'boolean') && opt(t.marked, num)
}
function validRecord(v: unknown): v is TopicRecord {
  return obj(v) && Object.values(v).every(chat => obj(chat) && Object.values(chat).every(validTopic))
}

// Applies one change to the record, at the time at.
export function apply(rec: TopicRecord, chat: string, change: Change, at: number, max = TOPICS_PER_CHAT): void {
  const topics = rec[chat] ??= {}
  const t = topics[change.topic] ??= { seen: at }
  t.seen = Math.max(t.seen, at)
  switch (change.kind) {
    case 'created':
    case 'edited':
      // A notice dated before the one the name came from changes nothing; one
      // within the same second is the later one written.
      if (t.named !== undefined && change.date < t.named) break
      t.name = change.name
      t.source = change.kind
      t.named = change.date
      break
    case 'closed':
    case 'reopened':
      if (t.marked !== undefined && change.date < t.marked) break
      t.closed = change.kind === 'closed'
      t.marked = change.date
      break
    case 'message':
      if (change.name !== undefined && t.name === undefined) {
        t.name = change.name
        t.source = 'message'
      }
      break
  }
  const ids = Object.keys(topics)
  if (ids.length > max) {
    ids.sort((a, b) => topics[a]!.seen - topics[b]!.seen)
    for (const id of ids.slice(0, ids.length - max)) delete topics[id]
  }
}

export function createTopics(opts: { file: string; lockFile: string; log?: (line: string) => void; now?: () => number; max?: number }) {
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  // The record as the file holds it: empty when there is none, and moved
  // aside, with a log line, when it is not a record.
  const read = (aside: boolean): TopicRecord => {
    let raw: string
    try {
      raw = readFileSync(opts.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
    try {
      const parsed = JSON.parse(raw)
      if (validRecord(parsed)) return parsed
    } catch {}
    if (aside) {
      try { renameSync(opts.file, `${opts.file}.corrupt-${Date.now()}`) } catch {}
      log('topics.json is unreadable, moved aside. Starting fresh.')
    }
    return {}
  }
  const write = (rec: TopicRecord): void => {
    const tmp = `${opts.file}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(rec) + '\n', { mode: 0o600 })
      renameSync(tmp, opts.file)
    } catch (err) {
      try { rmSync(tmp, { force: true }) } catch {}
      throw err
    }
  }
  return {
    // One change, under the lock, on a fresh read of the file.
    async learn(chat: string, change: Change): Promise<void> {
      const release = await lock(opts.lockFile)
      try {
        const rec = read(true)
        apply(rec, chat, change, now(), opts.max)
        write(rec)
      } finally {
        release()
      }
    },
    // A chat's topics as the file holds them now, with no lock; none when the
    // file cannot be read.
    of(chat: string): Record<string, Topic> {
      try {
        return read(false)[chat] ?? {}
      } catch {
        return {}
      }
    },
  }
}
export type Topics = ReturnType<typeof createTopics>

// The list list_topics returns for a chat: first the line on General and on
// what the record can know, so a tool answer the session cuts short drops only
// the oldest topics, then newest first each topic's number, its name cleaned
// for one line, marked when only its name at creation is known, when it was
// last seen and whether it is closed.
export function topicList(topics: Record<string, Topic>, clean: (name: string) => string): string {
  const rows = Object.entries(topics).sort(([, a], [, b]) => b.seen - a.seen).map(([id, t]) => {
    const name = t.name === undefined ? 'name unknown' : `"${clean(t.name)}"${t.source === 'message' ? ' (name at creation, a later rename may be unseen)' : ''}`
    return `message_thread_id ${id}: ${name}, last seen ${new Date(t.seen).toISOString()}${t.closed ? ', closed' : ''}`
  })
  return [
    'A message sent with no message_thread_id goes to General. The list holds only the topics this bot has seen since its record began.',
    ...(rows.length ? rows : ['No topics seen in this chat.']),
  ].join('\n')
}
