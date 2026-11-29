// The server's own log: every line the server prints to stderr also lands in
// logs/server-<pid>.jsonl in the state folder, since Claude Code keeps a
// server's stderr only until it connects. Beside it, logs/calls-<pid>.jsonl
// holds the record of every Bot API call but a poll (see flood.ts), written by
// logCall, and a words line for each message a reply sent and for each text or
// caption edit_message wrote, written by logWords and read by readWords, never
// to stderr, and logs/text-<time>-<pid>-<n>.jsonl the saved copy of the words a
// call sent from text_files (see createCopy). Nothing happens at import.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { format } from 'util'
import { opening } from './reaction.ts'

// The opening words of the server log's lines that timeline.ts marks, after
// the server's own `telegram channel: ` prefix. Each writer writes through
// these, so the reader's words change with the writer's: deadline.ts's failed
// polls, server.ts's poll loop and shutdown, and bots.ts's chat opened by name.
export const POLL_FAILED = 'poll failed after '
export const CONFLICT = '409 Conflict'
export const POLLING_ERROR = 'polling error: '
export const SHUTTING_DOWN = 'shutting down'
export const OPENED_CHAT = 'opened chat '

// The line bots.ts writes once another bot's chat is opened by its name, and
// its reading: the chat's number and the name, lower-cased, or undefined for
// any other line.
export const openedChatLine = (id: string, name: string) => `${OPENED_CHAT}${id} by @${name}`
export function readOpenedChat(text: string): { id: string; name: string } | undefined {
  if (!text.startsWith(OPENED_CHAT)) return undefined
  const m = /^(-?\d+) by @([A-Za-z0-9_]+)$/.exec(text.slice(OPENED_CHAT.length))
  return m ? { id: m[1]!, name: `@${m[2]!.toLowerCase()}` } : undefined
}

const SERVER_BOUND = 1024 * 1024
const CALLS_BOUND = 16 * 1024 * 1024
const SHAPE = /\d{5,}:[A-Za-z0-9_-]{30,}/g

// One file per process and per kind: its own name, bound and ragged flag. Each
// record gets the envelope. A failed append is dropped and marks the file
// ragged, so the next record starts on a new line; the return says whether
// the record landed. Exported so a reader's tests rotate a file as the server
// does.
export function appender(dir: string, name: string, bound: number, version: string) {
  const file = join(dir, name)
  let ragged = false
  return (fields: object): boolean => {
    try {
      try { mkdirSync(dir, { mode: 0o700 }) } catch {}
      appendFileSync(file, `${ragged ? '\n' : ''}${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version, ...fields })}\n`, { mode: 0o600 })
    } catch { ragged = true; return false }
    ragged = false
    try { if (statSync(file).size > bound) renameSync(file, `${file}.1`) } catch {}
    return true
  }
}

// An Error prints as its name and message, then its stack's frames: never its
// own fields, since a grammY error's payload holds the message it tried to send.
function frames(err: Error): string[] {
  let stack: unknown
  try { stack = err.stack } catch {}
  return typeof stack === 'string' ? stack.split('\n').filter(l => /^\s+at /.test(l)) : []
}

function errorText(err: Error): string {
  let head: string
  try { head = String(err) } catch { head = 'Error' }
  return [head, ...frames(err)].join('\n')
}

// The call record's appender, made at setup; before it, a call line is
// written nowhere.
let appendCall: ((fields: object) => boolean) | undefined
// The call lines that failed to land since the last one that did.
let lost = 0

// One call's line, as the flood watch gives it. It goes to the file alone: no
// field can hold a secret, so nothing is masked. A line that lands carries how
// many before it did not, as lost.
export function logCall(line: object): void {
  if (appendCall === undefined) return
  if (appendCall(lost ? { ...line, lost } : line)) lost = 0
  else lost++
}

// The server log's mask, made at setup: the bot token, the speech-to-text key
// and any text shaped like a bot token become <masked>.
let mask: (t: string) => string = t => t

// The words line of one message a reply sent, or of one text or caption
// edit_message wrote: the chat as text, the message id, the opening of the
// text given, masked as the server log masks before the cut, so a token the
// cut would split is masked whole, and, for a reply's message, what it holds.
// It has no call. It goes through the call record's appender, so it takes the
// envelope, the ragged rule and the rotation, but never lost: a words line
// that cannot be written is dropped and counted nowhere, the server's own
// memory still holding the message. Before setup it is written nowhere.
export function logWords(chat: string | number, message_id: number, text: string, holds?: string): void {
  if (appendCall === undefined) return
  appendCall({ chat: String(chat), message_id, words: opening(mask(text)), ...(holds !== undefined ? { holds } : {}) })
}

// A words line: no call, and its words as text. Every reader of call lines
// passes it over, records.ts by this same rule.
export const isWords = (l: unknown): l is { at?: unknown; chat?: unknown; message_id?: unknown; words: string; holds?: unknown } =>
  !!l && typeof l === 'object' && (l as { call?: unknown }).call === undefined && typeof (l as { words?: unknown }).words === 'string'

export type WordsIo = {
  list: (dir: string) => string[]
  read: (file: string) => string
}
const realWordsIo: WordsIo = { list: dir => readdirSync(dir), read: file => readFileSync(file, 'utf8') }
const HOLDS = ['text', 'file', 'caption']

// A message's opening words and what it holds, from the words lines of every
// server's call record in the state folder: words from the newest words line
// for that chat and message id by at, a tie going to the line read last, and
// holds from the newest one holding it; either absent when no line holds it.
// For each pid the listing names, its live file is read before its .1, each
// by its name, so a rotation between the listing and the reads, or between
// the two reads, hides no line. Only a line naming the message id, by JSON's
// own "message_id":<id> followed by , or }, is parsed. Nothing read is kept.
export function readWords(dir: string, chat: string | number, message_id: number, io: Partial<WordsIo> = {}): { words?: string; holds?: string } {
  const { list, read } = { ...realWordsIo, ...io }
  const logs = join(dir, 'logs')
  let names: string[]
  try { names = list(logs) } catch { return {} }
  const pids = [...new Set(names.flatMap(n => /^calls-(\d+)\.jsonl(\.1)?$/.exec(n)?.[1] ?? []))]
  const asked = String(chat)
  const needle = `"message_id":${message_id}`
  const out: { words?: string; holds?: string } = {}
  let wordsAt = -Infinity, holdsAt = -Infinity
  for (const pid of pids) {
    for (const name of [`calls-${pid}.jsonl`, `calls-${pid}.jsonl.1`]) {
      let body: string
      try { body = read(join(logs, name)) } catch { continue }
      // A line holds one "message_id" key, so the search goes on from its end.
      for (let i = body.indexOf(needle); i >= 0;) {
        const end = body.indexOf('\n', i)
        const next = body[i + needle.length]
        if (next === ',' || next === '}') {
          let l: unknown
          try { l = JSON.parse(body.slice(body.lastIndexOf('\n', i) + 1, end < 0 ? body.length : end)) } catch {}
          if (isWords(l) && l.message_id === message_id && String(l.chat) === asked) {
            const parsed = typeof l.at === 'string' ? Date.parse(l.at) : NaN
            const t = Number.isNaN(parsed) ? -Infinity : parsed
            if (t >= wordsAt) { wordsAt = t; out.words = l.words }
            if (typeof l.holds === 'string' && HOLDS.includes(l.holds) && t >= holdsAt) { holdsAt = t; out.holds = l.holds }
          }
        }
        if (end < 0) break
        i = body.indexOf(needle, end)
      }
    }
  }
  return out
}

export function setupLog(stateDir: string): void {
  let version = 'unknown'
  try { version = String(JSON.parse(readFileSync(join(import.meta.dir, '.claude-plugin', 'plugin.json'), 'utf8')).version ?? 'unknown') } catch {}
  copiesAt = { dir: join(stateDir, 'logs'), version }
  const exact = [process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_STT_OPENAI_KEY].map(s => s?.trim()).filter((s): s is string => !!s && s.length >= 8)
  mask = (t: string) => exact.reduce((acc, s) => acc.split(s).join('<masked>'), t).replace(SHAPE, '<masked>')
  const append = appender(join(stateDir, 'logs'), `server-${process.pid}.jsonl`, SERVER_BOUND, version)
  appendCall = appender(join(stateDir, 'logs'), `calls-${process.pid}.jsonl`, CALLS_BOUND, version)
  const decoder = new TextDecoder()
  // Once stderr's far end has gone, a line still lands in the file and skips
  // only the stderr write, so a failed write never loops through the handlers.
  let failed = false
  process.stderr.on('error', () => { failed = true })
  const raw = process.stderr.write
  ;(process.stderr as any).write = function (chunk: any, encoding?: any, cb?: any) {
    const text = mask(typeof chunk === 'string' ? chunk : decoder.decode(chunk))
    append({ log: text.replace(/\n$/, '') })
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
    if (failed || process.stderr.destroyed) { if (cb) queueMicrotask(cb); return false }
    try { return raw.call(process.stderr, text, cb) } catch { return false }
  }
  const print = (...args: unknown[]) => {
    const parts = args.map(a => a instanceof Error ? errorText(a) : a)
    process.stderr.write(`${format(...(args[0] instanceof Error ? ['%s', ...parts] : parts))}\n`)
  }
  console.error = print
  console.warn = print
  // The process's warning printer. Bun 1.4 attaches its own as a 'warning'
  // listener, and Bun 1.3 prints only while no listener is attached, so this
  // one listener replaces the runtime's printer on both. It prints what Bun
  // 1.4's printer prints with --trace-warnings: the head, the frames, the detail.
  process.removeAllListeners('warning')
  process.on('warning', w => {
    const { code, detail } = w as { code?: unknown; detail?: unknown }
    const head = `(node:${process.pid}) ${code ? `[${code}] ` : ''}${errorText(w)}`
    process.stderr.write(`${head}${typeof detail === 'string' ? `\n${detail}` : ''}\n`)
  })
}

// The saved copies of the words sent. A reply or edit_message whose text comes
// from text_files writes logs/text-<time>-<pid>-<n>.jsonl: <time> when the call
// began, in UTC, as 20261110T091500123Z, the server's pid, and the call's
// number in this process, so no two calls share a file. It holds one line for
// each message Telegram accepted, or may have, with the envelope every log
// line carries, the tool, the chat, the message id, the Telegram method, and
// the text exactly as that call carried it, under the payload's own name:
// text (with parse_mode when one is set), markdown for a rich message, or
// caption. The chat is the one Telegram's answer names, where it names one,
// else the one the call asked for. A send whose outcome is unknown is marked
// delivery "unknown", with no message id, since Telegram gave none. Unlike the
// server log, a copy holds message text, nothing masked, where the call record
// holds only each message's opening, masked as the server log masks, so a copy
// takes the folder's owner-only rule. A call's first line first puts
// the server log's line for the call, naming its files and the copy's path,
// never the text, so the log names a copy exactly when a message went or may
// have, whether or not the copy can be written; once written, it deletes the
// oldest other copies until all of them fit in COPIES_MAX; the turn-end hook's
// week-old sweep of logs/ takes the rest. A line that cannot be written never
// stops the call: the answer says the words were not saved, and why.
export const COPIES_MAX = 64 * 1024 * 1024
const COPY_NAME = /^text-\d{8}T\d{9}Z-\d+-\d+\.jsonl$/
let copiesAt: { dir: string; version: string } | undefined
let copiesMade = 0

export type CopyLine = {
  method: string
  chat?: string
  message_id?: number
  delivery?: 'unknown'
  text?: string
  markdown?: string
  caption?: string
  parse_mode?: string
}
export type Copy = {
  path: string
  line(fields: CopyLine): void
  // What the call's answer says of its copy: its path; that the words, or
  // some of them, were not saved, and why; or nothing, when no message went.
  note(): string
}

// A copy for a call to chat that began at began, its text from the files
// files names (their paths, sizes and sha256s).
export function createCopy(tool: string, chat: string, began: Date, files: string): Copy {
  const at = copiesAt
  const name = `text-${began.toISOString().replace(/[-:.]/g, '')}-${process.pid}-${++copiesMade}.jsonl`
  const path = at ? join(at.dir, name) : name
  let lines = 0
  let failed: string | undefined
  let ragged = false
  let logged = false
  return {
    path,
    line(fields) {
      if (!logged) {
        logged = true
        process.stderr.write(`telegram channel: ${tool} to chat ${chat}: text from ${files}; its copy: ${path}\n`)
      }
      try {
        if (!at) throw new Error('the server log was never set up')
        try { mkdirSync(at.dir, { mode: 0o700 }) } catch {}
        appendFileSync(path, `${ragged ? '\n' : ''}${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version: at.version, tool, chat, ...fields })}\n`, { mode: 0o600 })
      } catch (err) {
        ragged = true
        if (failed === undefined) {
          failed = err instanceof Error ? err.message : String(err)
          process.stderr.write(`telegram channel: not all of the words sent were saved in ${path}: ${failed}\n`)
        }
        return
      }
      ragged = false
      if (lines++ === 0) pruneOldest(at!.dir, COPY_NAME, name, COPIES_MAX)
    },
    note() {
      if (failed === undefined) return lines ? `; the words sent are saved in ${path}` : ''
      return lines
        ? `; the words sent are saved in ${path}, but not all of them: ${failed}`
        : `; the words sent were not saved: ${failed}`
    },
  }
}

// The disk a file takes: the larger of its length and its blocks of 512 bytes,
// so a short file counts the block it fills, and a file system that reports
// no blocks for a tiny file, or fewer than its length for a compressed one,
// still counts its length.
export const diskOf = (st: { size: number; blocks: number }): number => Math.max(st.size, st.blocks * 512)

// Deletes the oldest files whose names match pattern, but the one named keep,
// until the rest fit in max, and returns the bytes left. Each file counts its
// length, or with disk on the disk it takes (diskOf). The saved copies of the
// words sent count their length against COPIES_MAX; the texts of messages
// received count their disk (see inbound-text.ts). Several servers share a
// folder, so a file gone meanwhile is skipped.
export function pruneOldest(dir: string, pattern: RegExp, keep: string, max: number, disk = false): number {
  let names: string[]
  try { names = readdirSync(dir).filter(n => pattern.test(n)) } catch { return 0 }
  const files = names.flatMap(n => {
    try {
      const st = statSync(join(dir, n))
      return [{ n, size: disk ? diskOf(st) : st.size, mtime: st.mtimeMs }]
    } catch { return [] }
  })
  let total = files.reduce((sum, f) => sum + f.size, 0)
  const oldest = files.filter(f => f.n !== keep).sort((a, b) => a.mtime - b.mtime || (a.n < b.n ? -1 : 1))
  for (const f of oldest) {
    if (total <= max) break
    try { rmSync(join(dir, f.n), { force: true }) } catch {}
    total -= f.size
  }
  return total
}
