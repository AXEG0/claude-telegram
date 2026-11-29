// The live check (live-check.ts) run on the stand-in in both places: its
// Telegram is the stand-in too, loaded the way every test loads it, so each
// call it makes to Telegram lands in the stand-in's call log, and a rule
// (TELEGRAM_TEST_RULES) makes that Telegram answer a case otherwise. The last
// test runs it with Telegram replayed offline from Telegram's own answers in
// the last live run.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'
import { buildGif, CASES, GIFS, show, type Seen } from './live-check.ts'
import { SENDS } from './fixtures/sends.ts'

// A token that reads plainly fake, with a colon as a real one has, so the
// check's masking of each of its parts shows.
const TOKEN = '4242:test-bot-token'
const PARTS = [TOKEN, '4242', 'test-bot-token']
// Each test runs the check, and the check the stand-in's run, two processes
// of their own each, which a busy machine can make slower than bun's 5 s.
const BOUND = 60_000
type Call = { method: string; payload: Record<string, any>; message_id?: number; message_ids?: number[]; refused?: string; failed?: string }

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

async function check(o: { token?: string; args?: string[]; rules?: object[]; preload?: string; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'live-check-test-'))
  dirs.push(dir)
  const log = join(dir, 'api.jsonl')
  const env: Record<string, string> = { PATH: process.env.PATH!, TMPDIR: tmpdir(), TELEGRAM_TEST_API_LOG: log, TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 1 }) }
  if (process.env.HOME) env.HOME = process.env.HOME
  if (o.token !== undefined) env.TELEGRAM_LIVE_CHECK_TOKEN = o.token
  if (o.rules) env.TELEGRAM_TEST_RULES = JSON.stringify(o.rules)
  Object.assign(env, o.env)
  const p = Bun.spawn([process.execPath, '--preload', join(import.meta.dir, 'fixtures', o.preload ?? 'telegram-preload.ts'),
    join(import.meta.dir, 'live-check.ts'), ...(o.args ?? ['--chat', '5', '--pace', '0'])], { env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  const calls: Call[] = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  return { code, out, err, calls, lines: out.split('\n').filter(Boolean) }
}

// The ids of the messages each send took, and the deletes: each message
// taken is deleted exactly once, and before the next send, so a case's
// messages are gone before the next case sends.
function deletes(calls: Call[]) {
  const pending = new Set<number>()
  const taken: number[] = [], deleted: number[] = []
  for (const c of calls) {
    if (SENDS.includes(c.method) && !c.refused && !c.failed) {
      expect({ before: c.method, pending: [...pending] }).toEqual({ before: c.method, pending: [] })
      const ids = c.message_ids ?? (c.message_id !== undefined ? [c.message_id] : [])
      for (const id of ids) { taken.push(id); pending.add(id) }
    }
    if (c.method === 'deleteMessage') { deleted.push(c.payload.message_id); pending.delete(c.payload.message_id) }
  }
  return { taken, deleted: [...deleted].sort((a, b) => a - b) }
}

test('without a token or a chat it refuses before any call', async () => {
  const none = await check()
  expect(none.code).toBe(2)
  expect(none.err).toContain("live-check: no token: set TELEGRAM_LIVE_CHECK_TOKEN to the bot's token; nothing was sent")
  expect(none.out).toBe('')
  expect(none.calls).toEqual([])
  const noChat = await check({ token: TOKEN, args: ['--pace', '0'] })
  expect(noChat.code).toBe(2)
  expect(noChat.err).toContain('live-check: no chat: name it with --chat; nothing was sent')
  expect(noChat.out).toBe('')
  expect(noChat.calls).toEqual([])
  for (const part of PARTS) expect(noChat.err).not.toContain(part)
}, BOUND)

test('where Telegram answers as the stand-in does, every case agrees, each send is silent, each message it took is deleted, and no part of the token shows', async () => {
  const r = await check({ token: TOKEN })
  expect(r.err).toBe('')
  expect(r.code).toBe(0)
  expect(r.lines.slice(0, -1).map(l => l.split(':')[0])).toEqual(CASES.map(c => `same     ${c.name}`))
  expect(r.lines.at(-1)).toBe(`${CASES.length} of ${CASES.length} cases agree`)
  const sends = r.calls.filter(c => SENDS.includes(c.method))
  // Each case sends once: its own message, or the one its edit edits.
  expect(sends.length).toBe(CASES.length)
  expect(sends.filter(c => String(c.payload.disable_notification) !== 'true')).toEqual([])
  const { taken, deleted } = deletes(r.calls)
  expect(taken.length).toBeGreaterThan(CASES.length / 2)
  expect(deleted).toEqual([...taken].sort((a, b) => a - b))
  for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
}, BOUND)

test('each case where Telegram answers otherwise is named with both answers, without any part of the token, and the check exits 1', async () => {
  const r = await check({ token: TOKEN, rules: [
    { method: 'sendDocument', has: '"caption":"\\tx\\t"', uncaptioned: true },
    { method: 'sendMessage', has: '"text":"a\\rb"', error: { error_code: 400, description: 'Bad Request: message text is empty' } },
    { method: 'sendMessage', has: '"text":"a\\u0001b"', error: { error_code: 400, description: `Bad Request: ${TOKEN}, 4242 and test-bot-token` } },
  ] })
  expect(r.code).toBe(1)
  const differ = r.lines.filter(l => l.startsWith('DIFFERS'))
  expect(differ).toEqual([
    'DIFFERS  text-cr: Telegram refused: Bad Request: message text is empty; the stand-in text "ab"; the update it bridged text "ab"',
    'DIFFERS  text-control: Telegram refused: Bad Request: <token>, <token> and <token>; the stand-in text "a b"; the update it bridged text "a b"',
    expect.stringMatching(/^DIFFERS {2}caption-tab-ends: Telegram no caption; the stand-in caption "(x|\\tx\\t)"; the update it bridged caption "(x|\\tx\\t)"$/),
  ])
  expect(r.lines.filter(l => l.startsWith('same')).length).toBe(CASES.length - 3)
  expect(r.lines.at(-1)).toBe(`${CASES.length - 3} of ${CASES.length} cases agree; 3 differ: text-cr, text-control, caption-tab-ends`)
  for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
  const { taken, deleted } = deletes(r.calls)
  expect(deleted).toEqual([...taken].sort((a, b) => a - b))
}, BOUND)

test('a run that stops partway deletes every message it took, and exits 2 naming where it stopped', async () => {
  // The first caption edit fails to reach Telegram, once the message it edits is sent.
  const r = await check({ token: TOKEN, rules: [{ method: 'editMessageCaption', times: 1, network: 'ECONNRESET' }] })
  const at = CASES.findIndex(c => c.method === 'editMessageCaption')
  expect(r.code).toBe(2)
  expect(r.err).toContain(`live-check: the run stopped after ${at} of ${CASES.length} cases: Network request for 'editMessageCaption' failed!`)
  expect(r.lines.slice(0, -1).map(l => l.split(':')[0])).toEqual(CASES.slice(0, at).map(c => `same     ${c.name}`))
  const failed = r.calls.findIndex(c => c.failed)
  expect(r.calls[failed]!.method).toBe('editMessageCaption')
  const { taken, deleted } = deletes(r.calls)
  expect(deleted).toEqual([...taken].sort((a, b) => a - b))
  // The message the failed edit was for is deleted after it.
  const base = r.calls[failed - 1]!
  expect(base.method).toBe('sendMessage')
  expect(r.calls.slice(failed + 1).map(c => [c.method, c.payload.message_id])).toEqual([['deleteMessage', base.message_id]])
}, BOUND)

// A send Telegram took whose answer is a 5xx, or whose connection drops before
// the answer, leaves one message the check cannot read or delete.
for (const [name, rule] of [
  ['a 5xx', { lands: true, error: { error_code: 502, description: 'Bad Gateway' } }],
  ['a dropped connection', { drop: true }],
] as const) {
  test(`a send Telegram took but answered with ${name} stops the run with exit 2, names no difference, and warns of the message it may have left`, async () => {
    const r = await check({ token: TOKEN, rules: [{ method: 'sendDocument', has: '"caption":" \\n x \\n "', times: 1, ...rule }] })
    const at = CASES.findIndex(c => c.name === 'caption-ends')
    expect(r.code).toBe(2)
    expect(r.lines.filter(l => l.startsWith('DIFFERS'))).toEqual([])
    expect(r.lines.slice(0, -1).map(l => l.split(':')[0])).toEqual(CASES.slice(0, at).map(c => `same     ${c.name}`))
    expect(r.err).toContain(`live-check: the run stopped after ${at} of ${CASES.length} cases: `)
    expect(r.err).toContain('live-check: the sendDocument it stopped on got no clean answer, so Telegram may have taken it: one silent message it cannot name may be left in the chat; delete it by hand')
    const landed = r.calls.filter(c => c.method === 'sendDocument').at(-1)!
    expect(landed.payload.caption).toBe(' \n x \n ')
    expect(typeof landed.message_id).toBe('number')
    const { taken, deleted } = deletes(r.calls)
    expect(deleted).toEqual(taken.filter(id => id !== landed.message_id).sort((a, b) => a - b))
    for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
  }, BOUND)
}

// The blocks of a GIF as a decoder walks them: its screen, whether it loops
// (a NETSCAPE2.0 block), its image blocks and what comes last.
function gifBlocks(g: Uint8Array) {
  const u16 = (at: number) => g[at]! | (g[at + 1]! << 8)
  const head = new TextDecoder().decode(g.subarray(0, 6))
  const screen = [u16(6), u16(8)]
  // A global table of 2 ** (1 + the packed byte's low three bits) colours.
  let at = 13 + (g[10]! & 0x80 ? 3 * 2 ** ((g[10]! & 7) + 1) : 0)
  const subBlocks = () => { while (g[at] !== 0) at += g[at]! + 1; at++ }
  let images = 0, loops = false
  for (;;) {
    const kind = g[at]
    if (kind === 0x3b) return { head, screen, images, loops, trailerLast: at === g.length - 1 }
    if (kind === 0x21) {
      if (g[at + 1] === 0xff && new TextDecoder().decode(g.subarray(at + 3, at + 14)) === 'NETSCAPE2.0') loops = true
      at += 2
      subBlocks()
    } else if (kind === 0x2c) {
      images++
      at += 10 + 1
      subBlocks()
    } else throw new Error(`no GIF block at byte ${at}`)
  }
}

test('the live check\'s GIFs read back as a 64 by 64 GIF89a of two looping frames and one of a single frame, byte for byte the same in each build', () => {
  expect(gifBlocks(GIFS.moving)).toEqual({ head: 'GIF89a', screen: [64, 64], images: 2, loops: true, trailerLast: true })
  expect(gifBlocks(GIFS.still)).toEqual({ head: 'GIF89a', screen: [64, 64], images: 1, loops: false, trailerLast: true })
  const sha = (g: Uint8Array) => createHash('sha256').update(g).digest('hex')
  expect([GIFS.moving.length, sha(GIFS.moving)]).toEqual([4715, '1d6aa8bae92e2cd4c01861b0dfbb93feeba8574d0abe4ae67b0a87324115078a'])
  expect([GIFS.still.length, sha(GIFS.still)]).toEqual([2361, 'c9e551aaae9f4b271f25d115050de1ba7945f44d5a38f48a56f3a58d48ae1016'])
  expect(buildGif([0, 1], true)).toEqual(GIFS.moving)
  expect(buildGif([0], false)).toEqual(GIFS.still)
})

test('a line names an answer that holds an animation, and one that holds none', () => {
  expect(show({ animation: true })).toBe('animation')
  expect(show({ animation: false })).toBe('no animation')
})

test('the stand-in answers a sendAnimation sent straight to it with a message holding the animation and its document, counts it as a send with an id, and refuses a caption over 1024 characters as a document\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-check-test-'))
  dirs.push(dir)
  const log = join(dir, 'api.jsonl')
  const code = `
    const { Bot, InputFile } = await import('grammy')
    const bot = new Bot('test-bot-token')
    const gif = () => new InputFile(new Uint8Array([71, 73, 70]), 'demo.gif')
    const sent = await bot.api.sendAnimation(5, gif())
    const long = await bot.api.sendAnimation(5, gif(), { caption: 'x'.repeat(1025) }).then(() => 'taken', e => e.description)
    console.log(JSON.stringify({ sent, long }))`
  const p = Bun.spawn([process.execPath, '--preload', join(import.meta.dir, 'fixtures', 'telegram-preload.ts'), '-e', code], {
    env: { PATH: process.env.PATH!, TMPDIR: tmpdir(), TELEGRAM_TEST_API_LOG: log, TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 1 }) }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  expect({ code: await p.exited, err }).toEqual({ code: 0, err: '' })
  const { sent, long } = JSON.parse(out)
  const file = { file_id: 'file-of-demo.gif', file_unique_id: 'u-demo.gif', file_name: 'demo.gif' }
  expect(sent).toEqual({ message_id: 1, date: 0, chat: { id: 5, type: 'private' }, animation: { ...file, width: 1, height: 1, duration: 1 }, document: file })
  expect(long).toBe('Bad Request: message caption is too long')
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) as Call[]
  expect(calls.map(c => [c.method, c.payload.animation, c.message_id, c.refused])).toEqual([
    ['sendAnimation', 'file:demo.gif', 1, undefined],
    ['sendAnimation', 'file:demo.gif', undefined, 'Bad Request: message caption is too long'],
  ])
}, BOUND)

test('each GIF case uploads as live-check.gif, and where Telegram refuses every animation the check names both GIF cases with both answers and exits 1', async () => {
  const r = await check({ token: TOKEN, rules: [{ method: 'sendAnimation', error: { error_code: 400, description: 'Bad Request: test refusal' } }] })
  expect(r.code).toBe(1)
  const gifs = CASES.filter(c => c.method === 'sendAnimation').map(c => c.name)
  expect(gifs).toEqual(['animation-gif', 'animation-gif-still'])
  expect(r.lines.filter(l => l.startsWith('DIFFERS'))).toEqual(gifs.map(name =>
    `DIFFERS  ${name}: Telegram refused: Bad Request: test refusal; the stand-in animation; the update it bridged animation`))
  expect(r.lines.filter(l => l.startsWith('same')).length).toBe(CASES.length - 2)
  expect(r.calls.filter(c => c.method === 'sendAnimation').map(c => [c.payload.animation, c.refused])).toEqual(gifs.map(() => ['file:live-check.gif', 'Bad Request: test refusal']))
  for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
}, BOUND)

test('calls to Telegram go a second apart, or --pace milliseconds apart', async () => {
  // Each run stops at its second text, which fails to reach Telegram.
  const rules = [{ method: 'sendMessage', skip: 1, times: 1, network: 'ECONNRESET' }]
  const gaps = (calls: (Call & { at: number })[]) => calls.slice(1).map((c, i) => c.at - calls[i]!.at)
  const slow = await check({ token: TOKEN, args: ['--chat', '5'], rules })
  expect(slow.code).toBe(2)
  expect(slow.calls.map(c => c.method)).toEqual(['sendMessage', 'deleteMessage', 'sendMessage'])
  for (const gap of gaps(slow.calls as (Call & { at: number })[])) expect(gap).toBeGreaterThanOrEqual(995)
  const paced = await check({ token: TOKEN, args: ['--chat', '5', '--pace', '300'], rules })
  expect(paced.calls.map(c => c.method)).toEqual(['sendMessage', 'deleteMessage', 'sendMessage'])
  for (const gap of gaps(paced.calls as (Call & { at: number })[])) {
    expect(gap).toBeGreaterThanOrEqual(295)
    expect(gap).toBeLessThan(995)
  }
}, BOUND)

test('a 429 waits out its retry_after and sends the call again', async () => {
  const r = await check({ token: TOKEN, rules: [{ method: 'sendMessage', times: 1,
    error: { error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } } }] })
  expect(r.code).toBe(0)
  expect(r.lines[0]).toBe('Telegram asks to wait 1 s before sendMessage; waiting')
  const [first, second] = r.calls.filter(c => c.method === 'sendMessage')
  expect(first!.refused).toBe('Too Many Requests: retry after 1')
  expect(second!.payload).toEqual(first!.payload)
  expect(second!.refused).toBeUndefined()
  expect(r.lines.at(-1)).toBe(`${CASES.length} of ${CASES.length} cases agree`)
}, BOUND)

// Telegram's answer to each case in the live check's last run against Telegram
// itself (2026-11-29, every case agreeing with the stand-in, on 1aaf08d8 with
// the text cases for cuts between whole characters added), as the check read
// it, by case name.
// Replayed offline as the check's Telegram (fixtures/live-check-replay.ts),
// it holds the stand-in to those answers in every run of the suite, where the
// check itself needs a token: a stand-in that keeps or refuses any case
// otherwise fails here, a change to the plugin's caption rule it shares
// included. A case added to the check needs its answer from a live run first.
test('the stand-in answers every case as Telegram answered it in the last live run, replayed offline', async () => {
  const answers = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'live-check-telegram.json'), 'utf8')) as Record<string, Seen>
  expect(Object.keys(answers)).toEqual(CASES.map(c => c.name))
  const r = await check({ token: TOKEN, preload: 'live-check-replay.ts',
    env: { LIVE_CHECK_REPLAY_CASES: JSON.stringify(CASES.map(({ name, method, on }) => ({ name, method, on }))) } })
  expect(r.err).toBe('')
  // Each case the stand-in answers otherwise shows here with both answers.
  expect(r.lines.filter(l => !l.startsWith('same     '))).toEqual([`${CASES.length} of ${CASES.length} cases agree`])
  expect(r.lines).toEqual([...CASES.map(c => `same     ${c.name}: ${show(answers[c.name]!)}`), `${CASES.length} of ${CASES.length} cases agree`])
  expect(r.code).toBe(0)
  for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
}, BOUND)
