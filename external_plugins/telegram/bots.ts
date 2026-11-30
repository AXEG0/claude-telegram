// Other bots on the allowlist. With bot-to-bot communication on for both bots
// (Bot API 10.0), Telegram delivers a private message from one bot to another
// when sendMessage names the receiving bot by its @username. Sent to the bot's
// numeric id before a message by @username has passed between the two, it is
// accepted and never arrives. So the reply tool, which gets the numeric
// chat_id Claude passes back from the inbound tag, sends to a bot by its
// @username, and a notice of the plugin's own that would go to a bot's chat
// goes to the owner chat instead.
//
// The receiving plugin hands Claude a message's text, caption or media. A
// rich message carries none of them, so a reply or an edit to a bot goes
// plain, whatever format Claude asked for: an edit with the text as Claude
// wrote it, and a reply as Telegram keeps a message (see botReply).
//
// Whether a chat is a bot's comes from Telegram's own is_bot: on the sender of
// a message the access check let through, or, for a private chat not heard
// from since the server started, on the user getChatMember returns for it.
// getChat returns a bot's username but no is_bot.
//
// For a bot that has never written to this one, Telegram answers
// getChatMember with "chat not found". The owner adds such a bot in the
// terminal with its id and its username (botUsernames in access.json), and
// the lookup uses the username only to open the chat: getChat("@username")
// must return the allowlisted id, then getChatMember must describe a bot, and
// the send goes to the username Telegram gives, once getChat by that username
// returns the allowlisted id too. Identity stays on the numeric id: a check
// that fails sends nothing.
//
// After each message of a reply to a bot, the reply tool compares the chat
// Telegram says the message went to with the bot's id. On a mismatch it calls
// forget, and the next message to that chat goes only once getChat confirms
// the username Telegram gives for it.
//
// This file carries no dependencies beyond Node's.

import { FRAGMENT_CHARS } from './batch.ts'
import { cutAt, splitsPair } from './cut.ts'
import { openedChatLine } from './log.ts'

export type Peer = { is_bot: boolean; username?: string }

export type Peers = {
  // The sender of a message the access check let through.
  learn(user: { id: number; is_bot: boolean; username?: string }): void
  // Whether the chat is a bot's, from what the server has heard since it
  // started, else from a kind recalled for it.
  isBot(chatId: string): boolean
  // A chat's kind kept from before the server started (last-chat.ts): isBot
  // alone reads it, after a heard sender or a lookup; botUsername, kept,
  // target and botChat never do, so a reply to that bot still asks Telegram
  // for its current username.
  recall(chatId: string, isBot: boolean): void
  // The username of a chat known as a bot's, from the same entry isBot reads;
  // undefined for any other chat. It asks Telegram nothing.
  botUsername(chatId: string): string | undefined
  // The entry kept for the chat, from a message heard since the server
  // started or a lookup's answer, a forgotten one included; undefined for a
  // chat with none. It asks Telegram nothing.
  kept(chatId: string): Peer | undefined
  // Where a message to the chat goes: a bot's @username, or else the chat id.
  target(chatId: string): Promise<string>
  // Whether the chat is a bot's, asking Telegram about a private chat not
  // heard from. The signal, when given, ends Telegram's calls; without it
  // they wait as long as grammY does.
  botChat(chatId: string, signal?: AbortSignal): Promise<boolean>
  // A message to the chat went elsewhere. isBot and botChat keep answering
  // from the entry kept, and the next target asks Telegram again and keeps
  // the answer only once confirm vouches for its username.
  forget(chatId: string): void
}

// An error whose text is final: it goes to Claude as written, without the
// "could not tell whether chat <id> is a bot" a failed lookup gets.
export class PeerError extends Error {}

// A chat id the outbound tools take: numeric, without a leading zero.
export const CHAT_ID = /^-?[1-9]\d*$/
// A private chat's id, the user's own: positive.
const USER_ID = /^[1-9]\d*$/
// A bot's username: 5 to 32 Latin letters, digits and underscores, ending in
// "bot" in any case (Telegram's rule).
export const BOT_USERNAME = /^[A-Za-z0-9_]{2,29}bot$/i

// Whether an allowFrom list holds the id. Only an array counts, matched by
// element, so a string or an object admits nobody.
export function listed(list: unknown, id: unknown): boolean {
  return Array.isArray(list) && list.some(entry => entry === id)
}

// A JSON object: not null and not an array.
export function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Whether the outbound gate lets a chat through: on allowFrom, or an own key
// of a groups object. The id is taken as the tool received it, never turned
// into text: allowFrom matches by element, so the number 7050 is not "7050",
// while an object key is text, so the number -100 is the "-100" key.
export function allowlisted(access: { allowFrom?: unknown; groups?: unknown }, chatId: unknown): boolean {
  if (listed(access.allowFrom, chatId)) return true
  return plainObject(access.groups) && Object.hasOwn(access.groups, chatId as PropertyKey)
}

// The words of an access failure a tool returns, each naming the access
// command that fixes it with the chat's id filled in. Only the owner runs
// the command, in the terminal, so every form that names one says so, and
// the session passes it on rather than acting on it. With access pinned at
// start (TELEGRAM_ACCESS_MODE=static), a form that names a command also says
// the change waits for a restart.
const RESTART = '; this server reads access.json only at its start (TELEGRAM_ACCESS_MODE=static), so a change reaches it once the session restarts'
const restart = (pinned: boolean) => pinned ? RESTART : ''

// A chat_id that is not numeric. The given text holds no id, so <id> stays.
export function notNumeric(chatId: unknown, pinned: boolean): string {
  return `chat ${chatId} is not allowlisted: chat ids are numeric, and only the owner adds another bot, in the terminal, with /telegram:access bot <id> @username${restart(pinned)}`
}

// A numeric chat on neither list. A negative id is a group's or a channel's.
// A positive id alone cannot tell a person from a bot, so a chat the server
// has heard from or looked up gets the one command that fits what Telegram
// said of it, and any other both. The bot form keeps the placeholder and
// never a username Telegram returned.
export function notAllowlisted(chatId: string, pinned: boolean, peer: Peer | undefined): string {
  const head = `chat ${chatId} is not allowlisted: only the owner`
  const command = chatId.startsWith('-')
    ? ` allowlists a chat, in the terminal, with /telegram:access group add ${chatId}, since a negative id is a group's or a channel's`
    : peer?.is_bot === true
      ? ` adds another bot, in the terminal, with /telegram:access bot ${chatId} @username`
      : peer
        ? ` allowlists a chat, in the terminal, with /telegram:access allow ${chatId}, and this person is reached once they have written to this bot in a private chat`
        : ` allowlists a chat, in the terminal, with /telegram:access allow ${chatId} for a person, who is reached once they have written to this bot in a private chat, or /telegram:access bot ${chatId} @username for another bot`
  return head + command + restart(pinned)
}

// A chat_id that did not come as text, whose text form the gate lets
// through. The session's next call, with the id as text, passes, so it names
// no command.
export function asText(chatId: string): string {
  return `chat ${chatId} is allowlisted, but chat_id did not come as text: pass it as the text "${chatId}"`
}

// What reaches an allowlisted chat Telegram cannot describe to this bot.
export function unmetChat(chatId: string, pinned: boolean): string {
  return `a person is reached once they write to this bot in a private chat, and another bot once its username is stored, which only the owner does, in the terminal, with /telegram:access bot ${chatId} @username${restart(pinned)}`
}

// A stored username that does not lead to the bot.
export function storedUsernameFix(chatId: string, pinned: boolean): string {
  return `only the owner stores the bot's own username, in the terminal, with /telegram:access bot ${chatId} @username, which replaces the one stored${restart(pinned)}`
}

// A groups entry the access skill's group add writes again with its flags:
// requireMention absent, null or a boolean, and allowFrom absent, null or a
// list of chat ids.
function writable(entry: unknown): entry is { requireMention?: boolean | null; allowFrom?: string[] | null } {
  if (!plainObject(entry)) return false
  const { requireMention, allowFrom } = entry
  if (requireMention != null && typeof requireMention !== 'boolean') return false
  return allowFrom == null || (Array.isArray(allowFrom) && allowFrom.every(id => typeof id === 'string' && CHAT_ID.test(id)))
}

// A group Telegram moved to a new id, which the session learns only from
// this. The command allowlists the new id with the owner's own entry for the
// old one, since group add sets both of its settings from its flags alone,
// and asks that the old id stay: a later send to it then still reaches
// Telegram, whose answer names the new id. A new id the gate already lets
// through needs no command.
export function groupMoved(oldId: string, newId: string, access: { allowFrom?: unknown; groups?: unknown }, pinned: boolean): string {
  const head = `Telegram moved group ${oldId} to chat ${newId}`
  if (allowlisted(access, newId)) return `${head}, which is already allowlisted, so a new message to that group goes to chat ${newId}`
  const lead = `${head}, where its messages now go: only the owner allowlists that chat, in the terminal,`
  const keep = `; keep group ${oldId} on the allowlist, so a later send to it names chat ${newId}`
  const groups = access.groups
  if (plainObject(groups) && Object.hasOwn(groups, oldId)) {
    const entry = groups[oldId]
    if (!writable(entry)) {
      return `${lead} by copying the entry of group ${oldId} in access.json to ${newId} by hand, since /telegram:access group add cannot write its settings${keep}${restart(pinned)}`
    }
    const flags = (entry.requireMention === false ? ' --no-mention' : '') + (entry.allowFrom?.length ? ` --allow ${entry.allowFrom.join(',')}` : '')
    return `${lead} with /telegram:access group add ${newId}${flags}, which keeps the settings of group ${oldId}${keep}${restart(pinned)}`
  }
  // On allowFrom alone, as text or as a number: the gate lets a number
  // through by ===, and the old id comes here as text.
  if (listed(access.allowFrom, oldId) || listed(access.allowFrom, Number(oldId))) return `${lead} with /telegram:access allow ${newId}${keep}${restart(pinned)}`
  // The old id left the allowlist since the gate let the call through.
  return `${lead} with /telegram:access group add ${newId}${restart(pinned)}`
}

// A refusal Telegram answered with 400, read by its code, never its words.
function badRequest(err: unknown): boolean {
  return (err as { error_code?: unknown } | undefined)?.error_code === 400
}

// The failure of a lookup that could not tell a chat's kind.
function couldNotTell(chatId: string, err: unknown): string {
  return `could not tell whether chat ${chatId} is a bot: ${err instanceof Error ? err.message : err}`
}

// A failed Bot API call: its method, with Telegram's error code and
// description, which keep a 429's retry figure. It never carries the call's
// arguments.
function failure(method: string, err: unknown): string {
  const e = err as { error_code?: unknown; description?: unknown } | undefined
  if (e && typeof e.error_code === 'number' && typeof e.description === 'string') {
    return `${method} failed (${e.error_code}: ${e.description})`
  }
  return `${method} failed: ${err instanceof Error ? err.message : String(err)}`
}

export type Confirm = (chatId: string, username: string, signal?: AbortSignal) => Promise<void>

// Checks that a username Telegram gave for a chat leads back to that chat:
// getChat("@username") must return the chat's id. An error names the id
// Telegram returned and never the username.
export function createConfirm(getChat: (chatId: string, signal?: AbortSignal) => Promise<{ id: number | string }>): Confirm {
  return async (chatId, username, signal) => {
    let chat: { id: number | string }
    try {
      chat = await getChat(`@${username}`, signal)
    } catch (err) {
      throw new PeerError(`could not check the username Telegram gives for ${chatId}: ${failure('getChat', err)}`)
    }
    if (String(chat.id) !== chatId) {
      throw new PeerError(`the username Telegram gives for ${chatId} is chat ${chat.id}, not ${chatId}`)
    }
  }
}

// The lookup createPeers takes: getChatMember(id, id), and, when Telegram
// refuses it for a bot the owner added with its username, the chat opened by
// that username. access returns allowFrom and botUsernames as access.json
// holds them at that moment. A signal given to the lookup goes to each of its
// Telegram calls. pinned: access is read only at start, so a failure that
// names an access command says the change waits for a restart.
export function createBotLookup(opts: {
  getChatMember: (userId: string, signal?: AbortSignal) => Promise<Peer>
  getChat: (chatId: string, signal?: AbortSignal) => Promise<{ id: number | string }>
  access: () => { allowFrom: unknown; botUsernames: unknown }
  log: (line: string) => void
  pinned?: boolean
}): (userId: string, signal?: AbortSignal) => Promise<Peer> {
  const confirm = createConfirm(opts.getChat)
  const pinned = opts.pinned === true
  const fix = (userId: string) => `; ${storedUsernameFix(userId, pinned)}`

  // The username the owner stored for the bot, or else the refusal itself.
  function stored(userId: string, refused: unknown): string {
    // Flood control fails the reply as it is, retry figure included.
    if ((refused as { parameters?: { retry_after?: unknown } } | undefined)?.parameters?.retry_after !== undefined) throw refused
    if (!USER_ID.test(userId)) throw refused
    // No username stored for the id: a 400 says Telegram cannot describe the
    // chat to this bot, which a person's first message or the owner's stored
    // username for a bot fixes; any other refusal goes on as it is.
    const unmet = () => badRequest(refused) ? new PeerError(`${couldNotTell(userId, refused)}; ${unmetChat(userId, pinned)}`) : refused
    const { allowFrom, botUsernames } = opts.access()
    if (!listed(allowFrom, userId)) throw unmet()
    if (!plainObject(botUsernames) || !Object.hasOwn(botUsernames, userId)) throw unmet()
    const name = botUsernames[userId]
    if (typeof name !== 'string' || !BOT_USERNAME.test(name)) {
      throw new PeerError(`botUsernames entry for ${userId} is not a bot username${fix(userId)}`)
    }
    return name
  }

  return async (userId, signal) => {
    let refused: unknown
    try {
      return await opts.getChatMember(userId, signal)
    } catch (err) {
      refused = err
    }
    const name = stored(userId, refused)
    let chat: { id: number | string }
    try {
      chat = await opts.getChat(`@${name}`, signal)
    } catch (err) {
      // A 400 says the stored username leads to no chat Telegram opens.
      throw new PeerError(`could not open chat ${userId} by @${name}: ${failure('getChat', err)}${badRequest(err) ? fix(userId) : ''}`)
    }
    if (String(chat.id) !== userId) throw new PeerError(`@${name} is chat ${chat.id}, not ${userId}${fix(userId)}`)
    opts.log(openedChatLine(userId, name))
    let user: Peer
    try {
      user = await opts.getChatMember(userId, signal)
    } catch (err) {
      throw new PeerError(`chat ${userId} opened by @${name}, but ${failure('getChatMember', err)}`)
    }
    if (user.is_bot !== true) throw new PeerError(`chat ${userId} is not a bot, so nothing goes to @${name}`)
    if (!user.username) throw new PeerError(`bot ${userId} has no username to send to`)
    // The send goes to the username Telegram gives, so it must lead back too.
    if (user.username.toLowerCase() !== name.toLowerCase()) await confirm(userId, user.username, signal)
    return user
  }
}

// lookup asks Telegram about a private chat's user, such as with
// getChatMember(id, id), passing on the signal botChat was given; confirm
// checks the username a lookup gives for a forgotten chat before the answer
// is kept.
export function createPeers(lookup: (userId: string, signal?: AbortSignal) => Promise<Peer>, confirm?: Confirm): Peers {
  const known = new Map<string, Peer>()
  // Chats whose message went elsewhere since the entry was kept.
  const forgotten = new Set<string>()
  // Each chat's kind recalled from before the server started, read while no
  // sender or lookup is kept for the chat.
  const recalled = new Map<string, boolean>()
  // When learn last set a chat's entry, and when forget last ran for it.
  let clock = 0
  const learnedAt = new Map<string, number>()
  const forgotAt = new Map<string, number>()
  const peer = (user: { is_bot: boolean; username?: string }): Peer =>
    ({ is_bot: user.is_bot === true, ...(user.username ? { username: user.username } : {}) })

  async function ask(chatId: string, signal?: AbortSignal): Promise<Peer> {
    try {
      return peer(await lookup(chatId, signal))
    } catch (err) {
      if (err instanceof PeerError) throw err
      throw new Error(couldNotTell(chatId, err))
    }
  }

  // The entry that stands once a lookup started at `started` answers.
  // Whether the chat is forgotten is read now, not when the lookup started.
  async function keep(chatId: string, answer: Peer, started: number, startedForgotten: boolean): Promise<Peer> {
    for (;;) {
      if (!forgotten.has(chatId)) {
        // A message from the chat since the lookup started vouches for its
        // own entry, which the answer never replaces; so does a confirm that
        // passed for another lookup since the chat was forgotten, whether this
        // lookup started before that forget or after it.
        const entry = known.get(chatId)
        if (entry && (startedForgotten || (learnedAt.get(chatId) ?? 0) > started || (forgotAt.get(chatId) ?? 0) > started)) return entry
        known.set(chatId, answer)
        return answer
      }
      // The forgotten entry stays unless the answer passes confirm.
      if (!answer.is_bot) throw new PeerError(`Telegram no longer describes chat ${chatId} as a bot`)
      if (!answer.username) throw new PeerError(`bot ${chatId} has no username to send to`)
      if (!confirm) throw new PeerError(`bot ${chatId} needs its username checked and no check was given`)
      const checking = clock
      await confirm(chatId, answer.username)
      // A forget or a message from the chat while confirm ran: decide again.
      if ((forgotAt.get(chatId) ?? 0) > checking || (learnedAt.get(chatId) ?? 0) > checking) continue
      known.set(chatId, answer)
      forgotten.delete(chatId)
      return answer
    }
  }

  // The private chat's user, or undefined for a group.
  async function peerOf(chatId: string, signal?: AbortSignal): Promise<Peer | undefined> {
    // A user's private chat has the user's id, a positive number; a group's
    // id is negative.
    if (!/^\d+$/.test(chatId)) return undefined
    const entry = known.get(chatId)
    if (entry && !forgotten.has(chatId)) return entry
    const started = clock
    const startedForgotten = forgotten.has(chatId)
    return keep(chatId, await ask(chatId, signal), started, startedForgotten)
  }

  return {
    learn(user) {
      const id = String(user.id)
      known.set(id, peer(user))
      forgotten.delete(id)
      learnedAt.set(id, ++clock)
    },
    isBot(chatId) {
      const entry = known.get(chatId)
      return entry ? entry.is_bot === true : recalled.get(chatId) === true
    },
    recall(chatId, isBot) {
      recalled.set(chatId, isBot === true)
    },
    botUsername(chatId) {
      const entry = known.get(chatId)
      return entry?.is_bot === true ? entry.username : undefined
    },
    kept(chatId) {
      return known.get(chatId)
    },
    async target(chatId) {
      const p = await peerOf(chatId)
      if (!p?.is_bot) return chatId
      if (!p.username) throw new Error(`bot ${chatId} has no username to send to`)
      return `@${p.username}`
    },
    async botChat(chatId, signal) {
      // A forgotten entry still answers, with no call.
      const entry = known.get(chatId)
      if (entry) return entry.is_bot
      return (await peerOf(chatId, signal))?.is_bot === true
    },
    forget(chatId) {
      forgotten.add(chatId)
      forgotAt.set(chatId, ++clock)
    },
  }
}

// How a reply or an edit in the format Claude asked for goes to a chat: as
// asked to a person or a group, and as plain text, unparsed, to a bot.
export type Style = 'rich' | 'markdownv2' | 'text'
export function sendStyle(format: string, toBot: boolean): Style {
  if (toBot) return 'text'
  return format === 'rich' || format === 'markdownv2' ? format : 'text'
}

// How a reply goes to another bot, with files or none, whatever textChunkLimit
// and chunkMode say. The receiving plugin holds a sender's files in its burst
// for the text that follows them (see batch.ts), so the files go first, the
// whole upload before anything else, and the text right after them. Every
// file goes as a document, so up to ten files make one album: more go as
// albums of ten, and a single file left over by itself. The text goes as
// Telegram keeps it (see telegramTrim), so the other session reads what
// Telegram shows. With files, a kept text of 1024 characters or fewer
// (Telegram's caption limit, see captionLength) rides as the first file's
// caption. Any other kept text goes in pieces of 4096 characters at most
// (Telegram's text limit, see botTextPieces): after the files when there are
// any, alone when there are none. A text the rule finds blank sends no text
// message with files; with none it goes as one message of its first 4096
// characters as written, cut between whole characters (see cutAt in cut.ts),
// so Telegram refuses it in its own words: "text must be non-empty", or
// "message text is empty" for an empty text.
export const BOT_ALBUM_MAX = 10
export const BOT_CAPTION_MAX = 1024
export const BOT_TEXT_MAX = 4096
export type BotReply = { groups: string[][]; caption?: string; pieces: string[] }
export function botReply(text: string, files: string[]): BotReply {
  const groups: string[][] = []
  for (let i = 0; i < files.length; i += BOT_ALBUM_MAX) groups.push(files.slice(i, i + BOT_ALBUM_MAX))
  const kept = telegramTrim(text)
  if (kept === '') return files.length > 0 ? { groups, pieces: [] } : { groups, pieces: [text.slice(0, cutAt(text, BOT_TEXT_MAX))] }
  if (files.length > 0 && captionLength(kept) <= BOT_CAPTION_MAX) return { groups, caption: kept, pieces: [] }
  return { groups, pieces: botTextPieces(kept) }
}

// The characters Telegram removes from both ends of a text message it is sent:
// spaces and line breaks. The same list is what botTextPieces keeps off a
// piece's edges, so a live read that widens the trim widens both. textTrim is
// only the last step of telegramClean: no code applies it alone as what
// Telegram keeps. It scans from each end, since a regular expression for a
// run at the end retries at each place of a long run inside the text, which
// ran past two minutes on a run of 262,000 spaces between two letters.
const TRIM_CHARS = ' \n'
const trimmable = (c: string | undefined) => c !== undefined && c !== '' && TRIM_CHARS.includes(c)
const textTrim = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && trimmable(text[start])) start++
  while (end > start && trimmable(text[end - 1])) end--
  return text.slice(start, end)
}

// A caption, and a text message, as Telegram keeps it, but for the two
// differences named at the end. Each part names its evidence: "read" is a
// live read of api.telegram.org with an installation's bot, "code" is TDLib
// at bc9c263e, the commit the Bot API server pins, and a part with neither
// says so. For a text message the evidence is the live check's text cases
// (live-check.ts, fixtures/live-check-telegram.json), and code for the rest
// of the rule's characters in a text, which TDLib cleans and trims as it does
// a caption.
// - Every control character below a space but the line break becomes a space,
//   a tab included. Read: 0x00, 0x01, 0x0B, 0x0C and 0x1F between characters,
//   so 'a\x0bb' is kept as 'a b', a tab at each end, so '\tx\t' is kept as
//   'x', and a tab between characters on a send and an edit, so 'a\tb' is
//   kept as 'a b' (live8, 2026-11-06). Code: clean_input_string
//   (misc.cpp:76-160) for the rest of the range.
// - Every carriage return, every character from U+2028 to U+202E and the
//   combining marks U+030A, U+0333 and U+033F are dropped, so 'a\rb' is kept
//   as 'ab'. Read: the carriage return, U+2028, U+2029, U+202A, U+202B, U+202E
//   and each mark. Code: the same function for U+202C and U+202D.
// - Then each U+200E or U+200F directly followed by another of the two becomes
//   U+200C, so 'a\u200e\r\u200fb' is kept as 'a\u200c\u200fb', and three
//   U+200E as two U+200C and a U+200E. Code: misc.cpp:62-73, called at :158,
//   after the drop step; the live check's cases with U+200E then U+200F read
//   it. All three are one character each and in BLANK, so the step changes no
//   count and no blank check; taken in, a kept text holds no such pair, so no
//   cut of it can meet one (see botTextPieces).
// - Spaces and line breaks are then trimmed from both ends. Read: spaces at the
//   ends, the ones the clean step makes from a tab or a control character, and
//   a line break at each end of a send, so '\nx\n' is kept as 'x' (live8,
//   2026-11-06). Code: MessageEntity.cpp:4271-4282, the path a text with no
//   entities takes, as the plugin's caption has none, and :4530-4570.
// - A result of nothing but BLANK's characters, alone or mixed, of up to 1024
//   characters is no caption. Read: each one alone, on a send or an edit, but
//   for the tags, of which U+E0000, U+E0001, U+E0020, U+E0041 and U+E007F were
//   read alone, and one mix, U+00A0 then U+200B. Code: is_empty_string
//   (misc.cpp:163-258), which TDLib applies when it reads the message back
//   (MessageEntity.cpp:4574-4582 and :4614), for the other mixes, and
//   strip_empty_characters (misc.cpp:174 and :186-193) for the other 123
//   tags. A longer one is counted, not emptied: TDLib keeps a bot's such text
//   (MessageEntity.cpp:4578-4581, with :4665) and refuses it as too long
//   (MessageContent.cpp:5293). A text with nothing left once cleaned and
//   trimmed, such as tabs alone, is cleared before the count
//   (MessageEntity.cpp:4513-4517), so it is no caption up to the 32,768 bytes
//   the Bot API server takes as written, and over that the server refuses it
//   as too long before TDLib sees it (its Client.cpp at e3e9dd8e,
//   :11957-11959). No read covered either. telegramTrim gives '' for a longer
//   one all the same, the plugin's own choice: by TDLib's code no way of
//   sending such a text succeeds, so the file goes alone, and an edit to it is
//   refused with no call. telegramClean gives the text a send counts, before
//   this check.
// - Each of BLANK's characters stays beside anything else. Read: a no-break
//   space at each end, U+202F and U+200B inside. Code for the others.
// - Any other character is left alone. Read: DEL, U+2027, U+2060 and U+E0080,
//   and the C1 controls U+0085 and U+009F, so 'a\x85b\x9fc' and '\x85\x9f' are
//   each kept as sent, on a send and an edit (live8, 2026-11-06). Code for the
//   rest, the other C1 controls included.
// - An edit's caption takes the same rule. Read: an edit with nothing left, as
//   ' \t\r ' and each of seven characters alone, and edits that leave text:
//   'a\tb' kept as 'a b', and the two C1 texts above, U+2060 alone and U+E0080
//   alone each kept as sent (live8, 2026-11-06). Code for the other characters
//   in an edit: it parses its caption as a send does
//   (MessagesManager.cpp:23805-23806).
// Two differences from Telegram are left out (code; no read). One is a step
// of TDLib's that changes no count and no empty check: it cuts a text at
// 35,000 bytes (misc.cpp:150-153, MessageEntity.cpp:4584-4595), which no
// caption the plugin sends or edits reaches, since one holds at most 1024
// characters, so at most 4,096 bytes. The other is the Bot API server's: it
// refuses any caption over 32,768 bytes as written as too long, before TDLib
// sees it (its Client.cpp at e3e9dd8e, :11957-11959). The plugin sends
// only what this rule keeps, so when that is a caption of up to 1024
// characters, such a text goes as that caption, or the edit is made, where
// the raw text would be refused: 'x' followed by 33,000 tabs goes as the
// caption 'x'. That is the one outcome that does not fail, so the plugin adds
// no refusal of its own.
// A caption with nothing left is no caption, so an edit to one would delete
// the text.
const SPACED = /[\x00-\x09\x0b\x0c\x0e-\x1f]/g
const DROPPED = /[\r\u030a\u0333\u033f\u2028-\u202e]/g
const MARK_PAIR = /[\u200e\u200f](?=[\u200e\u200f])/g
const BLANK_CHARS = ' \\n\\u00a0\\u1680\\u180e\\u2000-\\u200f\\u202f\\u205f\\u2800\\u3000\\ufeff\\ufffc\\u{e0000}-\\u{e007f}'
const BLANK = new RegExp(`^[${BLANK_CHARS}]*$`, 'u')
const BLANK_CHAR = new RegExp(`^[${BLANK_CHARS}]$`, 'u')
export const telegramClean = (text: string): string =>
  textTrim(text.replace(DROPPED, '').replace(SPACED, ' ').replace(MARK_PAIR, '\u200c'))
export const telegramTrim = (text: string): string => {
  const kept = telegramClean(text)
  return BLANK.test(kept) ? '' : kept
}

// How long Telegram counts a caption: in characters (code points), neither
// UTF-16 units nor grapheme clusters, so a character outside the Basic
// Multilingual Plane, two UTF-16 units, counts once, and a combining mark
// counts as a character of its own. Read: a send took 1024 U+1F600, and 1024
// 'x' between two tabs, and refused 1025 of each; an edit took 1024 U+1F600
// and refused 1025; and a send and an edit each refused 512 pairs of 'x' and
// U+0301, then one 'x', 1025 code points in 513 grapheme clusters (live8,
// 2026-11-06). Code: utf8_length in the send's check
// (MessageContent.cpp:5289-5294). TDLib makes no length check on an edit
// (MessagesManager.cpp:23782-23812), so the edit's limit is Telegram's own
// server's, and the read shows it is the send's.
export const captionLength = (caption: string): number => [...caption].length

// A kept text (telegramTrim's result) cut into the pieces a reply to another
// bot goes in, counted in UTF-16 units as the receiving plugin counts them.
// A kept text holds no control character, carriage return or dropped
// character, nor a U+200E or U+200F before another of the two, so all
// Telegram can still do to a piece is trim a space or a line break at its
// ends, or refuse it as blank. The receiving plugin joins a piece to the next
// with nothing between after a piece of FRAGMENT_CHARS (4000) characters or
// more, and with one line break after a shorter one (mergeInbound in
// batch.ts). So the pieces carry the text whole when every piece holds at
// most 4096 characters and one the rule does not find blank, and each piece
// but the last is of one of two kinds:
// - a long piece holds 4000 to 4096 characters and ends where neither
//   neighbour is a space or a line break, never between the two halves of a
//   surrogate pair; the next piece starts right there;
// - a short piece holds fewer than 4000 characters and ends right before a
//   lone line break, one with neither neighbour a space or a line break; that
//   line break goes in neither piece, for the receiver's join to put back.
// Each piece then starts and ends with a character that is neither a space
// nor a line break, so Telegram keeps it as sent. After a short piece the
// receiver waits only 300 ms for the next (TEXT_GAP_MS in batch.ts), so the
// cutter uses as few short pieces as any whole cutting needs, and none where
// long pieces alone carry the text. One pass from the end gives each place
// the fewest short pieces a whole cutting of the rest needs, taking each
// window's least number from a sliding minimum, so the pass is linear in the
// text; each cut then keeps that number, the last long piece first, and only
// where none keeps it the last short one.
// Where no cutting carries the rest whole, as with a run of spaces, line
// breaks or characters the rule finds blank too long for a piece to hold,
// the piece is the last long one that is not blank; where none exists, it
// ends right after its last whole character at or before 4096 that is
// neither a space nor a line break, the spaces and line breaks after it are
// left out, as Telegram would trim them, and a piece the rule finds blank is
// not sent. Only spaces, line breaks and characters the rule finds blank are
// lost, and no piece is refused. An emoji or a flag can be cut between its
// code points, which the receiving plugin glues back whole. max and frag are
// Telegram's text limit and the receiver's FRAGMENT_CHARS, parameters only so
// a test can scale them down.
export function botTextPieces(text: string, max = BOT_TEXT_MAX, frag = FRAGMENT_CHARS): string[] {
  const n = text.length
  // nb[i]: the first place at or after i where a character the rule does not
  // find blank starts, or n.
  const nb = new Int32Array(n + 1)
  nb[n] = n
  for (let i = n - 1; i >= 0; i--) {
    const half = isLow(text.charCodeAt(i)) && i > 0 && isHigh(text.charCodeAt(i - 1))
    nb[i] = !half && !BLANK_CHAR.test(String.fromCodePoint(text.codePointAt(i)!)) ? i : nb[i + 1]!
  }
  const cuttable = (i: number) => i > 0 && i < n && !trimmable(text[i - 1]) && !trimmable(text[i]) && !splitsPair(text, i)
  const lone = (i: number) => i > 0 && i + 1 < n && text[i] === '\n' && !trimmable(text[i - 1]) && !trimmable(text[i + 1])

  // fewest[p]: the fewest short pieces a whole cutting of text[p..] needs,
  // Infinity where none exists; next[p]: where the piece from p ends, and
  // whether it is the last piece, a long one or a short one.
  const fewest = new Float64Array(n + 1).fill(Infinity)
  const next = new Int32Array(n + 1)
  const kind = new Uint8Array(n + 1)
  const LAST = 1, LONG = 2, SHORT = 3
  // Long pieces from p end at e in [max(p + frag, nb[p] + 1), min(p + max, n - 1)],
  // short ones before q in [nb[p] + 1, min(p + frag - 1, n - 2)]. Both ends of
  // each window only move down as p does.
  const long = slidingMin(n)
  const short = slidingMin(n)
  let longFrom = n
  let shortFrom = n - 1
  for (let p = n - 1; p >= 0; p--) {
    const lo = Math.max(p + frag, nb[p]! + 1)
    for (let e = Math.min(longFrom, n) - 1; e >= lo; e--) if (cuttable(e)) long.push(e, fewest[e]!)
    longFrom = Math.min(longFrom, lo)
    long.drop(Math.min(p + max, n - 1))
    const loShort = nb[p]! + 1
    for (let q = Math.min(shortFrom, n - 1) - 1; q >= loShort; q--) if (lone(q)) short.push(q, fewest[q + 1]! + 1)
    shortFrom = Math.min(shortFrom, loShort)
    short.drop(Math.min(p + frag - 1, n - 2))
    if (n - p <= max && nb[p]! < n) {
      fewest[p] = 0
      next[p] = n
      kind[p] = LAST
    } else if (long.value() <= short.value() && long.value() < Infinity) {
      fewest[p] = long.value()
      next[p] = long.at()
      kind[p] = LONG
    } else if (short.value() < Infinity) {
      fewest[p] = short.value()
      next[p] = short.at()
      kind[p] = SHORT
    }
  }

  const out: string[] = []
  let p = 0
  while (p < n) {
    if (kind[p] === LAST) {
      out.push(text.slice(p))
      break
    }
    if (kind[p] === LONG || kind[p] === SHORT) {
      out.push(text.slice(p, next[p]))
      p = kind[p] === LONG ? next[p]! : next[p]! + 1
      continue
    }
    // No whole cutting of the rest: a rest that fits one piece is blank.
    if (n - p <= max) break
    let end = 0
    for (let e = Math.min(p + max, n - 1); e >= p + frag; e--) {
      if (cuttable(e) && nb[p]! < e) { end = e; break }
    }
    if (end > 0) {
      out.push(text.slice(p, end))
      p = end
      continue
    }
    end = p + max
    if (splitsPair(text, end)) end--
    while (end > p + 1 && trimmable(text[end - 1])) end--
    // A limit shorter than one character still moves past that character.
    if (end <= p) end = p + (splitsPair(text, p + 1) ? 2 : 1)
    if (nb[p]! < end) out.push(text.slice(p, end))
    p = end
    while (p < n && trimmable(text[p])) p++
  }
  return out
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff

// A text for a person or a group, or a rich reply's plain part, cut into
// chunks of at most limit UTF-16 units: Telegram caps a message at 4096, and
// textChunkLimit and chunkMode choose the size and the strategy. 'length'
// cuts at the limit, 'newline' prefers a paragraph break, then a line break,
// then a space, and both drop the line breaks a chunk would start with. Every
// cut goes through cutAt, so a chunk never ends or starts inside a character,
// a flag, a family emoji or a letter with its accent included, and is longer
// than the limit only when the limit is shorter than one character. The text
// is cut as written, so a markdownv2 source is never changed. A chunk the rule
// finds blank (see telegramTrim), such as a line break left after a cut, is
// not returned, since Telegram would refuse it after the words before it
// went. When every chunk is blank, the first is returned alone, so Telegram
// refuses a blank text in its own words; an empty text stays one empty chunk.
export function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  const out: string[] = []
  if (text.length <= limit) out.push(text)
  else {
    let rest = text
    while (rest.length > limit) {
      let cut = limit
      if (mode === 'newline') {
        // Prefer the last double-newline (paragraph), then single newline,
        // then space. Fall back to hard cut.
        const para = rest.lastIndexOf('\n\n', limit)
        const line = rest.lastIndexOf('\n', limit)
        const space = rest.lastIndexOf(' ', limit)
        cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
      }
      cut = cutAt(rest, cut)
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut).replace(/^\n+/, '')
    }
    if (rest) out.push(rest)
  }
  const kept = out.filter(c => telegramTrim(c) !== '')
  return kept.length > 0 ? kept : [out[0]!]
}

// The least value over a window of places that only moves down: places come
// in below every place held, and leave from the top. Among places of equal
// value it gives the highest, the cut found first counting back from the top.
function slidingMin(size: number) {
  const at = new Int32Array(size + 1)
  const val = new Float64Array(size + 1)
  // Held in [head, tail): at[head] is the highest place, and the values never
  // fall from head to tail, so val[head] is the least.
  let head = 0
  let tail = 0
  return {
    push(place: number, value: number) {
      if (value === Infinity) return
      while (tail > head && val[tail - 1]! > value) tail--
      at[tail] = place
      val[tail] = value
      tail++
    },
    drop(top: number) {
      while (tail > head && at[head]! > top) head++
    },
    value: () => tail > head ? val[head]! : Infinity,
    at: () => at[head]!,
  }
}

// The chat a notice of the plugin's own goes to: the chat itself, or the owner
// chat when the chat is a bot's. With no owner chat, a bot's notice goes nowhere.
export function noticeChat(
  chatId: string | undefined,
  peers: Pick<Peers, 'isBot'>,
  owner: string | undefined,
): string | undefined {
  if (chatId === undefined) return undefined
  return peers.isBot(chatId) ? owner : chatId
}
