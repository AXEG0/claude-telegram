// The timeline command on planted records: which lines a window takes, a bot's
// two names, the summary's counts, the stalls, the message ids by sequence,
// the head's warnings, that no message's words from the record of arrivals
// are printed, the command's arguments, and that it runs with no install.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { report } from './calls.ts'
import { FLOOD_LINE } from './flood.ts'
import { CONFLICT, openedChatLine, POLL_FAILED, POLLING_ERROR, SHUTTING_DOWN } from './log.ts'
import { stallLine } from './stall.ts'
import { timeline } from './timeline.ts'

const S = 1000
const M = 60 * S
const H = 60 * M
// The window's start: 09:00 UTC.
const D = Date.UTC(2026, 10, 2, 9, 0, 0)
const at = (t: number) => new Date(t).toISOString()
const tg = (t: number) => at(t).replace('.000Z', 'Z')
// A supergroup, below TDLib's bound, and a basic group above it.
const SUPER = String(-(10 ** 12) - 2 ** 30)
const BASIC = String(-(10 ** 9) - 2 ** 20)
// Other bots' names, built so no handle is written out.
const bot = (n: string) => `@${n}`
const PEER = bot('peer_one')

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'timeline-test-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'logs'))
  return dir
}
const put = (dir: string, name: string, lines: string[]) =>
  writeFileSync(name.startsWith('arrivals') ? join(dir, name) : join(dir, 'logs', name), lines.map(l => `${l}\n`).join(''))
// A call line settled at t, which took ms.
const call = (pid: number, t: number, f: object) => JSON.stringify({ at: at(t), pid, version: 'v1', ms: 100, ...f })
const log = (pid: number, t: number, text: string) => JSON.stringify({ at: at(t), pid, version: 'v1', log: `telegram channel: ${text}` })
const start = (id: number, sent: number, arrived: number, update: object) => JSON.stringify({ line: 'start', update_id: id, sent, arrived, at: arrived, update: { update_id: id, ...update } })
const done = (id: number, t: number, f: object = {}) => JSON.stringify({ line: 'done', update_id: id, at: t, chat_id: '1', kind: 'text', outcome: 'delivered', ...f })
const message = (chat: number | string, id: number, sent: number, from: object = { id: Number(chat), is_bot: false, first_name: 'Someone' }) =>
  ({ message: { message_id: id, chat: { id: Number(chat), type: Number(chat) > 0 ? 'private' : 'group' }, date: sent / 1000, from, text: 'hello' } })
const run = (dir: string, o: { from?: number; to?: number; chats?: string[]; now?: number } = {}) =>
  timeline(dir, { from: o.from ?? D, to: o.to ?? D + H, now: o.now ?? D + H, chats: o.chats })
const rowsOf = (out: string) => out.split('timeline:\n')[1]!.trimEnd().split('\n')
const summaryOf = (out: string) => out.split('timeline:\n')[0]!

describe('the window', () => {
  test('T1: a call under way in the window is listed at the time it left, its settle time given past a second', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [
      call(1, D - M, { call: 'sendMessage', chat: '1', ok: true, message_id: 9, ms: 30 * S }),
      call(1, D + 5 * M, { call: 'sendMessage', chat: '1', ok: true, message_id: 11, ms: 210 }),
      call(1, D + 70 * M, { call: 'sendMessage', chat: '1', ok: true, message_id: 10, ms: 20 * M }),
    ])
    const rows = rowsOf(run(dir))
    expect(rows).toContain(`${at(D + 50 * M)} call 1 sendMessage chat 1: ok, message 10, 1200000 ms, settled ${at(D + 70 * M)}`)
    expect(rows).toContain(`${at(D + 5 * M - 210)} call 1 sendMessage chat 1: ok, message 11, 210 ms`)
    expect(rows.join('\n')).not.toContain('message 9,')
  })

  test('T1: a call row gives a refusal with its wait or not modified, silent and lost; a log text of several lines is printed whole, each line after the first indented', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [
      call(1, D + M, { call: 'sendMessage', chat: '1', ok: true, message_id: 12, silent: true, lost: 3 }),
      call(1, D + 2 * M, { call: 'sendMessage', chat: '1', ok: false, error_code: 429, retry_after: 7 }),
      call(1, D + 3 * M, { call: 'editMessageText', chat: '1', ok: false, error_code: 400, not_modified: true, message_id: 11 }),
    ])
    put(dir, 'server-1.jsonl', [log(1, D + 4 * M, 'line one\nline two')])
    const rows = rowsOf(run(dir))
    expect(rows).toContain(`${at(D + M - 100)} call 1 sendMessage chat 1: ok, message 12, 100 ms, silent, lost 3`)
    expect(rows).toContain(`${at(D + 2 * M - 100)} call 1 sendMessage chat 1: refused 429, wait 7 s, 100 ms`)
    expect(rows).toContain(`${at(D + 3 * M - 100)} call 1 editMessageText (other) chat 1: refused 400 not modified, 100 ms`)
    // The rows are split on line breaks, so the log row's two lines stand one
    // after the other, whole.
    expect(`\n${rows.join('\n')}\n`).toContain(`\n${at(D + 4 * M)} log  1 telegram channel: line one\n    line two\n`)
  })

  test('T2: arrivals by any of their times or their span, at their first arrival, with delays and closing lines; one got after the window with no closing line left out', () => {
    const dir = folder()
    const press = { callback_query: { id: 'q', data: 'press-data', from: { id: 1, is_bot: false, first_name: 'Someone' }, message: { message_id: 300, chat: { id: 1, type: 'private' }, date: 1 } } }
    put(dir, 'arrivals.jsonl', [
      start(1, D - 10 * M, D + 5 * M, message(1, 401, D - 10 * M)), done(1, D + 5 * M + 400),
      start(2, D + 50 * M, D + H + 5 * M, message(1, 402, D + 50 * M)), done(2, D + H + 6 * M),
      start(3, D - 20 * H, D - 20 * H, message(1, 403, D - 20 * H)), start(3, D - 20 * H, D + 10 * M, message(1, 403, D - 20 * H)), done(3, D + 10 * M + 100),
      start(4, D - 2 * H, D - 2 * H, message(1, 404, D - 2 * H)), done(4, D + 15 * M),
      start(5, D - 30 * M, D - 30 * M, message(1, 405, D - 30 * M)),
      start(6, D - 20 * M, D - 20 * M, message(1, 406, D - 20 * M)), done(6, D + H + 10 * M, { kind: 'voice' }),
      start(7, D + 20 * M, D + 20 * M, press), done(7, D + 20 * M + 10, { kind: 'press' }),
      start(8, D + 2 * M, D + 2 * M, message(1, 408, D + 2 * M)), JSON.stringify({ line: 'done', update_id: 8, at: D + 3 * M, outcome: 'not replayed', reason: 'too old' }),
      start(9, D + 4 * M, D + 4 * M, message(1, 409, D + 4 * M)), JSON.stringify({ line: 'replayed', update_id: 9, at: D + 6 * M }),
      JSON.stringify({ line: 'result', update_id: 10, at: D + 7 * M, outcome: 'transcribed' }),
      start(11, D - 5 * H, D - 5 * H, message(1, 411, D - 5 * H)), done(11, D - 5 * H + S),
      // Got after the window's end and not closed yet: none of its times is in
      // the window, and it was not got before the window's end.
      start(12, D + H + 5 * M, D + H + 5 * M, message(1, 412, D + H + 5 * M)),
    ])
    const out = run(dir)
    const rows = rowsOf(out)
    const row = (id: number) => rows.filter(r => r.includes(` in   update ${id} `))
    expect(row(1)).toEqual([`${at(D + 5 * M)} in   update 1 chat 1 message 401 text: sent ${tg(D - 10 * M)}, delay 900.0 s; handed ${at(D + 5 * M + 400)}, delivered`])
    expect(row(2)).toEqual([`${at(D + H + 5 * M)} in   update 2 chat 1 message 402 text: sent ${tg(D + 50 * M)}, delay 900.0 s; handed ${at(D + H + 6 * M)}, delivered`])
    expect(row(3)).toEqual([`${at(D - 20 * H)} in   update 3 chat 1 message 403 text: sent ${tg(D - 20 * H)}, delay 0.0 s, replayed ${at(D + 10 * M)}; handed ${at(D + 10 * M + 100)}, delivered`])
    expect(row(4)).toHaveLength(1)
    expect(row(5)).toEqual([`${at(D - 30 * M)} in   update 5 chat 1 message 405 message: sent ${tg(D - 30 * M)}, delay 0.0 s; no closing line`])
    expect(row(6)).toEqual([`${at(D - 20 * M)} in   update 6 chat 1 message 406 voice: sent ${tg(D - 20 * M)}, delay 0.0 s; handed ${at(D + H + 10 * M)}, delivered`])
    expect(row(7)).toEqual([`${at(D + 20 * M)} in   update 7 chat 1 message 300 press: no time of its own; handed ${at(D + 20 * M + 10)}, delivered`])
    expect(row(8)).toEqual([`${at(D + 2 * M)} in   update 8 chat 1 message 408 message: sent ${tg(D + 2 * M)}, delay 0.0 s; closed ${at(D + 3 * M)}, not replayed: too old`])
    expect(row(9)).toEqual([`${at(D + 4 * M)} in   update 9 chat 1 message 409 message: sent ${tg(D + 4 * M)}, delay 0.0 s; ${at(D + 6 * M)} replayed, not handed`])
    expect(row(10)).toEqual([`${at(D + 7 * M)} in   update 10 chat - message - unknown: no start line, result transcribed; no closing line`])
    expect(row(11)).toEqual([])
    expect(row(12)).toEqual([])
    const s = summaryOf(out)
    expect(s).toContain('arrivals: 10, 6 taken by the pipe to Claude Code (delivered 6), 4 not\n')
    expect(s).toContain('  update 5 chat 1 message 405 message: no closing line\n')
    expect(s).toContain('  update 8 chat 1 message 408 message: not replayed\n')
    expect(s).toContain('  update 9 chat 1 message 409 message: replayed, not handed\n')
    expect(s).toContain('  update 10 chat - message - unknown: no closing line\n')
    expect(s).toContain('  came in, sent in the window: 4; replayed: 2\n')
    expect(s).toContain('  longest delay: 900.0 s, update 1\n')
  })

  test('T2: an arrival with no closing line takes its kind from its update, a permission answer by its perm: data, an edit, and a reaction with its delay', () => {
    const dir = folder()
    const perm = { callback_query: { id: 'q', data: 'perm:allow:abcde', from: { id: 1, is_bot: false, first_name: 'Someone' }, message: { message_id: 30, chat: { id: 1, type: 'private' }, date: 1 } } }
    const edit = { edited_message: { message_id: 29, chat: { id: 1, type: 'private' }, date: (D - H) / 1000, edit_date: (D + 9 * M) / 1000, from: { id: 1, is_bot: false, first_name: 'Someone' }, text: 'x' } }
    const reaction = { message_reaction: { message_id: 40, chat: { id: 1, type: 'private' }, date: (D + 10 * M) / 1000, user: { id: 1, is_bot: false, first_name: 'Someone' }, old_reaction: [], new_reaction: [] } }
    put(dir, 'arrivals.jsonl', [start(1, D + 8 * M, D + 8 * M, perm), start(2, D + 9 * M, D + 9 * M, edit), start(3, D + 10 * M, D + 10 * M + 2 * S, reaction)])
    const rows = rowsOf(run(dir))
    expect(rows).toContain(`${at(D + 8 * M)} in   update 1 chat 1 message 30 permission: no time of its own; no closing line`)
    expect(rows).toContain(`${at(D + 9 * M)} in   update 2 chat 1 message 29 edit: sent ${tg(D + 9 * M)}, delay 0.0 s; no closing line`)
    expect(rows).toContain(`${at(D + 10 * M + 2 * S)} in   update 3 chat 1 message 40 reaction: sent ${tg(D + 10 * M)}, delay 2.0 s; no closing line`)
  })

  test('T2: a closing line that handed its event on gives its outcome with its reason', () => {
    const dir = folder()
    const voice = { message: { message_id: 41, chat: { id: 1, type: 'private' }, date: (D + M) / 1000, from: { id: 1, is_bot: false, first_name: 'Someone' }, voice: { file_id: 'f', duration: 1 } } }
    put(dir, 'arrivals.jsonl', [
      start(1, D + M, D + M, voice),
      JSON.stringify({ line: 'result', update_id: 1, at: D + M + 500, outcome: 'untranscribed', reason: 'speech to text failed: no answer' }),
      done(1, D + M + 900, { kind: 'voice', outcome: 'untranscribed', reason: 'speech to text failed: no answer' }),
    ])
    expect(rowsOf(run(dir))).toContain(`${at(D + M)} in   update 1 chat 1 message 41 voice: sent ${tg(D + M)}, delay 0.0 s, result untranscribed; handed ${at(D + M + 900)}, untranscribed: speech to text failed: no answer`)
  })
})

describe('a message still being tried', () => {
  test('T12: an owed entry shows as on its way in every window after it came, its late line with its time and outcome, a not admitted one listed as not handed and never counted as taken, and an owed entry carried by a compaction counted once', () => {
    const dir = folder()
    const voice = (id: number, sent: number) => ({ message: { message_id: id, chat: { id: 1, type: 'private' }, date: sent / 1000, from: { id: 1, is_bot: false, first_name: 'Someone' }, voice: { file_id: 'f', duration: 1 } } })
    const owedDone = (id: number, t: number) => done(id, t, { kind: 'voice', outcome: 'untranscribed', reason: 'getFile: 504', retrying_until: t + 55 * M })
    const late = (id: number, t: number, outcome: string) => JSON.stringify({ line: 'late', update_id: id, at: t, chat_id: '1', kind: 'voice', outcome })
    // 1: owed since before the window, carried by a compaction, so in the
    // copy and the live file alike. 2: owed, its late line in the window. 3:
    // its late line not admitted.
    const one = [start(1, D - 30 * M, D - 30 * M, voice(501, D - 30 * M)), owedDone(1, D - 25 * M)]
    put(dir, 'arrivals.jsonl.1', [...one, start(4, D - 40 * M, D - 40 * M, message(1, 504, D - 40 * M)), done(4, D - 40 * M + S)])
    put(dir, 'arrivals.jsonl', [
      ...one,
      start(2, D - 10 * M, D - 10 * M, voice(502, D - 10 * M)), owedDone(2, D - 5 * M), late(2, D + 20 * M, 'transcribed'),
      start(3, D + M, D + M, voice(503, D + M)), owedDone(3, D + 6 * M), late(3, D + 30 * M, 'not admitted'),
    ])
    const out = run(dir)
    const s = summaryOf(out)
    expect(s).toContain('arrivals: 3, 1 taken by the pipe to Claude Code (transcribed 1), 1 on their way, 1 not\n')
    expect(s).toContain(`  update 1 chat 1 message 501 voice: on its way, a late event owed until ${at(D + 30 * M)}\n`)
    expect(s).toContain('  update 3 chat 1 message 503 voice: late not admitted\n')
    const rows = rowsOf(out)
    const row = (id: number) => rows.filter(r => r.includes(` in   update ${id} `))
    expect(row(1)).toEqual([`${at(D - 30 * M)} in   update 1 chat 1 message 501 voice: sent ${tg(D - 30 * M)}, delay 0.0 s; handed ${at(D - 25 * M)}, untranscribed: getFile: 504; on its way, a late event owed until ${at(D + 30 * M)}`])
    expect(row(2)).toEqual([`${at(D - 10 * M)} in   update 2 chat 1 message 502 voice: sent ${tg(D - 10 * M)}, delay 0.0 s; handed ${at(D - 5 * M)}, untranscribed: getFile: 504; late ${at(D + 20 * M)}, transcribed`])
    expect(row(3)).toEqual([`${at(D + M)} in   update 3 chat 1 message 503 voice: sent ${tg(D + M)}, delay 0.0 s; handed ${at(D + 6 * M)}, untranscribed: getFile: 504; late ${at(D + 30 * M)}, not admitted, not handed`])
    // A window two hours on: the owed entry is still on its way, the closed
    // ones have left.
    const later = run(dir, { from: D + 2 * H, to: D + 3 * H, now: D + 3 * H })
    expect(summaryOf(later)).toContain('arrivals: 1, 0 taken by the pipe to Claude Code, 1 on their way, 0 not\n')
    expect(rowsOf(later).filter(r => r.includes(' in   update '))).toHaveLength(1)
  })
})

describe("a bot's two names", () => {
  test('T3: tied by its own message, the opened chat line, a stall opened or closed line and one message seen under both, by a call or an arrival; a name nothing ties said so; refused, unanswered and group calls, and an arrival in a basic group, tie nothing; a write left unanswered listed under both names; the name a stall line gives read in lower case; --chat naming the chat by both in the window line and the calls heading; a bot renamed joined by both names; a name given to --chat that nothing ties said so; the opened chat line marked in its row', () => {
    const dir = folder()
    const [A, B, C, E, F, G, U] = ['peer_one', 'peer_two', 'peer_three', 'peer_four', 'peer_five', 'peer_six', 'peer_seven'].map(bot)
    // A reaction in private chat 7010 naming message 600, from a sender that
    // is no bot, so only the message it names ties G.
    const reaction = { message_reaction: { chat: { id: 7010, type: 'private' }, message_id: 600, user: { id: 7010, is_bot: false, first_name: 'Someone' }, date: (D + 17 * M) / 1000, old_reaction: [], new_reaction: [] } }
    put(dir, 'arrivals.jsonl', [
      start(1, D + M, D + M, message(7002, 50, D + M, { id: 7002, is_bot: true, first_name: 'Peer', username: 'Peer_One' })), done(1, D + M + 10),
      start(2, D + 17 * M, D + 17 * M, reaction), done(2, D + 17 * M + 10, { kind: 'reaction' }),
      // A reaction in a basic group naming 900, the id a send to peer_nine
      // got: it ties nothing, as no arrival in a group does.
      start(3, D + 26 * M, D + 26 * M, { message_reaction: { chat: { id: Number(BASIC), type: 'group' }, message_id: 900, user: { id: 7050, is_bot: false, first_name: 'Someone' }, date: (D + 26 * M) / 1000, old_reaction: [], new_reaction: [] } }), done(3, D + 26 * M + 10, { kind: 'reaction' }),
    ])
    put(dir, 'server-1.jsonl', [
      log(1, D + 2 * M, openedChatLine('7003', 'peer_two')),
      // A stall entry names the bot in Telegram's case, while the call record
      // writes the name lower-cased: the tie reads it in lower case.
      log(1, D + 3 * M, stallLine('opened', { since: at(D + 3 * M), by: { tool: 'reply', chat: '7004', bot: bot('Peer_Three'), began: at(D + 3 * M), words: 'hi' } })),
      log(1, D + 4 * M, openedChatLine('7008', 'peer_five')),
      log(1, D + 5 * M, openedChatLine('7009', 'peer_five')),
      // A stall closed line carries every entry, so a reply to a bot that
      // joined the stall after another reply opened it ties that bot.
      log(1, D + 19 * M, stallLine('closed', { since: at(D + 3 * M), until: at(D + 19 * M), closed_by: 'sendChatAction', probe: false, entries: [{ tool: 'reply', chat: '1', began: at(D + 3 * M), words: 'hi' }, { tool: 'reply', chat: '7011', bot: bot('Peer_Eight'), began: at(D + 3 * M), words: 'hi' }] })),
    ])
    put(dir, 'calls-1.jsonl', [
      call(1, D + 6 * M, { call: 'sendMessage', chat: A, ok: true, message_id: 60 }),
      call(1, D + 7 * M, { call: 'editMessageText', chat: '7002', ok: true, message_id: 60 }),
      call(1, D + 8 * M, { call: 'sendMessage', chat: E, ok: true, message_id: 500 }),
      call(1, D + 9 * M, { call: 'editMessageText', chat: '7005', ok: true, message_id: 500 }),
      call(1, D + 10 * M, { call: 'editMessageText', chat: '7006', ok: false, error_code: 400, message_id: 500 }),
      call(1, D + 11 * M, { call: 'editMessageText', chat: '7007', ok: null, error: 'HttpError/AbortError', message_id: 500 }),
      call(1, D + 12 * M, { call: 'editMessageText', chat: SUPER, ok: true, message_id: 500 }),
      call(1, D + 13 * M, { call: 'editMessageText', chat: BASIC, ok: true, message_id: 500 }),
      call(1, D + 14 * M, { call: 'getMe', ok: true }),
      call(1, D + 15 * M, { call: 'sendMessage', chat: F, ok: false, error_code: 400 }),
      call(1, D + 16 * M, { call: 'sendMessage', chat: G, ok: true, message_id: 600 }),
      // No other record names message 700, nor U.
      call(1, D + 18 * M, { call: 'sendMessage', chat: U, ok: true, message_id: 700 }),
      // A bot renamed: a send to each name, each tied to 7030 by an edit
      // there naming its message.
      call(1, D + 20 * M, { call: 'sendMessage', chat: bot('peer_old'), ok: true, message_id: 800 }),
      call(1, D + 21 * M, { call: 'sendMessage', chat: bot('peer_new'), ok: true, message_id: 801 }),
      call(1, D + 22 * M, { call: 'editMessageText', chat: '7030', ok: true, message_id: 800 }),
      call(1, D + 23 * M, { call: 'editMessageText', chat: '7030', ok: true, message_id: 801 }),
      // A send to A that Telegram left unanswered, listed under both names.
      call(1, D + 24 * M, { call: 'sendMessage', chat: A, ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 25 * M, { call: 'sendMessage', chat: bot('peer_nine'), ok: true, message_id: 900 }),
    ])
    const out = run(dir)
    expect(out.split('\n')).toContain('chats:')
    expect(out).toContain(`  ${A} is 7002, by its own message, update 1\n`)
    expect(out).toContain(`  ${B} is 7003, by the log's opened chat line at ${at(D + 2 * M)}\n`)
    expect(out).toContain(`  ${C} is 7004, by a stall opened line at ${at(D + 3 * M)}\n`)
    expect(out).toContain(`  ${bot('peer_eight')} is 7011, by a stall closed line at ${at(D + 19 * M)}\n`)
    expect(out).toContain(`  ${E} is 7005, by message 500, seen under both\n`)
    expect(out).toContain(`  ${F} is tied to 7008 and 7009, so joined to neither\n`)
    expect(out).toContain(`  ${G} is 7010, by message 600, seen under both\n`)
    expect(out).toContain(`  ${U}: no record ties it to a number, read as a chat of its own\n`)
    expect(out).toContain(`  ${bot('peer_nine')}: no record ties it to a number, read as a chat of its own\n`)
    expect(out).toContain(`\n  ${at(D + 24 * M - 100)} sendMessage chat 7002 ${A}: no answer HttpError/AbortError, 100 ms\n`)
    expect(rowsOf(out)).toContain(`${at(D + 2 * M)} log  1 [opened chat] telegram channel: ${openedChatLine('7003', 'peer_two')}`)
    const in7002 = run(dir, { chats: ['7002'] })
    expect(in7002).toContain(`\nwindow: ${tg(D)} to ${tg(D + H)}, chat 7002 ${A}\n`)
    expect(in7002).toContain(`\ncalls in the window, chat 7002 ${A}: accepted, refused by code, no answer\n`)
    const by7002 = rowsOf(in7002)
    expect(by7002.some(r => r.includes(`sendMessage chat 7002 ${A}: ok, message 60`))).toBe(true)
    expect(by7002.some(r => r.includes(' getMe: ok'))).toBe(true)
    expect(by7002.some(r => r.includes(' log  1 '))).toBe(true)
    expect(by7002.some(r => r.includes('chat 7005'))).toBe(false)
    const byName = rowsOf(run(dir, { chats: [A] }))
    expect(byName.some(r => r.includes(`editMessageText (other) chat 7002 ${A}: ok, message 60`))).toBe(true)
    expect(byName.some(r => r.includes(`in   update 1 chat 7002 ${A} message 50`))).toBe(true)
    // A name tied to two numbers reads under neither.
    expect(rowsOf(run(dir, { chats: ['7008'] })).some(r => r.includes(' call ') && r.includes(F))).toBe(false)
    expect(rowsOf(run(dir, { chats: [F] })).some(r => r.includes(`sendMessage chat ${F}: refused 400`))).toBe(true)
    // A number with two names joins both.
    expect(run(dir, { chats: ['7030'] })).toContain(`\nwindow: ${tg(D)} to ${tg(D + H)}, chat 7030 ${bot('peer_old')} ${bot('peer_new')}\n`)
    // A name given to --chat that no record ties is said so in the head.
    expect(run(dir, { chats: [bot('peer_none')] })).toContain(`  ${bot('peer_none')}: no record ties it to a number, read as a chat of its own\n`)
  })
})

describe('the summary', () => {
  test("T4: calls per kind match calls.ts's counts, and a call that settled after the window counts here alone", () => {
    const dir = folder()
    const lines = [
      call(1, D - 2 * H, { call: 'sendMessage', chat: '1', ok: true, message_id: 50, silent: true }),
      call(1, D + M, { call: 'editMessageText', chat: '1', ok: true, message_id: 50 }),
      call(1, D + 2 * M, { call: 'editMessageText', chat: '1', ok: false, error_code: 400, not_modified: true, message_id: 50 }),
      call(1, D + 3 * M, { call: 'editMessageText', chat: '1', ok: true, message_id: 51 }),
      // Two refusal codes in one kind.
      call(1, D + 3 * M + 20 * S, { call: 'editMessageText', chat: '1', ok: false, error_code: 400, message_id: 51 }),
      call(1, D + 3 * M + 40 * S, { call: 'editMessageText', chat: '1', ok: false, error_code: 429, retry_after: 3, message_id: 51 }),
      call(1, D + 4 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 5 * M, { call: 'sendMessage', chat: '1', ok: false, error_code: 403 }),
      call(1, D + 6 * M, { call: 'sendMessage', chat: '2', ok: true, message_id: 7 }),
      call(1, D + 7 * M, { call: 'getMe', ok: true }),
    ]
    put(dir, 'calls-1.jsonl', lines)
    const per = (out: string) => out.split('\n').filter(l => /^  (\w|editMessageText \()[^:]*: \d+ accepted/.test(l) || /^  (other chats|no chat): /.test(l))
    for (const chats of [[], ['1']]) {
      const theirs = per(report(dir, { to: D + H, hours: 1, chats }).split('per UTC hour:')[0]!)
      const ours = per(summaryOf(run(dir, { chats })))
      expect(theirs.length).toBeGreaterThan(2)
      expect(ours).toContain('  editMessageText (other): 1 accepted, 1 400, 1 429, 0 no answer')
      expect(ours).toEqual(theirs)
    }
    put(dir, 'calls-1.jsonl', [...lines, call(1, D + H + M, { call: 'sendMessage', chat: '1', ok: true, message_id: 52, ms: 2 * M })])
    expect(report(dir, { to: D + H, hours: 1, chats: ['1'] })).toContain('  sendMessage: 0 accepted, 1 403, 1 no answer\n')
    expect(summaryOf(run(dir, { chats: ['1'] }))).toContain('  sendMessage: 1 accepted, 1 403, 1 no answer\n')
  })

  test('T5: writes Telegram left unanswered, one by one, typing, the list and setMyCommands as counts; refusals, reads and requests that never left are not', () => {
    const dir = folder()
    put(dir, 'server-1.jsonl', [log(1, D + M, 'polling as @self')])
    put(dir, 'calls-1.jsonl', [
      call(1, D + M + 10, { call: 'setMyCommands', ok: null, error: 'HttpError/AbortError', ms: 30 * S }),
      call(1, D + 2 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError', ms: 500 * S }),
      call(1, D + 3 * M, { call: 'editMessageText', chat: '1', ok: false, error_code: 502, message_id: 4 }),
      call(1, D + 4 * M, { call: 'sendMessage', chat: '1', ok: false, error_code: 400 }),
      call(1, D + 5 * M, { call: 'sendMessage', chat: '1', ok: false, error_code: 429, retry_after: 5 }),
      call(1, D + 6 * M, { call: 'getChatMember', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 7 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/ECONNREFUSED', ms: 3 }),
      call(1, D + 8 * M, { call: 'setMessageReaction', chat: '1', ok: null, error: 'HttpError/AbortError', message_id: 4 }),
      call(1, D + 9 * M, { call: 'sendChatAction', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 9 * M + 4 * S, { call: 'sendChatAction', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 9 * M + 8 * S, { call: 'sendChatAction', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      // The subagents message, sent silent before the window, and two of its
      // edits Telegram left unanswered.
      call(1, D - H, { call: 'sendMessage', chat: '1', ok: true, message_id: 50, silent: true }),
      call(1, D + 10 * M, { call: 'editMessageText', chat: '1', ok: null, error: 'HttpError/AbortError', message_id: 50 }),
      call(1, D + 11 * M, { call: 'editMessageText', chat: '1', ok: false, error_code: 502, message_id: 50 }),
    ])
    const out = run(dir)
    const list = out.split('writes Telegram left unanswered:\n')[1]!.split('\nfailed polls')[0]!.split('\n')
    expect(list).toEqual([
      `  ${at(D + 2 * M - 500 * S)} sendMessage chat 1: no answer HttpError/AbortError, 500000 ms`,
      `  ${at(D + 3 * M - 100)} editMessageText (other) chat 1: answered 502, 100 ms`,
      `  ${at(D + 8 * M - 100)} setMessageReaction chat 1: no answer HttpError/AbortError, 100 ms`,
      `  editMessageText (list) chat 1: 2, first left ${at(D + 10 * M - 100)}, last ${at(D + 11 * M - 100)}`,
      `  sendChatAction chat 1: 3, first left ${at(D + 9 * M - 100)}, last ${at(D + 9 * M + 8 * S - 100)}`,
      `  setMyCommands: 1, first left ${at(D + M + 10 - 30 * S)}, last ${at(D + M + 10 - 30 * S)}`,
    ])
    const rows = rowsOf(out)
    expect(rows.filter(r => r.includes('sendChatAction'))).toHaveLength(3)
    expect(rows).toContain(`${at(D + 7 * M - 3)} call 1 sendMessage chat 1: no answer HttpError/ECONNREFUSED, never left, 3 ms`)
  })

  test('T5: the writes left unanswered are listed in the order they left, across a rotation and servers whose names sort against their times', () => {
    const dir = folder()
    const send = (pid: number, t: number) => call(pid, t, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' })
    // Read in the files' order: 40, then the older .1's 5, then server 10's
    // 50, then server 2's 10.
    put(dir, 'calls-1.jsonl.1', [send(1, D + 5 * M)])
    put(dir, 'calls-1.jsonl', [send(1, D + 40 * M)])
    put(dir, 'calls-2.jsonl', [send(2, D + 10 * M)])
    put(dir, 'calls-10.jsonl', [send(10, D + 50 * M)])
    const list = run(dir).split('writes Telegram left unanswered:\n')[1]!.split('\nfailed polls')[0]!.split('\n')
    expect(list).toEqual([5, 10, 40, 50].map(m => `  ${at(D + m * M - 100)} sendMessage chat 1: no answer HttpError/AbortError, 100 ms`))
  })

  test('T5: with --chat, a send left unanswered and an arrival in another chat leave the list, the arrivals and the timeline, while writes naming no chat stay in the list', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [
      call(1, D + M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 2 * M, { call: 'sendMessage', chat: '2', ok: null, error: 'HttpError/AbortError' }),
      // Writes naming no chat: listed whatever --chat says.
      call(1, D + 3 * M, { call: 'answerCallbackQuery', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 4 * M, { call: 'setMyCommands', ok: null, error: 'HttpError/AbortError' }),
    ])
    put(dir, 'arrivals.jsonl', [
      start(1, D + 3 * M, D + 3 * M, message(1, 70, D + 3 * M)),
      start(2, D + 4 * M, D + 4 * M, message(2, 71, D + 4 * M)),
    ])
    const unanswered = (out: string) => out.split('writes Telegram left unanswered:\n')[1]!.split('\nfailed polls')[0]!.split('\n')
    const sent = (m: number, chat: string) => `  ${at(D + m * M - 100)} sendMessage chat ${chat}: no answer HttpError/AbortError, 100 ms`
    // The one-by-one lines by when they left, then the counts.
    const noChat = [
      `  ${at(D + 3 * M - 100)} answerCallbackQuery: no answer HttpError/AbortError, 100 ms`,
      `  setMyCommands: 1, first left ${at(D + 4 * M - 100)}, last ${at(D + 4 * M - 100)}`,
    ]
    const every = run(dir)
    expect(unanswered(every)).toEqual([sent(1, '1'), sent(2, '2'), ...noChat])
    expect(summaryOf(every)).toContain('arrivals: 2, 0 taken by the pipe to Claude Code, 2 not\n  update 1 chat 1 message 70 message: no closing line\n  update 2 chat 2 message 71 message: no closing line\n  came in')
    expect(rowsOf(every).filter(r => r.includes(' chat 2'))).toHaveLength(2)
    const one = run(dir, { chats: ['1'] })
    expect(unanswered(one)).toEqual([sent(1, '1'), ...noChat])
    expect(summaryOf(one)).toContain('arrivals: 1, 0 taken by the pipe to Claude Code, 1 not\n  update 1 chat 1 message 70 message: no closing line\n  came in')
    expect(rowsOf(one).filter(r => r.includes(' chat 2'))).toEqual([])
    expect(rowsOf(one).filter(r => r.includes(' chat 1'))).toHaveLength(2)
  })

  test('T6: failed polls, conflicts and polling errors apart; stalls paired per server, closed, not handed, ended with their own server or still open after another server shuts down; each kind of line the timeline marks carrying its mark, a 429 line among them; a log line outside the window neither counted nor listed', () => {
    const dir = folder()
    const entry = { tool: 'reply', chat: '1', began: at(D), ended: at(D), words: 'odd ): { words' }
    const closeObj = (since: number, until: number, by: string) => ({ since: at(since), until: at(until), closed_by: by, probe: by === 'setMyCommands', entries: [entry, entry] })
    put(dir, 'server-1.jsonl', [
      // A failed poll a minute before the window and a polling error at its
      // end: neither is counted nor listed.
      log(1, D - M, `${POLL_FAILED}45.0 s: no answer within 45 s`),
      log(1, D + M, `${POLL_FAILED}45.0 s: no answer within 45 s`),
      log(1, D + 2 * M, `${POLL_FAILED}45.0 s: no answer within 45 s`),
      log(1, D + 3 * M, `${CONFLICT}, retrying in 1s`),
      log(1, D + 4 * M, `${POLLING_ERROR}GrammyError: 401, retrying in 1s`),
      log(1, D + 5 * M, `${FLOOD_LINE}sendMessage to chat 1: 429, retry after 5 s, held until 09:05:05 UTC (Telegram: Too Many Requests)`),
      log(1, D + 10 * M, stallLine('opened', { since: at(D + 9 * M), by: entry })),
      log(1, D + 20 * M, stallLine('closed', closeObj(D + 9 * M, D + 20 * M, 'setMyCommands'))),
      log(1, D + H, `${POLLING_ERROR}GrammyError: 401, retrying in 1s`),
    ])
    put(dir, 'server-2.jsonl', [
      log(2, D + 30 * M, stallLine('opened', { since: at(D + 29 * M), by: entry })),
      log(2, D + 40 * M, stallLine('not handed', closeObj(D + 29 * M, D + 40 * M, 'sendChatAction'), 'pipe closed ): { odd')),
    ])
    put(dir, 'server-3.jsonl', [log(3, D + 50 * M, stallLine('opened', { since: at(D + 49 * M), by: entry }))])
    put(dir, 'calls-3.jsonl', [call(3, D + 52 * M, { call: 'setMyCommands', ok: null, error: 'HttpError/AbortError' })])
    put(dir, 'server-4.jsonl', [log(4, D + 15 * M, stallLine('opened', { since: at(D + 14 * M), by: entry })), log(4, D + 16 * M, SHUTTING_DOWN)])
    put(dir, 'calls-4.jsonl', [call(4, D + H - 10 * S, { call: 'sendChatAction', chat: '1', ok: true })])
    put(dir, 'server-5.jsonl', [log(5, D + 45 * M, stallLine('opened', { since: at(D + 44 * M), by: entry }))])
    put(dir, 'calls-5.jsonl', [call(5, D + H - 30 * S, { call: 'setMyCommands', ok: null, error: 'HttpError/AbortError' })])
    // Another server's shutdown after server 5's stall opened: server 5's stall
    // stays open.
    put(dir, 'server-6.jsonl', [log(6, D + 50 * M, SHUTTING_DOWN)])
    const out = run(dir)
    expect(out).toContain(`failed polls: 2, first ${at(D + M)}, last ${at(D + 2 * M)}; conflicts: 1, first ${at(D + 3 * M)}, last ${at(D + 3 * M)}; polling errors: 1, first ${at(D + 4 * M)}, last ${at(D + 4 * M)}\n`)
    expect(out).toContain(`  server 1: since ${at(D + 9 * M)}, opened ${at(D + 10 * M)}; closed ${at(D + 20 * M)}, until ${at(D + 20 * M)}, by setMyCommands, the probe; 2 sends\n`)
    expect(out).toContain(`  server 2: since ${at(D + 29 * M)}, opened ${at(D + 30 * M)}; its event not handed to Claude ${at(D + 40 * M)}, until ${at(D + 40 * M)}, by sendChatAction, not the probe; 2 sends\n`)
    expect(out).toContain(`  server 3: since ${at(D + 49 * M)}, opened ${at(D + 50 * M)}; ended with its server: its last line is at ${at(D + 52 * M)}; a restart loses the record\n`)
    expect(out).toContain(`  server 4: since ${at(D + 14 * M)}, opened ${at(D + 15 * M)}; ended with its server: its last line is at ${at(D + H - 10 * S)}; a restart loses the record\n`)
    expect(out).toContain(`  server 5: since ${at(D + 44 * M)}, opened ${at(D + 45 * M)}; still open; its server's last line is at ${at(D + H - 30 * S)}\n`)
    expect(rowsOf(out)).toContain(`${at(D + 5 * M)} log  1 [flood] telegram channel: ${FLOOD_LINE}sendMessage to chat 1: 429, retry after 5 s, held until 09:05:05 UTC (Telegram: Too Many Requests)`)
    expect(rowsOf(out).filter(r => r.startsWith(`${at(D - M)} `) || r.startsWith(`${at(D + H)} `))).toEqual([])
    // Each kind of line the timeline marks carries its mark in its row.
    const marked = rowsOf(out)
    expect(marked).toContain(`${at(D + 3 * M)} log  1 [conflict] telegram channel: ${CONFLICT}, retrying in 1s`)
    expect(marked).toContain(`${at(D + 4 * M)} log  1 [polling error] telegram channel: ${POLLING_ERROR}GrammyError: 401, retrying in 1s`)
    expect(marked).toContain(`${at(D + 10 * M)} log  1 [stall opened] telegram channel: ${stallLine('opened', { since: at(D + 9 * M), by: entry })}`)
    expect(marked).toContain(`${at(D + 20 * M)} log  1 [stall closed] telegram channel: ${stallLine('closed', closeObj(D + 9 * M, D + 20 * M, 'setMyCommands'))}`)
    expect(marked).toContain(`${at(D + 40 * M)} log  2 [stall not handed] telegram channel: ${stallLine('not handed', closeObj(D + 29 * M, D + 40 * M, 'sendChatAction'), 'pipe closed ): { odd')}`)
    expect(marked).toContain(`${at(D + 16 * M)} log  4 [shutting down] telegram channel: ${SHUTTING_DOWN}`)
    // A window after a stopped server's last line holds none of its stall.
    const later = run(dir, { from: D + 55 * M })
    expect(later).not.toContain('  server 3: ')
    expect(later).toContain('  server 4: ')
    expect(later).toContain('  server 5: ')
    // A past window: the server's files run an hour past it with no close.
    const past = run(dir, { from: D + 40 * M, to: D + 50 * M + S, now: D + 5 * H })
    expect(past).toContain(`  server 5: since ${at(D + 44 * M)}, opened ${at(D + 45 * M)}; ended with its server: its last line is at ${at(D + H - 30 * S)}; a restart loses the record\n`)
  })

  test('T6: failed polls, conflicts and polling errors give their first and last by time, across a rotation and servers whose names sort against their times', () => {
    const dir = folder()
    const lines = (pid: number, t: number) => [
      log(pid, t, `${POLL_FAILED}45.0 s: no answer within 45 s`),
      log(pid, t + S, `${CONFLICT}, retrying in 1s`),
      log(pid, t + 2 * S, `${POLLING_ERROR}GrammyError: 401, retrying in 1s`),
    ]
    // Read in the files' order: 20, then the older .1's 1, then server 10's
    // 30, then server 2's 10.
    put(dir, 'server-1.jsonl.1', lines(1, D + M))
    put(dir, 'server-1.jsonl', lines(1, D + 20 * M))
    put(dir, 'server-2.jsonl', lines(2, D + 10 * M))
    put(dir, 'server-10.jsonl', lines(10, D + 30 * M))
    const span = (off: number) => `4, first ${at(D + M + off)}, last ${at(D + 30 * M + off)}`
    expect(run(dir)).toContain(`\nfailed polls: ${span(0)}; conflicts: ${span(S)}; polling errors: ${span(2 * S)}\n`)
  })

  test('T6: a stall opened before the window and closed in it says so, while one closed before the window and one opened at its end are left out', () => {
    const dir = folder()
    const entry = { tool: 'reply', chat: '1', began: at(D), ended: at(D), words: 'hi' }
    const closeObj = (since: number, until: number) => ({ since: at(since), until: at(until), closed_by: 'sendMessage', probe: false, entries: [entry] })
    put(dir, 'server-1.jsonl', [
      log(1, D - 30 * M, stallLine('opened', { since: at(D - 31 * M), by: entry })),
      log(1, D - 20 * M, stallLine('closed', closeObj(D - 31 * M, D - 20 * M))),
      log(1, D - 10 * M, stallLine('opened', { since: at(D - 11 * M), by: entry })),
      log(1, D + 10 * M, stallLine('closed', closeObj(D - 11 * M, D + 10 * M))),
      log(1, D + H, stallLine('opened', { since: at(D + H), by: entry })),
    ])
    const stalls = run(dir).split('\nstalls:\n')[1]!.split('\narrivals: ')[0]!.split('\n')
    expect(stalls).toEqual([`  server 1: since ${at(D - 11 * M)}, opened ${at(D - 10 * M)}, before the window; closed ${at(D + 10 * M)}, until ${at(D + 10 * M)}, by sendMessage, not the probe; 1 send`])
  })

  test('T6: a stall is paired, and its server read up to its last line, across a rotation whose live file is read before its older .1', () => {
    const dir = folder()
    const entry = { tool: 'reply', chat: '1', began: at(D), ended: at(D), words: 'hi' }
    // Server 7's stall opened in its .1 and closed in its live file.
    put(dir, 'server-7.jsonl.1', [log(7, D + 10 * M, stallLine('opened', { since: at(D + 9 * M), by: entry }))])
    put(dir, 'server-7.jsonl', [log(7, D + 20 * M, stallLine('closed', { since: at(D + 9 * M), until: at(D + 20 * M), closed_by: 'sendMessage', probe: false, entries: [entry] }))])
    // Server 8's stall opened in its .1, its latest line in its live log.
    put(dir, 'server-8.jsonl.1', [log(8, D + 30 * M, stallLine('opened', { since: at(D + 29 * M), by: entry }))])
    put(dir, 'server-8.jsonl', [log(8, D + H - 10 * S, 'a line')])
    // Server 9's latest line is a probe in its live call file, its .1 older.
    put(dir, 'server-9.jsonl', [log(9, D + 30 * M, stallLine('opened', { since: at(D + 29 * M), by: entry }))])
    put(dir, 'calls-9.jsonl.1', [call(9, D + 20 * M, { call: 'getMe', ok: true })])
    put(dir, 'calls-9.jsonl', [call(9, D + H - 30 * S, { call: 'setMyCommands', ok: null, error: 'HttpError/AbortError' })])
    const stalls = run(dir).split('\nstalls:\n')[1]!.split('\narrivals: ')[0]!.split('\n')
    expect(stalls).toEqual([
      `  server 7: since ${at(D + 9 * M)}, opened ${at(D + 10 * M)}; closed ${at(D + 20 * M)}, until ${at(D + 20 * M)}, by sendMessage, not the probe; 1 send`,
      `  server 8: since ${at(D + 29 * M)}, opened ${at(D + 30 * M)}; still open; its server's last line is at ${at(D + H - 10 * S)}`,
      `  server 9: since ${at(D + 29 * M)}, opened ${at(D + 30 * M)}; still open; its server's last line is at ${at(D + H - 30 * S)}`,
    ])
  })
})

describe('message ids', () => {
  // Private chats 1 and 2, another bot's chat by name and a basic group on
  // one sequence; a supergroup on its own.
  function planted(): string {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [
      call(1, D - 5 * M, { call: 'sendMessage', chat: '2', ok: false, error_code: 502 }),
      call(1, D + M, { call: 'sendMessage', chat: '1', ok: true, message_id: 501 }),
      call(1, D + 2 * M + 30 * S, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 3 * M, { call: 'sendMediaGroup', chat: '1', ok: true, message_ids: [503, 504] }),
      call(1, D + 3 * M + 10 * S, { call: 'sendMessage', chat: '1', ok: true, message_id: 0 }),
      call(1, D + 4 * M, { call: 'editMessageText', chat: '1', ok: true, message_id: 400 }),
      call(1, D + 5 * M, { call: 'sendMessage', chat: SUPER, ok: null, error: 'HttpError/AbortError' }),
      // Typing and an edit Telegram left unanswered: neither makes a message,
      // so neither is offered beside a run.
      call(1, D + 5 * M + 10 * S, { call: 'sendChatAction', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 6 * M + 10 * S, { call: 'editMessageText', chat: '1', ok: null, error: 'HttpError/AbortError', message_id: 400 }),
      call(1, D + 6 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/ECONNREFUSED' }),
      call(1, D + 7 * M, { call: 'sendMessage', chat: BASIC, ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 8 * M, { call: 'sendMessage', chat: PEER, ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 9 * M, { call: 'sendMessage', chat: '2', ok: null, error: 'HttpError/AbortError' }),
      // Left half a second after 507's whole-second time: it could hold 505.
      call(1, D + 10 * M + 600, { call: 'sendMessage', chat: '2', ok: null, error: 'HttpError/AbortError' }),
      // Left after 507's time: it cannot hold a smaller id.
      call(1, D + 20 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 11 * M, { call: 'sendMessage', chat: SUPER, ok: true, message_id: 50 }),
      call(1, D + 12 * M, { call: 'sendMessage', chat: PEER, ok: true, message_id: 508 }),
      call(1, D + 12 * M + 30 * S, { call: 'sendMessage', chat: SUPER, ok: true, message_id: 52 }),
      call(1, D + 13 * M, { call: 'sendMessage', chat: BASIC, ok: true, message_id: 509 }),
      call(1, D + H + 3 * M, { call: 'sendMessage', chat: '1', ok: true, message_id: 511, ms: 3 * M + S }),
    ])
    // PEER's chat by its number, so a run's sends name it by both.
    put(dir, 'server-1.jsonl', [log(1, D - H, openedChatLine('7050', 'peer_one'))])
    const reaction = { message_reaction: { chat: { id: 1, type: 'private' }, message_id: 300, user: { id: 1, is_bot: false, first_name: 'Someone' }, date: (D + 4 * M) / 1000, old_reaction: [], new_reaction: [] } }
    put(dir, 'arrivals.jsonl', [
      start(1, D - 24 * H + H, D - 24 * H + H, message(1, 400, D - 23 * H)), start(1, D - 23 * H, D + 2 * M, message(1, 400, D - 23 * H)), done(1, D + 2 * M + 10),
      start(2, D - H, D - H, message(1, 450, D - H)),
      start(3, D - 5 * M, D + M, message(1, 460, D - 5 * M)), done(3, D + M + 10),
      start(4, D + 2 * M, D + 2 * M, message(2, 502, D + 2 * M)), done(4, D + 2 * M + 10),
      start(5, D + 4 * M, D + 4 * M, reaction), done(5, D + 4 * M + 10, { kind: 'reaction' }),
      // An edit of an old message names an id already made and makes none.
      start(8, D + 5 * M, D + 5 * M, { edited_message: { message_id: 499, chat: { id: 1, type: 'private' }, date: (D - 2 * H) / 1000, edit_date: (D + 5 * M) / 1000, from: { id: 1, is_bot: false, first_name: 'Someone' }, text: 'x' } }),
      start(6, D + 10 * M, D + 10 * M, message(2, 507, D + 10 * M)), done(6, D + 10 * M + 10),
      start(7, D + H + M, D + H + M, message(1, 510, D + H + M)), done(7, D + H + M + 10),
    ])
    return dir
  }
  const idsPart = (out: string) => summaryOf(out).split('\n').filter(l => /^message ids|^  (sent|arrived|held only|accounted)/.test(l))

  test('T7: ids by sequence, each run of ids no record accounts for with its neighbours and the sends left unanswered to its sequence before the later one, typing and edits left unanswered not among them; an edited message makes no id; a send beside a run named by both names of its chat', () => {
    const out = run(planted())
    const send = (t: number, chat: string) => `${at(t - 100)} sendMessage chat ${chat}`
    expect(idsPart(out)).toEqual([
      'message ids, private chats and basic groups, one sequence: 501 to 511',
      '  sent: 501, 503, 504, 508, 509, 511',
      '  arrived: 502, 507',
      `  held only by a record outside the window: 510 (came in, Telegram's time ${tg(D + H + M)})`,
      `  accounted for by no record: 505-506 (after 504 sent, settled ${at(D + 3 * M)}, before 507 came in, Telegram's time ${tg(D + 10 * M)}; sends left unanswered that left before it: 6, the earliest left ${at(D - 5 * M - 100)}; the latest three: ${send(D + 8 * M, `7050 ${PEER}`)}; ${send(D + 9 * M, '2')}; ${send(D + 10 * M + 600, '2')})`,
      `message ids, chat ${SUPER}, its own sequence: 50 to 52`,
      '  sent: 50, 52',
      '  arrived: none',
      `  accounted for by no record: 51 (after 50 sent, settled ${at(D + 11 * M)}, before 52 sent, settled ${at(D + 12 * M + 30 * S)}; sends left unanswered that left before it: 1, ${send(D + 5 * M, SUPER)})`,
    ])
    // An album's call row gives each of its ids.
    expect(rowsOf(out)).toContain(`${at(D + 3 * M - 100)} call 1 sendMediaGroup chat 1: ok, messages 503, 504, 100 ms`)
  })

  test("T7: --chat leaves the ids as they are", () => {
    const dir = planted()
    expect(idsPart(run(dir, { chats: ['2'] }))).toEqual(idsPart(run(dir)))
  })

  test('T7: a run with three sends or fewer lists each one', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [
      call(1, D + M, { call: 'sendMessage', chat: '1', ok: true, message_id: 20 }),
      call(1, D + 2 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
      call(1, D + 3 * M, { call: 'sendMessage', chat: '1', ok: true, message_id: 22 }),
      call(1, D + 4 * M, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' }),
    ])
    expect(run(dir)).toContain(`  accounted for by no record: 21 (after 20 sent, settled ${at(D + M)}, before 22 sent, settled ${at(D + 3 * M)}; sends left unanswered that left before it: 1, ${at(D + 2 * M - 100)} sendMessage chat 1)\n`)
  })

  test('T7: the sends beside a run are taken by when they left, across a rotation whose live file is read before its older .1', () => {
    const dir = folder()
    const lost = (t: number) => call(1, t, { call: 'sendMessage', chat: '1', ok: null, error: 'HttpError/AbortError' })
    put(dir, 'calls-1.jsonl.1', [lost(D - 50 * M), lost(D - 40 * M), lost(D - 30 * M), lost(D - 20 * M)])
    put(dir, 'calls-1.jsonl', [
      call(1, D + M, { call: 'sendMessage', chat: '1', ok: true, message_id: 20 }),
      lost(D + 2 * M),
      call(1, D + 3 * M, { call: 'sendMessage', chat: '1', ok: true, message_id: 22 }),
    ])
    const send = (t: number) => `${at(t - 100)} sendMessage chat 1`
    expect(run(dir)).toContain(`  accounted for by no record: 21 (after 20 sent, settled ${at(D + M)}, before 22 sent, settled ${at(D + 3 * M)}; sends left unanswered that left before it: 5, the earliest left ${at(D - 50 * M - 100)}; the latest three: ${send(D - 30 * M)}; ${send(D - 20 * M)}; ${send(D + 2 * M)})\n`)
  })
})

describe('the head', () => {
  test('T8: warnings for rotation, compaction, the sweep and lost lines; files missing the window counted in one line', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl.1', [call(1, D + 10 * M, { call: 'getMe', ok: true })])
    put(dir, 'calls-1.jsonl', [call(1, D + 20 * M, { call: 'getMe', ok: true, lost: 2 })])
    put(dir, 'server-1.jsonl.1', [log(1, D + 10 * M, 'a line')])
    put(dir, 'calls-9.jsonl', [call(9, D - 72 * H, { call: 'getMe', ok: true }), '{"at":"2026'])
    put(dir, 'arrivals.jsonl.1', [start(1, D - 2 * H, D - 2 * H, message(1, 5, D - 2 * H)), done(2, D + 10 * M), done(1, D + 11 * M)])
    put(dir, 'arrivals.jsonl', [start(1, D - 2 * H, D - 2 * H, message(1, 5, D - 2 * H))])
    const out = run(dir, { from: D, to: D + H })
    expect(out).toContain(`  arrivals.jsonl.1: 3 lines, 0 not parsed, ${at(D - 2 * H)} to ${at(D + 11 * M)}, whole from ${at(D + 10 * M)}\n`)
    expect(out).toContain(`  calls-1.jsonl: 1 lines, 0 not parsed, ${at(D + 20 * M)} to ${at(D + 20 * M)}, version v1\n`)
    expect(out).toContain('  other files: 1, none meeting the window, 1 line not parsed among them\n')
    expect(out).toContain('  lines not parsed: 1; call lines lost: 2\n')
    expect(out).toContain(`  warning: calls-1.jsonl rotated; its kept lines start ${at(D + 10 * M)}, after the window's start\n`)
    expect(out).toContain(`  warning: server-1.jsonl rotated; its kept lines start ${at(D + 10 * M)}, after the window's start\n`)
    expect(out).toContain(`  warning: the record of arrivals is whole only from ${at(D + 10 * M)}, after the window's start\n`)
    expect(out).toContain('  warning: 2 call lines lost in the window\n')
    expect(out).not.toContain("the window starts before the call record's oldest line")
    const early = run(dir, { from: D - 100 * H, to: D - 99 * H })
    expect(early).toContain(`  warning: the window starts before the call record's oldest line, ${at(D - 72 * H)}; the turn-end hook deletes log files untouched for a week\n`)
    expect(early).toContain(`  warning: the window starts before the server log's oldest line, ${at(D + 10 * M)}; the turn-end hook deletes log files untouched for a week\n`)
    expect(early.split('\n').filter(l => l.includes('record of arrivals'))).toEqual([`  warning: the record of arrivals is whole only from ${at(D + 10 * M)}, after the window's start`])
  })

  test('T8: the head lists each file it cannot read and a logs folder it cannot list, each listed file with its own lines not parsed, a server .1 starting after the window beside its warning, and with no copy the record of arrivals whole from its first line, and with no call record or server log the warning of the sweep for each', () => {
    const dir = folder()
    // A folder at a file's name opens, and fails as it is read.
    mkdirSync(join(dir, 'logs', 'calls-5.jsonl'))
    mkdirSync(join(dir, 'arrivals.jsonl.1'))
    put(dir, 'arrivals.jsonl', [start(1, D + M, D + M, message(1, 5, D + M)), '{"line":"start","upd', done(1, D + M + 10)])
    put(dir, 'calls-1.jsonl', [call(1, D + 10 * M, { call: 'getMe', ok: true }), '{"at":"2026', call(1, D + 20 * M, { call: 'getMe', ok: true })])
    // A server's .1 whose lines all come after the window's end: its span
    // misses the window, and it is listed for its warning.
    put(dir, 'server-2.jsonl.1', [log(2, D + H + 10 * M, 'a line')])
    const out = run(dir)
    expect(out).toContain('\n  arrivals.jsonl.1: unreadable, skipped\n')
    expect(out).toContain(`\n  arrivals.jsonl: 2 lines, 1 not parsed, ${at(D + M)} to ${at(D + M + 10)}`)
    expect(out).toContain('\n  calls-5.jsonl: unreadable, skipped\n')
    expect(out).toContain(`\n  calls-1.jsonl: 2 lines, 1 not parsed, ${at(D + 10 * M)} to ${at(D + 20 * M)}, version v1\n`)
    expect(out).toContain(`\n  server-2.jsonl.1: 1 lines, 0 not parsed, ${at(D + H + 10 * M)} to ${at(D + H + 10 * M)}, version v1\n`)
    expect(out).toContain(`\n  warning: server-2.jsonl rotated; its kept lines start ${at(D + H + 10 * M)}, after the window's start\n`)
    expect(out).toContain('\n  lines not parsed: 2; call lines lost: 0\n')
    // With no copy, the record of arrivals is whole from the live file's first
    // line, at the server's time for it, never Telegram's.
    const noCopy = folder()
    put(noCopy, 'arrivals.jsonl', [start(1, D - 2 * H, D + 2 * M, message(1, 5, D - 2 * H)), done(1, D + 3 * M)])
    const whole = run(noCopy)
    expect(whole).toContain('\n  arrivals.jsonl.1: none\n')
    expect(whole).toContain(`\n  arrivals.jsonl: 2 lines, 0 not parsed, ${at(D + 2 * M)} to ${at(D + 3 * M)}, whole from ${at(D + 2 * M)}\n`)
    // No call record and no server log: the sweep's warning for each.
    for (const words of ['call record', 'server log']) expect(whole).toContain(`\n  warning: the window starts before the ${words}'s oldest line, which holds none; the turn-end hook deletes log files untouched for a week\n`)
    // A plain file at the logs folder's name.
    const flat = folder()
    rmSync(join(flat, 'logs'), { recursive: true })
    writeFileSync(join(flat, 'logs'), '')
    expect(run(flat)).toContain('\n  logs: unreadable, skipped\n')
  })
})

describe('no words', () => {
  test("T9: no text, caption, markdown, press data, sender's name, transcript or path from the record of arrivals, and no words line of the call record, which is not counted as a line not parsed; a server log line printed whole", () => {
    const dir = folder()
    const MARK = 'MARKER-k3Vq'
    const from = { id: 1, is_bot: false, first_name: MARK, last_name: MARK, username: MARK }
    put(dir, 'arrivals.jsonl', [
      start(1, D + M, D + M, { message: { message_id: 7, chat: { id: 1, type: 'private', first_name: MARK }, date: (D + M) / 1000, from, text: MARK, entities: [{ type: 'bold', offset: 0, length: 3 }] } }),
      start(2, D + 2 * M, D + 2 * M, { message: { message_id: 8, chat: { id: 1, type: 'private' }, date: (D + 2 * M) / 1000, from, caption: MARK, voice: { file_id: MARK } } }),
      JSON.stringify({ line: 'result', update_id: 2, at: D + 2 * M + S, outcome: 'transcribed', text: MARK, path: `/inbox/${MARK}.ogg`, transcribed_by: 'model' }),
      start(3, D + 3 * M, D + 3 * M, { callback_query: { id: 'q', data: MARK, from, message: { message_id: 7, chat: { id: 1, type: 'private' }, date: 1, text: MARK, reply_markup: { inline_keyboard: [[{ text: MARK, callback_data: MARK }]] } } } }),
      start(4, D + 4 * M, D + 4 * M, { message: { message_id: 9, chat: { id: 1, type: 'private' }, date: (D + 4 * M) / 1000, from, rich_message: { markdown: MARK } } }),
      start(5, D + 5 * M, D + 5 * M, { message_reaction: { chat: { id: 1, type: 'private' }, message_id: 7, user: from, date: (D + 5 * M) / 1000, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: MARK }] } }),
    ])
    put(dir, 'server-1.jsonl', [log(1, D + 6 * M, `a line holding ${MARK}`)])
    put(dir, 'calls-1.jsonl', [JSON.stringify({ at: at(D + 7 * M), pid: 1, version: 'v1', chat: '1', message_id: 7, words: MARK, holds: 'text' })])
    const out = run(dir)
    expect(out.split(MARK)).toHaveLength(2)
    expect(out).toContain('lines not parsed: 0;')
    expect(rowsOf(out)).toContain(`${at(D + 6 * M)} log  1 telegram channel: a line holding ${MARK}`)
    expect(rowsOf(out).filter(r => r.includes(' in   '))).toHaveLength(5)
  })
})

describe('as a command', () => {
  test('T10: --from and --to in each form, --hours, a --chat name read in lower case, the usage line on stdout with exit 1, and the state folder left as it was', () => {
    const dir = folder()
    put(dir, 'calls-1.jsonl', [call(1, D + M, { call: 'getMe', ok: true }), call(1, D + 2 * M, { call: 'sendMessage', chat: PEER, ok: true, message_id: 6 })])
    put(dir, 'arrivals.jsonl', [start(1, D + M, D + M, message(1, 5, D + M)), done(1, D + M + 10)])
    const snap = () => readdirSync(dir, { recursive: true }).map(String).sort().map(n => { const s = statSync(join(dir, n)); return [n, s.size, s.mode, s.mtimeMs] })
    const before = snap()
    const cmd = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dir, 'timeline.ts'), '--state', dir, ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Dubai' } })
    expect(cmd('--from', '2026-11-02T09:00', '--to', '2026-11-02 10:00:00').stdout).toContain('window: 2026-11-02T09:00:00Z to 2026-11-02T10:00:00Z, every chat\n')
    expect(cmd('--from', '2026-11-02T13:00+04:00', '--to', '2026-11-02T10:00Z').stdout).toContain('window: 2026-11-02T09:00:00Z to 2026-11-02T10:00:00Z')
    expect(cmd('--from', '2026-11-02', '--to', '2026-11-02T00:30:00.5').stdout).toContain('window: 2026-11-02T00:00:00Z to 2026-11-02T00:30:00.500Z')
    expect(cmd('--to', '2026-11-02 10:00', '--hours', '2').stdout).toContain('window: 2026-11-02T08:00:00Z to 2026-11-02T10:00:00Z')
    expect(cmd('--to', '2026-11-02 10:00').stdout).toContain('window: 2026-11-02T09:00:00Z to 2026-11-02T10:00:00Z')
    const ok = cmd('--to', '2026-11-02 10:00', '--chat', '1')
    expect([ok.status, ok.stderr]).toEqual([0, ''])
    expect(ok.stdout).toContain('in   update 1 chat 1 message 5 text')
    // A name given in Telegram's case is read lower-cased, as the call record writes it.
    expect(cmd('--to', '2026-11-02 10:00', '--chat', bot('Peer_One')).stdout).toContain(`call 1 sendMessage chat ${PEER}: ok, message 6, 100 ms`)
    for (const bad of [
      ['--to', '2026-02-30 10:00'], ['--from', '2026-11-02T21:00+0400'], ['--from', '2026-11-02 10:00', '--to', '2026-11-02 10:00'],
      ['--from', '2026-11-02 09:00', '--hours', '1', '--to', '2026-11-02 10:00'], ['--what'], ['--hours'],
    ]) {
      const r = cmd(...bad)
      expect([bad, r.status, r.stdout, r.stderr]).toEqual([bad, 1, expect.stringMatching(/^usage: bun timeline\.ts/), ''])
    }
    expect(snap()).toEqual(before)
  })

  test('T11: timeline.ts and calls.ts each run from a folder with no node_modules, with no install', () => {
    const dir = folder()
    const copy = mkdtempSync(join(tmpdir(), 'timeline-bare-'))
    dirs.push(copy)
    for (const f of ['timeline.ts', 'calls.ts', 'records.ts', 'arrivals.ts', 'flood.ts', 'log.ts', 'stall.ts', 'typing.ts', 'reaction.ts']) copyFileSync(join(import.meta.dir, f), join(copy, f))
    const bare = (file: string, ...args: string[]) => spawnSync(process.execPath, ['--no-install', join(copy, file), '--state', dir, ...args], { cwd: copy, encoding: 'utf8' })
    const t = bare('timeline.ts', '--hours', '1')
    expect([t.status, t.stderr]).toEqual([0, ''])
    expect(t.stdout).toContain('timeline:\n')
    const c = bare('calls.ts', '--hours', '1')
    expect([c.status, c.stderr]).toEqual([0, ''])
    expect(c.stdout).toContain('per call: accepted, refused by code, no answer\n')
  })
})

describe('what the session took', () => {
  test('40. an earlier server\'s entry and its copy through a handler print as one arrival, taken by the pipe and the session, sent again once and came in once; a same-notification copy counts once, sent again; an entry with a keyed done line and no taken line is not taken by the session; two entries of one id sent over 24 hours apart are two arrivals', () => {
    const dir = folder()
    const K = (id: number) => ['1', String(id), tg(D), null, null, null, null]
    const taken = (id: number, t: number, key = K(id)) => JSON.stringify({ line: 'taken', update_id: id, at: t, key })
    put(dir, 'arrivals.jsonl', [
      // An earlier server's entry and its copy through a handler.
      start(1, D + M, D + M, message(1, 501, D + M)), done(1, D + M + S, { message_id: '501', key: K(501) }),
      start(1, D + M, D + 5 * M, message(1, 501, D + M)), done(1, D + 5 * M + S, { message_id: '501', key: K(501) }), taken(1, D + 5 * M + 2 * S, K(501)),
      // A same-notification copy in its own entry.
      start(2, D + 2 * M, D + 2 * M, message(1, 502, D + 2 * M)), done(2, D + 2 * M + S, { message_id: '502', key: K(502) }), done(2, D + 3 * M, { message_id: '502', key: K(502) }), taken(2, D + 3 * M + S, K(502)),
      // Handed with its key, never taken.
      start(3, D + 4 * M, D + 4 * M, message(1, 503, D + 4 * M)), done(3, D + 4 * M + S, { message_id: '503', key: K(503) }),
      // One id, two updates a day apart.
      start(4, D - 25 * H, D - 25 * H, message(1, 504, D - 25 * H)), done(4, D - 25 * H + S, { message_id: '504' }),
      start(4, D + 6 * M, D + 6 * M, message(1, 505, D + 6 * M)), done(4, D + 6 * M + S, { message_id: '505' }),
    ])
    const out = run(dir, { from: D - 26 * H })
    const s = summaryOf(out)
    expect(s).toContain('arrivals: 5, 5 taken by the pipe to Claude Code (delivered 5), 2 taken by the session, 1 not\n  update 3 chat 1 message 503 text: not taken by the session\n')
    expect(s).toContain('; sent again: 2\n')
    expect(s).toContain('  came in, sent in the window: 5; replayed: 0; sent again: 2\n')
    const rows = rowsOf(out).filter(r => r.includes(' in   update 1 '))
    expect(rows).toEqual([`${at(D + M)} in   update 1 chat 1 message 501 text: sent ${tg(D + M)}, delay 0.0 s, sent again ${at(D + 5 * M)}, taken by the session ${at(D + 5 * M + 2 * S)}; handed ${at(D + 5 * M + S)}, delivered`])
    expect(rowsOf(out).filter(r => r.includes(' in   update 4 ')).length).toBe(2)
  })

  test('40. a copy the gate refused after the message was handed, its replayed line after the keyed done line, prints the message as handed and the copy as refused, never as a replay; a replayed line with no handed done line before it is still a replay', () => {
    const dir = folder()
    const K = (id: number) => ['1', String(id), tg(D), null, null, null, null]
    put(dir, 'arrivals.jsonl', [
      start(1, D + M, D + M, message(1, 501, D + M)), done(1, D + M + S, { message_id: '501', key: K(501) }),
      JSON.stringify({ line: 'replayed', update_id: 1, at: D + 10 * M }),
      start(2, D + 2 * M, D + 2 * M, message(1, 502, D + 2 * M)), JSON.stringify({ line: 'replayed', update_id: 2, at: D + 3 * M }),
    ])
    const out = run(dir, { from: D })
    const s = summaryOf(out)
    expect(s).toContain('arrivals: 2, 1 taken by the pipe to Claude Code (delivered 1), 0 taken by the session, 2 not\n')
    expect(s).toContain('  update 1 chat 1 message 501 text: not taken by the session\n')
    expect(s).toContain('  update 2 chat 1 message 502 message: replayed, not handed\n')
    expect(s).toContain('  came in, sent in the window: 2; replayed: 1; sent again: 0\n')
    expect(rowsOf(out).filter(r => r.includes(' in   update 1 '))).toEqual([`${at(D + M)} in   update 1 chat 1 message 501 text: sent ${tg(D + M)}, delay 0.0 s, a copy refused ${at(D + 10 * M)}, nothing handed; handed ${at(D + M + S)}, delivered`])
  })

  test('40. an entry whose file work ran past its hand-on, its done line with retrying_until and its late line, counts once, taken under its late line\'s outcome, and is never counted as sent again', () => {
    const dir = folder()
    const K = (id: number, late: string | null = null) => ['1', String(id), tg(D), null, late, null, null]
    put(dir, 'arrivals.jsonl', [
      start(1, D + M, D + M, message(1, 501, D + M)), done(1, D + M + S, { message_id: '501', retrying_until: D + 60 * M, key: K(501) }),
      JSON.stringify({ line: 'taken', update_id: 1, at: D + M + 2 * S, key: K(501) }),
      JSON.stringify({ line: 'late', update_id: 1, at: D + 3 * M, chat_id: '1', message_id: '501', kind: 'voice', outcome: 'transcribed', key: K(501, 'true') }),
      JSON.stringify({ line: 'taken', update_id: 1, at: D + 3 * M + S, key: K(501, 'true') }),
    ])
    const s = summaryOf(run(dir, { from: D }))
    expect(s).toContain('arrivals: 1, 1 taken by the pipe to Claude Code (transcribed 1), 1 taken by the session, 0 not\n')
    expect(s).toContain('; sent again: 0\n')
  })
})
