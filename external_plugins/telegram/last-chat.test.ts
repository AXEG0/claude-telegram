import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GrammyError, HttpError } from 'grammy'
import { AGAIN_MS, createLastChats, LAST_CHAT_FILE, NO_CHAT_YET, readLastChat, refusesChat, type LastChat, type LastChatIo, type Move } from './last-chat.ts'

// Each test's folders go when it ends.
const made: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'tg-last-chat-')); made.push(dir); return dir }
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// The test bot's own id, as the fake's getMe names it, and another bot's.
const BOT = 123
const OTHER = 456
const T0 = Date.UTC(2025, 10, 30)

const realIo: LastChatIo = {
  read: file => readFileSync(file, 'utf8'),
  write: (file, data) => writeFileSync(file, data, { mode: 0o600 }),
  rename: (from, to) => renameSync(from, to),
  remove: file => rmSync(file, { force: true }),
}

// The module over a real folder, its file calls counted, its log kept, and a
// clock the test moves.
function kept(dir = scratch(), io: Partial<LastChatIo> = {}) {
  const file = join(dir, LAST_CHAT_FILE)
  const log: string[] = []
  const forgotten: string[] = []
  const writes: string[] = []
  let t = T0
  let bot: number | undefined = BOT
  const chats = createLastChats({
    file,
    botId: () => bot,
    log: line => log.push(line),
    forget: id => forgotten.push(id),
    io: {
      read: io.read ?? realIo.read,
      write: (f, data) => { writes.push(f); (io.write ?? realIo.write)(f, data) },
      rename: io.rename ?? realIo.rename,
      remove: io.remove ?? realIo.remove,
    },
    now: () => t,
    pid: 4242,
  })
  return {
    chats, file, dir, log, forgotten, writes,
    advance(ms: number) { t += ms },
    setBot(id: number | undefined) { bot = id },
    onDisk: (): LastChat | undefined => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined,
  }
}
const live = (chat_id: string, update_id: number, sent = T0, is_bot = false): Move => ({ chat_id, is_bot, update_id, sent, again: false })
const again = (chat_id: string, update_id: number, sent = T0, is_bot = false): Move => ({ chat_id, is_bot, update_id, sent, again: true })
const record = (chat_id: string, update_id: number, extra: Partial<LastChat> = {}): LastChat =>
  ({ chat_id, is_bot: false, bot_id: BOT, update_id, sent: T0, ...extra })
const put = (file: string, value: unknown) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
const all = () => true

// Telegram's refusals, as grammY throws them.
const refusal = (error_code: number, description: string, method = 'sendChatAction') =>
  new GrammyError(`Call to '${method}' failed! (${error_code}: ${description})`, { ok: false, error_code, description }, method, {})
const BLOCKED = refusal(403, 'Forbidden: bot was blocked by the user')
const NOT_FOUND = refusal(400, 'Bad Request: chat not found')
const PRIVATE_NOT_FOUND = refusal(400, 'Bad Request: private chat not found')

describe('the record of the chat that last wrote', () => {
  test('a move writes the chat, its kind, the bot id, the update id and sent, and a fresh read returns them', () => {
    const k = kept()
    k.chats.set(live('5', 77, T0 - 3000, true))
    expect(k.chats.get()).toBe('5')
    expect(k.onDisk()).toEqual({ chat_id: '5', is_bot: true, bot_id: BOT, update_id: 77, sent: T0 - 3000 })
    expect(readLastChat(k.file)).toEqual({ kind: 'record', record: { chat_id: '5', is_bot: true, bot_id: BOT, update_id: 77, sent: T0 - 3000 } })
    // A new server on the same folder serves it.
    const next = kept(k.dir)
    expect(next.chats.get()).toBeUndefined()
    expect(next.chats.restore(BOT, all)).toEqual({ chat_id: '5', is_bot: true, bot_id: BOT, update_id: 77, sent: T0 - 3000 })
    expect(next.chats.get()).toBe('5')
  })

  test('a move from a topic keeps the topic, a move to another topic of the chat writes again, and a new server serves the chat with that topic', () => {
    const k = kept()
    k.chats.set({ ...live('5', 77), topic: '9' })
    expect(k.chats.place()).toEqual({ chat: '5', topic: '9' })
    expect(k.onDisk()).toEqual(record('5', 77, { topic: '9' }))
    k.chats.set({ ...live('5', 77), topic: '10' })
    expect(k.writes).toHaveLength(2)
    expect(k.onDisk()).toEqual(record('5', 77, { topic: '10' }))
    const next = kept(k.dir)
    expect(next.chats.restore(BOT, all)).toEqual(record('5', 77, { topic: '10' }))
    expect(next.chats.place()).toEqual({ chat: '5', topic: '10' })
    expect(next.chats.get()).toBe('5')
    expect(next.log).toEqual(['typing and the subagents message go to chat 5, the private chat that last wrote before this server started, typing in its topic 10'])
    // A move that names no topic, such as a reaction's, takes the chat alone.
    next.chats.set(live('5', 78))
    expect(next.chats.place()).toEqual({ chat: '5' })
    expect(next.onDisk()).toEqual(record('5', 78))
  })

  test('a file with no topic, as a release that kept none writes, serves the chat with no topic; a topic that is not a topic\'s number makes the file unreadable', () => {
    const k = kept()
    put(k.file, record('5', 77))
    expect(k.chats.restore(BOT, all)).toEqual(record('5', 77))
    expect(k.chats.place()).toEqual({ chat: '5' })
    for (const topic of [9, '', '0', 'x', '9:1']) {
      put(k.file, { ...record('5', 77), topic })
      expect(readLastChat(k.file)).toEqual({ kind: 'unreadable', reason: 'topic is not a topic\'s number' })
    }
  })

  test('a live event always moves the chat and writes once; a set that changes no field writes nothing', () => {
    const k = kept()
    k.chats.set(live('1', 10))
    expect(k.writes).toHaveLength(1)
    // A live event with a lower update id moves it too: live events follow
    // their arrival.
    k.chats.set(live('5', 9))
    expect(k.chats.get()).toBe('5')
    expect(k.writes).toHaveLength(2)
    k.chats.set(live('5', 11))
    expect(k.writes).toHaveLength(3)
    expect(k.onDisk()).toEqual(record('5', 11))
    k.chats.set(live('5', 11))
    expect(k.writes).toHaveLength(3)
    expect(k.log).toEqual([])
  })

  test('a write goes through a temp file and a rename, with mode 0600', () => {
    const renames: [string, string][] = []
    const k = kept(scratch(), { rename: (from, to) => { renames.push([from, to]); realIo.rename(from, to) } })
    k.chats.set(live('1', 10))
    const tmp = `${k.file}.4242.tmp`
    expect(k.writes).toEqual([tmp])
    expect(renames).toEqual([[tmp, k.file]])
    expect(statSync(k.file).mode & 0o777).toBe(0o600)
    expect(readdirSync(k.dir)).toEqual([LAST_CHAT_FILE])
  })

  test('a missing file reads as no chat with no log line; one that does not parse, a chat id that is not digits, a kind that is not true or false, or a bot id, update id or sent that is not a positive whole number reads as no chat with one log line', () => {
    const dir = scratch()
    const file = join(dir, LAST_CHAT_FILE)
    expect(readLastChat(file)).toEqual({ kind: 'none' })
    const bad: unknown[] = [
      '{"chat_id":',
      '[]',
      'null',
      { ...record('1', 1), chat_id: 1 },
      { ...record('1', 1), chat_id: '-1001' },
      { ...record('1', 1), chat_id: '01' },
      { ...record('1', 1), chat_id: '' },
      { ...record('1', 1), is_bot: 'false' },
      { ...record('1', 1), is_bot: undefined },
      { ...record('1', 1), bot_id: 0 },
      { ...record('1', 1), bot_id: '123' },
      { ...record('1', 1), update_id: -4 },
      { ...record('1', 1), update_id: 1.5 },
      { ...record('1', 1), sent: undefined },
      { ...record('1', 1), sent: 0 },
    ]
    for (const value of bad) {
      put(file, value)
      expect(readLastChat(file).kind).toBe('unreadable')
      const k = kept(dir)
      expect(k.chats.restore(BOT, all)).toBeUndefined()
      expect(k.chats.get()).toBeUndefined()
      expect(k.log).toHaveLength(1)
      expect(k.log[0]).toStartWith(`${LAST_CHAT_FILE} is unreadable (`)
    }
    rmSync(file)
    const k = kept(dir)
    expect(k.chats.restore(BOT, all)).toBeUndefined()
    expect(k.log).toEqual([NO_CHAT_YET])
  })

  test('a failed write logs once, keeps the chat served from memory, and the next move writes the file', () => {
    let failing = true
    const k = kept(scratch(), { write: (f, data) => { if (failing) throw new Error('ENOSPC: no space left on device'); realIo.write(f, data) } })
    k.chats.set(live('5', 10))
    expect(k.chats.get()).toBe('5')
    expect(k.onDisk()).toBeUndefined()
    expect(k.log).toHaveLength(1)
    expect(k.log[0]).toContain('ENOSPC')
    failing = false
    // The same record again: the file never took it, so it is written now.
    k.chats.set(live('5', 10))
    expect(k.onDisk()).toEqual(record('5', 10))
    expect(k.log).toHaveLength(1)
    expect(readdirSync(k.dir)).toEqual([LAST_CHAT_FILE])
  })

  test('an event handed in again moves the chat when this server serves none, when the served record is 24 hours old or older by its sent, or when its update id is greater, and otherwise leaves it and writes nothing; a file that failed its access or bot check counts as none served, so a replayed event with a lower update id moves the chat', () => {
    // None served.
    const none = kept()
    none.chats.set(again('5', 3))
    expect(none.chats.get()).toBe('5')
    expect(none.onDisk()).toEqual(record('5', 3))

    // A served record, restored from the file.
    const dir = scratch()
    put(join(dir, LAST_CHAT_FILE), record('1', 50, { sent: T0 }))
    const k = kept(dir)
    k.chats.restore(BOT, all)
    const writes = k.writes.length
    k.chats.set(again('5', 49, T0 + 5000))
    k.chats.set(again('5', 50, T0 + 5000))
    expect(k.chats.get()).toBe('1')
    expect(k.writes).toHaveLength(writes)
    expect(k.onDisk()).toEqual(record('1', 50))
    k.chats.set(again('5', 51, T0 - 5000))
    expect(k.chats.get()).toBe('5')
    expect(k.onDisk()).toEqual(record('5', 51, { sent: T0 - 5000 }))

    // A record a press set: its arrival time in milliseconds is later than a
    // message's whole-second date that came after it, while its update id is
    // lower. The message, handed in again, still moves the chat.
    const pressed = kept()
    pressed.chats.set(live('1', 60, T0 + 900))
    pressed.chats.set(again('5', 61, T0))
    expect(pressed.chats.get()).toBe('5')

    // A served record 24 hours old or older.
    const old = kept()
    old.chats.set(live('1', 70, T0))
    old.advance(AGAIN_MS - 1)
    old.chats.set(again('5', 20))
    expect(old.chats.get()).toBe('1')
    old.advance(1)
    old.chats.set(again('5', 20))
    expect(old.chats.get()).toBe('5')

    // A file shut out by the access check, or written under another bot.
    for (const [file, botId, admitted] of [[record('1', 90), BOT, () => false], [record('1', 90, { bot_id: OTHER }), BOT, all]] as const) {
      const d = scratch()
      put(join(d, LAST_CHAT_FILE), file)
      const s = kept(d)
      expect(s.chats.restore(botId, admitted)).toBeUndefined()
      s.chats.set(again('5', 12))
      expect(s.chats.get()).toBe('5')
      expect(s.onDisk()).toEqual(record('5', 12))
    }
  })

  test('a record under another bot id serves no chat at the read, which takes this bot id, with one log line naming neither id; one under this bot id is served', () => {
    const dir = scratch()
    put(join(dir, LAST_CHAT_FILE), record('1', 5, { bot_id: OTHER }))
    const k = kept(dir)
    expect(k.chats.restore(BOT, all)).toBeUndefined()
    expect(k.chats.get()).toBeUndefined()
    expect(k.log).toEqual([`${LAST_CHAT_FILE} was written under another bot: typing and the subagents message wait for a private chat to write`])
    expect(k.log[0]).not.toContain(String(OTHER))
    expect(k.log[0]).not.toContain(String(BOT))
    // The file stays until the next move replaces it.
    expect(k.onDisk()).toEqual(record('1', 5, { bot_id: OTHER }))
    k.chats.set(live('5', 1))
    expect(k.onDisk()).toEqual(record('5', 1))

    const same = kept(dir)
    expect(same.chats.restore(BOT, all)).toEqual(record('5', 1))
    expect(same.chats.get()).toBe('5')
    expect(same.log).toEqual(['typing and the subagents message go to chat 5, the private chat that last wrote before this server started'])
  })

  test('a 403, or a 400 saying chat not found or private chat not found, for a restored person chat while it is marked clears it and removes the file; a 400 about the message, a 429 or no answer leaves it served; a refusal for a restored bot chat, for another chat, after the restored chat set itself again, or after another chat took the served place, changes nothing: the chat served then stays served and its file stays', () => {
    const restored = (value: LastChat = record('1', 50)) => {
      const dir = scratch()
      put(join(dir, LAST_CHAT_FILE), value)
      const k = kept(dir)
      k.chats.restore(BOT, all)
      return k
    }
    for (const err of [BLOCKED, NOT_FOUND, PRIVATE_NOT_FOUND, refusal(403, 'Forbidden: user is deactivated', 'sendMessage')]) {
      const k = restored()
      expect(k.chats.refused('1', err)).toBe(true)
      expect(k.chats.get()).toBeUndefined()
      expect(k.forgotten).toEqual(['1'])
      expect(existsSync(k.file)).toBe(false)
      expect(k.log.at(-1)).toContain(`chat 1, kept from before this server started, was refused (${err.error_code}: ${err.description})`)
      // Once it writes again it is served again, and the file is written again.
      k.chats.set(live('1', 51))
      expect(k.chats.get()).toBe('1')
      expect(k.onDisk()).toEqual(record('1', 51))
    }
    for (const err of [refusal(400, 'Bad Request: message text is empty', 'sendMessage'), refusal(400, 'Bad Request: message thread not found', 'sendMessage'), refusal(429, 'Too Many Requests: retry after 5'), new HttpError('Network request for \'sendChatAction\' failed!', new Error('fetch failed')), undefined, null]) {
      const k = restored()
      expect(k.chats.refused('1', err)).toBe(false)
      expect(k.chats.get()).toBe('1')
      expect(k.onDisk()).toEqual(record('1', 50))
    }
    // A restored bot chat.
    const bot = restored(record('7491000', 50, { is_bot: true }))
    expect(bot.chats.refused('7491000', BLOCKED)).toBe(false)
    expect(bot.chats.get()).toBe('7491000')
    expect(bot.onDisk()).toEqual(record('7491000', 50, { is_bot: true }))
    // Another chat refused.
    const other = restored()
    expect(other.chats.refused('5', BLOCKED)).toBe(false)
    expect(other.chats.get()).toBe('1')
    // The restored chat wrote again on this server: its mark has ended.
    const wrote = restored()
    wrote.chats.set(live('1', 51))
    expect(wrote.chats.refused('1', BLOCKED)).toBe(false)
    expect(wrote.chats.get()).toBe('1')
    expect(wrote.onDisk()).toEqual(record('1', 51))
    // Another chat took the served place, and then the restored chat is
    // refused: the chat served stays served and its file stays.
    const moved = restored()
    moved.chats.set(live('5', 51))
    expect(moved.chats.refused('1', BLOCKED)).toBe(false)
    expect(moved.chats.refused('5', BLOCKED)).toBe(false)
    expect(moved.chats.get()).toBe('5')
    expect(moved.onDisk()).toEqual(record('5', 51))
    // A chat that wrote to this server, never restored, keeps today's behaviour.
    const fresh = kept()
    fresh.chats.set(live('1', 1))
    expect(fresh.chats.refused('1', BLOCKED)).toBe(false)
    expect(fresh.chats.get()).toBe('1')
    expect(fresh.forgotten).toEqual([])
    // The file names another chat by the refusal, as a newer server's write
    // would: the chat is served no longer, and the file stays.
    const rewritten = restored()
    put(rewritten.file, record('5', 60))
    expect(rewritten.chats.refused('1', BLOCKED)).toBe(true)
    expect(rewritten.chats.get()).toBeUndefined()
    expect(rewritten.onDisk()).toEqual(record('5', 60))
    // An event handed in again that the order rule leaves out keeps the mark.
    const older = restored()
    older.chats.set(again('5', 49))
    expect(older.chats.refused('1', BLOCKED)).toBe(true)
  })

  test('the refusals that end serving a restored person chat', () => {
    expect(refusesChat(BLOCKED)).toBe(true)
    expect(refusesChat(NOT_FOUND)).toBe(true)
    expect(refusesChat(PRIVATE_NOT_FOUND)).toBe(true)
    expect(refusesChat({ error_code: 403, description: 'Forbidden: the bot can\'t send messages to the bot' })).toBe(true)
    expect(refusesChat({ error_code: 400, description: 'Bad Request: message text is empty' })).toBe(false)
    expect(refusesChat({ error_code: 429, description: 'Too Many Requests: retry after 5' })).toBe(false)
    expect(refusesChat(new Error('chat not found'))).toBe(false)
    expect(refusesChat(undefined)).toBe(false)
  })

  test('once closed for shutdown, a move, live or handed in again, changes neither the memory nor the file, and a refusal of the restored chat removes nothing', () => {
    const dir = scratch()
    put(join(dir, LAST_CHAT_FILE), record('1', 50))
    const k = kept(dir)
    k.chats.restore(BOT, all)
    k.chats.close()
    k.chats.set(live('5', 51))
    k.chats.set(again('5', 52))
    expect(k.chats.get()).toBe('1')
    expect(k.writes).toEqual([])
    expect(k.chats.refused('1', BLOCKED)).toBe(false)
    expect(k.chats.get()).toBe('1')
    expect(k.forgotten).toEqual([])
    expect(k.onDisk()).toEqual(record('1', 50))
  })
})
