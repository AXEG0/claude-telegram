// The writer, run in a child process on a temporary state folder, so the test
// runner's own stderr and console stay untouched.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pruneOldest, readWords } from './log.ts'

const CHILD = join(import.meta.dir, 'fixtures', 'log-child.ts')
// The server log's bound, 1 MiB.
const SERVER_BOUND = 1024 * 1024
const VERSION = JSON.parse(readFileSync(join(import.meta.dir, '.claude-plugin', 'plugin.json'), 'utf8')).version
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'log-test-')); dirs.push(d); return d }

async function run(dir: string, kase: string) {
  const p = Bun.spawn([process.execPath, CHILD, dir, kase], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_STT_OPENAI_KEY: undefined } })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { pid: p.pid, out, err, code }
}
const read = (f: string) => { try { return readFileSync(f, 'utf8') } catch { return '' } }
const records = (f: string) => read(f).split('\n').filter(Boolean).map(l => JSON.parse(l))
const count = (text: string, part: string) => text.split(part).length - 1
const logFile = (dir: string, pid: number) => join(dir, 'logs', `server-${pid}.jsonl`)
const callFile = (dir: string, pid: number) => join(dir, 'logs', `calls-${pid}.jsonl`)

describe('the writer', () => {
  test('each kind of line lands once in the file and once on stderr', async () => {
    const dir = fresh()
    const r = await run(dir, 'lines')
    expect(r.code).toBe(0)
    const recs = records(logFile(dir, r.pid))
    const file = recs.map(x => x.log).join('\n')
    for (const part of [
      'telegram channel: a direct line',
      'telegram channel: a computed name',
      'telegram channel: an error: Error: boom',
      "FATAL: grammY unable to handle: GrammyError: Call to 'sendMessage' failed! (400: Bad Request: refused)",
      'telegram channel: a console.warn line',
      'Error: 100%s done',
      `(node:${r.pid}) Warning: a direct warning`,
      `(node:${r.pid}) [MY_CODE] Warning: a coded warning`,
      `(node:${r.pid}) TimeoutOverflowWarning:`,
      `(node:${r.pid}) MaxListenersExceededWarning:`,
    ]) {
      expect([part, count(file, part)]).toEqual([part, 1])
      expect([part, count(r.err, part)]).toEqual([part, 1])
    }
    // Each warning's own words, whatever a printer wraps them in: Bun 1.3's
    // native print has no "(node:<pid>)", so only these count a second print.
    for (const words of ['a direct warning', 'a coded warning', "the coded warning's detail", 'does not fit into a 32-bit signed integer', '11 leak listeners added']) {
      expect([words, count(r.err, words)]).toEqual([words, 1])
      expect([words, count(file, words)]).toEqual([words, 1])
    }
    // A warning prints Bun 1.4's --trace-warnings text: its head, its frames, its detail.
    const coded = recs.find(x => x.log.includes('[MY_CODE] Warning: a coded warning'))!.log.split('\n')
    expect(coded[0]).toBe(`(node:${r.pid}) [MY_CODE] Warning: a coded warning`)
    expect(coded.slice(1, -1).length).toBeGreaterThan(0)
    expect(coded.slice(1, -1).every((l: string) => /^\s+at /.test(l))).toBe(true)
    expect(coded.at(-1)).toBe("the coded warning's detail")
    const leak = recs.find(x => x.log.includes('MaxListenersExceededWarning'))!.log.split('\n')
    expect(leak.length).toBeGreaterThan(1)
    expect(leak.slice(1).every((l: string) => /^\s+at /.test(l))).toBe(true)
    expect(recs.find(x => x.log.startsWith('Error: 100%s done'))!.log).toEndWith(' and the next argument')
    for (const x of recs) expect(x).toMatchObject({ pid: r.pid, version: VERSION })
    expect(recs.every(x => !Number.isNaN(Date.parse(x.at)))).toBe(true)
  })

  test("an error prints its name, message and frames, never its own fields", async () => {
    const dir = fresh()
    const r = await run(dir, 'lines')
    const file = read(logFile(dir, r.pid))
    for (const text of [file, r.err]) {
      expect(text).not.toContain('MARKER-MESSAGE-TEXT')
      expect(text).not.toContain('payload')
    }
    const boom = records(logFile(dir, r.pid)).find(x => x.log.includes('Error: boom'))!.log
    expect(boom.split('\n').slice(1).every((l: string) => /^\s+at /.test(l))).toBe(true)
    expect(boom.split('\n').length).toBeGreaterThan(1)
  })

  test('the file is 0600 in a 0700 folder', async () => {
    const dir = fresh()
    const r = await run(dir, 'lines')
    expect(statSync(join(dir, 'logs')).mode & 0o777).toBe(0o700)
    expect(statSync(logFile(dir, r.pid)).mode & 0o777).toBe(0o600)
  })

  test('importing the writer changes nothing', async () => {
    const dir = fresh()
    const base = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(JSON.stringify({ write: process.stderr.write.name, error: console.error.name, listeners: process.listenerCount('warning') }))"])
    const r = await run(dir, 'import')
    expect(JSON.parse(r.out)).toEqual({ ...JSON.parse(base.stdout.toString()), logs: false })
  })

  test('with no state folder a line goes to stderr only and no folder is made', async () => {
    const dir = join(fresh(), 'missing')
    const r = await run(dir, 'nostate')
    expect(r.err).toContain('telegram channel: no state folder')
    expect(existsSync(dir)).toBe(false)
  })

  test("a reused pid's file rotates by its real size", async () => {
    const dir = fresh()
    const r = await run(dir, 'reused')
    const f = logFile(dir, r.pid)
    expect(read(`${f}.1`)).toContain('after a reused pid')
    expect(records(f).map(x => x.log)).toEqual(['telegram channel: the next line'])
    expect(statSync(f).size).toBeLessThan(SERVER_BOUND)
  })

  test('a rename that fails leaves the record whole and the next one on its own line', async () => {
    const dir = fresh()
    const r = await run(dir, 'rotate-fails')
    const lines = read(logFile(dir, r.pid)).split('\n')
    expect(lines.slice(1)).toHaveLength(3)
    expect(lines.slice(1).map(l => (l ? JSON.parse(l).log : ''))).toEqual(['telegram channel: X', 'telegram channel: Y', ''])
  })

  test('after a failed append the next record starts on a new line, once', async () => {
    const dir = fresh()
    const r = await run(dir, 'ragged')
    const lines = read(logFile(dir, r.pid)).split('\n')
    expect(lines.map(l => (l ? JSON.parse(l).log : ''))).toEqual(['telegram channel: A', '', 'telegram channel: C', 'telegram channel: D', ''])
    expect(r.err).toContain('telegram channel: B')
  })

  test('a deleted folder is made again, a deleted state folder is not', async () => {
    const dir = fresh()
    const r = await run(dir, 'gone')
    expect(JSON.parse(r.out)).toEqual(['telegram channel: B'])
    expect(existsSync(dir)).toBe(false)
    for (const part of ['A', 'B', 'C']) expect(r.err).toContain(`telegram channel: ${part}\n`)
  })

  test('lines after stderr is gone still land, with no spin', async () => {
    const dir = fresh()
    const p = Bun.spawn([process.execPath, CHILD, dir, 'far-end'], { stdout: 'ignore', stderr: 'pipe', env: { ...process.env, TELEGRAM_BOT_TOKEN: undefined } })
    const reader = p.stderr.getReader()
    await reader.read()
    await reader.cancel()
    const t0 = Date.now()
    expect(await p.exited).toBe(0)
    expect(Date.now() - t0).toBeLessThan(10000)
    const cpu = JSON.parse(read(join(dir, 'cpu.json')))
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(1500)
    expect(records(logFile(dir, p.pid)).map(x => x.log)).toEqual([
      'telegram channel: before the far end goes',
      'telegram channel: after the far end went, 1',
      'telegram channel: after the far end went, 2',
      'telegram channel: unhandled rejection: Error: rejected',
      'telegram channel: uncaught exception: Error: boom',
      'telegram channel: shutting down',
    ])
  }, 15000)
})

describe('the call record', () => {
  test('a call line lands in its own file with the envelope, 0600, never in the server log and never on stderr', async () => {
    const dir = fresh()
    const r = await run(dir, 'calls')
    expect(r.code).toBe(0)
    const recs = records(callFile(dir, r.pid))
    expect(recs).toEqual([{ at: expect.any(String), pid: r.pid, version: VERSION, call: 'sendMessage', chat: '1', ms: 5, ok: true, message_id: 7 }])
    expect(Number.isNaN(Date.parse(recs[0].at))).toBe(false)
    expect(statSync(callFile(dir, r.pid)).mode & 0o777).toBe(0o600)
    expect(existsSync(logFile(dir, r.pid))).toBe(false)
    expect(r.err).toBe('')
  })

  test('each file keeps its own bound: the call file moves to .1 past 16 MiB, the server log past 1 MiB', async () => {
    const dir = fresh()
    const r = await run(dir, 'call-bounds')
    expect(JSON.parse(r.out)).toEqual({
      past: { calls: true, moved: false },
      atBound: { calls: false, moved: true },
      server: { server: false, moved: true },
    })
  })

  test('a call line that cannot be written is counted, and the next line that lands carries lost once', async () => {
    const dir = fresh()
    const r = await run(dir, 'calls-lost')
    expect(records(callFile(dir, r.pid)).map(x => [x.call, x.lost])).toEqual([['b', 1], ['c', undefined]])
    expect(r.err).toBe('')
  })

  test('before setup a call line is written nowhere', async () => {
    const dir = fresh()
    const r = await run(dir, 'call-before-setup')
    expect(JSON.parse(r.out)).toEqual({ logs: false })
    expect(r.err).toBe('')
    expect(readdirSync(dir)).toEqual([])
  })
})

// The raw lines of a file, an empty one where a line starts fresh.
const rawLines = (f: string) => read(f).split('\n').slice(0, -1).map(l => (l ? JSON.parse(l) : ''))
// A words line or a call line as a server writes it, for planted files.
const wordsLine = (at: string, pid: number, chat: unknown, message_id: number, words: string, holds?: string) =>
  JSON.stringify({ at, pid, version: 'v', chat, message_id, words, ...(holds ? { holds } : {}) })
const callLine = (at: string, pid: number, fields: object) => JSON.stringify({ at, pid, version: 'v', ...fields })
const T0 = Date.UTC(2026, 10, 29, 8, 0, 0)
const iso = (s: number) => new Date(T0 + s * 1000).toISOString()
function plant(dir: string, files: Record<string, string[]>): void {
  mkdirSync(join(dir, 'logs'), { recursive: true })
  for (const [name, ls] of Object.entries(files)) writeFileSync(join(dir, 'logs', name), ls.map(l => `${l}\n`).join(''))
}

describe('the words lines', () => {
  test('L1 a words line lands in the call file with the envelope, the chat as text and holds when given, never in the server log or on stderr, and before setup nowhere', async () => {
    const dir = fresh()
    const r = await run(dir, 'words')
    expect(r.code).toBe(0)
    expect(records(callFile(dir, r.pid))).toEqual([
      { at: expect.any(String), pid: r.pid, version: VERSION, chat: '1', message_id: 7, words: 'Deploy finished. Merge?', holds: 'text' },
      { at: expect.any(String), pid: r.pid, version: VERSION, chat: '7050', message_id: 8, words: 'an edit, given a numeric chat' },
    ])
    expect(read(callFile(dir, r.pid))).toContain('"chat":"7050"')
    expect(statSync(callFile(dir, r.pid)).mode & 0o777).toBe(0o600)
    expect(existsSync(logFile(dir, r.pid))).toBe(false)
    expect(r.err).toBe('')
    const before = fresh()
    const b = await run(before, 'words-before-setup')
    expect(JSON.parse(b.out)).toEqual({ logs: false })
    expect(b.err).toBe('')
    expect(readdirSync(before)).toEqual([])
  })

  test('L1 the bot token, and a token-shaped text, that the cut at 100 code points would split are masked whole before the cut, and the words run on after the mask', async () => {
    const dir = fresh()
    const r = await run(dir, 'words-mask')
    expect(r.code).toBe(0)
    const [token, shaped] = records(callFile(dir, r.pid))
    expect(token.words).toBe('a'.repeat(60) + '<masked>' + 'b'.repeat(31) + '…')
    expect(shaped.words).toBe('a'.repeat(70) + '<masked>' + '.'.repeat(21) + '…')
    // No part of either, their first characters included.
    const words = `${token.words}${shaped.words}`.split('<masked>').join('')
    for (const part of ['Q', '7', '5', ':', 'k']) expect([part, words.includes(part)]).toEqual([part, false])
  })

  test('L2 a words line that cannot be written leaves the next line on its own line and no lost; a call line that cannot be written is counted on the next call line, never on a words line', async () => {
    const dir = fresh()
    const r = await run(dir, 'words-lost')
    expect(r.code).toBe(0)
    expect(rawLines(callFile(dir, r.pid)).map(x => (x ? [x.call ?? x.words, x.lost] : ''))).toEqual([
      '', ['b', undefined], '', ['w2', undefined], ['d', 1],
    ])
    expect(r.err).toBe('')
  })

  test('L3 words lines count toward the 16 MiB bound: the file they push past it moves to .1, where the reader still finds them', async () => {
    const dir = fresh()
    const r = await run(dir, 'words-bound')
    expect(JSON.parse(r.out)).toEqual({ calls: false, moved: true })
    expect(readWords(dir, '1', 9)).toEqual({ words: 'before the crossing' })
    expect(readWords(dir, '1', 10)).toEqual({ words: 'the crossing line' })
  })

  test('L4 the reader takes the newest words across servers and a .1, holds from the reply, keeps chats apart, and takes no call line, no other id, no torn line and no id inside words', () => {
    const dir = fresh()
    const tricky = 'a "quote", a back\\slash and "message_id":44, inside'
    plant(dir, {
      // Server 101 rotated: the reply's line in its .1, an edit in its live file.
      'calls-101.jsonl.1': [wordsLine(iso(0), 101, '1', 44, 'the reply', 'text')],
      'calls-101.jsonl': [
        wordsLine(iso(10), 101, '1', 44, 'the first edit'),
        callLine(iso(11), 101, { call: 'editMessageText', chat: '1', ok: true, message_id: 44 }),
        callLine(iso(12), 101, { call: 'editMessageText', chat: '1', ok: false, message_id: 44, error_code: 400 }),
        // A line with a call is never a words line, whatever it carries.
        callLine(iso(50), 101, { call: 'sendMessage', chat: '1', ok: true, message_id: 44, words: 'a call line' }),
      ],
      // Server 202: a newer edit of 44, ids 441 and 4410, 44 in chat 2, a
      // file's reply, words that quote, and a torn last line.
      'calls-202.jsonl': [
        wordsLine(iso(20), 202, '1', 44, 'the newest edit'),
        wordsLine(iso(60), 202, '1', 441, 'message 441'),
        wordsLine(iso(60), 202, '1', 4410, 'message 4410'),
        wordsLine(iso(60), 202, '2', 44, 'chat 2 message 44', 'file'),
        wordsLine(iso(30), 202, '1', 45, tricky, 'caption'),
        '{"at":"2026-11-29T09:00:00.000Z","pid":202,"version":"v","chat":"1","message_id":44,"words":"torn',
      ],
    })
    expect(readWords(dir, '1', 44)).toEqual({ words: 'the newest edit', holds: 'text' })
    expect(readWords(dir, 1, 44)).toEqual({ words: 'the newest edit', holds: 'text' })
    expect(readWords(dir, '2', 44)).toEqual({ words: 'chat 2 message 44', holds: 'file' })
    expect(readWords(dir, '1', 441)).toEqual({ words: 'message 441' })
    expect(readWords(dir, '1', 45)).toEqual({ words: tricky, holds: 'caption' })
    expect(readWords(dir, '1', 4)).toEqual({})
    expect(readWords(dir, '3', 44)).toEqual({})
  })

  test('L4 a chat written as a number is found asked as text, and one written as text asked as a number', () => {
    const dir = fresh()
    plant(dir, { 'calls-7.jsonl': [wordsLine(iso(0), 7, 7050, 1, 'numeric chat'), wordsLine(iso(0), 7, '7051', 2, 'text chat')] })
    expect(readWords(dir, '7050', 1)).toEqual({ words: 'numeric chat' })
    expect(readWords(dir, 7051, 2)).toEqual({ words: 'text chat' })
  })

  test('L4 a missing logs folder, or a regular file at logs, gives nothing, and a folder planted at a call file\'s name is passed over while every other file is read', () => {
    const missing = fresh()
    expect(readWords(missing, '1', 44)).toEqual({})
    const regular = fresh()
    writeFileSync(join(regular, 'logs'), 'a regular file where the folder goes')
    expect(readWords(regular, '1', 44)).toEqual({})
    const dir = fresh()
    plant(dir, { 'calls-202.jsonl': [wordsLine(iso(0), 202, '1', 44, 'read past the folder')] })
    // Listed first, so the file after it must still be read.
    mkdirSync(join(dir, 'logs', 'calls-100.jsonl'))
    expect(readWords(dir, '1', 44)).toEqual({ words: 'read past the folder' })
  })

  test('L5 a rotation after the listing, or between the live file\'s read and the .1\'s, hides no line', () => {
    const live = (dir: string) => join(dir, 'logs', 'calls-5.jsonl')
    const rotate = (dir: string) => renameSync(live(dir), `${live(dir)}.1`)
    // Renamed after the listing, before the reads.
    const a = fresh()
    plant(a, { 'calls-5.jsonl': [wordsLine(iso(0), 5, '1', 44, 'kept across the rotation')] })
    const listed = readWords(a, '1', 44, { list: d => { const names = readdirSync(d); rotate(a); return names } })
    expect(listed).toEqual({ words: 'kept across the rotation' })
    // Renamed after the first file read, found or not, before the second.
    const b = fresh()
    plant(b, { 'calls-5.jsonl': [wordsLine(iso(0), 5, '1', 44, 'kept across the rotation')] })
    let reads = 0
    const between = readWords(b, '1', 44, { read: f => { if (++reads === 2) rotate(b); return readFileSync(f, 'utf8') } })
    expect(reads).toBe(2)
    expect(between).toEqual({ words: 'kept across the rotation' })
  })
})

describe('the opened chat line', () => {
  test('openedChatLine and readOpenedChat round-trip, the name lower-cased, and read no other line', async () => {
    const { openedChatLine, readOpenedChat, OPENED_CHAT } = await import('./log.ts')
    const line = openedChatLine('7002', 'Peer_One')
    expect(line).toBe(`${OPENED_CHAT}7002 by @Peer_One`)
    expect(readOpenedChat(line)).toEqual({ id: '7002', name: `@${'peer_one'}` })
    expect(readOpenedChat('opened chat 7002 by someone')).toBeUndefined()
    expect(readOpenedChat(`could not ${line}`)).toBeUndefined()
  })
})

// The pruning the saved copies of the words sent and the texts of messages
// received share, called directly: importing log.ts runs nothing (above).
// Each case's premise is read from the file system it runs on first, so a
// file system that measures otherwise fails it rather than passing it empty.
describe('pruneOldest', () => {
  const NAME = /^\d+-\d+-\d+\.txt$/
  const onDisk = (path: string) => { const st = statSync(path); return Math.max(st.size, st.blocks * 512) }

  test('with disk on, an older sparse file counts by its length and goes, and a newer small file named keep stays', () => {
    const dir = fresh()
    const sparse = join(dir, '1-7-1.txt')
    const kept = join(dir, '2-7-2.txt')
    writeFileSync(sparse, '')
    truncateSync(sparse, 1024 * 1024)
    writeFileSync(kept, 'k')
    utimesSync(sparse, 1, 1)
    utimesSync(kept, 2, 2)
    const st = statSync(sparse)
    expect(st.blocks * 512).toBeLessThan(st.size)
    expect(pruneOldest(dir, NAME, '2-7-2.txt', 512 * 1024, true)).toBe(onDisk(kept))
    expect(readdirSync(dir)).toEqual(['2-7-2.txt'])
  })

  test('four files of 100 bytes all stay with disk off, and with disk on the two oldest go and the two newest stay, the newest named keep', () => {
    const dir = fresh()
    const names = ['1-7-1.txt', '2-7-2.txt', '3-7-3.txt', '4-7-4.txt']
    names.forEach((n, i) => {
      writeFileSync(join(dir, n), 'w'.repeat(100))
      utimesSync(join(dir, n), i + 1, i + 1)
    })
    const disk = names.map(n => onDisk(join(dir, n)))
    const max = disk[2]! + disk[3]!
    expect(names.length * 100).toBeLessThanOrEqual(max)
    expect(disk.reduce((sum, d) => sum + d, 0)).toBeGreaterThan(max)
    expect(pruneOldest(dir, NAME, names[3]!, max)).toBe(names.length * 100)
    expect(readdirSync(dir).sort()).toEqual(names)
    expect(pruneOldest(dir, NAME, names[3]!, max, true)).toBe(max)
    expect(readdirSync(dir).sort()).toEqual(names.slice(2))
  })
})
