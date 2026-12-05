// Never contact Telegram in subprocess tests, even if the shell has a token.
import { mock } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as grammy from 'grammy'
import { pollFetch } from '../deadline.ts'
import { BOT_CAPTION_MAX, captionLength, telegramClean, telegramTrim } from '../bots.ts'
import { PHOTO_MAX_BYTES } from '../photo.ts'
import { SENDS } from './sends.ts'
import { installed } from './timers.ts'
import { requestFields } from './uploads.ts'

// The byte count of each file an upload carries, by its field, kept beside
// the payload it was read into, never in it, so the log still shows each
// file as its name alone.
const uploadSizes = new WeakMap<object, Record<string, number>>()

// A file upload goes as a multipart stream; its fields are logged as text and
// each file as its name.
async function payloadOf(options?: RequestInit): Promise<Record<string, unknown>> {
  const stills = new Set<string>()
  const fields = await fieldsOf(options, stills)
  const out = attached(fields, stills)
  const sizes = uploadSizes.get(fields)
  if (sizes) uploadSizes.set(out, sizes)
  return out
}
// The fields of each payload whose file is a GIF of one picture, kept beside
// the payload rather than in it, so the log, and a rule's `has`, still read
// that file as `file:<name>` alone.
const stillGifs = new WeakMap<object, Set<string>>()
// The body is read by uploads.ts, which the live check's replay of Telegram
// reads it with too. A file part whose bytes are a GIF of one picture is
// named in `stills`.
async function fieldsOf(options: RequestInit | undefined, stills: Set<string>): Promise<Record<string, unknown>> {
  const read = await requestFields(options)
  uploadSizes.set(read.fields, read.sizes)
  for (const name of read.stills) stills.add(name)
  return read.fields
}
// grammY sends each file as a part of its own, named in the field that
// carries it as attach://<part>, an album's media included. The log shows the
// file in that field, and no part of its own. A field whose file is a GIF of
// one picture is kept in stillGifs.
function attached(form: Record<string, unknown>, stills: Set<string>): Record<string, unknown> {
  const parts = new Set<string>()
  const file = (v: unknown) => {
    if (typeof v !== 'string' || !v.startsWith('attach://')) return v
    const part = v.slice('attach://'.length)
    parts.add(part)
    return form[part]
  }
  const out: Record<string, unknown> = {}
  const still = new Set<string>()
  for (const [key, value] of Object.entries(form)) {
    out[key] = file(value)
    if (typeof value === 'string' && value.startsWith('attach://') && stills.has(value.slice('attach://'.length))) still.add(key)
  }
  if (still.size) stillGifs.set(out, still)
  if (typeof form.media === 'string') {
    const media = JSON.parse(form.media) as Record<string, unknown> | Record<string, unknown>[]
    out.media = Array.isArray(media) ? media.map(m => ({ ...m, media: file(m.media) })) : { ...media, media: file(media.media) }
  }
  for (const part of parts) delete out[part]
  return out
}

// The text Telegram would return in a chat's or a user's own fields (first
// name, bio, description), so a test can search every error for it.
const MARKER = 'text-telegram-returned'

type User = { id: number; is_bot: boolean; first_name?: string; username?: string }

// TELEGRAM_TEST_USERS maps a user id to the user getChatMember returns for
// that private chat, or to null for a lookup Telegram refuses; any other id is
// a person with no username.
const users = JSON.parse(process.env.TELEGRAM_TEST_USERS || '{}') as Record<string, User | null>

// TELEGRAM_TEST_CHATS shapes what Telegram answers about chats, by user id or
// username:
// - unopened: users whose getChatMember answers "chat not found" until a
//   getChat by a username they hold.
// - closed: users whose getChatMember answers "chat not found" even after that.
// - flood: users whose getChatMember answers 429, with retry_after in seconds.
// - second: a user's second username, which getChat and the sends resolve to
//   the user, while getChatMember gives the first.
// - refuse: usernames getChat refuses as "chat not found".
// - redirect: a username that answers another chat, in the sends and in
//   getChat, from its `from`-th send onward (1 or unset: from the start);
//   messages sent to it get their own ids from `ids` on.
// - hold: the answer to the `send`-th send of the process waits `ms`.
// - ids: every message the process sends gets its own id, from `ids` on, a
//   message to a username included, unless `redirect` numbers that username
//   itself; unset, every message gets the same id, as before.
// An album (sendMediaGroup) is one send: it counts once for `redirect`'s
// `from` and for `hold`. Its first message gets an id as any send does, and
// each other message the next one where ids are counted, else the same id.
type Chats = {
  unopened?: number[]
  closed?: number[]
  flood?: Record<string, number>
  second?: Record<string, string>
  refuse?: string[]
  redirect?: { username: string; to: number; from?: number; ids?: number }
  hold?: { send: number; ms: number }
  ids?: number
}
const chats = JSON.parse(process.env.TELEGRAM_TEST_CHATS || '{}') as Chats
let nextId = chats.ids

// TELEGRAM_TEST_RULES shapes Telegram's answers to calls: each rule matches a
// call by method, by `has` (texts all in the call's payload as JSON), and by
// `markup` (whether the call carries a keyboard), for its first `times`
// matches (every match, if unset), after letting its first `skip` matches
// pass as usual. A matched call reaches the fake `preMs` late, so a call
// sent after it can arrive first; its answer waits `holdMs`, then is `error`
// if set, else the usual answer, unless `drop` loses the connection after the
// fake applied the call and before it answers. The log marks a call a rule
// refuses with `refused`. With `lands`, the fake applies the call as usual and
// then answers `error`, as Telegram does when it took a send but its answer
// failed; the log marks it `answered`. `hang` never answers: the call ends
// only when its request's signal aborts, logged as aborted. `network` fails
// the connection with that error code before the call reaches the fake, as a
// refused connection does: logged as `failed`, never applied. With
// `uncaptioned`, a send goes as usual and its answer carries no caption, as
// if Telegram had kept none. A rich send or edit of paragraph blocks is
// answered with the message and the blocks it carried, which Telegram calls
// its rich_message; with `richless` the answer carries no rich_message, with
// `richCut` it keeps only that many UTF-8 bytes of the paragraphs' text, as
// Telegram cuts a long rich text without an error, and with `richEntities`
// each address, @mention, #hashtag and /command in a paragraph comes back as
// a typed piece, the paragraph's text a list of strings and pieces, as a live
// read of Telegram's own detection returned them. A call whose
// request's signal aborts rejects at the abort, as a real fetch does, whatever
// the fake was still doing for it, which runs on: a held poll (holdMs on
// getUpdates) aborted before its hold ends answers nothing, and with `keep`
// the round it would have answered with stays for the next poll, as Telegram
// keeps every update until a poll confirms it. The file host and
// the transcription endpoint (see
// TELEGRAM_TEST_FILES) obey rules too, under the methods `download` and
// `transcribe`: their `error` answers with error_code as the HTTP status and
// `body`, if set, as the raw body. Two fields serve the driven clock's own
// tests (fixtures/timers.ts) and nothing the plugin reads: answering a call
// it matches, `aroundMs` sets a timer of that many milliseconds by Bun's
// faked setTimeout as it stood before the clock's record wrapped it, a timer
// the record never sees, and `strayMs` sets one through the record and clears
// it by Bun's faked clearTimeout as it stood before, a timer the record keeps
// and Bun no longer holds.
type Rule = {
  method: string | string[]
  has?: string | string[]
  markup?: boolean
  skip?: number
  times?: number
  preMs?: number
  holdMs?: number
  drop?: boolean
  lands?: boolean
  hang?: boolean
  network?: string
  keep?: boolean
  error?: { error_code: number; description: string; parameters?: object }
  body?: string
  uncaptioned?: boolean
  richless?: boolean
  richCut?: number
  richEntities?: boolean
  aroundMs?: number
  strayMs?: number
  // Answers a send that names no topic as Telegram answers one it put in a
  // topic (topic: message_thread_id and is_topic_message), or in a reply
  // thread of a supergroup without topics (thread: message_thread_id alone).
  topic?: number
  thread?: number
}
const rules = (JSON.parse(process.env.TELEGRAM_TEST_RULES || '[]') as Rule[]).map(rule => ({ rule, seen: 0, used: 0 }))
function ruleFor(method: string, payload: Record<string, unknown>): Rule | undefined {
  const text = JSON.stringify(payload)
  for (const r of rules) {
    const { rule } = r
    if (![rule.method].flat().includes(method)) continue
    if (rule.has !== undefined && ![rule.has].flat().every(h => text.includes(h))) continue
    if (rule.markup !== undefined && (payload.reply_markup !== undefined) !== rule.markup) continue
    if (rule.times !== undefined && r.used >= rule.times) continue
    if (r.seen++ < (rule.skip ?? 0)) continue
    r.used++
    return rule
  }
  return undefined
}
let rounds = 0

// The senders of every update delivered from TELEGRAM_TEST_INBOUND.
const senders = new Map<number, User>()
// Unopened users a getChat by their username has opened.
const opened = new Set<number>()
let sends = 0
let redirectSends = 0
let redirectIds = 0

const lower = (s: string) => s.toLowerCase()
const redirect = chats.redirect && { ...chats.redirect, username: lower(chats.redirect.username) }
// Whether the redirected username answers the other chat by now.
const redirected = () => redirect !== undefined && redirectSends >= Math.max(1, redirect.from ?? 1)

// The user holding a username, in any case, among the test's users and the
// senders delivered so far.
function holder(username: string): User | undefined {
  const name = lower(username)
  for (const user of [...Object.values(users), ...senders.values()]) {
    if (!user) continue
    if (user.username && lower(user.username) === name) return user
    if (lower(chats.second?.[String(user.id)] ?? '') === name) return user
  }
  return undefined
}

const notFound = { ok: false, error_code: 400, description: 'Bad Request: chat not found' }

function member(userId: number): object {
  const flood = chats.flood?.[String(userId)]
  if (flood !== undefined) {
    return { ok: false, error_code: 429, description: `Too Many Requests: retry after ${flood}`, parameters: { retry_after: flood } }
  }
  if (chats.closed?.includes(userId)) return notFound
  if (chats.unopened?.includes(userId) && !opened.has(userId)) return notFound
  if (users[userId] === null) return { ok: false, error_code: 400, description: 'Bad Request: member not found' }
  const user = users[userId] ?? senders.get(userId) ?? { id: userId, is_bot: false }
  return { ok: true, result: { status: 'member', user: { ...user, first_name: MARKER } } }
}

function chat(chatId: unknown): object {
  const name = String(chatId)
  if (!name.startsWith('@')) return notFound
  const username = name.slice(1)
  if (chats.refuse?.some(r => lower(r) === lower(username))) return notFound
  const elsewhere = redirect && lower(username) === redirect.username && ((redirect.from ?? 1) <= 1 || redirected())
  const id = elsewhere ? redirect!.to : holder(username)?.id
  if (id === undefined) return notFound
  opened.add(id)
  return { ok: true, result: { id, type: 'private', username, first_name: MARKER, bio: MARKER, description: MARKER } }
}

// The chat a send went to: a numeric chat_id as that number, a username as
// its holder's id. Its message id is the same fixed one for every send, or
// the next of the redirect rule's own ids; `ids`, when set, numbers every
// other send (see answerCall).
function recipient(chatId: unknown): { id: number; message_id: number } | undefined {
  const to = String(chatId)
  if (!to.startsWith('@')) return { id: Number(to), message_id: 42 }
  if (redirect && lower(to.slice(1)) === redirect.username) {
    redirectSends++
    const message_id = redirect.ids === undefined ? 42 : redirect.ids + redirectIds++
    if (redirected()) return { id: redirect.to, message_id }
    const user = holder(to.slice(1))
    return user && { id: user.id, message_id }
  }
  const user = holder(to.slice(1))
  return user && { id: user.id, message_id: 42 }
}
// Whether the redirect rule numbers the messages sent to the chat itself.
function redirectNumbers(chatId: unknown): boolean {
  const to = String(chatId)
  return redirect?.ids !== undefined && to.startsWith('@') && lower(to.slice(1)) === redirect.username
}
// The id of an album's next message: the next of the counter that numbered
// its first, or the first's own where none counts.
function nextOf(chatId: unknown, first: number): number {
  if (redirectNumbers(chatId)) return redirect!.ids! + redirectIds++
  return nextId === undefined ? first : nextId++
}

function remember(updates: unknown[]): void {
  for (const u of updates as Record<string, { from?: User } | undefined>[]) {
    for (const item of [u.message, u.edited_message, u.callback_query]) {
      if (item?.from) senders.set(item.from.id, item.from)
    }
  }
}

const json = (body: object) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

// TELEGRAM_TEST_FILES maps a file id to the file Telegram holds for it: its
// path and its text as bytes. getFile answers a listed id with its path, and
// any other with true, as before. The file host serves a listed file, and the
// transcription endpoint answers "heard: " and the uploaded text. Every other
// URL a server fetches throws, so no test reaches a real host.
const files = JSON.parse(process.env.TELEGRAM_TEST_FILES || '{}') as Record<string, { path: string; text: string }>
const FILE_HOST = 'https://api.telegram.org/file/bot'
const TRANSCRIPTIONS = 'https://api.openai.com/v1/audio/transcriptions'
const logCall = (method: string, payload: Record<string, unknown>, extra: object = {}) =>
  appendFileSync(process.env.TELEGRAM_TEST_API_LOG!, JSON.stringify({ pid: process.pid, method, payload, at: Date.now(), ...extra }) + '\n')
async function ruled(method: string, payload: Record<string, unknown>, answer: () => Response): Promise<Response> {
  const rule = ruleFor(method, payload)
  logCall(method, payload, rule?.error ? { refused: rule.error.description } : {})
  if (rule?.holdMs) await Bun.sleep(rule.holdMs)
  if (rule?.error) return new Response(rule.body ?? rule.error.description, { status: rule.error.error_code })
  return answer()
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url.startsWith(FILE_HOST)) {
    const file_path = url.slice(FILE_HOST.length).split('/').slice(1).join('/')
    const file = Object.values(files).find(f => f.path === file_path)
    return ruled('download', { file_path }, () => file ? new Response(file.text) : new Response('Not Found', { status: 404 }))
  }
  if (url === TRANSCRIPTIONS) {
    const upload = (init?.body as FormData | undefined)?.get('file')
    const text = upload instanceof Blob ? await upload.text() : ''
    return ruled('transcribe', { file: text }, () => new Response(`heard: ${text}`))
  }
  throw new TypeError(`the test fixture refuses a fetch to ${url}`)
}) as typeof fetch

// Each taken entry in the button record, as its message and label, for each
// poll's log line; a record missing or unreadable holds none.
function taken(): string[] {
  try {
    const rec = JSON.parse(readFileSync(join(process.env.TELEGRAM_STATE_DIR!, 'buttons.json'), 'utf8')) as { entries: { message?: number; taken?: string }[] }
    return rec.entries.filter(e => e.taken !== undefined).map(e => `${e.message}:${e.taken}`)
  } catch {
    return []
  }
}

// A call that never answers: it ends when its request's signal aborts.
function hang(method: string, payload: Record<string, unknown>, signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise<never>((_, reject) => {
    const abort = () => {
      appendFileSync(process.env.TELEGRAM_TEST_API_LOG!, JSON.stringify({ pid: process.pid, method, payload, at: Date.now(), aborted: true }) + '\n')
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

// The update ids with a start line in the record, for each poll's log line;
// a record missing or unreadable holds none.
function started(): number[] {
  try {
    return readFileSync(join(process.env.TELEGRAM_STATE_DIR!, 'arrivals.jsonl'), 'utf8').split('\n')
      .flatMap(line => { try { const l = JSON.parse(line); return l.line === 'start' ? [l.update_id] : [] } catch { return [] } })
  } catch {
    return []
  }
}

// The next round of updates for this bot, taken: the round the test wrote to
// TELEGRAM_TEST_INBOUND, moved aside once read unless the poll's rule keeps
// it, and the bridge's updates for this server (bridgeUpdates). A round that
// cannot be moved aside, as in a folder the test made read-only, or that is
// not whole JSON yet, counts as none. Undefined when there is none.
function takeRound(keep: boolean): unknown[] | undefined {
  let out: unknown[] | undefined
  const inbound = process.env.TELEGRAM_TEST_INBOUND
  if (inbound && existsSync(inbound)) {
    try {
      const updates = JSON.parse(readFileSync(inbound, 'utf8'))
      if (!keep) renameSync(inbound, `${inbound}.${process.pid}.${++rounds}`)
      out = updates
      remember(updates as unknown[])
    } catch {}
  }
  const fromBridge = bridgeUpdates()
  if (fromBridge.length) {
    out = [...(out ?? []), ...fromBridge]
    remember(fromBridge)
  }
  return out
}

// Each long poll (a getUpdates carrying a timeout, which grammY's own closing
// getUpdates lacks) is held the way Telegram holds it: until a round of
// updates for the bot is written, by the test or by another server's send to
// this bot, the poll's timeout passes, or its request is cut. It looks for a
// round as it starts. On the driven clock (clock.ts) it holds one timer, at
// its timeout, and looks again only when a move of the clock wakes it
// (wakePolls), before the clock moves; on real time it looks every 10 ms. The
// hold races the request's abort signal, as a real fetch would: an aborted
// poll rejects, is logged as aborted and takes no round. A poll held to its
// timeout looks once more and is answered with what it finds, or nothing.
const DRIVEN = process.env.TELEGRAM_TEST_CLOCK_NOW !== undefined
const looks = new Set<() => void>()
export function wakePolls(): void {
  for (const look of [...looks]) look()
}
async function holdPoll(payload: Record<string, unknown>, signal: AbortSignal | null | undefined, keep: boolean): Promise<unknown[] | undefined> {
  const ms = Number(payload.timeout) * 1000
  const got = signal?.aborted ? 'aborted' as const : await new Promise<unknown[] | undefined | 'aborted'>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: unknown[] | undefined | 'aborted') => {
      if (timer !== undefined) clearTimeout(timer)
      looks.delete(look)
      signal?.removeEventListener('abort', aborted)
      resolve(value)
    }
    const look = () => { const round = takeRound(keep); if (round) finish(round) }
    const aborted = () => finish('aborted')
    const round = takeRound(keep)
    if (round || !(ms > 0)) return resolve(round)
    signal?.addEventListener('abort', aborted, { once: true })
    if (DRIVEN) {
      looks.add(look)
      timer = setTimeout(() => finish(undefined), ms)
      return
    }
    const end = Date.now() + ms
    const tick = () => {
      timer = undefined
      const round = takeRound(keep)
      if (round) return finish(round)
      if (Date.now() >= end) return finish(undefined)
      timer = setTimeout(tick, 10)
    }
    timer = setTimeout(tick, 10)
  })
  if (got === 'aborted') {
    appendFileSync(process.env.TELEGRAM_TEST_API_LOG!, JSON.stringify({ pid: process.pid, method: 'getUpdates', payload, at: Date.now(), aborted: true }) + '\n')
    throw signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  return got
}

// Telegram keeps a text message as the plugin's own rule keeps a caption,
// telegramTrim in bots.ts, and refuses a text message, or a text edit, that
// the rule leaves with nothing: an empty text with "message text is empty",
// which the Bot API server answers before TDLib sees it (its Client.cpp at
// e3e9dd8e, :12048-12050, for sendMessage and editMessageText alike), and
// any other with "text must be non-empty", where TDLib keeps a caption as no
// caption (MessageEntity.cpp:4513-4519 and :4574-4577). TDLib's blank check
// has no bound on the length (misc.cpp:256-258), so a blank text of any
// length is refused, as telegramTrim finds one blank at any length. Read: the
// live check's text cases (live-check.ts, 2026-11-26): a send kept '\tx\t'
// as 'x', 'a\x01b' as 'a b', and 'a\rb', 'a\u2028b' and 'a\u0333b' as 'ab',
// and refused ' \n \n ', ' \t\r ', a no-break space alone and U+200B alone
// with "text must be non-empty", as an edit refused ' \n ' and ' \t\r '. Code
// for the rest of the rule's characters in a text, which TDLib cleans and
// trims as it does a caption (fix_formatted_text). The two differences from
// Telegram named at the end of telegramTrim's comment hold for a text too.
// A text that is not well-formed UTF-16, such as one a cut left with half of
// a surrogate pair, is refused, so any cut that splits a pair fails the
// suite: grammY sends the lone half as a JSON escape, the Bot API server
// decodes it into bytes UTF-8 forbids, and TDLib refuses the text
// (MessageEntity.cpp:4566-4568 at f10611ee). Read: a text ending in U+D83D
// and one starting with U+DE00, each refused in these words (the live check,
// 2026-11-29).
const EMPTY_TEXT = { error_code: 400, description: 'Bad Request: message text is empty' }
const BLANK_TEXT = { error_code: 400, description: 'Bad Request: text must be non-empty' }
const NOT_UTF8_TEXT = { error_code: 400, description: 'Bad Request: strings must be encoded in UTF-8' }
const LONE_HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const textKept = telegramTrim
const textRefused = (method: string, payload: Record<string, unknown>) => {
  if ((method !== 'sendMessage' && method !== 'editMessageText') || typeof payload.text !== 'string') return undefined
  if (payload.text === '') return EMPTY_TEXT
  if (LONE_HALF.test(payload.text)) return NOT_UTF8_TEXT
  return textKept(payload.text) === '' ? BLANK_TEXT : undefined
}

// A caption as api.telegram.org keeps and counts it is the plugin's own rule,
// telegramTrim, telegramClean and captionLength in bots.ts, where each part
// names its evidence, so the fake cannot keep a rule the plugin has dropped.
// The two differences from Telegram named at the end of telegramTrim's comment
// hold for the fake too. A send or a caption edit whose caption is over 1024
// characters once cleaned and trimmed is refused, before the empty check, as
// TDLib counts it: a send with "message caption is too long", and an edit with
// "MEDIA_CAPTION_TOO_LONG", the words of Telegram's own server, as TDLib makes
// no length check on an edit (see captionLength). Read: a send refused 1025
// 'x' and 1025 U+1F600, and an edit 1025 U+1F600; the live check
// (live-check.ts, 2026-11-26) read the same refusal for a send of 1025
// no-break spaces, blank and over 1024, and for an album's first caption of
// 1025 'x', and read the words of the edit's. An animation's caption is
// counted by the same rule as a document's or a photo's.
const captionKept = telegramTrim

// An upload Telegram refuses for its bytes, whatever the call's other fields:
// a photo over PHOTO_MAX_BYTES (photo.ts), the size Telegram takes as a
// photo, and a file of no bytes, sent by any method. The words are TDLib's
// own, "File of size N bytes is too big for a photo; the maximum size is M
// bytes", M its constant of 10 times 2 to the 20th, and "File must be
// non-empty" (FileLoaderUtils.cpp), as the Bot API server hands them on, its
// first letter lowered; the live check's photo-over-bound and document-empty
// cases hold them to Telegram's.
const EMPTY_UPLOAD = { error_code: 400, description: 'Bad Request: file must be non-empty' }
const uploadRefused = (method: string, payload: Record<string, unknown>) => {
  const sizes = Object.values(uploadSizes.get(payload) ?? {})
  if (sizes.includes(0)) return EMPTY_UPLOAD
  const size = method === 'sendPhoto' ? Math.max(0, ...sizes) : 0
  if (size <= PHOTO_MAX_BYTES) return undefined
  return { error_code: 400, description: `Bad Request: file of size ${size} bytes is too big for a photo; the maximum size is ${PHOTO_MAX_BYTES} bytes` }
}
const LONG_CAPTION = { error_code: 400, description: 'Bad Request: message caption is too long' }
const LONG_EDIT_CAPTION = { error_code: 400, description: 'Bad Request: MEDIA_CAPTION_TOO_LONG' }
const longCaption = (method: string, payload: Record<string, unknown>) => {
  const captions = method === 'sendMediaGroup' ? (payload.media as Record<string, unknown>[]).map(m => m.caption)
    : method === 'sendDocument' || method === 'sendPhoto' || method === 'sendAnimation' || method === 'editMessageCaption' ? [payload.caption]
    : []
  if (!captions.some(c => typeof c === 'string' && captionLength(telegramClean(c)) > BOT_CAPTION_MAX)) return undefined
  return method === 'editMessageCaption' ? LONG_EDIT_CAPTION : LONG_CAPTION
}

// Where Telegram puts a send: in the topic it names, as a topic message, or
// where a rule puts a send that names none.
function placeOf(payload: Record<string, unknown>, rule: Rule | undefined): Record<string, unknown> {
  if (payload.message_thread_id !== undefined) return { message_thread_id: Number(payload.message_thread_id), is_topic_message: true }
  if (rule?.topic !== undefined) return { message_thread_id: rule.topic, is_topic_message: true }
  if (rule?.thread !== undefined) return { message_thread_id: rule.thread }
  return {}
}
// The rich_message Telegram answers a send or edit of paragraph blocks with,
// shaped by the call's rule (see TELEGRAM_TEST_RULES); none for a rich message
// written in Markdown or HTML, whose answer carries none here.
function richAnswer(payload: Record<string, unknown>, rule: Rule | undefined): Record<string, unknown> {
  const blocks = (payload.rich_message as { blocks?: unknown } | undefined)?.blocks
  if (!Array.isArray(blocks) || rule?.richless) return {}
  let left = rule?.richCut ?? Infinity
  const kept: object[] = []
  for (const block of blocks as { type?: string; text?: unknown }[]) {
    let text = block.text
    if (typeof text === 'string' && left !== Infinity) {
      if (left <= 0) break
      const bytes = Buffer.from(text)
      if (bytes.length > left) text = bytes.subarray(0, left).toString().replace(/\uFFFD+$/, '')
      left -= bytes.length
    }
    if (typeof text === 'string' && rule?.richEntities) {
      const pieces = text.split(/(https?:\/\/\S+|(?<!\S)[@#/]\w+)/).filter(p => p !== '').map(entityOf)
      text = pieces.length === 1 ? pieces[0] : pieces
    }
    kept.push({ ...block, text })
  }
  return { rich_message: { blocks: kept } }
}

// A piece of a paragraph as Telegram's detection returns it: a link, a
// mention, a hashtag or a bot command as its typed piece, any other text as
// it was.
function entityOf(piece: string): string | Record<string, string> {
  if (/^https?:\/\//.test(piece)) return { type: 'url', text: piece, url: piece }
  if (/^@\w+$/.test(piece)) return { type: 'mention', text: piece, username: piece.slice(1) }
  if (/^#\w+$/.test(piece)) return { type: 'hashtag', text: piece, hashtag: piece.slice(1) }
  if (/^\/\w+$/.test(piece)) return { type: 'bot_command', text: piece, bot_command: piece.slice(1) }
  return piece
}

// A sent message's own fields as Telegram answers a send: its text, or its
// file and the caption Telegram kept, none when it is empty as a caption. A
// rich message's answer carries its rich_message (richAnswer). An animation's
// answer holds both animation and document, as Telegram's does ("when this
// field is set, the document field will also be set", Message in the Bot API),
// unless it is a GIF of one picture, which Telegram keeps as a GIF document
// (keptAsGif).
function contentOf(method: string, sent: Record<string, unknown>, uncaptioned: boolean, rule?: Rule): Record<string, unknown> {
  if (method === 'sendMessage') return { text: textKept(String(sent.text)) }
  if (method === 'sendRichMessage') return richAnswer(sent, rule)
  const type = method === 'sendMediaGroup' ? sent.type : method === 'sendPhoto' ? 'photo' : method === 'sendAnimation' ? 'animation' : 'document'
  const name = String(method === 'sendMediaGroup' ? sent.media : sent[String(type)]).replace(/^file:/, '')
  const kept = typeof sent.caption === 'string' && !uncaptioned ? captionKept(sent.caption) : ''
  const document = { file_id: `file-of-${name}`, file_unique_id: `u-${name}`, file_name: name }
  return {
    ...(type === 'photo'
      ? { photo: [{ file_id: `file-of-${name}`, file_unique_id: `u-${name}`, width: 1, height: 1 }] }
      : type === 'animation' && keptAsGif(method, sent)
        ? { document: { ...document, mime_type: 'image/gif' } }
      : type === 'animation'
        ? { animation: { ...document, width: 1, height: 1, duration: 1 }, document }
        : { document }),
    ...(kept ? { caption: kept } : {}),
  }
}
// Telegram keeps some GIFs sent by sendAnimation as a GIF document, its type
// image/gif, with no animation: a run of the live check (live-check.ts,
// 2026-11-29) and sends beside it read that answer, and the same in the
// update the receiving bot got, for a 64 by 64 GIF of one picture, for one of
// two one-colour frames of a tenth of a second each, and for one whose frames
// were all one picture, while GIFs of twenty frames over 2 s that move came
// back as animations. What decides it on Telegram's side was not read, so the
// rule here is held on the check's two cases alone: a GIF of one picture is
// kept as a GIF document, and every other upload sent by sendAnimation, the
// tests' own few bytes named demo.gif included, as an animation.
const keptAsGif = (method: string, payload: Record<string, unknown>) =>
  method === 'sendAnimation' && stillGifs.get(payload)?.has('animation') === true
// What each message the process sent holds, by chat and id: its kind and its
// fields. Telegram refuses a text edit of a file and a caption edit of a
// text, and answers a caption edit of a file with the message and its new
// caption. An id the process never sent is edited as before.
const sentContent = new Map<string, { kind: 'text' | 'file'; chat: object; content: Record<string, unknown> }>()
const NO_TEXT = { error_code: 400, description: 'Bad Request: there is no text in the message to edit' }
const NO_CAPTION = { error_code: 400, description: 'Bad Request: there is no caption in the message to edit' }
const editedOf = (payload: Record<string, unknown>) => sentContent.get(`${payload.chat_id}:${payload.message_id}`)
function editRefused(method: string, payload: Record<string, unknown>) {
  const kind = editedOf(payload)?.kind
  if (method === 'editMessageText' && kind === 'file') return NO_TEXT
  if (method === 'editMessageCaption' && kind === 'text') return NO_CAPTION
  return undefined
}

// The test's own Telegram identity: what getMe answers, unless the bridge
// names the receiving bot's own (below), and the sender of every update the
// bridge delivers.
const ME = { id: 123, is_bot: true, first_name: 'Test', username: 'test_bot' }

// TELEGRAM_TEST_BRIDGE = { dir, username } hands another server what this one
// sends to @username, as Telegram hands it to the receiving bot: each send the
// fake takes to that username is written to dir, at the moment it is logged,
// as one update per message, from ME in ME's private chat. A text or caption
// arrives as Telegram keeps it (textKept and captionKept), a file as a
// document, a photo, or an animation with its document, a GIF of one picture
// sent as an animation as a GIF document alone (keptAsGif), named
// file-of-<its name>, an album's messages under one
// media_group_id, and a reply target as reply_to_message. The bridge numbers
// the messages from 1.
// TELEGRAM_TEST_BRIDGE = { dir } without a username delivers those updates in
// order to this server's getUpdates, each once. Its optional me is the
// receiving bot's own identity, which this server's getMe then answers, as
// Telegram names each bot itself and never the bot its updates come from.
const bridge = process.env.TELEGRAM_TEST_BRIDGE ? JSON.parse(process.env.TELEGRAM_TEST_BRIDGE) as { dir: string; username?: string; me?: object } : undefined
let bridged = 0
function bridgeSend(method: string, payload: Record<string, unknown>): void {
  if (!bridge?.username || lower(String(payload.chat_id)) !== `@${lower(bridge.username)}`) return
  // A file upload carries its fields as text, an object field as JSON.
  const field = (v: unknown) => typeof v === 'string' ? JSON.parse(v) : v
  const replyTo = (field(payload.reply_parameters) as { message_id?: number } | undefined)?.message_id
  const chat = { id: ME.id, type: 'private', first_name: ME.first_name, username: ME.username }
  const file = (type: unknown, media: unknown, caption: unknown, n: number) => {
    const name = String(media).replace(/^file:/, '')
    const kept = typeof caption === 'string' ? captionKept(caption) : ''
    const document = { file_id: `file-of-${name}`, file_unique_id: `u${n}`, file_name: name }
    return {
      ...(type === 'photo'
        ? { photo: [{ file_id: `file-of-${name}`, file_unique_id: `u${n}`, width: 1, height: 1 }] }
        : type === 'gif'
          ? { document: { ...document, mime_type: 'image/gif' } }
        : type === 'animation'
          ? { animation: { ...document, width: 1, height: 1, duration: 1 }, document }
          : { document }),
      ...(kept ? { caption: kept } : {}),
    }
  }
  const group = `album-of-${bridged + 1}`
  const items: ((n: number) => object)[] =
    method === 'sendMessage' ? [() => ({ text: textKept(String(payload.text)) })]
    : method === 'sendDocument' ? [n => file('document', payload.document, payload.caption, n)]
    : method === 'sendPhoto' ? [n => file('photo', payload.photo, payload.caption, n)]
    : method === 'sendAnimation' ? [n => file(keptAsGif(method, payload) ? 'gif' : 'animation', payload.animation, payload.caption, n)]
    : method === 'sendMediaGroup' ? (payload.media as Record<string, unknown>[]).map(m => (n: number) => ({ ...file(m.type, m.media, m.caption, n), media_group_id: group }))
    : []
  mkdirSync(bridge.dir, { recursive: true })
  for (const item of items) {
    const n = ++bridged
    const update = { update_id: 1000 + n, message: {
      message_id: n, date: Math.floor(Date.now() / 1000), from: ME, chat,
      ...(replyTo !== undefined ? { reply_to_message: { message_id: replyTo, date: 0, chat } } : {}),
      ...item(n),
    } }
    const path = join(bridge.dir, `${String(n).padStart(6, '0')}.json`)
    writeFileSync(`${path}.tmp`, JSON.stringify(update))
    renameSync(`${path}.tmp`, path)
  }
}
// The updates the bridge holds for this server, in order, each moved aside
// once read.
function bridgeUpdates(): unknown[] {
  if (!bridge || bridge.username || !existsSync(bridge.dir)) return []
  const out: unknown[] = []
  for (const name of readdirSync(bridge.dir).filter(f => /^\d+\.json$/.test(f)).sort()) {
    const file = join(bridge.dir, name)
    out.push(JSON.parse(readFileSync(file, 'utf8')))
    renameSync(file, `${file}.delivered`)
  }
  return out
}

const answerCall = (async (url: string | URL | Request, options: RequestInit | undefined, payload: Record<string, unknown>) => {
  const method = String(url).split('/').pop()!
  // A send is logged with the id it gets, unless it is refused, and every
  // call with when it came.
  const n = SENDS.includes(method) ? ++sends : 0
  const rule = ruleFor(method, payload)
  if (rule?.network) {
    appendFileSync(process.env.TELEGRAM_TEST_API_LOG!, JSON.stringify({ pid: process.pid, method, payload, at: Date.now(), failed: rule.network }) + '\n')
    throw Object.assign(new TypeError(`${rule.network}: Unable to connect. Is the computer able to access the url?`), { code: rule.network })
  }
  const refusal = uploadRefused(method, payload) ?? textRefused(method, payload) ?? longCaption(method, payload) ?? editRefused(method, payload) ?? (rule?.lands ? undefined : rule?.error)
  if (rule?.preMs) await Bun.sleep(rule.preMs)
  const to = n && !refusal ? recipient(payload.chat_id) : undefined
  if (to && nextId !== undefined && !redirectNumbers(payload.chat_id)) to.message_id = nextId++
  const album = to && method === 'sendMediaGroup'
    ? [to.message_id, ...(payload.media as unknown[]).slice(1).map(() => nextOf(payload.chat_id, to.message_id))]
    : undefined
  appendFileSync(process.env.TELEGRAM_TEST_API_LOG!, JSON.stringify({
    pid: process.pid, method, payload, at: Date.now(),
    ...(to ? album ? { message_ids: album } : { message_id: to.message_id } : {}),
    ...(refusal ? { refused: refusal.description } : {}),
    ...(rule?.lands && rule.error ? { answered: rule.error.description } : {}),
    ...(method === 'getUpdates' ? { started: started(), taken: taken() } : {}),
  }) + '\n')
  if (to) bridgeSend(method, payload)
  if (rule?.aroundMs !== undefined) installed()?.around.setTimeout(() => {}, rule.aroundMs)
  if (rule?.strayMs !== undefined) installed()?.around.clearTimeout(setTimeout(() => {}, rule.strayMs))
  if (rule?.hang) await hang(method, payload, options?.signal)
  if (rule?.holdMs) await Bun.sleep(rule.holdMs)
  if (refusal) return json({ ok: false, ...refusal })
  if (rule?.lands && rule.error) return json({ ok: false, ...rule.error })
  if (rule?.drop) throw new TypeError('fetch failed: the connection was reset')
  let result: unknown = true
  if (method === 'getMe') result = bridge?.me ?? ME
  const listed = method === 'getFile' ? files[String(payload.file_id)] : undefined
  if (listed) result = { file_id: payload.file_id, file_unique_id: `u-${payload.file_id}`, file_path: listed.path, file_size: listed.text.length }
  if (n) {
    if (chats.hold?.send === n) await Bun.sleep(chats.hold.ms)
    if (!to) return json(notFound)
    const where = { id: to.id, type: to.id < 0 ? 'supergroup' : 'private' }
    const items = album ? payload.media as Record<string, unknown>[] : [payload]
    const sent = (album ?? [to.message_id]).map((message_id, i) => {
      const content = contentOf(method, items[i]!, rule?.uncaptioned === true, rule)
      const kind = method === 'sendMessage' || method === 'sendRichMessage' ? 'text' : 'file'
      sentContent.set(`${to.id}:${message_id}`, { kind, chat: where, content })
      return { message_id, date: 0, chat: where, ...content, ...placeOf(payload, rule) }
    })
    result = album ? sent : sent[0]
  }
  // A rich edit of paragraph blocks is answered with the message it made, its
  // rich_message included; any other edit, as before, with true.
  if (method === 'editMessageText' && Array.isArray((payload.rich_message as { blocks?: unknown } | undefined)?.blocks)) {
    const chat = editedOf(payload)?.chat ?? { id: Number(payload.chat_id), type: 'private' }
    result = { message_id: payload.message_id, date: 0, edit_date: 0, chat, ...richAnswer(payload, rule) }
  }
  const captioned = method === 'editMessageCaption' ? editedOf(payload) : undefined
  if (captioned?.kind === 'file') {
    const { caption: _, ...file } = captioned.content
    const kept = typeof payload.caption === 'string' ? captionKept(payload.caption) : ''
    captioned.content = { ...file, ...(kept ? { caption: kept } : {}) }
    result = { message_id: payload.message_id, date: 0, edit_date: 0, chat: captioned.chat, ...captioned.content }
  }
  if (method === 'getChatMember') return json(member(Number(payload.user_id)))
  if (method === 'getChat') return json(chat(payload.chat_id))
  if (method === 'getUpdates') {
    // Each round of updates the test writes is delivered once, then moved
    // aside, so the test can write the next; a kept round stays.
    const keep = rule?.keep === true
    let held: unknown[] | undefined
    if (rule?.holdMs) {}
    else if (payload.timeout !== undefined) held = await holdPoll(payload, options?.signal, keep)
    else await Bun.sleep(25)
    result = held ?? takeRound(keep) ?? []
  }
  return json({ ok: true, result })
})

// Each call but a poll, once the fake has answered it or failed it, in
// answers.jsonl beside the call log: what the server was answered, which the
// harness checks the server's call record against (call-log.ts). A call still
// waiting when its server exits has no line.
const fakeFetch = (async (url: string | URL | Request, options?: RequestInit) => {
  const method = String(url).split('/').pop()!
  const payload = await payloadOf(options)
  const note = (outcome: object) => {
    if (method === 'getUpdates') return
    appendFileSync(join(process.env.TELEGRAM_TEST_API_LOG!, '..', 'answers.jsonl'), JSON.stringify({ pid: process.pid, method, payload, at: Date.now(), ...outcome }) + '\n')
  }
  // An aborted call rejects at its abort, as a real fetch does.
  const signal = options?.signal
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return
    const go = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    if (signal.aborted) go()
    else signal.addEventListener('abort', go, { once: true })
  })
  let res: Response
  try {
    res = await Promise.race([answerCall(url, options, payload), aborted])
  } catch (err) {
    note({ ok: null })
    throw err
  }
  const body = await res.clone().json() as { ok: boolean; result?: any; error_code?: number; parameters?: { retry_after?: number } }
  const ids = Array.isArray(body.result) ? { message_ids: body.result.map((m: any) => m?.message_id) }
    : typeof body.result?.message_id === 'number' ? { message_id: body.result.message_id } : {}
  note(body.ok ? { ok: true, ...ids } : { ok: false, error_code: body.error_code, retry_after: body.parameters?.retry_after })
  return res
}) as unknown as typeof fetch

// The fake takes the place of the fetch the server gives grammY's client, and
// writes down which fetch that was, for a test to check the server's own.
const RealBot = grammy.Bot
mock.module('grammy', () => ({
  ...grammy,
  Bot: class extends RealBot {
    constructor(token: string, options?: { client?: { fetch?: unknown } }) {
      super(token, { client: { fetch: fakeFetch } })
      const given = options?.client?.fetch
      if (process.env.TELEGRAM_STATE_DIR) writeFileSync(join(process.env.TELEGRAM_STATE_DIR, 'test-client.json'), JSON.stringify({
        fetch: given === undefined ? 'none' : given === pollFetch ? 'pollFetch' : 'other',
      }))
    }
  },
}))
