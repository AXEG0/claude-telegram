// The live check (live-check.ts) run on the stand-in in both places: its
// Telegram is the stand-in too, loaded the way every test loads it, so each
// call it makes to Telegram lands in the stand-in's call log, and a rule
// (TELEGRAM_TEST_RULES) makes that Telegram answer a case otherwise. The last
// test runs it with Telegram replayed offline from Telegram's own answers in
// the last live run.
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { crc32 } from 'zlib'
import { buildGif, CASES, CONTROL_BYTES, GIFS, judgeBreaks, MOVING_FRAMES, photoEdge, pictureBytes, PLUGIN_CAP, readingTexts, richBreaks, runCases, show, SIDE, sizePair, sizePng, squareFrame, TEXT_MAX, WEBP_BYTES, webpTwin, type EdgeRun, type Seen } from './live-check.ts'
import { richMarkdown } from './rich.ts'
import { BREAK_SHAPES, passChanges } from './rich-breaks.ts'
import { PHOTO_MAX_BYTES } from './photo.ts'
import { SENDS } from './fixtures/sends.ts'
import { withCounts } from './fixtures/uploads.ts'

// A token that reads plainly fake, with a colon as a real one has, so the
// check's masking of each of its parts shows.
const TOKEN = '4242:test-bot-token'
const PARTS = [TOKEN, '4242', 'test-bot-token']
// Each test runs the check, and the check the stand-in's run, two processes
// of their own each, which a busy machine can make slower than bun's 5 s.
const BOUND = 60_000
type Call = { method: string; payload: Record<string, any>; message_id?: number; message_ids?: number[]; refused?: string; failed?: string }

// Telegram's answer to a case in the last live run
// (fixtures/live-check-telegram.json), the byte counts its words hold filled
// in as the replay fills them: {upload} with the bytes of the case's picture,
// {max} with PHOTO_MAX_BYTES.
const ANSWERS = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'live-check-telegram.json'), 'utf8')) as Record<string, Seen>
function saved(name: string): Seen {
  const seen = ANSWERS[name]!
  return 'refused' in seen ? { ...seen, refused: withCounts(seen.refused, () => pictureBytes(name).length) } : seen
}
const savedRefusal = (name: string) => (saved(name) as { refused: string }).refused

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
  // Each picture goes under a name with its own extension, the photo over
  // the bound refused in the words saved from Telegram, and the empty
  // document refused, each answer's code kept.
  expect(r.calls.filter(c => c.method === 'sendPhoto').map(c => [c.payload.photo, c.refused])).toEqual([
    ['file:live-check.png', undefined], ['file:live-check.png', undefined], ['file:live-check.png', savedRefusal('photo-over-bound')],
    ['file:live-check-photo.webp', undefined], ['file:live-check.png', undefined]])
  expect(r.calls.filter(c => c.method === 'sendDocument').map(c => [c.payload.document, c.payload.caption, c.refused]).at(-1))
    .toEqual(['file:live-check.txt', undefined, savedRefusal('document-empty')])
  expect(r.lines.filter(l => /^same {5}(photo|document)-/.test(l))).toEqual([
    'same     photo-control: photo', 'same     photo-at-bound: photo', `same     photo-over-bound: refused 400: ${savedRefusal('photo-over-bound')}`,
    'same     photo-webp: photo', 'same     photo-webp-png: photo', `same     document-empty: refused 400: ${savedRefusal('document-empty')}`])
}, BOUND)

test('a photo case Telegram refuses with another code shows as a difference naming that code', async () => {
  const r = await check({ token: TOKEN, rules: [{ method: 'sendPhoto', has: 'live-check-photo.webp', error: { error_code: 403, description: 'Forbidden: not enough rights to send photos to the chat' } }] })
  expect(r.code).toBe(1)
  expect(r.lines.filter(l => l.startsWith('DIFFERS'))).toEqual([
    'DIFFERS  photo-webp: Telegram refused 403: Forbidden: not enough rights to send photos to the chat; the stand-in photo; the update it bridged photo'])
}, BOUND)

test('show names a photo case\'s answer: a photo, no photo, or a refusal with its code; a refusal saved with no code reads as before', () => {
  expect(show({ photo: true })).toBe('photo')
  expect(show({ photo: false })).toBe('no photo')
  expect(show({ refused: 'Bad Request: file must be non-empty', code: 400 })).toBe('refused 400: Bad Request: file must be non-empty')
  expect(show({ refused: 'Bad Request: message text is empty' })).toBe('refused: Bad Request: message text is empty')
})

// The check's own reading of a photo case's answer, run in process on a fake
// Telegram that takes every case, but refuses the empty document as Telegram
// does, and answers the WebP with a message holding a document in place of a
// photo: a take with no photo in its answer is no take as a photo, which the
// .webp branch of the design rests on.
test('a photo case Telegram takes with no photo in its answer reads no photo, and each taken with a photo reads photo', async () => {
  let id = 0
  const message = (fields: object) => ({ message_id: ++id, date: 0, chat: { id: 1, type: 'private' }, ...fields })
  const document = { file_id: 'd', file_unique_id: 'd', file_name: 'live-check.txt' }
  const bytes = (file: unknown) => (file as { fileData: Uint8Array }).fileData.length
  const deleted: number[] = []
  let webpMessage: number | undefined
  const outcome = await runCases({
    sendTo: 1, editIn: 1, pace: 0,
    raw: async (method, payload) => {
      if (method === 'deleteMessage') { deleted.push(payload.message_id as number); return true }
      if (method === 'sendPhoto') {
        if ((payload.photo as { filename?: string }).filename !== 'live-check-photo.webp') return message({ photo: [{ file_id: 'p', file_unique_id: 'p', width: 64, height: 64 }] })
        const m = message({ document: { ...document, file_name: 'live-check-photo.webp' } })
        webpMessage = m.message_id
        return m
      }
      if (method === 'sendDocument' && bytes(payload.document) === 0) throw { error_code: 400, description: 'Bad Request: file must be non-empty' }
      if (method === 'sendDocument') return message({ document, caption: payload.caption })
      if (method === 'sendMediaGroup') return (payload.media as { caption?: string }[]).map(m => message({ document, caption: m.caption }))
      if (method === 'editMessageCaption') return message({ document, caption: payload.caption })
      return message({ text: payload.text })
    },
  })
  expect(outcome.stopped).toBeUndefined()
  expect(outcome.undeleted).toEqual([])
  const photoCases = outcome.cases.filter(c => c.name.startsWith('photo-'))
  expect(photoCases).toEqual([
    { name: 'photo-control', seen: { photo: true } }, { name: 'photo-at-bound', seen: { photo: true } }, { name: 'photo-over-bound', seen: { photo: true } },
    { name: 'photo-webp', seen: { photo: false } }, { name: 'photo-webp-png', seen: { photo: true } }])
  expect(show(photoCases.find(c => c.name === 'photo-webp')!.seen)).toBe('no photo')
  expect(deleted).toContain(webpMessage!)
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
// (a NETSCAPE2.0 block), its image blocks, how many of them differ in their
// data, which this writer's fixed coding makes one per picture, the delays of
// its graphic control blocks added up, in hundredths of a second, and what
// comes last.
function gifBlocks(g: Uint8Array) {
  const u16 = (at: number) => g[at]! | (g[at + 1]! << 8)
  const head = new TextDecoder().decode(g.subarray(0, 6))
  const screen = [u16(6), u16(8)]
  // A global table of 2 ** (1 + the packed byte's low three bits) colours.
  let at = 13 + (g[10]! & 0x80 ? 3 * 2 ** ((g[10]! & 7) + 1) : 0)
  const subBlocks = () => { const from = at; while (g[at] !== 0) at += g[at]! + 1; at++; return g.subarray(from, at) }
  let images = 0, loops = false, hundredths = 0
  const data = new Set<string>()
  for (;;) {
    const kind = g[at]
    if (kind === 0x3b) return { head, screen, images, pictures: data.size, hundredths, loops, trailerLast: at === g.length - 1 }
    if (kind === 0x21) {
      if (g[at + 1] === 0xff && new TextDecoder().decode(g.subarray(at + 3, at + 14)) === 'NETSCAPE2.0') loops = true
      if (g[at + 1] === 0xf9) hundredths += u16(at + 4)
      at += 2
      subBlocks()
    } else if (kind === 0x2c) {
      images++
      at += 10 + 1
      data.add(Buffer.from(subBlocks()).toString('hex'))
    } else throw new Error(`no GIF block at byte ${at}`)
  }
}

test('the live check\'s GIFs read back as a 64 by 64 GIF89a of twenty looping frames over 2 s, each a different picture, and one of a single frame, byte for byte the same in each build', () => {
  expect(gifBlocks(GIFS.moving)).toEqual({ head: 'GIF89a', screen: [64, 64], images: 20, pictures: 20, hundredths: 200, loops: true, trailerLast: true })
  expect(gifBlocks(GIFS.still)).toEqual({ head: 'GIF89a', screen: [64, 64], images: 1, pictures: 1, hundredths: 10, loops: false, trailerLast: true })
  const sha = (g: Uint8Array) => createHash('sha256').update(g).digest('hex')
  expect([GIFS.moving.length, sha(GIFS.moving)]).toEqual([46745, '7f7e5c4a3b528eb0686ba6666e8c022c353d1d79546703f7e459aee2776a28b5'])
  // The still GIF is the moving one's first frame alone, all red, the bytes
  // Telegram kept as a GIF document in the run of 2026-11-29.
  expect([GIFS.still.length, sha(GIFS.still)]).toEqual([2361, 'c9e551aaae9f4b271f25d115050de1ba7945f44d5a38f48a56f3a58d48ae1016'])
  expect(buildGif(Array.from({ length: MOVING_FRAMES }, (_, k) => squareFrame(k)), true)).toEqual(GIFS.moving)
  expect(buildGif([squareFrame(0)], false)).toEqual(GIFS.still)
})

test('a line names an answer that holds an animation, one that holds a document alone with its type, and one that holds neither', () => {
  expect(show({ animation: true })).toBe('animation')
  expect(show({ document: 'image/gif' })).toBe('document image/gif')
  expect(show({ document: null })).toBe('document of no type')
  expect(show({ animation: false })).toBe('no animation or document')
})

test('the stand-in answers a sendAnimation sent straight to it with a message holding the animation and its document, a GIF of one picture with a GIF document alone, counts each as a send with an id, and refuses a caption over 1024 characters as a document\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-check-test-'))
  dirs.push(dir)
  const log = join(dir, 'api.jsonl')
  const code = `
    const { Bot, InputFile } = await import('grammy')
    const { GIFS } = await import(${JSON.stringify(join(import.meta.dir, 'live-check.ts'))})
    const bot = new Bot('test-bot-token')
    const gif = () => new InputFile(new Uint8Array([71, 73, 70]), 'demo.gif')
    const sent = await bot.api.sendAnimation(5, gif())
    const long = await bot.api.sendAnimation(5, gif(), { caption: 'x'.repeat(1025) }).then(() => 'taken', e => e.description)
    const moving = await bot.api.sendAnimation(5, new InputFile(GIFS.moving, 'moving.gif'))
    const still = await bot.api.sendAnimation(5, new InputFile(GIFS.still, 'still.gif'))
    console.log(JSON.stringify({ sent, long, moving, still }))`
  const p = Bun.spawn([process.execPath, '--preload', join(import.meta.dir, 'fixtures', 'telegram-preload.ts'), '-e', code], {
    env: { PATH: process.env.PATH!, TMPDIR: tmpdir(), TELEGRAM_TEST_API_LOG: log, TELEGRAM_TEST_CHATS: JSON.stringify({ ids: 1 }) }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  expect({ code: await p.exited, err }).toEqual({ code: 0, err: '' })
  const { sent, long, moving, still } = JSON.parse(out)
  const file = (name: string) => ({ file_id: `file-of-${name}`, file_unique_id: `u-${name}`, file_name: name })
  const animated = (id: number, name: string) => ({ message_id: id, date: 0, chat: { id: 5, type: 'private' }, animation: { ...file(name), width: 1, height: 1, duration: 1 }, document: file(name) })
  expect(sent).toEqual(animated(1, 'demo.gif'))
  expect(long).toBe('Bad Request: message caption is too long')
  expect(moving).toEqual(animated(2, 'moving.gif'))
  expect(still).toEqual({ message_id: 3, date: 0, chat: { id: 5, type: 'private' }, document: { ...file('still.gif'), mime_type: 'image/gif' } })
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) as Call[]
  expect(calls.map(c => [c.method, c.payload, c.message_id, c.refused])).toEqual([
    ['sendAnimation', { chat_id: '5', animation: 'file:demo.gif' }, 1, undefined],
    ['sendAnimation', { chat_id: '5', animation: 'file:demo.gif', caption: 'x'.repeat(1025) }, undefined, 'Bad Request: message caption is too long'],
    ['sendAnimation', { chat_id: '5', animation: 'file:moving.gif' }, 2, undefined],
    ['sendAnimation', { chat_id: '5', animation: 'file:still.gif' }, 3, undefined],
  ])
}, BOUND)

test('each GIF case uploads as live-check.gif, and where Telegram refuses every animation the check names both GIF cases with both answers, the still one\'s a GIF document, and exits 1', async () => {
  const r = await check({ token: TOKEN, rules: [{ method: 'sendAnimation', error: { error_code: 400, description: 'Bad Request: test refusal' } }] })
  expect(r.code).toBe(1)
  const gifs = CASES.filter(c => c.method === 'sendAnimation').map(c => c.name)
  expect(gifs).toEqual(['animation-gif', 'animation-gif-still'])
  expect(r.lines.filter(l => l.startsWith('DIFFERS'))).toEqual([
    'DIFFERS  animation-gif: Telegram refused: Bad Request: test refusal; the stand-in animation; the update it bridged animation',
    'DIFFERS  animation-gif-still: Telegram refused: Bad Request: test refusal; the stand-in document image/gif; the update it bridged document image/gif',
  ])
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
// itself (2026-11-30 at 2e0bedad, every case of this list agreeing with the
// stand-in, the photo cases, the empty document and the two GIF cases sent as
// animations among them), as the check read it, by case name.
// Replayed offline as the check's Telegram (fixtures/live-check-replay.ts),
// it holds the stand-in to those answers in every run of the suite, where the
// check itself needs a token: a stand-in that keeps or refuses any case
// otherwise fails here, a change to the plugin's caption rule it shares
// included. A case added to the check needs its answer from a live run first.
// A byte count in those answers' words is kept as a placeholder, which the
// replay fills in from the call's own upload (withCounts, fixtures/uploads.ts).
test('the stand-in answers every case as Telegram answered it in the last live run, replayed offline', async () => {
  expect(Object.keys(ANSWERS)).toEqual(CASES.map(c => c.name))
  const r = await check({ token: TOKEN, preload: 'live-check-replay.ts',
    env: { LIVE_CHECK_REPLAY_CASES: JSON.stringify(CASES.map(({ name, method, on }) => ({ name, method, on }))) } })
  expect(r.err).toBe('')
  // Each case the stand-in answers otherwise shows here with both answers.
  expect(r.lines.filter(l => !l.startsWith('same     '))).toEqual([`${CASES.length} of ${CASES.length} cases agree`])
  expect(r.lines).toEqual([...CASES.map(c => `same     ${c.name}: ${show(saved(c.name))}`), `${CASES.length} of ${CASES.length} cases agree`])
  expect(r.code).toBe(0)
  for (const part of PARTS) expect(r.out + r.err).not.toContain(part)
}, BOUND)

// The photo cases' pictures, read back byte by byte.
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// A PNG's chunks, each its type and data, every length and CRC read back.
function pngChunks(png: Buffer): { type: string; data: Buffer }[] {
  expect(png.subarray(0, 8)).toEqual(SIGNATURE)
  const out: { type: string; data: Buffer }[] = []
  let at = 8
  while (at < png.length) {
    const length = png.readUInt32BE(at)
    const type = png.toString('latin1', at + 4, at + 8)
    expect(png.readUInt32BE(at + 8 + length)).toBe(crc32(png.subarray(at + 4, at + 8 + length)) >>> 0)
    out.push({ type, data: png.subarray(at + 8, at + 8 + length) })
    at += 12 + length
  }
  expect(at).toBe(png.length)
  return out
}
const headerOf = (png: Buffer) => {
  const h = pngChunks(png)[0]!
  expect(h.type).toBe('IHDR')
  return { width: h.data.readUInt32BE(0), height: h.data.readUInt32BE(4), depth: h.data[8], color: h.data[9] }
}

test('the WebP is the bytes libwebp\'s encoder wrote, 64 by 64 lossless, and its twin a PNG of 64 by 64', () => {
  const webp = Buffer.from(WEBP_BYTES)
  expect(pictureBytes('photo-webp').equals(webp)).toBe(true)
  expect(createHash('sha256').update(webp).digest('hex')).toBe('05e5e63750a1f2917c94cdb9d67fb563702d97d09a04ddc77d24e149eab188a4')
  expect([webp.toString('latin1', 0, 4), webp.toString('latin1', 8, 16), webp[20]]).toEqual(['RIFF', 'WEBPVP8L', 0x2f])
  const bits = webp.readUInt32LE(21)
  expect([(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]).toEqual([64, 64])
  expect(headerOf(webpTwin())).toEqual({ width: 64, height: 64, depth: 8, color: 6 })
})

test('a size case is exactly its byte count, 4096 by 4096 RGBA, its chunks whole; the edge pair differs only in its text chunk\'s length; every build gives the same bytes', () => {
  const control = sizePng(CONTROL_BYTES)
  expect(control.length).toBe(CONTROL_BYTES)
  expect(headerOf(control)).toEqual({ width: SIDE, height: SIDE, depth: 8, color: 6 })
  expect(pngChunks(control).map(c => c.type)).toEqual(['IHDR', 'IDAT', 'tEXt', 'IEND'])
  expect(sizePng(CONTROL_BYTES).equals(control)).toBe(true)
  const [at, over] = sizePair(PHOTO_MAX_BYTES)
  expect([at.length, over.length]).toEqual([PHOTO_MAX_BYTES, PHOTO_MAX_BYTES + 1])
  const [a, o] = [pngChunks(at), pngChunks(over)]
  expect(o.map(c => c.type)).toEqual(['IHDR', 'IDAT', 'tEXt', 'IEND'])
  expect(o[1]!.data.equals(a[1]!.data)).toBe(true)
  expect(o[2]!.data.length - a[2]!.data.length).toBe(1)
  expect(a[2]!.data.length).toBeLessThanOrEqual(TEXT_MAX + 8)
  expect(sizePng(PHOTO_MAX_BYTES).equals(at)).toBe(true)
}, BOUND)

// The edge search on a fake Telegram that answers by each upload's length,
// each picture a blank buffer of its size.
type Reply = 'photo' | 'refused' | 'document' | 'gateway' | 'network'
function edge(decide: (size: number, nth: number) => Reply, o: { undeletable?: boolean } = {}) {
  const sent: number[] = [], deleted: number[] = [], said: string[] = [], warned: string[] = []
  let taken: number[] = [], id = 0
  const run: EdgeRun = {
    sendTo: 1, editIn: 1, pace: 0,
    say: line => { said.push(line) },
    warn: line => { warned.push(line) },
    build: size => new Uint8Array(size),
    pair: size => [new Uint8Array(size), new Uint8Array(size + 1)],
    raw: async (method, payload) => {
      if (method === 'deleteMessage') {
        if (o.undeletable) throw { error_code: 400, description: "Bad Request: message can't be deleted" }
        deleted.push(payload.message_id as number)
        return true
      }
      const size = (payload.photo as { fileData: Uint8Array }).fileData.length
      sent.push(size)
      const reply = decide(size, sent.filter(s => s === size).length)
      if (reply === 'refused') throw { error_code: 400, description: `Bad Request: file of size ${size} bytes is too big for a photo` }
      if (reply === 'gateway') throw { error_code: 502, description: 'Bad Gateway' }
      if (reply === 'network') throw new TypeError('fetch failed')
      taken.push(++id)
      return { message_id: id, date: 0, chat: { id: 1, type: 'private' }, ...(reply === 'photo' ? { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] } : { document: { file_id: 'd', file_unique_id: 'd' } }) }
    },
  }
  return { run, sent, deleted, said, warned, taken: () => taken }
}
const below = (bound: number) => (size: number): Reply => size <= bound ? 'photo' : 'refused'

test.each([9_000_000, 10_200_000, 20_000_000, PLUGIN_CAP - 1])('under an edge at %d bytes, the search ends at it, a taken case and a refused case one byte apart, and returns 0', async bound => {
  const e = edge(below(bound))
  expect(await photoEdge(e.run)).toBe(0)
  expect(e.sent.slice(0, 3)).toEqual([CONTROL_BYTES, 10_000_000, 10_485_761])
  expect(e.sent.slice(-2)).toEqual([bound, bound + 1])
  expect(Math.max(...e.sent)).toBeLessThanOrEqual(PLUGIN_CAP)
  expect(e.said.at(-1)).toBe(`photo-edge: the bound is ${bound} bytes: Telegram takes ${bound} bytes as a photo and refuses ${bound + 1} bytes, refused 400: Bad Request: file of size ${bound + 1} bytes is too big for a photo`)
  expect(e.deleted).toEqual(e.taken())
  expect(e.warned).toEqual([])
})

test('where Telegram takes every size as a photo, the search ends on the plugin\'s own cap, taken twice, sends nothing larger and returns 0', async () => {
  const e = edge(() => 'photo')
  expect(await photoEdge(e.run)).toBe(0)
  expect(e.sent.slice(-2)).toEqual([PLUGIN_CAP, PLUGIN_CAP])
  expect(Math.max(...e.sent)).toBe(PLUGIN_CAP)
  expect(e.said.at(-1)).toBe(`photo-edge: the bound is ${PLUGIN_CAP} bytes, the plugin's own cap: Telegram took it as a photo twice, and the plugin sends no larger file`)
  expect(e.deleted).toEqual(e.taken())
})

test.each([
  ['the control refused', (size: number) => size === CONTROL_BYTES ? 'refused' : below(20_000_000)(size), {},
    `Telegram did not take the control of ${CONTROL_BYTES} bytes as a photo`],
  ['a take whose answer holds a document', (size: number) => size === 10_485_761 ? 'document' : below(20_000_000)(size), {},
    `Telegram took ${10_485_761} bytes with no photo in its answer, its message holding a document, so the answer cannot be read as the size`],
  ['the final pair answering otherwise', (size: number, nth: number) => size === 20_000_001 && nth === 2 ? 'photo' : below(20_000_000)(size), {},
    `the final pair answered otherwise on its second send: ${20_000_000} bytes photo, ${20_000_001} bytes photo`],
  ['the case at the cap refused on its second send', (size: number, nth: number) => size === PLUGIN_CAP && nth === 2 ? 'refused' : 'photo', {},
    `the case at the plugin's own cap, ${PLUGIN_CAP} bytes, taken as a photo at first, was refused 400: Bad Request: file of size ${PLUGIN_CAP} bytes is too big for a photo on its second send`],
  ['a 5xx', (size: number) => size === 10_485_761 ? 'gateway' : below(20_000_000)(size), {},
    `the photo of ${10_485_761} bytes got no clean answer`],
  ['a failed connection', (size: number) => size === 10_000_000 ? 'network' : below(20_000_000)(size), {},
    `the photo of ${10_000_000} bytes got no clean answer`],
  ['a message it could not delete', below(20_000_000), { undeletable: true },
    `the message 1 Telegram took for ${CONTROL_BYTES} bytes could not be deleted; delete it by hand`],
] as [string, (size: number, nth: number) => Reply, { undeletable?: boolean }, string][])('with %s, the search settles nothing, names why and returns 2', async (_name, decide, o, why) => {
  const e = edge(decide, o)
  expect(await photoEdge(e.run)).toBe(2)
  expect(e.warned).toHaveLength(1)
  expect(e.warned[0]).toStartWith('live-check: the photo edge search settles nothing: ')
  expect(e.warned[0]).toContain(why)
  if (!o.undeletable) expect(e.deleted).toEqual(e.taken())
})

test('the edge search takes --photo-edge bare, and a value after it is refused with nothing sent', async () => {
  const r = await check({ token: TOKEN, args: ['--chat', '1', '--photo-edge', '5'] })
  expect(r.code).toBe(2)
  expect(r.err).toContain('live-check: 5  is not an option it takes; nothing was sent')
  expect(r.err).toContain('[--photo-edge]')
  expect(r.out).toBe('')
  expect(r.calls).toEqual([])
}, BOUND)

// The line-break mode, on a fake Telegram that reads a rich message as the
// mode expects Telegram to: two spaces before a line ending, or a <br>, break
// the line, any other line ending joins its lines with a space, and a formula
// block or a picture on a line of its own between two lines stands as a block
// of its own; a <details> summary written across two lines comes back on one
// line, its line endings and the spaces before them one space, as Telegram
// shows every summary. Each test can change one reading (the read option).
type Reading = { type: string; text?: string; summary?: string; blocks?: Reading }[]
const SUMMARY = BREAK_SHAPES.find(s => s.name === 'summary-two-lines')!
const details = (summary: string): Reading => [{ type: 'details', summary, blocks: [{ type: 'paragraph', text: 'body' }] }]
function telegramLike(md: string): Reading {
  const summary = /^<details><summary>([^<]*\n[^<]*)<\/summary>\n\nbody\n<\/details>$/.exec(md)
  if (summary) return details(summary[1]!.replace(/ *\r?\n/g, ' '))
  const own = /^intro\n(<tg-math-block>.*<\/tg-math-block>|!\[\]\(.*\))\nafter$/.exec(md)
  if (own) return [{ type: 'paragraph', text: 'intro' }, { type: own[1]!.startsWith('<') ? 'mathematical_expression' : 'photo' }, { type: 'paragraph', text: 'after' }]
  return [{ type: 'paragraph', text: md.replace(/ {2}\r?\n|<br\/?>/g, '\u0000').replace(/\r?\n/g, ' ').replace(/\u0000/g, '\n') }]
}
function breaksRun(o: { read?: (md: string, method: string) => Reading; render?: (md: string, breaks: boolean) => string; refuse?: (md: string) => boolean } = {}) {
  const calls: { method: string; payload: Record<string, unknown> }[] = []
  const said: string[] = [], warned: string[] = []
  const taken: number[] = [], deleted: number[] = []
  let id = 0
  const run = {
    raw: async (method: string, payload: Record<string, unknown>) => {
      calls.push({ method, payload })
      if (method === 'deleteMessage') {
        deleted.push(payload.message_id as number)
        return true
      }
      const md = (payload.rich_message as { markdown: string }).markdown
      if (o.refuse?.(md)) throw { error_code: 400, description: 'Bad Request: RICH_MESSAGE_MARKDOWN_INVALID' }
      const blocks = (o.read ?? telegramLike)(md, method)
      if (method === 'editMessageText') return { message_id: payload.message_id, rich_message: { blocks } }
      taken.push(++id)
      return { message_id: id, date: 0, chat: { id: 1, type: 'private' }, rich_message: { blocks } }
    },
    sendTo: 1, editIn: 1, pace: 0,
    say: (line: string) => { said.push(line) },
    warn: (line: string) => { warned.push(line) },
    ...(o.render ? { render: o.render } : {}),
  }
  return { run, calls, said, warned, taken, deleted }
}
const judged = BREAK_SHAPES.filter(s => s.judge !== 'shown').length

test('line breaks: where Telegram reads each form as expected, every judged shape holds, the shown ones print whatever Telegram read, each message is deleted, and the mode returns 0', async () => {
  const shown = BREAK_SHAPES.filter(s => s.judge === 'shown').map(s => s.md)
  const b = breaksRun({ read: md => shown.includes(md) ? [{ type: 'anything', text: 'read any way' }] : telegramLike(md) })
  expect(await richBreaks(b.run)).toBe(0)
  expect(b.warned).toEqual([])
  expect(b.said.at(-1)).toBe(`${judged} of ${judged} judged shapes hold`)
  expect(b.said.filter(l => l.startsWith('shown'))).toHaveLength(5)
  expect(b.said.filter(l => l.startsWith('DIFFERS'))).toEqual([])
  // Each shape the pass changes goes as before the pass and as the pass writes
  // it, the edit shape's second form as an edit; each shape it leaves once.
  const sent = b.calls.filter(c => c.method !== 'deleteMessage').map(c => [c.method, (c.payload.rich_message as { markdown: string }).markdown])
  const want = BREAK_SHAPES.flatMap(s => !passChanges(s) ? [['sendRichMessage', richMarkdown(s.md)]]
    : [['sendRichMessage', richMarkdown(s.md, false)], [s.edit ? 'editMessageText' : 'sendRichMessage', richMarkdown(s.md)]])
  expect(sent).toEqual(want)
  expect(b.calls.filter(c => c.method === 'sendRichMessage').every(c => c.payload.disable_notification === true)).toBe(true)
  expect(b.deleted).toEqual(b.taken)
})

test.each([
  ['a paragraph that comes back joined where a break was sent', 'reported', (md: string, method: string) => method === 'sendRichMessage' && md === richMarkdown('line\n• a\n• b\nclosing') ? [{ type: 'paragraph', text: 'line • a • b closing' }] : undefined],
  ['a paragraph that comes back broken where the form before the pass was sent', 'quote-lazy', (md: string) => md === '> a\nb' ? [{ type: 'paragraph', text: '> a\nb' }] : undefined],
  ['a <br> line with no break at the tag', 'br-end', (md: string) => md === 'a<br>\nb' ? [{ type: 'paragraph', text: 'a b' }] : undefined],
  ['a formula block that comes back inside its paragraph', 'math-block', (md: string) => md.includes('<tg-math-block>') ? [{ type: 'paragraph', text: 'intro x^2 after' }] : undefined],
  ['a picture that comes back inside its paragraph', 'photo', (md: string) => md.includes('![](') && md.startsWith('intro\n') ? [{ type: 'paragraph', text: 'intro after' }] : undefined],
  ['a summary that comes back broken where the pass wrote its spaces', 'summary-two-lines', (md: string) => md === richMarkdown(SUMMARY.md) ? details('first\nsecond') : undefined],
  ['a summary whose spaces from the pass show in it', 'summary-two-lines', (md: string) => md === richMarkdown(SUMMARY.md) ? details('first  second') : undefined],
] as [string, string, (md: string, method: string) => Reading | undefined][])('line breaks: %s differs, is named, and the mode returns 1', async (_, name, read) => {
  const b = breaksRun({ read: (md, method) => read(md, method) ?? telegramLike(md) })
  expect(await richBreaks(b.run)).toBe(1)
  expect(b.said.filter(l => l.startsWith('DIFFERS')).map(l => l.split(':')[0])).toEqual([`DIFFERS  ${name}`])
  expect(b.said.at(-1)).toBe(`${judged - 1} of ${judged} judged shapes hold; 1 differ: ${name}`)
  expect(b.deleted).toEqual(b.taken)
})

test('line breaks: the reading holds a details block\'s summary, a caption\'s text and credit, and the text around a piece with no text of its own', () => {
  expect(readingTexts([
    { type: 'details', summary: 'first\nsecond', blocks: [{ type: 'paragraph', text: 'body' }] },
    { type: 'photo', caption: { text: 'under', credit: [{ type: 'italic', text: 'by' }] } },
    { type: 'table', caption: 'cap', cells: [] },
    { type: 'paragraph', text: ['a', { type: 'anchor', name: 'n' }, { type: 'reference', name: '1', text: 'first\nsecond' }] },
  ])).toEqual(['first\nsecond', 'body', 'under', 'by', 'cap', 'afirst\nsecond'])
  // A summary written across two lines is judged by Telegram's reading of the
  // summary: the same one line in both forms.
  expect(judgeBreaks(SUMMARY, 1, details('first second'), details('first second')).ok).toBe(true)
  expect(judgeBreaks(SUMMARY, 1, details('first\nsecond'), details('first second')).ok).toBe(false)
  expect(judgeBreaks(SUMMARY, 1, details('first  second'), details('first second')).ok).toBe(false)
})

test('line breaks: a shape that differs is printed with Telegram\'s reading of each form', async () => {
  const joined = [{ type: 'paragraph', text: 'line • a • b closing' }]
  const b = breaksRun({ read: (md, method) => method === 'sendRichMessage' && md === richMarkdown('line\n• a\n• b\nclosing') ? joined : telegramLike(md) })
  expect(await richBreaks(b.run)).toBe(1)
  const at = b.said.findIndex(l => l.startsWith('DIFFERS  reported:'))
  expect(b.said.slice(at + 1, at + 3)).toEqual([
    `         with the pass, Telegram read: ${JSON.stringify(joined)}`,
    `         before it, Telegram read: ${JSON.stringify(joined)}`,
  ])
  expect(b.said.filter(l => l.includes('Telegram read:'))).toHaveLength(2)
})

const timeShape = BREAK_SHAPES.find(s => s.name === 'time-image-format')!
const REFUSAL = 'refused 400: Bad Request: RICH_MESSAGE_MARKDOWN_INVALID'
test.each([
  ['both forms', (md: string) => md === richMarkdown(timeShape.md) || md === richMarkdown(timeShape.md, false),
    [`DIFFERS  time-image-format: with the pass ${REFUSAL}; before it ${REFUSAL}`]],
  ['the pass\'s form alone', (md: string) => md === richMarkdown(timeShape.md),
    [`DIFFERS  time-image-format: with the pass ${REFUSAL}; before it taken`]],
  ['the form before the pass alone', (md: string) => md === richMarkdown(timeShape.md, false),
    [`DIFFERS  time-image-format: with the pass taken; before it ${REFUSAL}`]],
  ['the form an edit starts from', (md: string) => md === 'line\n• a\n• b\nclosing',
    [`DIFFERS  reported: with the pass taken; before it ${REFUSAL}`, `DIFFERS  reported-edit: before the pass ${REFUSAL}, so the pass's edit was not sent`]],
] as [string, (md: string) => boolean, string[]][])('line breaks: a refusal of %s names each form\'s answer', async (_, refuse, lines) => {
  const b = breaksRun({ refuse })
  expect(await richBreaks(b.run)).toBe(1)
  expect(b.said.filter(l => l.startsWith('DIFFERS'))).toEqual(lines)
  expect(b.deleted).toEqual(b.taken)
})

test('line breaks: a pass that changes a shape it should leave, or leaves one it should change, returns 1 before any call', async () => {
  const touches = breaksRun({ render: (md, breaks) => breaks && md === 'a<br>\nb' ? 'a<br>  \nb' : richMarkdown(md, breaks) })
  expect(await richBreaks(touches.run)).toBe(1)
  expect(touches.calls).toEqual([])
  expect(touches.warned).toEqual(['live-check: the pass changes br-end, which it should leave; nothing was sent'])
  const leaves = breaksRun({ render: (md, breaks) => richMarkdown(md, breaks && md !== '> a\nb') })
  expect(await richBreaks(leaves.run)).toBe(1)
  expect(leaves.calls).toEqual([])
  expect(leaves.warned).toEqual(['live-check: the pass leaves quote-lazy, which it should change; nothing was sent'])
})

test('line breaks: --rich-breaks without a token or a chat refuses before any call, and beside --photo-edge too', async () => {
  const none = await check({ args: ['--chat', '5', '--rich-breaks'] })
  expect([none.code, none.out, none.calls]).toEqual([2, '', []])
  expect(none.err).toContain("live-check: no token: set TELEGRAM_LIVE_CHECK_TOKEN to the bot's token; nothing was sent")
  const noChat = await check({ token: TOKEN, args: ['--rich-breaks'] })
  expect([noChat.code, noChat.out, noChat.calls]).toEqual([2, '', []])
  expect(noChat.err).toContain('live-check: no chat: name it with --chat; nothing was sent')
  expect(noChat.err).toContain('[--rich-breaks]')
  // Paced at 0, so a build that ran both modes fails here, at once, never at the case's bound.
  const both = await check({ token: TOKEN, args: ['--chat', '5', '--pace', '0', '--photo-edge', '--rich-breaks'] })
  expect([both.code, both.out, both.calls]).toEqual([2, '', []])
  expect(both.err).toContain('live-check: --photo-edge and --rich-breaks are two runs; name one; nothing was sent')
}, BOUND)
