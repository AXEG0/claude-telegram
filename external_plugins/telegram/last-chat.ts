// The private chat that last wrote to the bot: typing for a turn no message
// started, and the live subagents and shells message, go there. The server
// that polls the bot keeps it in memory and in last-chat.json in the state
// folder, so a server that starts later, after a restart or a release roll,
// serves the same chat before anyone writes.
//
// The file holds the chat, in a chat with topics the topic of the event that
// set it, which typing for a turn no message started goes to, whether its
// person is a bot (Telegram's is_bot on
// the sender of the event that set it), the polling bot's own user id as
// getMe names it, and that event's update id and sent time, as the record of
// arrivals defines sent for each kind (see arrivals.ts). Four events move the
// chat: a message, an edit, a reaction once handed on and an answer-button
// press once handed on, each in a private chat only. A move writes the file,
// through a temp file named for the process and a rename, mode 0600, whenever
// a field changes; a failed write leaves one log line, and the chat stays
// served from memory.
//
// A live event always moves the chat. An event handed in again, such as the
// replay at start of an entry the record of arrivals left unfinished, moves it
// only when this server serves no chat, when the served record's own event is
// 24 hours old or older, or when its update id is greater than the served
// record's: Telegram numbers updates in order, so an older event never moves
// the chat off a newer writer.
//
// At the first poll's start, once getMe has named the bot and before the
// replay, the polling server reads the file once and serves the chat it names
// while the record is this bot's and the access file still lets that chat in.
// The chat served then keeps a mark until the chat first moves on this server.
// While it is marked and still served, a person's chat Telegram refuses (a
// 403, or a 400 saying the chat is not found) in answer to typing or to the
// subagents message's first send is served no longer: typing forgets it, and
// the file goes while it still names that chat, so the next restart starts
// with no chat.
//
// Once shutdown has begun nothing moves, and nothing is written or removed:
// the old server's shutdown runs beside the new server, and an event it
// handles then stays unfinished in the record of arrivals for a later
// server's replay.
//
// This file carries no dependencies beyond Node's.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'fs'

export const LAST_CHAT_FILE = 'last-chat.json'
// An event handed in again moves the chat over a served record whose own
// event is this old or older.
export const AGAIN_MS = 24 * 60 * 60 * 1000

export type LastChat = {
  chat_id: string
  // The topic of the event that set it, absent for the chat with no topic
  // and in a file written by a release that kept none.
  topic?: string
  is_bot: boolean
  bot_id: number
  update_id: number
  sent: number
}

// The event that moves the chat: its chat, whether its sender is a bot, its
// update id, its sent time, and whether it is handed in again.
export type Move = { chat_id: string; topic?: string; is_bot: boolean; update_id: number; sent: number; again: boolean }

export type LastChatIo = {
  read: (file: string) => string
  write: (file: string, data: string) => void
  rename: (from: string, to: string) => void
  remove: (file: string) => void
}

const realIo: LastChatIo = {
  read: file => readFileSync(file, 'utf8'),
  write: (file, data) => writeFileSync(file, data, { mode: 0o600 }),
  rename: (from, to) => renameSync(from, to),
  remove: file => rmSync(file, { force: true }),
}

// A private chat's id, the user's own: digits only.
const PRIVATE_CHAT = /^[1-9]\d*$/
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

// The record a file's text holds, or why it holds none.
export function parseLastChat(text: string): LastChat | { unreadable: string } {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { unreadable: 'not JSON' }
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { unreadable: 'not an object' }
  const r = v as Record<string, unknown>
  if (typeof r.chat_id !== 'string' || !PRIVATE_CHAT.test(r.chat_id)) return { unreadable: 'chat_id is not a private chat\'s id' }
  if (r.topic !== undefined && (typeof r.topic !== 'string' || !PRIVATE_CHAT.test(r.topic))) return { unreadable: 'topic is not a topic\'s number' }
  if (typeof r.is_bot !== 'boolean') return { unreadable: 'is_bot is not true or false' }
  for (const key of ['bot_id', 'update_id', 'sent'] as const) {
    if (!positive(r[key])) return { unreadable: `${key} is not a positive whole number` }
  }
  return { chat_id: r.chat_id, ...(typeof r.topic === 'string' ? { topic: r.topic } : {}), is_bot: r.is_bot, bot_id: r.bot_id as number, update_id: r.update_id as number, sent: r.sent as number }
}

export type Read = { kind: 'none' } | { kind: 'unreadable'; reason: string } | { kind: 'record'; record: LastChat }

// The file as it stands: none, unreadable with its reason, or its record.
export function readLastChat(file: string, io: LastChatIo = realIo): Read {
  let text: string
  try {
    text = io.read(file)
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return { kind: 'none' }
    return { kind: 'unreadable', reason: String(err) }
  }
  const parsed = parseLastChat(text)
  return 'unreadable' in parsed ? { kind: 'unreadable', reason: parsed.unreadable } : { kind: 'record', record: parsed }
}

// Whether Telegram's answer refuses the chat itself: a 403, as once its person
// has blocked the bot or deleted their account, or a 400 whose description
// says the chat is not found. Any other answer, a 400 about a message's
// content, a 429 or no answer at all, does not.
export function refusesChat(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const { error_code, description } = err as { error_code?: unknown; description?: unknown }
  if (error_code === 403) return true
  return error_code === 400 && typeof description === 'string' && description.includes('chat not found')
}

export const NO_CHAT_YET = 'no private chat has written yet: typing and the subagents message wait for one'
const WAIT = 'typing and the subagents message wait for a private chat to write'

export type LastChats = {
  // The chat served, or undefined.
  get(): string | undefined
  // The chat served with the topic its event came from, or undefined.
  place(): { chat: string; topic?: string } | undefined
  // An event moves the chat, under the order rule for one handed in again.
  set(move: Move): void
  // Reads the file and serves the chat it names when the record is this
  // bot's and admitted says the chat is let in, with one log line saying
  // which chat it serves or why it serves none; returns the record served.
  restore(botId: number, admitted: (chatId: string) => boolean): LastChat | undefined
  // Telegram's refusal of a send into the chat: ends serving the restored
  // person's chat while it is marked and still served. Whether it did.
  refused(chatId: string, err: unknown): boolean
  // Shutdown has begun: nothing moves, is written or is removed from now on.
  close(): void
}

export function createLastChats(opts: {
  file: string
  // The polling bot's own user id, once getMe has named it.
  botId: () => number | undefined
  log: (line: string) => void
  // Drops a chat from typing, once its restored chat is served no longer.
  forget?: (chatId: string) => void
  io?: LastChatIo
  now?: () => number
  pid?: number
}): LastChats {
  const io = opts.io ?? realIo
  const now = opts.now ?? Date.now
  const tmp = `${opts.file}.${opts.pid ?? process.pid}.tmp`
  // The record served, the one the file last took from this server, and the
  // chat restored at the first poll's start while it keeps its mark.
  let served: LastChat | undefined
  let written: LastChat | undefined
  let marked: string | undefined
  let closed = false

  const same = (a: LastChat | undefined, b: LastChat) => a !== undefined
    && a.chat_id === b.chat_id && a.topic === b.topic && a.is_bot === b.is_bot && a.bot_id === b.bot_id && a.update_id === b.update_id && a.sent === b.sent

  function write(record: LastChat): void {
    try {
      io.write(tmp, JSON.stringify(record) + '\n')
      io.rename(tmp, opts.file)
      written = record
    } catch (err) {
      try { io.remove(tmp) } catch {}
      opts.log(`${LAST_CHAT_FILE} not written, the chat stays served from memory: ${err}`)
    }
  }

  return {
    get: () => served?.chat_id,
    place: () => served && { chat: served.chat_id, ...(served.topic !== undefined ? { topic: served.topic } : {}) },
    set(move) {
      if (closed) return
      if (move.again && served && now() - served.sent < AGAIN_MS && move.update_id <= served.update_id) return
      marked = undefined
      const bot_id = opts.botId()
      const record: LastChat = { chat_id: move.chat_id, ...(move.topic !== undefined ? { topic: move.topic } : {}), is_bot: move.is_bot === true, bot_id: bot_id ?? 0, update_id: move.update_id, sent: move.sent }
      served = record
      // No bot named yet: nothing to bind the file to, so memory alone.
      if (bot_id === undefined || same(written, record)) return
      write(record)
    },
    restore(botId, admitted) {
      const read = readLastChat(opts.file, io)
      if (read.kind === 'none') {
        opts.log(NO_CHAT_YET)
        return undefined
      }
      if (read.kind === 'unreadable') {
        opts.log(`${LAST_CHAT_FILE} is unreadable (${read.reason}): ${WAIT}`)
        return undefined
      }
      const { record } = read
      if (record.bot_id !== botId) {
        opts.log(`${LAST_CHAT_FILE} was written under another bot: ${WAIT}`)
        return undefined
      }
      if (!admitted(record.chat_id)) {
        opts.log(`chat ${record.chat_id} last wrote but is no longer on allowFrom (or DM policy is disabled): ${WAIT}`)
        return undefined
      }
      served = record
      written = record
      marked = record.chat_id
      opts.log(`typing and the subagents message go to chat ${record.chat_id}, the private chat that last wrote before this server started${record.topic !== undefined ? `, typing in its topic ${record.topic}` : ''}`)
      return record
    },
    refused(chatId, err) {
      // The mark ends at the chat's first move, so a marked chat is still the
      // chat served.
      if (closed || marked !== chatId || served?.is_bot !== false) return false
      if (!refusesChat(err)) return false
      served = undefined
      marked = undefined
      opts.forget?.(chatId)
      // The file goes only while it still names that chat.
      const read = readLastChat(opts.file, io)
      let removed = false
      if (read.kind === 'record' && read.record.chat_id === chatId) {
        try {
          io.remove(opts.file)
          removed = true
          written = undefined
        } catch (e) {
          opts.log(`${LAST_CHAT_FILE} not removed: ${e}`)
        }
      }
      const { error_code, description } = err as { error_code?: unknown; description?: unknown }
      opts.log(`chat ${chatId}, kept from before this server started, was refused (${error_code}: ${description}): typing and the subagents message no longer go there${removed ? `, and ${LAST_CHAT_FILE} is removed` : ''}`)
      return true
    },
    close() {
      closed = true
    },
  }
}
