import { describe, expect, test } from 'bun:test'
import { allowlisted, asText, BOT_TEXT_MAX, botReply, botTextPieces, BOT_USERNAME, CHAT_ID, chunk, createBotLookup, createConfirm, createPeers, groupMoved, listed, notAllowlisted, noticeChat, notNumeric, PeerError, plainObject, sendStyle, storedUsernameFix, telegramClean, telegramTrim, captionLength, unmetChat, type Peer } from './bots.ts'
import { FRAGMENT_CHARS, mergeInbound } from './batch.ts'
import { splitsPair } from './cut.ts'

// Another bot, made up for these tests.
const OTHER_BOT = { id: 7491000, username: 'peer_7491_bot' }

function peers(users: Record<string, Peer | Error> = {}) {
  const lookups: string[] = []
  const p = createPeers(async id => {
    lookups.push(id)
    const user = users[id]
    if (user instanceof Error) throw user
    return user ?? { is_bot: false }
  })
  return { p, lookups }
}

describe('where a message goes', () => {
  test('a bot that wrote gets its @username, and no lookup', async () => {
    const { p, lookups } = peers()
    p.learn({ ...OTHER_BOT, is_bot: true })
    expect(await p.target(String(OTHER_BOT.id))).toBe(`@${OTHER_BOT.username}`)
    expect(lookups).toEqual([])
  })

  test('the username of a chat known as a bot\'s, from its message or a lookup, and of no other chat, with no call', async () => {
    const { p, lookups } = peers({ '7777': { is_bot: true, username: 'quiet_bot' }, '6': { is_bot: false, username: 'someone' } })
    p.learn({ ...OTHER_BOT, is_bot: true })
    p.learn({ id: 3141592, is_bot: false, username: 'owner' })
    expect(p.botUsername(String(OTHER_BOT.id))).toBe(OTHER_BOT.username)
    expect(p.botUsername('3141592')).toBeUndefined()
    expect(p.botUsername('7777')).toBeUndefined()
    expect(lookups).toEqual([])
    await p.target('7777')
    await p.target('6')
    expect(p.botUsername('7777')).toBe('quiet_bot')
    expect(p.botUsername('6')).toBeUndefined()
    expect(lookups).toEqual(['7777', '6'])
  })

  test('a person with a username keeps the numeric id', async () => {
    const { p, lookups } = peers({ '6': { is_bot: false, username: 'someone' } })
    p.learn({ id: 3141592, is_bot: false, username: 'owner' })
    expect(await p.target('3141592')).toBe('3141592')
    expect(await p.target('6')).toBe('6')
    expect(lookups).toEqual(['6'])
  })

  test('a chat not heard from asks Telegram once, and keeps the answer', async () => {
    const { p, lookups } = peers({ '7777': { is_bot: true, username: 'quiet_bot' } })
    expect(await p.target('7777')).toBe('@quiet_bot')
    expect(await p.target('7777')).toBe('@quiet_bot')
    expect(await p.target('5')).toBe('5')
    expect(await p.target('5')).toBe('5')
    expect(lookups).toEqual(['7777', '5'])
    expect(p.isBot('7777')).toBe(true)
  })

  test('a group asks nothing and keeps its id', async () => {
    const { p, lookups } = peers()
    expect(await p.target('-1001654782309')).toBe('-1001654782309')
    expect(lookups).toEqual([])
  })

  test('a failed lookup fails the send, and the next send asks again', async () => {
    const users: Record<string, Peer | Error> = { '9': new Error('Bad Request: member not found') }
    const { p, lookups } = peers(users)
    await expect(p.target('9')).rejects.toThrow('could not tell whether chat 9 is a bot: Bad Request: member not found')
    users['9'] = { is_bot: true, username: 'later_bot' }
    expect(await p.target('9')).toBe('@later_bot')
    expect(lookups).toEqual(['9', '9'])
  })

  test('a bot without a username fails the send rather than going to its id', async () => {
    const { p } = peers({ '11': { is_bot: true } })
    await expect(p.target('11')).rejects.toThrow('bot 11 has no username')
  })

  test('a bot that writes again with a new username gets it', async () => {
    const { p } = peers()
    p.learn({ id: 12, is_bot: true, username: 'old_bot' })
    p.learn({ id: 12, is_bot: true, username: 'new_bot' })
    expect(await p.target('12')).toBe('@new_bot')
  })
})

describe('where a notice goes', () => {
  test('a person’s chat keeps it, a bot’s chat hands it to the owner chat', () => {
    const { p } = peers()
    p.learn({ id: 5, is_bot: false, username: 'manager' })
    p.learn({ ...OTHER_BOT, is_bot: true })
    expect(noticeChat('5', p, '3141592')).toBe('5')
    expect(noticeChat(String(OTHER_BOT.id), p, '3141592')).toBe('3141592')
    expect(noticeChat('-100', p, '3141592')).toBe('-100')
    expect(noticeChat(undefined, p, '3141592')).toBeUndefined()
  })

  test('with no owner chat, a bot’s notice goes nowhere', () => {
    const { p } = peers()
    p.learn({ ...OTHER_BOT, is_bot: true })
    expect(noticeChat(String(OTHER_BOT.id), p, undefined)).toBeUndefined()
  })

  test('a chat the server knows nothing about keeps its notice', () => {
    const { p } = peers()
    expect(p.isBot('5')).toBe(false)
    expect(noticeChat('5', p, '1')).toBe('5')
  })
})

describe('whether a chat is a bot’s', () => {
  test('from what the server heard, else from Telegram once; a group asks nothing', async () => {
    const { p, lookups } = peers({ '7777': { is_bot: true, username: 'quiet_bot' } })
    p.learn({ ...OTHER_BOT, is_bot: true })
    p.learn({ id: 5, is_bot: false })
    expect(await p.botChat(String(OTHER_BOT.id))).toBe(true)
    expect(await p.botChat('5')).toBe(false)
    expect(await p.botChat('7777')).toBe(true)
    expect(await p.target('7777')).toBe('@quiet_bot')
    expect(await p.botChat('6')).toBe(false)
    expect(await p.botChat('-100')).toBe(false)
    expect(lookups).toEqual(['7777', '6'])
  })

  test('a failed lookup fails, as a send to the chat would', async () => {
    const { p } = peers({ '9': new Error('Bad Request: member not found') })
    await expect(p.botChat('9')).rejects.toThrow('could not tell whether chat 9 is a bot')
  })

  test('the entry kept for a chat, from a message or a lookup, a forgotten one included, with no call', async () => {
    const { p, lookups } = peers({ '7777': { is_bot: true, username: 'quiet_bot' } })
    p.learn({ ...OTHER_BOT, is_bot: true })
    p.learn({ id: 5, is_bot: false })
    expect(p.kept(String(OTHER_BOT.id))).toEqual({ is_bot: true, username: OTHER_BOT.username })
    expect(p.kept('5')).toEqual({ is_bot: false })
    expect(p.kept('7777')).toBeUndefined()
    expect(p.kept('6')).toBeUndefined()
    expect(lookups).toEqual([])
    await p.target('7777')
    expect(p.kept('7777')).toEqual({ is_bot: true, username: 'quiet_bot' })
    p.forget(String(OTHER_BOT.id))
    expect(p.kept(String(OTHER_BOT.id))).toEqual({ is_bot: true, username: OTHER_BOT.username })
    expect(lookups).toEqual(['7777'])
  })
})

describe('how a reply or an edit goes', () => {
  test('to a bot, plain whatever the format', () => {
    for (const format of ['rich', 'markdownv2', 'text', 'other']) expect(sendStyle(format, true)).toBe('text')
  })

  test('to a person or a group, as asked', () => {
    expect(sendStyle('rich', false)).toBe('rich')
    expect(sendStyle('markdownv2', false)).toBe('markdownv2')
    expect(sendStyle('text', false)).toBe('text')
    expect(sendStyle('other', false)).toBe('text')
  })
})

// A promise a test settles by hand, to hold a call open.
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Usernames of made-up bots.
const SEVEN = 'Seven_PeerBot'
const SEVEN_LOWER = 'seven_peerbot'
const STORED = 'stored_seven_bot'
const NEW = 'new_seven_bot'
const OLD = 'old_seven_bot'
const WROTE = 'wrote_seven_bot'
const LOOKED = 'looked_up_seven_bot'
const PEER = 'seven_peer_bot'
const RIGHT = 'right_one_bot'

// What Telegram's fields carry in these tests, so an error can be searched for it.
const MARKER = 'text-telegram-returned'

describe('which lists and ids count', () => {
  test('only an array counts as a list, matched by element', () => {
    expect(listed(['1', '2345'], '2345')).toBe(true)
    expect(listed(['1', '2345'], '234')).toBe(false)
    expect(listed('12345', '234')).toBe(false)
    expect(listed('12345', '12345')).toBe(false)
    expect(listed({ '23': true }, '23')).toBe(false)
    expect(listed([23], '23')).toBe(false)
    expect(listed(undefined, '23')).toBe(false)
    expect(listed(null, '23')).toBe(false)
  })

  test('a chat id is numeric, without a leading zero', () => {
    for (const id of ['1', '7001', '-100', '-1001']) expect(CHAT_ID.test(id)).toBe(true)
    for (const id of ['0', '-0', '0123', '-0100', '1.5', '1e3', '', ' 1', 'constructor', 'toString', '@somebot', '+1']) {
      expect(CHAT_ID.test(id)).toBe(false)
    }
  })

  test('a bot username is 5 to 32 letters, digits and underscores ending in bot in any case', () => {
    for (const name of ['TetrisBot', 'tetris_bot', 'abBOT', 'Fresh_PeerBot', 'a'.repeat(29) + 'bot']) expect(BOT_USERNAME.test(name)).toBe(true)
    for (const name of ['abot', 'a'.repeat(30) + 'bot', 'peer_bat', 'peer-bot', '@' + 'peerbot', 'peer bot', 'botpeer', 'пирbot']) {
      expect(BOT_USERNAME.test(name)).toBe(false)
    }
  })

  test('a plain object is an object that is not null or an array', () => {
    expect(plainObject({})).toBe(true)
    for (const v of [[], null, 'x', 1, true, undefined]) expect(plainObject(v)).toBe(false)
  })
})

// Telegram as the fallback sees it: getChatMember answers by id, and getChat
// by username. An unopened user's chat opens with a getChat by its username.
// fail answers a call, named as calls records it, with Telegram's code and
// description, or with an error that carries no code, as a lost connection.
type Failure = { error_code: number; description: string } | { message: string }
function telegram(opts: {
  users?: Record<string, Peer & { id: number }>
  unopened?: string[]
  closed?: string[]
  names?: Record<string, number>
  refuse?: string[]
  flood?: string[]
  fail?: Record<string, Failure>
} = {}) {
  const calls: string[] = []
  const lines: string[] = []
  const opened = new Set<string>()
  const refuse = (description: string, error_code = 400, parameters: object = {}) =>
    Object.assign(new Error(`Call to 'x' failed! (${error_code}: ${description})`), { error_code, description, parameters })
  const failed = (call: string) => {
    const f = opts.fail?.[call]
    if (f) throw 'error_code' in f ? refuse(f.description, f.error_code) : new Error(f.message)
  }
  const getChatMember = async (id: string) => {
    calls.push(`getChatMember ${id}`)
    failed(`getChatMember ${id}`)
    if (opts.flood?.includes(id)) throw refuse('Too Many Requests: retry after 7', 429, { retry_after: 7 })
    if (opts.closed?.includes(id) || (opts.unopened?.includes(id) && !opened.has(id))) throw refuse('Bad Request: chat not found')
    const user = opts.users?.[id]
    if (!user) throw refuse('Bad Request: member not found')
    return { ...user, first_name: MARKER } as Peer
  }
  const getChat = async (chatId: string) => {
    calls.push(`getChat ${chatId}`)
    failed(`getChat ${chatId}`)
    const name = chatId.slice(1).toLowerCase()
    if (opts.refuse?.includes(name)) throw refuse('Bad Request: chat not found')
    const id = opts.names?.[name] ?? Object.values(opts.users ?? {}).find(u => u.username?.toLowerCase() === name)?.id
    if (id === undefined) throw refuse('Bad Request: chat not found')
    opened.add(String(id))
    return { id, type: 'private', username: chatId.slice(1), first_name: MARKER, bio: MARKER, description: MARKER }
  }
  return { calls, lines, getChatMember, getChat }
}

function fallback(t: ReturnType<typeof telegram>, access: { allowFrom: unknown; botUsernames: unknown }, pinned?: boolean) {
  return createBotLookup({ getChatMember: t.getChatMember, getChat: t.getChat, access: () => access, log: line => t.lines.push(line), ...(pinned ? { pinned } : {}) })
}

// The tails a lookup failure adds: what reaches a chat Telegram cannot
// describe, the fix of a stored username, and on a pinned server the restart.
const UNMET = (id: string) => `a person is reached once they write to this bot in a private chat, and another bot once its username is stored, which only the owner does, in the terminal, with /telegram:access bot ${id} @username`
const FIX = (id: string) => `only the owner stores the bot's own username, in the terminal, with /telegram:access bot ${id} @username, which replaces the one stored`
const RESTART = '; this server reads access.json only at its start (TELEGRAM_ACCESS_MODE=static), so a change reaches it once the session restarts'

async function failsWith(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    expect(text).not.toContain(MARKER)
    return text
  }
  throw new Error('expected a failure')
}

describe('the first message to a bot that never wrote', () => {
  const BOT7 = { id: 7, is_bot: true, username: SEVEN }

  test('a chat getChatMember describes needs no getChat', async () => {
    const t = telegram({ users: { '7': BOT7 } })
    const lookup = fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })
    expect((await lookup('7')).username).toBe(SEVEN)
    expect(t.calls).toEqual(['getChatMember 7'])
  })

  test('an unopened chat opens by the stored username, and the answer is the user getChatMember then gives', async () => {
    const t = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
    const lookup = fallback(t, { allowFrom: ['1', '7'], botUsernames: { '7': SEVEN } })
    const user = await lookup('7')
    expect(user.is_bot).toBe(true)
    expect(user.username).toBe(SEVEN)
    expect(t.calls).toEqual(['getChatMember 7', `getChat @${SEVEN}`, 'getChatMember 7'])
    expect(t.lines).toEqual([`opened chat 7 by @${SEVEN}`])
  })

  test('a stored username in another case is the same name, and the send takes the case Telegram gives', async () => {
    const t = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
    const lookup = fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN_LOWER } })
    expect((await lookup('7')).username).toBe(SEVEN)
    expect(t.calls).toEqual(['getChatMember 7', `getChat @${SEVEN_LOWER}`, 'getChatMember 7'])
  })

  test('a username whose chat is another id sends nothing and writes no opened line', async () => {
    const t = telegram({ users: { '7': BOT7 }, unopened: ['7'], names: { seven_peerbot: 99 } })
    const lookup = fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })
    expect(await failsWith(lookup('7'))).toBe(`@${SEVEN} is chat 99, not 7; ${FIX('7')}`)
    expect(t.calls).toEqual(['getChatMember 7', `getChat @${SEVEN}`])
    expect(t.lines).toEqual([])
  })

  test('a refused getChat fails with its method, code and description, and writes no opened line', async () => {
    const t = telegram({ users: { '7': BOT7 }, unopened: ['7'], refuse: [SEVEN_LOWER] })
    const lookup = fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })
    expect(await failsWith(lookup('7'))).toBe(`could not open chat 7 by @${SEVEN}: getChat failed (400: Bad Request: chat not found); ${FIX('7')}`)
    expect(t.lines).toEqual([])
  })

  test('a getChat refused with any 400 names the command that replaces the stored username, and one refused with any other code names none', async () => {
    const opened = (code: number, description: string) => {
      const t = telegram({ users: { '7': BOT7 }, unopened: ['7'], fail: { [`getChat @${SEVEN}`]: { error_code: code, description } } })
      return failsWith(fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })('7'))
    }
    expect(await opened(400, 'Bad Request: username is invalid')).toBe(`could not open chat 7 by @${SEVEN}: getChat failed (400: Bad Request: username is invalid); ${FIX('7')}`)
    for (const [code, description] of [[429, 'Too Many Requests: retry after 3'], [500, 'Internal Server Error'], [403, 'Forbidden: bot was blocked by the user']] as const) {
      expect(await opened(code, description)).toBe(`could not open chat 7 by @${SEVEN}: getChat failed (${code}: ${description})`)
    }
  })

  test('a getChatMember after getChat that fails or describes no bot sends nothing', async () => {
    const closed = telegram({ users: { '7': BOT7 }, closed: ['7'] })
    expect(await failsWith(fallback(closed, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })('7')))
      .toBe(`chat 7 opened by @${SEVEN}, but getChatMember failed (400: Bad Request: chat not found)`)
    const person = telegram({ users: { '7': { ...BOT7, is_bot: false } }, unopened: ['7'] })
    expect(await failsWith(fallback(person, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })('7')))
      .toBe(`chat 7 is not a bot, so nothing goes to @${SEVEN}`)
    const nameless = telegram({ users: { '7': { id: 7, is_bot: true } }, unopened: ['7'], names: { seven_peerbot: 7 } })
    expect(await failsWith(fallback(nameless, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })('7')))
      .toBe('bot 7 has no username to send to')
  })

  test('a username Telegram gives other than the stored one is used only once getChat by it returns the id', async () => {
    const access = { allowFrom: ['7'], botUsernames: { '7': STORED } }
    const ok = telegram({ users: { '7': BOT7 }, unopened: ['7'], names: { stored_seven_bot: 7 } })
    expect((await fallback(ok, access)('7')).username).toBe(SEVEN)
    expect(ok.calls).toEqual(['getChatMember 7', `getChat @${STORED}`, 'getChatMember 7', `getChat @${SEVEN}`])

    const elsewhere = telegram({ users: { '7': BOT7 }, unopened: ['7'], names: { stored_seven_bot: 7, seven_peerbot: 98 } })
    const moved = await failsWith(fallback(elsewhere, access)('7'))
    expect(moved).toBe('the username Telegram gives for 7 is chat 98, not 7')
    expect(moved.toLowerCase()).not.toContain(SEVEN_LOWER)

    const refused = telegram({ users: { '7': BOT7 }, unopened: ['7'], names: { stored_seven_bot: 7 }, refuse: [SEVEN_LOWER] })
    const gone = await failsWith(fallback(refused, access)('7'))
    expect(gone).toBe('could not check the username Telegram gives for 7: getChat failed (400: Bad Request: chat not found)')
    expect(gone.toLowerCase()).not.toContain(SEVEN_LOWER)
  })

  test('flood control fails as it is, retry figure included, with no getChat', async () => {
    const t = telegram({ users: { '7': BOT7 }, flood: ['7'] })
    const err = await failsWith(fallback(t, { allowFrom: ['7'], botUsernames: { '7': SEVEN } })('7'))
    expect(err).toBe("Call to 'x' failed! (429: Too Many Requests: retry after 7)")
    expect(t.calls).toEqual(['getChatMember 7'])
  })

  test('with no username stored, a getChatMember refused with any 400 names what reaches the chat, by its code and never its words', async () => {
    const t = telegram({ users: {} })
    expect(await failsWith(fallback(t, { allowFrom: ['7'], botUsernames: {} })('7')))
      .toBe(`could not tell whether chat 7 is a bot: Call to 'x' failed! (400: Bad Request: member not found); ${UNMET('7')}`)
    expect(t.calls).toEqual(['getChatMember 7'])
  })

  test('with no username stored, a getChatMember refused with any other code, or with no answer, fails as it did, naming no command', async () => {
    const cases: [Failure, string][] = [
      [{ error_code: 500, description: 'Internal Server Error' }, "Call to 'x' failed! (500: Internal Server Error)"],
      [{ error_code: 401, description: 'Unauthorized' }, "Call to 'x' failed! (401: Unauthorized)"],
      [{ error_code: 403, description: 'Forbidden: user is deactivated' }, "Call to 'x' failed! (403: Forbidden: user is deactivated)"],
      [{ error_code: 404, description: 'Not Found' }, "Call to 'x' failed! (404: Not Found)"],
      [{ message: 'ECONNRESET: the connection was reset' }, 'ECONNRESET: the connection was reset'],
    ]
    // No username stored: an id on allowFrom with no entry of its own, and an
    // id not on allowFrom, whose entry then counts for nothing.
    for (const access of [{ allowFrom: ['7'], botUsernames: {} }, { allowFrom: ['1'], botUsernames: { '7': SEVEN } }]) {
      for (const [fail, words] of cases) {
        const t = telegram({ users: { '7': BOT7 }, fail: { 'getChatMember 7': fail } })
        expect(await failsWith(fallback(t, access)('7'))).toBe(words)
        expect(t.calls).toEqual(['getChatMember 7'])
      }
    }
  })

  test('with a stored entry that is no bot username, any refusal but flood control fails naming the command that replaces it', async () => {
    const t = telegram({ users: { '7': BOT7 }, fail: { 'getChatMember 7': { error_code: 500, description: 'Internal Server Error' } } })
    expect(await failsWith(fallback(t, { allowFrom: ['7'], botUsernames: { '7': 'seven_peerbat' } })('7')))
      .toBe(`botUsernames entry for 7 is not a bot username; ${FIX('7')}`)
    expect(t.calls).toEqual(['getChatMember 7'])
  })

  test('an id not in an allowFrom array, or a map without an own entry for it, fails with Telegram\'s 400 and what reaches the chat, with no getChat', async () => {
    const cases: { allowFrom: unknown; botUsernames: unknown }[] = [
      { allowFrom: ['1'], botUsernames: { '7': SEVEN } },
      { allowFrom: '17', botUsernames: { '7': SEVEN } },
      { allowFrom: { '7': true }, botUsernames: { '7': SEVEN } },
      { allowFrom: ['7'], botUsernames: undefined },
      { allowFrom: ['7'], botUsernames: SEVEN },
      { allowFrom: ['7'], botUsernames: [SEVEN] },
      { allowFrom: ['7'], botUsernames: null },
      { allowFrom: ['7'], botUsernames: { '8': SEVEN } },
      { allowFrom: ['7'], botUsernames: Object.create({ '7': SEVEN }) },
    ]
    for (const access of cases) {
      const t = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
      expect(await failsWith(fallback(t, access)('7'))).toBe(`could not tell whether chat 7 is a bot: Call to 'x' failed! (400: Bad Request: chat not found); ${UNMET('7')}`)
      expect(t.calls).toEqual(['getChatMember 7'])
    }
    const pinned = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
    expect(await failsWith(fallback(pinned, cases[0]!, true)('7'))).toBe(`could not tell whether chat 7 is a bot: Call to 'x' failed! (400: Bad Request: chat not found); ${UNMET('7')}${RESTART}`)
  })

  test('an entry the rule rejects fails with its own error, without its value, and with no getChat', async () => {
    for (const value of ['seven_peerbat', 'Seven-PeerBot', `@${SEVEN}`, 'abot', 7, null, [SEVEN], { name: SEVEN }]) {
      const t = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
      const err = await failsWith(fallback(t, { allowFrom: ['7'], botUsernames: { '7': value } })('7'))
      expect(err).toBe(`botUsernames entry for 7 is not a bot username; ${FIX('7')}`)
      expect(t.calls).toEqual(['getChatMember 7'])
    }
  })

  test('on a pinned server, each stored username fix also says the change waits for a restart', async () => {
    const access = { allowFrom: ['7'], botUsernames: { '7': SEVEN } }
    const entry = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
    expect(await failsWith(fallback(entry, { allowFrom: ['7'], botUsernames: { '7': 'seven_peerbat' } }, true)('7')))
      .toBe(`botUsernames entry for 7 is not a bot username; ${FIX('7')}${RESTART}`)
    const refused = telegram({ users: { '7': BOT7 }, unopened: ['7'], refuse: [SEVEN_LOWER] })
    expect(await failsWith(fallback(refused, access, true)('7')))
      .toBe(`could not open chat 7 by @${SEVEN}: getChat failed (400: Bad Request: chat not found); ${FIX('7')}${RESTART}`)
    const elsewhere = telegram({ users: { '7': BOT7 }, unopened: ['7'], names: { seven_peerbot: 99 } })
    expect(await failsWith(fallback(elsewhere, access, true)('7'))).toBe(`@${SEVEN} is chat 99, not 7; ${FIX('7')}${RESTART}`)
  })

  test('access is read at each lookup, so an entry added later counts', async () => {
    const t = telegram({ users: { '7': BOT7 }, unopened: ['7'] })
    const access: { allowFrom: unknown; botUsernames: unknown } = { allowFrom: ['7'], botUsernames: {} }
    const lookup = fallback(t, access)
    await failsWith(lookup('7'))
    access.botUsernames = { '7': SEVEN }
    expect((await lookup('7')).username).toBe(SEVEN)
  })
})

describe('the words of an access failure', () => {
  const BOTH = (id: string) => `chat ${id} is not allowlisted: only the owner allowlists a chat, in the terminal, with /telegram:access allow ${id} for a person, who is reached once they have written to this bot in a private chat, or /telegram:access bot ${id} @username for another bot`
  const ONE_BOT = (id: string) => `chat ${id} is not allowlisted: only the owner adds another bot, in the terminal, with /telegram:access bot ${id} @username`
  const ONE_PERSON = (id: string) => `chat ${id} is not allowlisted: only the owner allowlists a chat, in the terminal, with /telegram:access allow ${id}, and this person is reached once they have written to this bot in a private chat`
  const GROUP = (id: string) => `chat ${id} is not allowlisted: only the owner allowlists a chat, in the terminal, with /telegram:access group add ${id}, since a negative id is a group's or a channel's`
  const KEEP = (old: string) => `; keep group ${old} on the allowlist, so a later send to it names chat -1009`

  test('a refused numeric id names the command that fits it, the id filled in', () => {
    const none = notAllowlisted('7050', false, undefined)
    expect(none).toBe(BOTH('7050'))
    expect(none).not.toContain('group add')
    const bot = notAllowlisted('7050', false, { is_bot: true, username: 'fifty_peer_bot' })
    expect(bot).toBe(ONE_BOT('7050'))
    expect(bot).not.toContain('fifty_peer_bot')
    expect(bot).not.toContain('allow 7050')
    const person = notAllowlisted('7050', false, { is_bot: false })
    expect(person).toBe(ONE_PERSON('7050'))
    expect(person).not.toContain('/telegram:access bot')
    for (const peer of [undefined, { is_bot: true, username: 'fifty_peer_bot' }, { is_bot: false }]) {
      const group = notAllowlisted('-1001654782309', false, peer)
      expect(group).toBe(GROUP('-1001654782309'))
      expect(group).not.toContain('allow -1001654782309')
      expect(group).not.toContain('/telegram:access bot')
    }
  })

  test('on a pinned server each refusal that names a command says the change waits for a restart, and on a live one none does', () => {
    const forms: [string, string][] = [
      [notAllowlisted('7050', true, undefined), BOTH('7050')],
      [notAllowlisted('7050', true, { is_bot: true }), ONE_BOT('7050')],
      [notAllowlisted('7050', true, { is_bot: false }), ONE_PERSON('7050')],
      [notAllowlisted('-200', true, undefined), GROUP('-200')],
    ]
    for (const [pinned, live] of forms) expect(pinned).toBe(live + RESTART)
    expect(notNumeric('@x', false)).toBe('chat @x is not allowlisted: chat ids are numeric, and only the owner adds another bot, in the terminal, with /telegram:access bot <id> @username')
    expect(notNumeric('@x', true)).toBe(notNumeric('@x', false) + RESTART)
    for (const live of [notAllowlisted('7050', false, undefined), notAllowlisted('-200', false, undefined), notNumeric('@x', false)]) {
      expect(live).not.toContain('access.json')
    }
  })

  test('an allowlisted id that did not come as text is told to pass it as text, with no command', () => {
    const words = asText('7050')
    expect(words).toBe('chat 7050 is allowlisted, but chat_id did not come as text: pass it as the text "7050"')
    expect(words).not.toContain('/telegram:access')
    expect(words).not.toContain('access.json')
  })

  test('the gate counts an id as given: allowFrom by element, a groups key as text', () => {
    expect(allowlisted({ allowFrom: ['7050'] }, '7050')).toBe(true)
    expect(allowlisted({ allowFrom: ['7050'] }, 7050)).toBe(false)
    expect(allowlisted({ allowFrom: ['7050'] }, ['7050'])).toBe(false)
    expect(allowlisted({ groups: { '-100': {} } }, '-100')).toBe(true)
    expect(allowlisted({ groups: { '-100': {} } }, -100)).toBe(true)
    expect(allowlisted({ groups: ['-100'] }, '0')).toBe(false)
    expect(allowlisted({ groups: Object.create({ '-100': {} }) }, '-100')).toBe(false)
    expect(allowlisted({ allowFrom: '7050', groups: null }, '7050')).toBe(false)
  })

  test('a group Telegram moved names its new id and the command that keeps the old group\'s settings', () => {
    const moved = (entry: unknown, pinned = false) => groupMoved('-100', '-1009', { allowFrom: ['1'], groups: { '-100': entry } }, pinned)
    const lead = 'Telegram moved group -100 to chat -1009, where its messages now go: only the owner allowlists that chat, in the terminal,'
    expect(moved({ requireMention: false, allowFrom: ['5', '6'] })).toBe(`${lead} with /telegram:access group add -1009 --no-mention --allow 5,6, which keeps the settings of group -100${KEEP('-100')}`)
    for (const entry of [{ requireMention: true, allowFrom: [] }, { allowFrom: null }, {}]) {
      expect(moved(entry)).toBe(`${lead} with /telegram:access group add -1009, which keeps the settings of group -100${KEEP('-100')}`)
    }
    for (const entry of [{ allowFrom: '5' }, { allowFrom: [5] }, { requireMention: 0 }]) {
      const words = moved(entry)
      expect(words).toBe(`${lead} by copying the entry of group -100 in access.json to -1009 by hand, since /telegram:access group add cannot write its settings${KEEP('-100')}`)
      expect(words).not.toContain('group add -1009')
    }
    expect(groupMoved('-4123', '-1009', { allowFrom: ['1', '-4123'], groups: {} }, false))
      .toBe(`Telegram moved group -4123 to chat -1009, where its messages now go: only the owner allowlists that chat, in the terminal, with /telegram:access allow -1009${KEEP('-4123')}`)
    // An old id on allowFrom as a JSON number, which the gate lets through
    // for a chat_id sent as that number, reaches here as text.
    expect(groupMoved('-4123', '-1009', { allowFrom: [-4123], groups: {} }, false))
      .toBe(`Telegram moved group -4123 to chat -1009, where its messages now go: only the owner allowlists that chat, in the terminal, with /telegram:access allow -1009${KEEP('-4123')}`)
    expect(moved({ requireMention: false, allowFrom: ['5', '6'] }, true)).toBe(`${lead} with /telegram:access group add -1009 --no-mention --allow 5,6, which keeps the settings of group -100${KEEP('-100')}${RESTART}`)
    expect(moved({ allowFrom: '5' }, true)).toBe(`${lead} by copying the entry of group -100 in access.json to -1009 by hand, since /telegram:access group add cannot write its settings${KEEP('-100')}${RESTART}`)
    expect(groupMoved('-4123', '-1009', { allowFrom: ['-4123'] }, true)).toContain(`allow -1009${KEEP('-4123')}${RESTART}`)
  })

  test('a moved group whose old id has left the allowlist since the gate passed names group add for the new id alone', () => {
    const gone = 'Telegram moved group -100 to chat -1009, where its messages now go: only the owner allowlists that chat, in the terminal, with /telegram:access group add -1009'
    expect(groupMoved('-100', '-1009', { allowFrom: ['1'], groups: {} }, false)).toBe(gone)
    expect(groupMoved('-100', '-1009', { allowFrom: ['1'], groups: {} }, true)).toBe(gone + RESTART)
  })

  test('a group moved to an id already allowlisted names no command, pinned or not', () => {
    const already = 'Telegram moved group -100 to chat -1009, which is already allowlisted, so a new message to that group goes to chat -1009'
    for (const entry of [{ requireMention: false, allowFrom: ['5', '6'] }, {}, { allowFrom: '5' }]) {
      for (const pinned of [false, true]) {
        expect(groupMoved('-100', '-1009', { allowFrom: ['1', '-1009'], groups: { '-100': entry } }, pinned)).toBe(already)
        expect(groupMoved('-100', '-1009', { allowFrom: ['1'], groups: { '-100': entry, '-1009': {} } }, pinned)).toBe(already)
      }
    }
    expect(groupMoved('-4123', '-1009', { allowFrom: ['-4123', '-1009'] }, true)).toBe(already.replace('-100 ', '-4123 '))
    // A groups array, or a key the object only inherits, lets nothing through.
    const array = groupMoved('-100', '-1009', { allowFrom: ['-100'], groups: ['-1009'] as unknown }, false)
    expect(array).toContain('/telegram:access allow -1009')
    const inherited = groupMoved('-100', '-1009', { allowFrom: [], groups: Object.assign(Object.create({ '-1009': {} }), { '-100': {} }) }, false)
    expect(inherited).toContain('/telegram:access group add -1009')
  })

  test('every form that names a command or access.json says only the owner runs it, in the terminal', () => {
    const forms: string[] = []
    for (const pinned of [false, true]) {
      forms.push(notNumeric('@x', pinned), unmetChat('7', pinned), storedUsernameFix('7', pinned))
      for (const peer of [undefined, { is_bot: true }, { is_bot: false }]) forms.push(notAllowlisted('7050', pinned, peer), notAllowlisted('-200', pinned, peer))
      for (const entry of [{ requireMention: false, allowFrom: ['5'] }, {}, { allowFrom: '5' }]) {
        forms.push(groupMoved('-100', '-1009', { groups: { '-100': entry } }, pinned), groupMoved('-100', '-1009', { groups: { '-100': entry, '-1009': {} } }, pinned))
      }
      forms.push(groupMoved('-4123', '-1009', { allowFrom: ['-4123'] }, pinned), groupMoved('-4123', '-1009', { allowFrom: [] }, pinned))
    }
    const named = forms.filter(f => f.includes('/telegram:access') || f.includes('access.json'))
    expect(named.length).toBeGreaterThan(20)
    for (const form of named) {
      expect(form).toContain('only the owner')
      expect(form).toContain('in the terminal')
    }
    const free = forms.filter(f => f.includes('already allowlisted'))
    expect(free.length).toBe(6)
    for (const form of free) {
      expect(form).not.toContain('/telegram:access')
      expect(form).not.toContain('access.json')
    }
    expect(asText('7050')).not.toMatch(/\/telegram:access|access\.json/)
  })
})

describe('confirming a username', () => {
  test('passes when getChat returns the chat, and names only ids otherwise', async () => {
    const confirm = createConfirm(async chatId => ({ id: chatId === `@${RIGHT}` ? 7 : 99, first_name: MARKER }))
    await confirm('7', RIGHT)
    const err = await failsWith(confirm('7', 'wrong_one_bot'))
    expect(err).toBe('the username Telegram gives for 7 is chat 99, not 7')
    const refused = createConfirm(async () => { throw Object.assign(new Error('x'), { error_code: 400, description: 'Bad Request: chat not found' }) })
    expect(await failsWith(refused('7', 'gone_one_bot'))).toBe('could not check the username Telegram gives for 7: getChat failed (400: Bad Request: chat not found)')
  })
})

describe('after a message to a bot went elsewhere', () => {
  // A lookup and a confirm a test answers by hand.
  function held(confirmed = true) {
    const lookups: ReturnType<typeof deferred<Peer>>[] = []
    const confirms: { chatId: string; username: string; done: ReturnType<typeof deferred<void>> }[] = []
    const p = createPeers(
      () => { const d = deferred<Peer>(); lookups.push(d); return d.promise },
      (chatId, username) => {
        const done = deferred<void>()
        confirms.push({ chatId, username, done })
        if (confirmed === false) done.reject(new PeerError(`the username Telegram gives for ${chatId} is chat 99, not ${chatId}`))
        return done.promise
      },
    )
    return { p, lookups, confirms }
  }
  const tick = () => Bun.sleep(5)

  test('isBot and botChat keep answering true with no call, and the next target asks again and keeps the answer once confirm passes', async () => {
    const { p, lookups, confirms } = held()
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    expect(p.isBot('7')).toBe(true)
    expect(await p.botChat('7')).toBe(true)
    expect(noticeChat('7', p, '1')).toBe('1')
    expect(lookups).toHaveLength(0)
    const target = p.target('7')
    await tick()
    lookups[0]!.resolve({ is_bot: true, username: NEW })
    await tick()
    expect(confirms.map(c => [c.chatId, c.username])).toEqual([['7', NEW]])
    confirms[0]!.done.resolve()
    expect(await target).toBe(`@${NEW}`)
    // Kept: the next target is a cache hit.
    expect(await p.target('7')).toBe(`@${NEW}`)
    expect(lookups).toHaveLength(1)
  })

  test('a confirm that fails keeps the forgotten entry, sends nothing, and the next target asks again', async () => {
    const { p, lookups, confirms } = held(false)
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    const target = p.target('7')
    await tick()
    lookups[0]!.resolve({ is_bot: true, username: 'old_seven_bot' })
    expect(await failsWith(target)).toBe('the username Telegram gives for 7 is chat 99, not 7')
    expect(confirms).toHaveLength(1)
    expect(p.isBot('7')).toBe(true)
    const again = p.target('7')
    await tick()
    expect(lookups).toHaveLength(2)
    lookups[1]!.resolve({ is_bot: true, username: 'old_seven_bot' })
    await failsWith(again)
  })

  test('a lookup that describes no bot, or a bot with no username, keeps the forgotten entry and gets no confirm', async () => {
    for (const [answer, error] of [
      [{ is_bot: false, username: 'seven_person' }, 'Telegram no longer describes chat 7 as a bot'],
      [{ is_bot: true }, 'bot 7 has no username to send to'],
    ] as [Peer, string][]) {
      const { p, lookups, confirms } = held()
      p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
      p.forget('7')
      const target = p.target('7')
      await tick()
      lookups[0]!.resolve(answer)
      expect(await failsWith(target)).toBe(error)
      expect(confirms).toHaveLength(0)
      expect(p.isBot('7')).toBe(true)
      expect(await p.botChat('7')).toBe(true)
      expect(noticeChat('7', p, '1')).toBe('1')
    }
  })

  test('with no confirm given, a forgotten entry keeps nothing and sends nothing', async () => {
    const lookups: string[] = []
    const p = createPeers(async id => { lookups.push(id); return { is_bot: true, username: NEW } })
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    expect(await failsWith(p.target('7'))).toBe('bot 7 needs its username checked and no check was given')
    expect(await failsWith(p.target('7'))).toBe('bot 7 needs its username checked and no check was given')
    expect(lookups).toEqual(['7', '7'])
    expect(p.isBot('7')).toBe(true)
  })

  test('a lookup still running when forget is called keeps its answer only once confirm passes', async () => {
    const { p, lookups, confirms } = held()
    const first = p.target('7')
    await tick()
    p.forget('7')
    lookups[0]!.resolve({ is_bot: true, username: PEER })
    await tick()
    expect(confirms).toHaveLength(1)
    confirms[0]!.done.resolve()
    expect(await first).toBe(`@${PEER}`)

    const failing = held(false)
    const second = failing.p.target('7')
    await tick()
    failing.p.forget('7')
    failing.lookups[0]!.resolve({ is_bot: true, username: PEER })
    await failsWith(second)
    expect(failing.p.isBot('7')).toBe(false)
  })

  test('an answer whose confirm overlapped another forget goes through confirm again', async () => {
    const { p, lookups, confirms } = held()
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    const target = p.target('7')
    await tick()
    lookups[0]!.resolve({ is_bot: true, username: NEW })
    await tick()
    expect(confirms).toHaveLength(1)
    p.forget('7')
    confirms[0]!.done.resolve()
    await tick()
    expect(confirms).toHaveLength(2)
    confirms[1]!.done.resolve()
    expect(await target).toBe(`@${NEW}`)
    expect(lookups).toHaveLength(1)
  })

  test('a message from the bot while the lookup is open keeps its own entry, with no confirm; a forget after it brings confirm back', async () => {
    const learned = held()
    learned.p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    learned.p.forget('7')
    const target = learned.p.target('7')
    await tick()
    learned.p.learn({ id: 7, is_bot: true, username: WROTE })
    learned.lookups[0]!.resolve({ is_bot: true, username: LOOKED })
    expect(await target).toBe(`@${WROTE}`)
    expect(learned.confirms).toHaveLength(0)
    expect(await learned.p.target('7')).toBe(`@${WROTE}`)

    const forgotten = held()
    forgotten.p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    forgotten.p.forget('7')
    const next = forgotten.p.target('7')
    await tick()
    forgotten.p.learn({ id: 7, is_bot: true, username: WROTE })
    forgotten.p.forget('7')
    forgotten.lookups[0]!.resolve({ is_bot: true, username: LOOKED })
    await tick()
    expect(forgotten.confirms.map(c => c.username)).toEqual([LOOKED])
    forgotten.confirms[0]!.done.resolve()
    expect(await next).toBe(`@${LOOKED}`)
  })

  test('a message from the bot while confirm runs keeps its own entry', async () => {
    const { p, lookups, confirms } = held()
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    const target = p.target('7')
    await tick()
    lookups[0]!.resolve({ is_bot: true, username: LOOKED })
    await tick()
    p.learn({ id: 7, is_bot: true, username: WROTE })
    confirms[0]!.done.resolve()
    expect(await target).toBe(`@${WROTE}`)
    expect(confirms).toHaveLength(1)
  })

  test('of two lookups after forget, the one that comes second keeps the entry the first one’s confirm vouched for', async () => {
    const { p, lookups, confirms } = held()
    p.learn({ id: 7, is_bot: true, username: OLD })
    p.forget('7')
    const first = p.target('7')
    const second = p.target('7')
    await tick()
    expect(lookups).toHaveLength(2)
    lookups[0]!.resolve({ is_bot: true, username: NEW })
    await tick()
    confirms[0]!.done.resolve()
    expect(await first).toBe(`@${NEW}`)
    lookups[1]!.resolve({ is_bot: true, username: LOOKED })
    expect(await second).toBe(`@${NEW}`)
    expect(confirms).toHaveLength(1)
    expect(await p.target('7')).toBe(`@${NEW}`)
  })

  test('a lookup error after forget keeps its usual wording', async () => {
    const p = createPeers(async () => { throw new Error('Bad Request: member not found') }, async () => {})
    p.learn({ id: 7, is_bot: true, username: 'old_seven_bot' })
    p.forget('7')
    expect(await failsWith(p.target('7'))).toBe('could not tell whether chat 7 is a bot: Bad Request: member not found')
    expect(p.isBot('7')).toBe(true)
  })
})

describe('a lookup that started before a forget', () => {
  const tick = () => Bun.sleep(5)
  function peers() {
    const lookups: ReturnType<typeof deferred<Peer>>[] = []
    const confirms: { username: string; done: ReturnType<typeof deferred<void>> }[] = []
    const p = createPeers(
      () => { const d = deferred<Peer>(); lookups.push(d); return d.promise },
      (_chatId, username) => { const done = deferred<void>(); confirms.push({ username, done }); return done.promise },
    )
    return { p, lookups, confirms }
  }

  test('never replaces the entry a later confirm vouched for', async () => {
    const { p, lookups, confirms } = peers()
    const x = p.target('7')
    const z = p.target('7')
    await tick()
    lookups[1]!.resolve({ is_bot: true, username: 'went_elsewhere_bot' })
    expect(await z).toBe('@went_elsewhere_bot')
    p.forget('7')
    const y = p.target('7')
    await tick()
    lookups[2]!.resolve({ is_bot: true, username: 'confirmed_bot' })
    await tick()
    confirms[0]!.done.resolve()
    expect(await y).toBe('@confirmed_bot')
    lookups[0]!.resolve({ is_bot: true, username: 'went_elsewhere_bot' })
    expect(await x).toBe('@confirmed_bot')
    expect(confirms).toHaveLength(1)
    expect(await p.target('7')).toBe('@confirmed_bot')
  })

  test('whose confirm overlapped a second forget leaves the entry a later confirm vouched for', async () => {
    const { p, lookups, confirms } = peers()
    const a = p.target('7')
    const c = p.target('7')
    await tick()
    lookups[1]!.resolve({ is_bot: true, username: 'c_seven_bot' })
    expect(await c).toBe('@c_seven_bot')
    p.forget('7')
    lookups[0]!.resolve({ is_bot: true, username: 'a_seven_bot' })
    await tick()
    expect(confirms.map(x => x.username)).toEqual(['a_seven_bot'])
    p.forget('7')
    const b = p.target('7')
    await tick()
    lookups[2]!.resolve({ is_bot: true, username: 'b_seven_bot' })
    await tick()
    confirms[1]!.done.resolve()
    expect(await b).toBe('@b_seven_bot')
    confirms[0]!.done.resolve()
    expect(await a).toBe('@b_seven_bot')
    expect(await p.target('7')).toBe('@b_seven_bot')
  })
})

describe('a lookup the caller bounds', () => {
  // Telegram as fetch sees it once the call's signal aborts: the call fails at
  // once. Each call holds until then, and records the signal it got.
  function hanging() {
    const signals: { call: string; signal?: AbortSignal }[] = []
    const hold = (call: string, signal?: AbortSignal) => new Promise<never>((_, reject) => {
      signals.push({ call, signal })
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    return { signals, hold }
  }
  // The lookup's outcome within a second: its error's message, or that it is
  // still waiting, as a lookup that drops the signal would be.
  const within = (lookup: Promise<unknown>) => Promise.race([
    lookup.then(() => 'answered', (err: Error) => err.message),
    Bun.sleep(1000).then(() => 'still waiting after a second'),
  ])

  test('an aborted signal ends botChat at once, and reaches getChatMember and, for a bot added by its username, getChat', async () => {
    const { signals, hold } = hanging()
    const p = createPeers(createBotLookup({
      getChatMember: (id, signal) => hold(`getChatMember ${id}`, signal),
      getChat: (chatId, signal) => hold(`getChat ${chatId}`, signal),
      access: () => ({ allowFrom: ['7'], botUsernames: {} }),
      log: () => {},
    }))
    const began = Date.now()
    expect(await within(p.botChat('6', AbortSignal.abort()))).toMatch(/^could not tell whether chat 6 is a bot/)
    expect(Date.now() - began).toBeLessThan(500)
    expect(signals.map(s => [s.call, s.signal?.aborted])).toEqual([['getChatMember 6', true]])

    // A bot the owner added with its username: getChatMember refuses, and the
    // chat opens by the username, with the same signal.
    const refused = Object.assign(new Error('Bad Request: chat not found'), { error_code: 400, description: 'Bad Request: chat not found' })
    const opened = hanging()
    const q = createPeers(createBotLookup({
      getChatMember: async (id, signal) => { opened.signals.push({ call: `getChatMember ${id}`, signal }); throw refused },
      getChat: (chatId, signal) => opened.hold(`getChat ${chatId}`, signal),
      access: () => ({ allowFrom: ['7'], botUsernames: { '7': SEVEN } }),
      log: () => {},
    }))
    const bound = AbortSignal.timeout(50)
    expect(await within(q.botChat('7', bound))).toMatch(`could not open chat 7 by @${SEVEN}`)
    expect(opened.signals.map(s => [s.call, s.signal === bound])).toEqual([['getChatMember 7', true], [`getChat @${SEVEN}`, true]])
  })

  test('without a signal, botChat asks Telegram as before, with no signal on the call', async () => {
    const signals: (AbortSignal | undefined)[] = []
    const p = createPeers(createBotLookup({
      getChatMember: async (_id, signal) => { signals.push(signal); return { is_bot: false } },
      getChat: async () => { throw new Error('not called') },
      access: () => ({ allowFrom: [], botUsernames: {} }),
      log: () => {},
    }))
    expect(await p.botChat('6')).toBe(false)
    expect(signals).toEqual([undefined])
  })
})

describe('a reply with files to a bot', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `/in/f${i + 1}.txt`)

  test('goes as albums of ten, a single file left over going by itself', () => {
    expect(botReply('t', files(1)).groups).toEqual([files(1)])
    expect(botReply('t', files(3)).groups).toEqual([files(3)])
    expect(botReply('t', files(10)).groups).toEqual([files(10)])
    expect(botReply('t', files(11)).groups).toEqual([files(10), ['/in/f11.txt']])
    expect(botReply('t', files(12)).groups).toEqual([files(10), files(12).slice(10)])
    expect(botReply('t', files(21)).groups.map(g => g.length)).toEqual([10, 10, 1])
  })

  test('carries a text of up to 1024 characters as the first file\'s caption, kept and counted as Telegram keeps and counts a caption, a longer one after the files, and none that is empty as a caption', () => {
    const one = (caption: string) => ({ groups: [files(1)], caption, pieces: [] })
    expect(botReply('  the files\n', files(2))).toEqual({ groups: [files(2)], caption: 'the files', pieces: [] })
    expect(botReply('x'.repeat(1024), files(1))).toEqual(one('x'.repeat(1024)))
    expect(botReply('x'.repeat(1025), files(1))).toEqual({ groups: [files(1)], pieces: ['x'.repeat(1025)] })
    expect(botReply('', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply(' \n \n', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    // Telegram turns every control character below a space but the line
    // break into a space, a tab included, and drops every carriage return,
    // every character from U+2028 to U+202E and the combining marks U+030A,
    // U+0333 and U+033F, then trims spaces and line breaks from both ends.
    // Each row of this table is a live read of api.telegram.org. The lines
    // after it also hold what rests on TDLib's code alone (see telegramTrim):
    // 0x0E, U+202D and the mixes.
    for (const [sent, kept] of [
      ['\tx\t', 'x'], ['\x01x\x01', 'x'],
      ['a\x00b', 'a b'], ['a\x01b', 'a b'], ['a\x0bb', 'a b'], ['a\x0cb', 'a b'], ['a\x1fb', 'a b'],
      ['a\rb', 'ab'], ['a\u2028b', 'ab'], ['a\u2029b', 'ab'], ['a\u202ab', 'ab'], ['a\u202bb', 'ab'], ['a\u202eb', 'ab'],
      ['a\u030ab', 'ab'], ['a\u0333b', 'ab'], ['a\u033fb', 'ab'],
      // It left DEL, U+2027, U+202F, U+200B, a no-break space at each end and
      // a line break as sent.
      ['a\x7fb', 'a\x7fb'], ['a\u2027b', 'a\u2027b'], ['a\u202fb', 'a\u202fb'], ['a\u200bb', 'a\u200bb'],
      ['\u00a0x\u00a0', '\u00a0x\u00a0'], ['a\nb', 'a\nb'],
      // live8, 2026-11-06: a send of 'a' TAB 'b' kept 'a b', of LF 'x' LF kept
      // 'x', and of 'a' U+0085 'b' U+009F 'c' and of U+0085 U+009F alone kept
      // each as sent, the C1 controls neither spaced nor dropped.
      ['a\tb', 'a b'], ['\nx\n', 'x'], ['a\x85b\x9fc', 'a\x85b\x9fc'], ['\x85\x9f', '\x85\x9f'],
      // It answered a send or a caption edit of U+0333 or of one of these
      // invisible characters alone with no caption, so a caption of nothing
      // but those is none, while U+2060 alone, and U+E0080 just past the tags,
      // were kept.
      ['\u0333', ''], ['\u00a0', ''], ['\u200b', ''], ['\u202f', ''], ['\u200c', ''], ['\u200d', ''],
      ['\u200e', ''], ['\u200f', ''], ['\ufeff', ''], ['\u2000', ''], ['\u2009', ''], ['\u200a', ''],
      ['\u3000', ''], ['\u2800', ''], ['\u00a0\u200b', ''], ['\u2060', '\u2060'],
      ['\u1680', ''], ['\u2001', ''], ['\u2002', ''], ['\u2003', ''], ['\u2004', ''], ['\u2005', ''],
      ['\u2006', ''], ['\u2007', ''], ['\u2008', ''], ['\u205f', ''], ['\u180e', ''], ['\ufffc', ''],
      ['\u{e0000}', ''], ['\u{e0001}', ''], ['\u{e0020}', ''], ['\u{e0041}', ''], ['\u{e007f}', ''],
      ['\u{e0080}', '\u{e0080}'],
    ]) expect(telegramTrim(sent!)).toBe(kept!)
    // The mixes below, beyond U+00A0 then U+200B, and these characters beside
    // text, beyond a no-break space at each end and U+202F and U+200B inside,
    // rest on TDLib's code rather than a read (see telegramTrim).
    expect(telegramTrim('\u1680\u{e0041}\n\ufffc\u205f\u2005\u180e\u{e007f}')).toBe('')
    expect(telegramTrim('\u{e0041}x\u1680')).toBe('\u{e0041}x\u1680')
    expect(telegramTrim(' \u200b\u00a0\n\u00a0 ')).toBe('')
    expect(telegramTrim('\u3000\u2800\ufeff\n\u200e\u202f\u2000\u200a')).toBe('')
    expect(telegramTrim('\u202fx\u3000')).toBe('\u202fx\u3000')
    expect(telegramTrim('\u00a0\u200bx\u200b')).toBe('\u00a0\u200bx\u200b')
    expect(telegramTrim('\r\n\ta\tb\r\n \r')).toBe('a b')
    expect(telegramTrim('\u2028\n\x00a\x0e\u202db\x1f\u2029')).toBe('a b')
    expect(botReply('a\rb', files(1))).toEqual(one('ab'))
    // A tab between characters becomes a space (live8, 2026-11-06: 'a' TAB 'b'
    // kept as 'a b' on a send and an edit).
    expect(botReply('\tthe\tnote\t', files(1))).toEqual(one('the note'))
    // A text of tabs and carriage returns is empty as a caption: Telegram
    // answered a caption edit to ' \t\r ' with no caption.
    expect(botReply(' \t\r ', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply('\x01\u2028\x0b\u202e\x1f', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply(' \t\u00a0\u0333\r\u200b\n', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply('\u202f\u200c\ufeff\u2009\u2800', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    // A space between blank characters, here the one a tab becomes, is blank
    // too (code: misc.cpp:231, through is_empty_string; no read).
    expect(botReply('\u200b\t\u200b', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    // A text over 1024 characters as written that telegramTrim finds empty
    // sends the file alone, where it once went after the files as text
    // messages, which TDLib refuses with nothing in them (code:
    // InputMessageText.cpp:61-62, then MessageEntity.cpp:4513-4520 for the
    // tabs, once they are spaces, and :4574-4577 for the no-break spaces; no
    // read). As a caption, by TDLib's code alone, 1,500 tabs are no caption,
    // since they are spaces once cleaned and are cleared before the count
    // (MessageEntity.cpp:4513-4517), while 1,500 no-break spaces are kept and
    // refused as too long (MessageEntity.cpp:4578-4581 with :4665,
    // MessageContent.cpp:5293). So for the second the file alone is the
    // plugin's own choice, the one outcome that does not fail, and
    // telegramClean gives the text Telegram counts.
    expect(botReply('\t'.repeat(1500), files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply('\u00a0'.repeat(1500), files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(telegramClean('\t'.repeat(1500))).toBe('')
    expect(captionLength(telegramClean('\u00a0'.repeat(1500)))).toBe(1500)
    expect(botReply('\u2060', files(1))).toEqual(one('\u2060'))
    expect(botReply('\u1680\u180e\u2003\u205f\ufffc\u{e0020}', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply('\u{e0080}', files(1))).toEqual(one('\u{e0080}'))
    // live8, 2026-11-06: U+0085 U+009F alone stayed a caption, as sent.
    expect(botReply('\x85\x9f', files(1))).toEqual(one('\x85\x9f'))
    // A no-break space beside anything else stays, and it counts: Telegram
    // kept one at each end, where JavaScript's own trim would remove it.
    expect(botReply(' \t\u00a0x\r\n', files(1))).toEqual(one('\u00a0x'))
    expect(botReply('\u00a0' + 'x'.repeat(1024), files(1))).toEqual({ groups: [files(1)], pieces: ['\u00a0' + 'x'.repeat(1024)] })
    // The 1024 counts what Telegram keeps, in characters (code points): it
    // took 1024 characters between two tabs, and 1024 followed by a carriage
    // return, and 1024 characters outside the Basic Multilingual Plane, 2,048
    // UTF-16 units, and refused 1025 of those.
    expect(botReply('\t' + 'x'.repeat(1024) + '\t', files(1))).toEqual(one('x'.repeat(1024)))
    expect(botReply('x'.repeat(1024) + '\r', files(1))).toEqual(one('x'.repeat(1024)))
    expect(botReply('\x01' + 'x'.repeat(512) + '\u2028' + 'x'.repeat(512) + '\u202e', files(1))).toEqual(one('x'.repeat(1024)))
    expect(botReply('\u0333' + 'x'.repeat(512) + '\u030a' + 'x'.repeat(512) + '\u033f', files(1))).toEqual(one('x'.repeat(1024)))
    // 1,048 UTF-16 units, and 1,024 characters once its carriage returns go.
    const lines = Array.from({ length: 25 }, () => 'l'.repeat(40))
    expect(botReply(lines.join('\r\n'), files(1))).toEqual(one(lines.join('\n')))
    expect(botReply('\u{1F600}'.repeat(1024), files(1))).toEqual(one('\u{1F600}'.repeat(1024)))
    expect(botReply('\u{1F600}'.repeat(1025), files(1))).toEqual({ groups: [files(1)], pieces: ['\u{1F600}'.repeat(1025)] })
    // live8, 2026-11-06: Telegram refused 512 pairs of 'x' and U+0301, then
    // one 'x', 1025 code points in 513 grapheme clusters, as too long, so the
    // count is in code points, not clusters.
    const marked = 'x\u0301'.repeat(512) + 'x'
    expect(botReply(marked, files(1))).toEqual({ groups: [files(1)], pieces: [marked] })
    // A text over 32,768 bytes as written goes as the caption the rule keeps,
    // where the Bot API server would refuse the raw text as too long (code:
    // Client.cpp:11957-11959 at e3e9dd8e; no read). The plugin adds no
    // refusal of its own (see the end of telegramTrim's comment).
    expect(botReply('x' + '\t'.repeat(33000), files(1))).toEqual(one('x'))
    // 33,000 tabs, a blank text over 32,768 bytes as written, send the file
    // alone, where the Bot API server would refuse the raw text as too long
    // (code: Client.cpp:11957-11959 at e3e9dd8e; no read).
    expect(botReply('\t'.repeat(33000), files(1))).toEqual({ groups: [files(1)], pieces: [] })
    // A longer text goes as text messages, as Telegram keeps a message: its
    // tabs become spaces and its carriage returns go, then spaces and line
    // breaks are trimmed from its ends.
    const long = '\t' + 'x'.repeat(600) + '\r\n\t' + 'y'.repeat(600) + '\r'
    expect(botReply(` \n${long}\n `, files(1))).toEqual({ groups: [files(1)], pieces: ['x'.repeat(600) + '\n ' + 'y'.repeat(600)] })
  })
})

// What the receiving plugin's session reads of a reply's pieces: each piece
// as Telegram keeps it, joined by the receiver's own join (mergeInbound in
// batch.ts), with nothing between after a piece of FRAGMENT_CHARS or more and
// a line break after a shorter one.
const received = (pieces: string[]) => mergeInbound(pieces.map(p => ({ content: telegramTrim(p), meta: {} }))).content
// The same join at scaled sizes, for a cutter run with frag in place of
// FRAGMENT_CHARS.
const receivedAt = (frag: number, kept: string[]) => kept.map((c, i) => i < kept.length - 1 ? c + (c.length >= frag ? '' : '\n') : c).join('')
// Whether a text holds half of a surrogate pair on its own.
const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)
// A text with every character the rule finds blank taken out, so two texts
// that differ only in spaces, line breaks and blank characters are equal.
const BLANKS = /[ \n\u00a0\u1680\u180e\u2000-\u200f\u202f\u205f\u2800\u3000\ufeff\ufffc\u{e0000}-\u{e007f}]/gu
const unblank = (s: string) => s.replace(BLANKS, '')

describe('a long text to a bot', () => {
  test('goes in pieces of 4096 characters when the cut falls between two characters Telegram keeps', () => {
    const text = 'a'.repeat(2000) + '\n\n' + 'b'.repeat(2998)
    const pieces = botTextPieces(text)
    expect(pieces.map(p => p.length)).toEqual([4096, 904])
    expect(received(pieces)).toBe(text)
  })

  test('moves the cut back past spaces and line breaks, so no piece starts or ends with one, and the pieces glue back whole', () => {
    // A line break at 4095 and a space at 4096: the cut moves back to 4094.
    const text = 'w'.repeat(4091) + 'word\n end' + 'z'.repeat(900)
    const pieces = botTextPieces(text)
    expect(received(pieces)).toBe(text)
    expect(pieces[0]!.length).toBe(4094)
    for (const p of pieces) expect(p).not.toMatch(/^[ \n]|[ \n]$/)
    // Prose: every cut between two letters of a word.
    const prose = 'the quick brown fox jumps over the lazy dog\n'.repeat(400).trim()
    const cut = botTextPieces(prose)
    expect(received(cut)).toBe(prose)
    for (const p of cut) expect(p).not.toMatch(/^[ \n]|[ \n]$/)
    for (const p of cut.slice(0, -1)) {
      expect(p.length).toBeLessThanOrEqual(BOT_TEXT_MAX)
      expect(p.length).toBeGreaterThanOrEqual(FRAGMENT_CHARS)
    }
  })

  test('never cuts inside a surrogate pair', () => {
    const text = 'a'.repeat(4095) + '😀' + 'b'.repeat(10)
    const pieces = botTextPieces(text)
    expect(pieces).toEqual(['a'.repeat(4095), '😀' + 'b'.repeat(10)])
    const emoji = '😀'.repeat(3000)
    const split = botTextPieces(emoji)
    expect(received(split)).toBe(emoji)
    expect(split.map(p => p.length)).toEqual([4096, 1904])
  })

  test('where no cutting carries the text whole, ends a piece after its last character at or before 4096 that is neither a space nor a line break, and leaves out the spaces after it', () => {
    const text = 'a '.repeat(2500)
    const pieces = botTextPieces(telegramTrim(text))
    expect(pieces.map(p => p.length)).toEqual([4095, 903])
    // The receiver joins them into the kept text without the space at 4,095.
    const kept = telegramTrim(text)
    expect(received(pieces)).toBe(kept.slice(0, 4095) + kept.slice(4096))
    // A clean cut at 3499 would make a piece the receiver glues with a line
    // break, and a short piece ends only before a lone line break, not a space.
    const spaced = 'x'.repeat(3500) + ' a'.repeat(800)
    const cut = botTextPieces(telegramTrim(spaced))
    expect(cut.map(p => p.length)).toEqual([4096, 1003])
    expect(received(cut)).toBe(spaced.slice(0, 4096) + spaced.slice(4097))
  })
})

describe('a reply to a bot, with files or none', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `/in/f${i + 1}.txt`)
  // The pieces a reply of text goes in, with no files and with one file,
  // which must be the same for a kept text over 1024 characters.
  const pieces = (text: string) => {
    const none = botReply(text, [])
    expect(none.groups).toEqual([])
    expect(none.caption).toBeUndefined()
    if (captionLength(telegramTrim(text)) > 1024) expect(botReply(text, files(1))).toEqual({ groups: [files(1)], pieces: none.pieces })
    return none.pieces
  }
  // Every piece is kept by Telegram as sent and is not blank, holds at most
  // 4096 characters and no half of a surrogate pair, and the receiver's join
  // of them is the text as Telegram keeps it.
  const whole = (text: string, got = pieces(text)) => {
    for (const p of got) {
      expect(p).not.toBe('')
      expect(telegramTrim(p)).toBe(p)
      expect(p.length).toBeLessThanOrEqual(BOT_TEXT_MAX)
      expect(wellFormed(p)).toBe(true)
    }
    expect(received(got)).toBe(telegramTrim(text))
    return got
  }
  // The pieces are whole and each but the last is a long one.
  const long = (text: string) => {
    const got = whole(text)
    for (const p of got.slice(0, -1)) expect(p.length).toBeGreaterThanOrEqual(FRAGMENT_CHARS)
    return got
  }
  const x = (n: number) => 'x'.repeat(n)

  test('carries each text the issue found losing a character or stopping, whole, in long pieces, with files and with none', () => {
    const texts = [
      x(4095) + '\t' + 'y'.repeat(100),
      x(4095) + '\x01' + 'y'.repeat(100),
      x(4094) + ' \r' + 'y'.repeat(100),
      x(4095) + ' ' + 'y'.repeat(100),
      x(4096) + '\n\n' + 'y'.repeat(100),
      x(4096) + '\r\n',
      x(4096) + '\u00a0'.repeat(5),
      x(4096) + '\u200b'.repeat(3),
      Array.from({ length: 120 }, () => x(39) + '\r\n').join('') + 'y'.repeat(200),
    ]
    for (const text of texts) long(text)
    expect(pieces(x(4096) + '\u00a0'.repeat(5)).map(p => p.length)).toEqual([4095, 6])
  })

  test('sends a short text with no files as one cleaned piece, a blank text with files as none, and a blank text with no files as its first 4096 characters as written, cut between whole characters', () => {
    expect(botReply(' \tshort\r\n', [])).toEqual({ groups: [], pieces: ['short'] })
    expect(botReply(' \n', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply('\u00a0\u200b', files(1))).toEqual({ groups: [files(1)], pieces: [] })
    expect(botReply(' '.repeat(33000), [])).toEqual({ groups: [], pieces: [' '.repeat(4096)] })
    expect(botReply('\u00a0'.repeat(17000), [])).toEqual({ groups: [], pieces: ['\u00a0'.repeat(4096)] })
    expect(botReply('', [])).toEqual({ groups: [], pieces: [''] })
    expect(botReply(' \n ', [])).toEqual({ groups: [], pieces: [' \n '] })
    // A blank text whose cut at 4096 would fall between the two halves of
    // a tag character, which the rule finds blank, is cut before that
    // character.
    const tags = ' ' + '\u{e0041}'.repeat(3000)
    expect(botReply(tags, [])).toEqual({ groups: [], pieces: [tags.slice(0, 4095)] })
    expect(botReply(tags, []).pieces[0]!.isWellFormed()).toBe(true)
  })

  test('carries whole a text that only an earlier cut can carry, with files and with none', () => {
    expect(long(x(4096) + '\u00a0'.repeat(5000) + 'y').map(p => p.length)).toEqual([4095, 4096, 906])
    expect(long(x(4096) + '\u200b'.repeat(7000) + 'y').map(p => p.length)).toEqual([4095, 4096, 2906])
    expect(long(x(8050) + ' '.repeat(200) + 'y'.repeat(1000)).map(p => p.length)).toEqual([4049, 4000, 1201])
    expect(long(x(8050) + '\n'.repeat(150) + 'y'.repeat(1000)).map(p => p.length)).toEqual([4049, 4000, 1151])
    // A tag character, which the rule finds blank, is a surrogate pair: no
    // piece may hold tags alone, so the first piece leaves an x for the second.
    expect(long(x(4096) + '\u{e0041}'.repeat(3000) + 'y').map(p => p.length)).toEqual([4095, 4095, 1907])
  })

  test('carries whole a text only a short piece can carry, ending it before a lone line break the receiver puts back, with as few short pieces as any whole cutting needs', () => {
    const first = 'a'.repeat(3000) + '\n' + 'b'.repeat(500) + ' '.repeat(1000) + 'c'.repeat(2000)
    expect(whole(first).map(p => p.length)).toEqual([3000, 3500])
    // A cutting with two short pieces also carries this one; one is enough.
    const second = first + '\n' + 'd'.repeat(500) + ' '.repeat(1000) + 'e'.repeat(3000)
    expect(whole(second).map(p => p.length)).toEqual([3000, 4000, 4001])
  })

  test('cuts a long piece wherever one needs as few short pieces as a short piece would, and a short piece only where no long one does', () => {
    // At sizes 6 and 4, two cuttings carry this text whole with one short
    // piece each: a long piece then a short one, or a short piece then a long
    // one. The first cut takes the long piece.
    const got = botTextPieces('x\nxxx\nxx  x', 6, 4)
    expect(got).toEqual(['x\nxx', 'x', 'xx  x'])
    expect(receivedAt(4, got)).toBe('x\nxxx\nxx  x')
  })

  test('cuts a flag or a ZWJ sequence between its code points, which the receiver glues back whole', () => {
    const flag = whole(x(4094) + '\u{1F1E9}\u{1F1EA}' + 'y'.repeat(100))
    expect(flag.map(p => p.length)).toEqual([4096, 102])
    expect(flag[1]!.startsWith('\u{1F1EA}')).toBe(true)
    const zwj = whole(x(4094) + '\u{1F469}\u200d\u{1F4BB}' + 'y'.repeat(100))
    expect(zwj.map(p => p.length)).toEqual([4096, 103])
    expect(zwj[1]!.startsWith('\u200d')).toBe(true)
  })

  test('loses only spaces, line breaks and blank characters where no cutting carries the text whole, and sends no piece Telegram would refuse', () => {
    const emoji = pieces(x(4000) + ' '.repeat(95) + '\u{1F600}' + 'y'.repeat(200))
    expect(emoji).toEqual([x(4000), '\u{1F600}' + 'y'.repeat(200)])
    for (const p of emoji) expect([wellFormed(p), telegramTrim(p) === p]).toEqual([true, true])
    expect(pieces('a'.repeat(4000) + ' '.repeat(5000) + 'b'.repeat(4000))).toEqual(['a'.repeat(4000), 'b'.repeat(4000)])
    expect(received(pieces('a'.repeat(4000) + ' '.repeat(5000) + 'b'.repeat(4000)))).toBe('a'.repeat(4000) + 'b'.repeat(4000))
    expect(pieces('x' + ' '.repeat(5000) + 'y')).toEqual(['x', 'y'])
    expect(received(pieces('x' + ' '.repeat(5000) + 'y'))).toBe('x\ny')
    expect(pieces('a '.repeat(2500)).map(p => p.length)).toEqual([4095, 903])
    expect(pieces('x' + '\u00a0'.repeat(8200) + 'y').map(p => p.length)).toEqual([4096, 10])
    // Each tag character is blank and a surrogate pair: the 4,096 tags no
    // piece can carry go as no message, and no piece holds tags alone.
    expect(pieces('x' + '\u{e0041}'.repeat(8000) + 'y').map(p => p.length)).toEqual([4095, 3715])
  })

  test('comes back whole for 500 texts built of long pieces and 500 with short pieces among them, from a fixed seed', () => {
    let seed = 114
    const rand = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n }
    const words = ['word', 'Telegram', 'cut', '\u{1F600}', '\u{1F1E9}\u{1F1EA}', 'e\u0301', '\u00e9t\u00e9', 'seven']
    // A stretch of length chars that starts and ends with a letter, with words,
    // spaces and long runs of spaces and no-break spaces inside.
    const stretch = (length: number) => {
      let mid = ''
      while (mid.length < length - 2) {
        const r = rand(20)
        mid += r === 0 ? ' '.repeat(1 + rand(3000)) : r === 1 ? '\u00a0'.repeat(1 + rand(3000)) : r < 10 ? ' ' : words[rand(words.length)]!
      }
      mid = mid.slice(0, length - 2)
      if (/[\ud800-\udbff]$/.test(mid)) mid = mid.slice(0, -1) + 'z'
      return 'b' + mid + 'e'
    }
    const build = (shorts: boolean) => {
      const built: { piece: string; short: boolean }[] = []
      const count = 1 + rand(4)
      for (let i = 0; i < count; i++) {
        const short = shorts && rand(2) === 0
        built.push({ piece: stretch(short ? 1 + rand(3999) : 4000 + rand(97)), short })
      }
      built.push({ piece: stretch(2 + rand(4095)), short: false })
      // The builder's own check, so a piece shortened while building fails
      // here and not as the rule's.
      for (const [i, { piece, short }] of built.entries()) {
        const last = i === built.length - 1
        const size = piece.length
        expect(last ? size <= 4096 : short ? size < 4000 : size >= 4000 && size <= 4096).toBe(true)
        expect([telegramTrim(piece) === piece, /^[ \n]|[ \n]$/.test(piece), /^[\udc00-\udfff]|[\ud800-\udbff]$/.test(piece)]).toEqual([true, false, false])
      }
      return { text: built.map(({ piece, short }) => piece + (short ? '\n' : '')).join(''), shorts: built.filter(b => b.short).length }
    }
    for (const shorts of [false, true]) {
      for (let t = 0; t < 500; t++) {
        const { text, shorts: built } = build(shorts)
        const got = pieces(text)
        // Collected first, so a failing text costs one assertion, not a thousand.
        const bad = received(got) !== text || got.some(p => p === '' || telegramTrim(p) !== p || p.length > 4096 || !wellFormed(p))
        expect({ shorts, t, bad }).toEqual({ shorts, t, bad: false })
        const short = got.slice(0, -1).filter(p => p.length < FRAGMENT_CHARS).length
        expect(short).toBeLessThanOrEqual(built)
      }
    }
    // Its own bound, as the integration tests set theirs, so a busy machine
    // fails it only on a wrong cut.
  }, 60_000)

  // Every way a reply could go: each sequence of pieces, each a stretch of the
  // text in order of at most max characters with anything left out between
  // them, kept as Telegram keeps a message, refused when blank or split
  // inside a pair, and joined as the receiver joins them at frag. undefined
  // when none carries the text whole, else the fewest short pieces one needs.
  function search(text: string, max: number, frag: number, kept: (s: string) => string): number | undefined {
    const n = text.length
    const memo = new Map<number, number | undefined>()
    const best = (p: number, m: number): number | undefined => {
      const key = p * (n + 1) + m
      if (memo.has(key)) return memo.get(key)
      let out: number | undefined
      for (let s = p; s < n; s++) {
        if (splitsPair(text, s)) continue
        for (let e = s + 1; e <= Math.min(n, s + max); e++) {
          if (splitsPair(text, e)) continue
          const c = kept(text.slice(s, e))
          if (c === '' || !text.startsWith(c, m)) continue
          const after = m + c.length
          if (after === n) { out = 0; continue }
          const short = c.length < frag
          if (short && text[after] !== '\n') continue
          const rest = best(e, after + (short ? 1 : 0))
          if (rest !== undefined && (out === undefined || rest + (short ? 1 : 0) < out)) out = rest + (short ? 1 : 0)
        }
      }
      memo.set(key, out)
      return out
    }
    return best(0, 0)
  }

  test('at sizes 6 and 4, carries a text whole exactly when some cutting does, with as few short pieces, and otherwise loses only spaces, line breaks and blank characters', () => {
    const cache = new Map<string, string>()
    const kept = (s: string) => { let k = cache.get(s); if (k === undefined) cache.set(s, k = telegramTrim(s)); return k }
    const alphabet = ['x', ' ', '\u00a0', '\n']
    const failed: string[] = []
    let texts = 0
    for (let len = 7; len <= 9; len++) {
      for (let code = 0; code < 4 ** len; code++) {
        let text = ''
        for (let i = 0, c = code; i < len; i++, c = Math.floor(c / 4)) text += alphabet[c % 4]
        if (kept(text) !== text) continue
        texts++
        const oracle = search(text, 6, 4, kept)
        const got = botTextPieces(text, 6, 4)
        const join = receivedAt(4, got.map(kept))
        const sound = got.every(p => p !== '' && kept(p) === p && p.length <= 6)
        const shorts = got.slice(0, -1).filter(p => p.length < 4).length
        const ok = sound && (oracle !== undefined ? join === text && shorts === oracle : join !== text && unblank(join) === unblank(text))
        if (!ok && failed.length < 5) failed.push(JSON.stringify({ text, got, oracle }))
      }
    }
    expect(texts).toBe(82857)
    expect(failed).toEqual([])
  }, 60_000)
})

describe('the rule\'s step for U+200E and U+200F', () => {
  test('turns each U+200E or U+200F directly followed by another of the two into U+200C, after the drop step', () => {
    expect(telegramClean('a\u200e\u200fb')).toBe('a\u200c\u200fb')
    expect(telegramClean('a\u200e\r\u200fb')).toBe('a\u200c\u200fb')
    expect(telegramClean('\u200e\u200e\u200e')).toBe('\u200c\u200c\u200e')
    expect(telegramClean('a\u200eb\u200f')).toBe('a\u200eb\u200f')
    expect(telegramTrim('\u200e\u200f')).toBe('')
  })

  test('carries whole a reply to a bot cut right inside such a pair', () => {
    const text = 'x'.repeat(4095) + '\u200e\u200f' + 'y'.repeat(100)
    const got = botReply(text, []).pieces
    expect(got.map(p => p.length)).toEqual([4096, 101])
    expect(got[0]!.endsWith('\u200c')).toBe(true)
    expect(received(got)).toBe(telegramTrim(text))
  })
})

describe('chunk', () => {
  // Issue 115's texts, which cut between the two halves of U+1F600.
  const TEXTS = [
    'x'.repeat(4095) + '\u{1F600}' + 'y'.repeat(10),
    'a' + '\u{1F600}'.repeat(3000),
    'x'.repeat(999) + '\u{1F600}' + 'y'.repeat(10),
    '\u{1F600}yyy',
    'x'.repeat(4094) + '\u{1F600}' + 'y'.repeat(10),
    '\u{1F600}'.repeat(3000),
  ]

  test('cuts only between whole characters, within the limit but for one character longer than it, and the chunks join back to the text, in both modes', () => {
    for (const mode of ['length', 'newline'] as const) {
      for (const limit of [4096, 1000, 1]) {
        for (const text of TEXTS) {
          const chunks = chunk(text, limit, mode)
          const bad = chunks.filter(c => !wellFormed(c) || (c.length > limit && [...c].length !== 1))
          expect({ mode, limit, bad }).toEqual({ mode, limit, bad: [] })
          expect(chunks.join('')).toBe(text)
        }
      }
    }
  })

  test('keeps a family emoji and a flag at the limit whole, in both modes', () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'
    const flag = '\u{1F1E9}\u{1F1EA}'
    for (const mode of ['length', 'newline'] as const) {
      expect(chunk('x'.repeat(4093) + family + 'y', 4096, mode)).toEqual(['x'.repeat(4093), family + 'y'])
      expect(chunk('x'.repeat(4094) + flag + 'y', 4096, mode)).toEqual(['x'.repeat(4094), flag + 'y'])
    }
  })

  test('returns no chunk Telegram would find blank, and the first alone when every chunk is', () => {
    for (const mode of ['length', 'newline'] as const) {
      for (const tail of ['\r\n', '\t', '\u00a0\u00a0', '\u200b']) {
        expect(chunk('x'.repeat(4096) + tail, 4096, mode)).toEqual(['x'.repeat(4096)])
      }
      expect(chunk('', 4096, mode)).toEqual([''])
      expect(chunk('\t'.repeat(5000), 4096, mode)).toEqual(['\t'.repeat(4096)])
    }
  })
})

describe('a chat\'s kind recalled from before the server started', () => {
  test('a recalled bot reads as a bot to isBot, while botUsername, kept, target and botChat answer as for a chat never heard from, target asking the lookup', async () => {
    const renamed = 'renamed_peer_bot'
    const { p, lookups } = peers({ [String(OTHER_BOT.id)]: { is_bot: true, username: renamed } })
    const id = String(OTHER_BOT.id)
    p.recall(id, true)
    expect(p.isBot(id)).toBe(true)
    expect(noticeChat(id, p, '3141592')).toBe('3141592')
    expect(p.botUsername(id)).toBeUndefined()
    expect(p.kept(id)).toBeUndefined()
    expect(lookups).toEqual([])
    // The reply goes by the username Telegram gives now.
    expect(await p.target(id)).toBe(`@${renamed}`)
    expect(lookups).toEqual([id])
    expect(p.isBot(id)).toBe(true)
    // botChat asks Telegram for a chat it has nothing on, the recalled kind
    // left out.
    const fresh = peers({ '6': { is_bot: false } })
    fresh.p.recall('6', true)
    expect(await fresh.p.botChat('6')).toBe(false)
    expect(fresh.lookups).toEqual(['6'])
    // A person recalled as a person reads as one.
    const person = peers()
    person.p.recall('5', false)
    expect(person.p.isBot('5')).toBe(false)
    expect(noticeChat('5', person.p, '3141592')).toBe('5')
  })

  test('a message from a recalled chat replaces its recalled kind', () => {
    const { p, lookups } = peers()
    p.recall('5', true)
    p.learn({ id: 5, is_bot: false, username: 'manager' })
    expect(p.isBot('5')).toBe(false)
    expect(noticeChat('5', p, '3141592')).toBe('5')
    // A forget keeps the heard sender's entry, never the recalled kind.
    p.forget('5')
    expect(p.isBot('5')).toBe(false)
    p.recall(String(OTHER_BOT.id), false)
    p.learn({ ...OTHER_BOT, is_bot: true })
    expect(p.isBot(String(OTHER_BOT.id))).toBe(true)
    expect(p.botUsername(String(OTHER_BOT.id))).toBe(OTHER_BOT.username)
    expect(lookups).toEqual([])
  })
})
