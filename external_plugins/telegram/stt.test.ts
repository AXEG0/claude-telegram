import { afterEach, describe, expect, jest, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { GrammyError, HttpError } from 'grammy'
import {
  BILLING_CODES, createDownloads, DOWNLOAD_WAIT_MS, FILE_LIMIT_MS, FILE_WINDOW_MS, fetchPhoto, gaveUp, PAUSE_MAX_MS, STT_MAX_BYTES, sttConfig,
  transcribe, transcribeTelegramFile, uploadName, type FileWork, type SttConfig,
} from './stt.ts'

// Each test's folders go when it ends.
const made: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'stt-')); made.push(dir); return dir }
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const cfg: SttConfig = { apiKey: 'k', model: 'gpt-transcribe', endpoint: 'https://stt.test/v1' }
// A fetch for a work that must never reach the file host or the transcription.
const refuse = (async () => { throw new Error('this test refuses any fetch') }) as typeof fetch

type Call = { url: string; form?: FormData; auth?: string; at: number }
function fakeFetch(handler: (url: string, signal?: AbortSignal) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ url, form: init?.body as FormData | undefined, auth: headers.Authorization, at: Date.now() })
    return handler(url, init?.signal ?? undefined)
  }) as typeof fetch
  return { impl, calls }
}

describe('sttConfig', () => {
  test('off without a key, gpt-transcribe by default', () => {
    expect(sttConfig({})).toBeUndefined()
    expect(sttConfig({ OPENAI_API_KEY: 'ambient' })).toBeUndefined()
    expect(sttConfig({ TELEGRAM_STT_OPENAI_KEY: ' k ' })).toEqual({
      apiKey: 'k',
      model: 'gpt-transcribe',
      languages: undefined,
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    })
    expect(sttConfig({ TELEGRAM_STT_OPENAI_KEY: 'k', TELEGRAM_STT_MODEL: 'm', TELEGRAM_STT_LANGUAGES: 'en,zh' })?.languages).toBe('en,zh')
  })
})

describe('uploadName', () => {
  test('names the upload after the container, never oga', () => {
    expect(uploadName('audio/ogg', 'voice/file_1.oga')).toBe('audio.ogg')
    expect(uploadName(undefined, 'voice/file_1.oga')).toBe('audio.ogg')
    expect(uploadName(undefined, 'video_notes/file_3.mp4')).toBe('audio.mp4')
    expect(uploadName('audio/mpeg', 'music/file_2')).toBe('audio.mp3')
    expect(uploadName(undefined, 'documents/file_4.bin')).toBeUndefined()
  })
})

describe('transcribe', () => {
  test('posts the model, text format and each pinned language as its own field', async () => {
    const f = fakeFetch(() => new Response(' hello \n'))
    const text = await transcribe(new Uint8Array([1, 2]), 'audio.ogg', { ...cfg, languages: 'en, zh' }, undefined, f.impl)
    expect(text).toBe('hello')
    const form = f.calls[0]!.form!
    expect(f.calls[0]!.auth).toBe('Bearer k')
    expect(form.get('model')).toBe('gpt-transcribe')
    expect(form.get('response_format')).toBe('text')
    expect(form.getAll('languages')).toEqual(['en', 'zh'])
    expect((form.get('file') as File).name).toBe('audio.ogg')
  })

  test('an error status throws with the status', async () => {
    const f = fakeFetch(() => new Response('bad', { status: 400 }))
    await expect(transcribe(new Uint8Array([1]), 'audio.ogg', cfg, undefined, f.impl)).rejects.toThrow('HTTP 400')
  })
})

describe('transcribeTelegramFile', () => {
  const api = { getFile: async (_id: string, _signal?: AbortSignal) => ({ file_path: 'voice/file_1.oga', file_unique_id: 'u1' }) }

  test('downloads into the inbox and returns the transcript', async () => {
    const inboxDir = scratch()
    const f = fakeFetch(url =>
      url.startsWith('https://api.telegram.org/file/botTOKEN/voice/file_1.oga')
        ? new Response(new Uint8Array([9, 9, 9]))
        : new Response('spoken words'),
    )
    const r = await transcribeTelegramFile({ api, token: 'TOKEN', inboxDir, fileId: 'f', mime: 'audio/ogg', size: 3, cfg, fetchImpl: f.impl })
    expect(r.reason).toBeUndefined()
    expect(r?.text).toBe('spoken words')
    expect(r?.path!.endsWith('-u1.ogg')).toBe(true)
    expect([...readFileSync(r!.path!)]).toEqual([9, 9, 9])
    expect(f.calls.map(c => c.url)).toEqual(['https://api.telegram.org/file/botTOKEN/voice/file_1.oga', 'https://stt.test/v1'])
    expect(r.tries).toBeUndefined()
  })

  test('a file over the download limit is skipped before any call', async () => {
    let asked = false
    const r = await transcribeTelegramFile({
      api: { getFile: async () => { asked = true; return {} } },
      token: 'T', inboxDir: scratch(), fileId: 'f', size: STT_MAX_BYTES + 1, cfg, fetchImpl: refuse,
    })
    expect(r.text).toBeUndefined()
    expect(r.reason).toBe(`file is ${STT_MAX_BYTES + 1} bytes`)
    expect(asked).toBe(false)
  })
})

// The file work under fake timers, with the default mark and window: each
// step's time, tries and reason, read from what comes back.
describe('the file work, its retries and its two marks', () => {
  afterEach(() => jest.useRealTimers())
  const later = <T>(ms: number, value: () => T) => new Promise<T>(resolve => setTimeout(() => resolve(value()), ms))
  // Settles after ms, or rejects at the signal's abort, as a real call does.
  const held = <T>(ms: number, value: () => T, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { try { resolve(value()) } catch (err) { reject(err) } }, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
  // Moves the fake clock from timer to timer until the work settles or the
  // clock reaches `until`; returns whether it settled.
  async function settle(work: Promise<unknown>, until: number): Promise<boolean> {
    let done = false
    void work.then(() => { done = true }, () => { done = true })
    const end = Date.now() + until
    // setImmediate is not faked: each turn lets the work's I/O and promise
    // chains run before the clock moves.
    const turns = async () => { for (let j = 0; j < 5 && !done; j++) await new Promise(r => setImmediate(r)) }
    for (let i = 0; i < 100_000 && !done && Date.now() < end; i++) {
      await turns()
      if (done) break
      jest.advanceTimersToNextTimer()
    }
    await turns()
    return done
  }
  // The time a promise settles, read once settle has moved the clock past it.
  const when = (p: Promise<unknown>) => { const t = { at: 0 }; void p.then(() => { t.at = Date.now() }, () => { t.at = Date.now() }); return t }
  // What the work gives at its end or its mark, the clock moved to it.
  async function first(work: Promise<FileWork>): Promise<FileWork> {
    expect(await settle(work, FILE_LIMIT_MS + 1000)).toBe(true)
    return work
  }
  const inbox = () => scratch()
  const file = (path = 'voice/file_1.oga') => ({ file_path: path, file_unique_id: 'u1' })
  const tgError = (code: number, description: string, parameters?: object) =>
    new GrammyError('Call to \'getFile\' failed!', { ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) }, 'getFile', {})
  const netError = () => new HttpError('Network request for \'getFile\' failed!', new TypeError('fetch failed'))
  const isDownload = (url: string) => url.includes('api.telegram.org')
  const logs = () => { const lines: string[] = []; return { lines, log: (line: string) => { lines.push(line) } } }
  // A getFile whose answers come in turn: each an error thrown after its hold,
  // or the file.
  function lookups(answers: { ms: number; error?: Error }[], tail = file()) {
    const at: number[] = []
    let n = 0
    return {
      at,
      api: {
        getFile: (_id: string, signal?: AbortSignal) => {
          at.push(Date.now())
          const a = answers[n++]
          if (!a) return Promise.resolve(tail)
          if (a.ms === 0) return a.error ? Promise.reject(a.error) : Promise.resolve(tail)
          return held(a.ms, () => { if (a.error) throw a.error; return tail }, signal)
        },
      },
    }
  }

  test('S1 getFile and the download answering at 45 s still give the transcript, with each step timed', async () => {
    jest.useFakeTimers()
    const slowApi = { getFile: () => later(45_000, () => file()) }
    const impl = (async (input: string | URL | Request) =>
      String(input).includes('api.telegram.org') ? later(45_000, () => new Response(new Uint8Array([7]))) : new Response('spoken')) as typeof fetch
    const work = transcribeTelegramFile({ api: slowApi, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: impl })
    expect(await settle(work, FILE_LIMIT_MS + 1000)).toBe(true)
    const r = await work
    expect(r.reason).toBeUndefined()
    expect(r.text).toBe('spoken')
    expect(r.steps.getFile).toBe(45_000)
    expect(r.steps.download).toBe(45_000)
  })

  test('S5 getFile answering 504 after 120 s twice, then a path: the transcript inside 300 s, three tries after pauses of 2 s and 4 s, each failed try logged', async () => {
    jest.useFakeTimers()
    const t0 = Date.now()
    const g = lookups([{ ms: 120_000, error: tgError(504, 'Gateway Timeout') }, { ms: 120_000, error: tgError(504, 'Gateway Timeout') }])
    const f = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')))
    const l = logs()
    const work = transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, name: 'message 7 in chat 1', log: l.log })
    expect(await settle(work, FILE_LIMIT_MS)).toBe(true)
    const r = await work
    expect(r.text).toBe('spoken')
    expect(r.late).toBeUndefined()
    expect(g.at.map(t => t - t0)).toEqual([0, 122_000, 246_000])
    expect(r.steps.getFile).toBe(246_000)
    expect(r.tries).toEqual({ getFile: 3, download: 1, transcribe: 1 })
    expect(l.lines).toEqual([
      'message 7 in chat 1: getFile try 1 failed, next try in 2 s: Call to \'getFile\' failed! (504: Gateway Timeout)',
      'message 7 in chat 1: getFile try 2 failed, next try in 4 s: Call to \'getFile\' failed! (504: Gateway Timeout)',
    ])
  })

  test('S6 a getFile 400, a download 404 and a transcription 400 each end at once after one try, the reason naming the code', async () => {
    jest.useFakeTimers()
    const l = logs()
    const g = lookups([{ ms: 0, error: tgError(400, 'Bad Request: wrong file_id or the file is temporarily unavailable') }])
    const t0 = Date.now()
    const a = transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: refuse, log: l.log })
    expect(await settle(a, 1000)).toBe(true)
    expect(Date.now() - t0).toBe(0)
    expect((await a).reason).toBe('Call to \'getFile\' failed! (400: Bad Request: wrong file_id or the file is temporarily unavailable)')
    expect(g.at).toHaveLength(1)
    const d = fakeFetch(() => new Response('Not Found', { status: 404 }))
    const b = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: d.impl, log: l.log })
    expect(await settle(b, 1000)).toBe(true)
    expect((await b).reason).toBe('download HTTP 404')
    expect(d.calls).toHaveLength(1)
    const t = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('bad', { status: 400 })))
    const c = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: t.impl, log: l.log })
    expect(await settle(c, 1000)).toBe(true)
    expect((await c).reason).toBe('transcription HTTP 400: bad')
    expect(t.calls.filter(x => !isDownload(x.url))).toHaveLength(1)
    expect(Date.now() - t0).toBe(0)
    expect(l.lines).toEqual([])
    expect(gaveUp(await a)).toBe('Call to \'getFile\' failed! (400: Bad Request: wrong file_id or the file is temporarily unavailable); the server gave up after 1 try')
  })

  test('S7 a wait the answer names, Telegram\'s retry_after or a Retry-After header, is waited exactly, and one past the window ends the work at once', async () => {
    jest.useFakeTimers()
    // Telegram's 429, its description naming no wait.
    const g = lookups([{ ms: 0, error: tgError(429, 'Too Many Requests', { retry_after: 7 }) }])
    const ok = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')))
    const t0 = Date.now()
    const a = transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: ok.impl, log: () => {} })
    expect(await settle(a, FILE_LIMIT_MS)).toBe(true)
    expect(g.at.map(t => t - t0)).toEqual([0, 7000])
    expect((await a).text).toBe('spoken')
    // The file host's 429, OpenAI's 429 and OpenAI's 503, each with Retry-After: 7.
    const retryAfter = (status: number) => new Response('{"error":{"type":"rate_limit_error"}}', { status, headers: { 'Retry-After': '7' } })
    for (const [where, status] of [['download', 429], ['transcription', 429], ['transcription', 503]] as const) {
      let n = 0
      const f = fakeFetch(url => {
        if (isDownload(url) !== (where === 'download')) return isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')
        return n++ === 0 ? retryAfter(status) : isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')
      })
      const t1 = Date.now()
      const w = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, log: () => {} })
      expect(await settle(w, FILE_LIMIT_MS)).toBe(true)
      expect((await w).text).toBe('spoken')
      const tries = f.calls.filter(c => isDownload(c.url) === (where === 'download'))
      expect(tries.map(c => c.at - t1)).toEqual([0, 7000])
    }
    // A wait that would end past the window: the work ends at once, with that answer.
    const from = Date.now() - FILE_WINDOW_MS + 5000
    const far = lookups([{ ms: 0, error: tgError(429, 'Too Many Requests', { retry_after: 7 }) }])
    const t2 = Date.now()
    const b = await first(transcribeTelegramFile({ api: far.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, from, fetchImpl: refuse, log: () => {} }))
    expect(b.late).toBeUndefined()
    expect(Date.now() - t2).toBe(0)
    expect(b.reason).toBe('Call to \'getFile\' failed! (429: Too Many Requests)')
    expect(far.at).toHaveLength(1)
  })

  test('S8 an OpenAI 429 that is a quota or billing refusal ends at once; a rate limit is tried again', async () => {
    jest.useFakeTimers()
    const bodies = [
      JSON.stringify({ error: { type: 'insufficient_quota', code: 'insufficient_quota' } }),
      ...BILLING_CODES.map(code => JSON.stringify({ error: { type: 'invalid_request_error', code } })),
    ]
    for (const body of bodies) {
      const f = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response(body, { status: 429 })))
      const w = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, log: () => {} })
      expect(await settle(w, 1000)).toBe(true)
      expect((await w).reason).toBe(`transcription HTTP 429: ${body}`)
      expect(f.calls.filter(c => !isDownload(c.url))).toHaveLength(1)
    }
    let n = 0
    const f = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1]))
      : n++ === 0 ? new Response(JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' } }), { status: 429 }) : new Response('spoken')))
    const w = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, log: () => {} })
    expect(await settle(w, FILE_LIMIT_MS)).toBe(true)
    expect((await w).text).toBe('spoken')
    expect(f.calls.filter(c => !isDownload(c.url))).toHaveLength(2)
  })

  test('S9 a lookup with no JSON answer, a download that throws and a transcription that throws are tried again; the work\'s own end and the server\'s shutdown are not', async () => {
    jest.useFakeTimers()
    const g = lookups([{ ms: 0, error: netError() }])
    let threw = 0
    const f = fakeFetch(url => {
      if (threw < 2) { threw++; throw new TypeError(isDownload(url) ? 'fetch failed: connection reset' : 'never') }
      return isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')
    })
    // The download throws once, then the transcription once.
    let downloads = 0
    let speeches = 0
    const impl = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isDownload(url)) { if (downloads++ === 0) throw new TypeError('fetch failed: connection reset'); return new Response(new Uint8Array([1])) }
      if (speeches++ === 0) throw new TypeError('fetch failed: socket closed')
      return new Response('spoken')
    }) as typeof fetch
    void f
    const ok = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')))
    const l = logs()
    const w = transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: impl, log: l.log })
    expect(await settle(w, FILE_LIMIT_MS)).toBe(true)
    const r = await w
    expect(r.text).toBe('spoken')
    expect(r.tries).toEqual({ getFile: 2, download: 2, transcribe: 2 })
    expect(l.lines.map(line => line.replace(/: .*?: /, ': '))).toHaveLength(3)
    // The window's end aborts the try running then, which is never tried again.
    const signals: AbortSignal[] = []
    const hanging = { getFile: (_id: string, signal?: AbortSignal) => { signals.push(signal!); return held(10 * FILE_WINDOW_MS, () => file(), signal) } }
    const from = Date.now() - FILE_WINDOW_MS + 1000
    const t1 = Date.now()
    const m = await first(transcribeTelegramFile({ api: hanging, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, from, fetchImpl: refuse, log: () => {} }))
    expect(m.reason).toBe('getFile still running after 300 s')
    expect(await settle(m.late!, 5000)).toBe(true)
    const ending = await m.late!
    expect(Date.now() - t1).toBe(1000)
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(true)
    expect(ending.reason).toBe('getFile still running after 3600 s')
    // The server's shutdown, the same.
    const stop = new AbortController()
    const shut: AbortSignal[] = []
    const w2 = transcribeTelegramFile({ api: { getFile: (_id: string, signal?: AbortSignal) => { shut.push(signal!); return held(60_000, () => file(), signal) } }, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: ok.impl, signal: stop.signal, log: () => {} })
    await settle(Promise.resolve(), 0)
    jest.advanceTimersByTime(1000)
    stop.abort()
    expect(await settle(w2, FILE_WINDOW_MS)).toBe(true)
    expect((await w2).reason).toBe('the server is shutting down')
    expect(shut).toHaveLength(1)
    expect(shut[0]!.aborted).toBe(true)
  })

  test('S10 a download 503 is tried again with the same link and no new lookup; a transcription 500, from the saved file with no new download', async () => {
    jest.useFakeTimers()
    let lookupsMade = 0
    const api = { getFile: async () => { lookupsMade++; return file() } }
    let d = 0
    const f = fakeFetch(url => (isDownload(url) ? (d++ === 0 ? new Response('busy', { status: 503 }) : new Response(new Uint8Array([4]))) : new Response('spoken')))
    const w = transcribeTelegramFile({ api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, log: () => {} })
    expect(await settle(w, FILE_LIMIT_MS)).toBe(true)
    expect((await w).text).toBe('spoken')
    expect(lookupsMade).toBe(1)
    const links = f.calls.filter(c => isDownload(c.url)).map(c => c.url)
    expect(links).toEqual(['https://api.telegram.org/file/botT/voice/file_1.oga', 'https://api.telegram.org/file/botT/voice/file_1.oga'])
    let s = 0
    const uploads: string[] = []
    const t = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([5, 6])) : (s++ === 0 ? new Response('oops', { status: 500 }) : new Response('spoken'))))
    const w2 = transcribeTelegramFile({ api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: t.impl, log: () => {} })
    expect(await settle(w2, FILE_LIMIT_MS)).toBe(true)
    const r = await w2
    expect(r.text).toBe('spoken')
    expect(r.tries).toEqual({ getFile: 1, download: 1, transcribe: 2 })
    for (const c of t.calls.filter(c => !isDownload(c.url))) uploads.push(String([...new Uint8Array(await (c.form!.get('file') as Blob).arrayBuffer())]))
    expect(uploads).toEqual(['5,6', '5,6'])
    expect(t.calls.filter(c => isDownload(c.url))).toHaveLength(1)
  })

  test('S11 a lookup with no answer is cut at 300 s and tried again; a download that stalls 300 s is cut and tried again, one still receiving bytes is never cut', async () => {
    jest.useFakeTimers()
    const t0 = Date.now()
    const g = lookups([{ ms: 10 * FILE_LIMIT_MS }])
    const ok = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')))
    const mark = await first(transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: ok.impl, log: () => {} }))
    expect(mark.reason).toBe('getFile still running after 300 s')
    expect(await settle(mark.late!, FILE_WINDOW_MS)).toBe(true)
    const late = await mark.late!
    expect(late.text).toBe('spoken')
    expect(g.at.map(t => t - t0)).toEqual([0, FILE_LIMIT_MS + 2000])
    // A download whose body stalls: it sends one chunk, then nothing.
    const stalls: number[] = []
    let downloads = 0
    const stalling = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!isDownload(String(input))) return new Response('spoken')
      stalls.push(Date.now())
      if (downloads++ > 0) return new Response(new Uint8Array([2]))
      const signal = init?.signal
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array([1])) },
        pull: () => new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
      }))
    }) as typeof fetch
    const t1 = Date.now()
    const s = await first(transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: stalling, log: () => {} }))
    expect(s.reason).toBe('download still running after 300 s')
    expect(await settle(s.late!, FILE_WINDOW_MS)).toBe(true)
    expect((await s.late!).text).toBe('spoken')
    expect(stalls.map(t => t - t1)).toEqual([0, FILE_LIMIT_MS + 2000])
    // A download receiving a chunk every 100 s for 500 s: one try, never cut.
    let tries = 0
    const trickle = (async (input: string | URL | Request) => {
      if (!isDownload(String(input))) return new Response('spoken')
      tries++
      let n = 0
      // A stream the work cancels holds no chunk for later.
      let cancelled = false
      return new Response(new ReadableStream<Uint8Array>({
        pull: c => new Promise<void>(resolve => setTimeout(() => { if (cancelled) return resolve(); if (n++ < 5) c.enqueue(new Uint8Array([n])); else c.close(); resolve() }, 100_000)),
        cancel: () => { cancelled = true },
      }))
    }) as typeof fetch
    const t2 = Date.now()
    const slow = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: trickle, log: () => {} })
    const firstSlow = await (async () => { expect(await settle(slow, FILE_WINDOW_MS)).toBe(true); return slow })()
    const done = (await firstSlow).late ?? firstSlow
    expect(await settle(done, FILE_WINDOW_MS)).toBe(true)
    const r = await done
    expect(r.text).toBe('spoken')
    expect(tries).toBe(1)
    expect(r.steps.download).toBe(600_000)
    expect(Date.now() - t2).toBe(600_000)
    expect([...readFileSync(r.path!)]).toEqual([1, 2, 3, 4, 5])
  })

  test('S12 work still failing at 300 s hands on with the latest reason, then its late result; failing to the end, it gives up at exactly an hour', async () => {
    jest.useFakeTimers()
    // A lookup that fails at 120 s and 242 s and answers at 330 s.
    const t0 = Date.now()
    const g = lookups([{ ms: 120_000, error: tgError(504, 'Gateway Timeout') }, { ms: 120_000, error: tgError(504, 'Gateway Timeout') }, { ms: 84_000 }])
    const ok = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('spoken')))
    const work = transcribeTelegramFile({ api: g.api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: ok.impl, from: t0, log: () => {} })
    const markAt = when(work)
    expect(await settle(work, FILE_LIMIT_MS + 1000)).toBe(true)
    const first = await work
    expect(markAt.at - t0).toBe(FILE_LIMIT_MS)
    expect(first.reason).toBe('Call to \'getFile\' failed! (504: Gateway Timeout)')
    expect(first.until).toBe(t0 + 60 * 60 * 1000)
    expect(first.text).toBeUndefined()
    expect(first.tries).toEqual({ getFile: 3 })
    const lateAt = when(first.late!)
    expect(await settle(first.late!, FILE_WINDOW_MS)).toBe(true)
    expect(lateAt.at - t0).toBe(330_000)
    const late = await first.late!
    expect(late.text).toBe('spoken')
    expect(late.tries).toEqual({ getFile: 3, download: 1, transcribe: 1 })
    expect(late.steps.getFile).toBe(330_000)
    // No try has failed by the mark: the step still running.
    const quiet = await (async () => {
      const w = transcribeTelegramFile({ api: lookups([{ ms: 310_000 }]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: ok.impl, log: () => {} })
      expect(await settle(w, FILE_LIMIT_MS + 1000)).toBe(true)
      return w
    })()
    expect(quiet.reason).toBe('getFile still running after 300 s')
    expect(await settle(quiet.late!, FILE_WINDOW_MS)).toBe(true)
    // Every try fails at once: the pauses grow to 60 s and stop there, and the
    // work gives up at the hour, with the last reason and its tries.
    const t1 = Date.now()
    const failing = { at: [] as number[], getFile(_id: string) { this.at.push(Date.now()); return Promise.reject(tgError(502, 'Bad Gateway')) } }
    const w = transcribeTelegramFile({ api: failing, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, from: t1, fetchImpl: refuse, log: () => {} })
    expect(await settle(w, FILE_LIMIT_MS + 1000)).toBe(true)
    const f = await w
    const endAt = when(f.late!)
    expect(await settle(f.late!, FILE_WINDOW_MS)).toBe(true)
    expect(endAt.at - t1).toBe(60 * 60 * 1000)
    const end = await f.late!
    const gaps = failing.at.slice(1).map((t, i) => t - failing.at[i]!)
    expect(Math.max(...gaps)).toBe(PAUSE_MAX_MS)
    expect(gaps.slice(0, 6)).toEqual([2000, 4000, 8000, 16_000, 32_000, 60_000])
    expect(end.reason).toBe('Call to \'getFile\' failed! (502: Bad Gateway)')
    expect(end.tries?.getFile).toBe(failing.at.length)
    expect(gaveUp(end)).toBe(`Call to 'getFile' failed! (502: Bad Gateway); the server gave up after ${failing.at.length} tries`)
  })

  test('S2 a step still running at 300 s hands on, naming it, with the saved file once the download finished; each step is cut at 300 s, tried again, and given up at the window', async () => {
    jest.useFakeTimers()
    const never = () => new Promise<never>(() => {})
    const cases: [string, Parameters<typeof transcribeTelegramFile>[0]['api'], typeof fetch, boolean][] = [
      ['getFile', { getFile: never }, (async () => new Response('x')) as typeof fetch, false],
      ['download', { getFile: async () => file() }, (async () => never()) as typeof fetch, false],
      ['transcription', { getFile: async () => file() }, (async (input: string | URL | Request) =>
        String(input).includes('api.telegram.org') ? new Response(new Uint8Array([1])) : never()) as typeof fetch, true],
    ]
    for (const [step, stepApi, impl, saved] of cases) {
      const t0 = Date.now()
      const work = transcribeTelegramFile({ api: stepApi, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: impl, log: () => {} })
      expect(await settle(work, FILE_LIMIT_MS + 1000)).toBe(true)
      const r = await work
      expect(Date.now() - t0).toBe(FILE_LIMIT_MS)
      expect(r.reason).toBe(`${step} still running after 300 s`)
      expect(r.until).toBe(t0 + FILE_WINDOW_MS)
      expect(r.path !== undefined).toBe(saved)
      expect(await settle(r.late!, FILE_WINDOW_MS)).toBe(true)
      const late = await r.late!
      expect(Date.now() - t0).toBe(FILE_WINDOW_MS)
      expect(late.reason).toBe(`${step} ${step === 'download' ? 'received nothing for' : 'gave no answer within'} 300 s`)
      expect(late.path !== undefined).toBe(saved)
    }
    // A photo's download, the same.
    const t0 = Date.now()
    const photo = fetchPhoto({ api: { getFile: async () => file('photos/file_2.jpg') }, token: 'T', inboxDir: inbox(), fileId: 'p', fetchImpl: (async () => never()) as typeof fetch, log: () => {} })
    expect(await settle(photo, FILE_LIMIT_MS + 1000)).toBe(true)
    expect((await photo).reason).toBe('download still running after 300 s')
    expect(Date.now() - t0).toBe(FILE_LIMIT_MS)
    expect(await settle((await photo).late!, FILE_WINDOW_MS)).toBe(true)
    expect((await (await photo).late!).reason).toBe('download received nothing for 300 s')
  })

  test('S3 a lasting failure comes back with its reason whole at once, naming the step; a passing one, only at the window\'s end', async () => {
    jest.useFakeTimers()
    const body = 'x'.repeat(250)
    const failing = (download: number, stt: () => Response) => (async (input: string | URL | Request) =>
      String(input).includes('api.telegram.org') ? new Response(new Uint8Array([1]), { status: download }) : stt()) as typeof fetch
    const run = (impl: typeof fetch, size?: number) =>
      transcribeTelegramFile({ api: { getFile: async () => file() }, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', size, cfg, fetchImpl: impl, log: () => {} })
    // Ends with its reason at the window's end, the clock moved there.
    const atWindow = async (impl: typeof fetch) => {
      const t0 = Date.now()
      const first = await (async () => { const w = run(impl); expect(await settle(w, FILE_LIMIT_MS + 1000)).toBe(true); return w })()
      expect(first.late).toBeDefined()
      expect(await settle(first.late!, FILE_WINDOW_MS)).toBe(true)
      expect(Date.now() - t0).toBe(FILE_WINDOW_MS)
      return first.late!
    }
    expect((await atWindow(failing(200, () => new Response(body, { status: 500 })))).reason).toBe(`transcription HTTP 500: ${body}`)
    expect((await run(failing(404, () => new Response('unused'))))).toMatchObject({ reason: 'download HTTP 404' })
    expect((await run(failing(404, () => new Response('unused')))).path).toBeUndefined()
    expect((await run(failing(200, () => new Response('  \n'))))).toMatchObject({ reason: 'empty transcript' })
    expect((await run(failing(200, () => new Response('  \n')))).path).toBeDefined()
    expect((await run(failing(200, () => new Response('unused')), STT_MAX_BYTES + 1)).reason).toBe(`file is ${STT_MAX_BYTES + 1} bytes`)

    // A call that throws outright says only what failed; the reason puts the
    // running step in front of it.
    const reset = () => { throw new TypeError('fetch failed: connection reset') }
    const throwing = (where: 'download' | 'transcription') => (async (input: string | URL | Request) => {
      const download = String(input).includes('api.telegram.org')
      if ((where === 'download') === download) reset()
      return download ? new Response(new Uint8Array([1])) : new Response('unused')
    }) as typeof fetch
    expect((await atWindow(throwing('download'))).reason).toBe('download: fetch failed: connection reset')
    const t = await atWindow(throwing('transcription'))
    expect(t).toMatchObject({ reason: 'transcription: fetch failed: connection reset' })
    expect(t.path).toBeDefined()
    // The inbox write is the download's last part: a folder that cannot be
    // made, as on a full disk, names it too, and ends at once.
    const blocked = join(inbox(), 'inbox')
    writeFileSync(blocked, 'a file where the inbox should be')
    const t3 = Date.now()
    const unsavedWork = transcribeTelegramFile({ api: { getFile: async () => file() }, token: 'T', inboxDir: blocked, fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: failing(200, () => new Response('unused')) })
    expect(await settle(unsavedWork, 1000)).toBe(true)
    expect(Date.now() - t3).toBe(0)
    const unsaved = await unsavedWork
    expect(unsaved.reason).toStartWith('download: ')
    expect(unsaved.reason).toMatch(/EEXIST|ENOTDIR/)
    expect(unsaved.path).toBeUndefined()
    expect(unsaved.late).toBeUndefined()
  })

  test('S4 a download that ignores its abort signal is cut at 300 s as a failed try, the work hands on at 300 s, and the window ends it while a deaf call still runs', async () => {
    jest.useFakeTimers()
    // Answers only after twice the window, whatever its signal says.
    let tries = 0
    const deaf = (async () => { tries++; return later(2 * FILE_WINDOW_MS, () => new Response(new Uint8Array([1]))) }) as typeof fetch
    const t0 = Date.now()
    const work = transcribeTelegramFile({ api: { getFile: async () => file() }, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: deaf, log: () => {} })
    const markAt = when(work)
    expect(await settle(work, FILE_LIMIT_MS + 1000)).toBe(true)
    expect(markAt.at - t0).toBe(FILE_LIMIT_MS)
    const first = await work
    expect(first.reason).toBe('download still running after 300 s')
    const lateAt = when(first.late!)
    expect(await settle(first.late!, FILE_WINDOW_MS)).toBe(true)
    expect(lateAt.at - t0).toBe(FILE_WINDOW_MS)
    expect((await first.late!).reason).toBe('download received nothing for 300 s')
    expect(tries).toBeGreaterThan(1)
  })

  // download_attachment's fetches.
  const downloads = (api: { getFile(id: string, signal?: AbortSignal): Promise<{ file_path?: string; file_unique_id?: string }> }, fetchImpl: typeof fetch, signal?: AbortSignal, waitMs?: number) =>
    createDownloads({ api, token: 'T', inboxDir: inbox(), fetchImpl, signal, log: () => {}, ...(waitMs !== undefined ? { waitMs } : {}) })
  const host = () => fakeFetch(() => new Response(new Uint8Array([3])))

  test('S13 download_attachment\'s fetch starts no try of any step once 300 s have passed since it began', async () => {
    jest.useFakeTimers()
    // The fetch's own rule, read through a call whose bound outlasts it.
    const t0 = Date.now()
    // A first lookup failing at 18 s, then one tried at 20 s that answers at 310 s.
    const g = lookups([{ ms: 18_000, error: tgError(502, 'Bad Gateway') }, { ms: 290_000 }], file('photos/file_9.jpg'))
    const h = host()
    const d = downloads(g.api, h.impl, undefined, 2 * FILE_LIMIT_MS)
    const call = d.get('f')
    void call.catch(() => {})
    const callAt = when(call)
    // The lookup answers at 310 s: no download starts, and the fetch fails.
    expect(await settle(call, 2 * FILE_LIMIT_MS)).toBe(true)
    expect(callAt.at - t0).toBe(310_000)
    await expect(call).rejects.toThrow('download not started: 300 s had passed since the fetch began; the server gave up')
    expect(h.calls).toHaveLength(0)
    // The next call starts afresh.
    const third = d.get('f')
    expect(await settle(third, 1000)).toBe(true)
    expect((await third).endsWith('-u1.jpg')).toBe(true)
    expect(g.at.map(t => t - t0)).toEqual([0, 20_000, 310_000])
  })

  test('S14 download_attachment answers within 90 s with the still-slow error, and the same call again joins the fetch', async () => {
    jest.useFakeTimers()
    const t0 = Date.now()
    const g = lookups([{ ms: 120_000, error: tgError(504, 'Gateway Timeout') }], file('photos/file_9.jpg'))
    const d = downloads(g.api, host().impl)
    const first = d.get('f')
    void first.catch(() => {})
    const firstAt = when(first)
    expect(await settle(first, DOWNLOAD_WAIT_MS + 1000)).toBe(true)
    expect(firstAt.at - t0).toBe(DOWNLOAD_WAIT_MS)
    await expect(first).rejects.toThrow(`Telegram is still slow to hand over this file: the server starts tries for it until ${new Date(t0 + FILE_LIMIT_MS).toISOString()}, and the same call again picks up that fetch`)
    jest.advanceTimersByTime(10_000)
    const second = d.get('f')
    const secondAt = when(second)
    expect(await settle(second, DOWNLOAD_WAIT_MS)).toBe(true)
    expect(secondAt.at - t0).toBe(122_000)
    expect((await second).endsWith('-u1.jpg')).toBe(true)
    expect(g.at.map(t => t - t0)).toEqual([0, 122_000])
  })

  test('S15 two calls for one file_id share one lookup, a later call gets the kept path, a gone file or a failed fetch starts afresh, and a cancelled call leaves the fetch running', async () => {
    jest.useFakeTimers()
    const g = lookups([{ ms: 60_000 }], file('photos/file_9.jpg'))
    const d = downloads(g.api, host().impl)
    const a = d.get('f')
    await settle(Promise.resolve(), 0)
    jest.advanceTimersByTime(10_000)
    const b = d.get('f')
    expect(await settle(Promise.all([a, b]), DOWNLOAD_WAIT_MS)).toBe(true)
    expect(await a).toBe(await b)
    expect(g.at).toHaveLength(1)
    // A third call: the kept path at once, no call.
    expect(await d.get('f')).toBe(await a)
    expect(g.at).toHaveLength(1)
    // The file gone from the inbox: a new fetch.
    rmSync(await a)
    jest.advanceTimersByTime(1000)
    const c = d.get('f')
    expect(await settle(c, 1000)).toBe(true)
    expect(await c).not.toBe(await a)
    expect(g.at).toHaveLength(2)
    // A lasting failure leaves the map: the next call starts a new lookup.
    let n = 0
    const flaky = { getFile: async () => { n++; if (n === 1) throw tgError(400, 'Bad Request: invalid file_id'); return file('photos/file_9.jpg') } }
    const e = downloads(flaky, host().impl)
    const failed = e.get('x')
    void failed.catch(() => {})
    expect(await settle(failed, 1000)).toBe(true)
    await expect(failed).rejects.toThrow('Call to \'getFile\' failed! (400: Bad Request: invalid file_id); the server gave up after 1 try')
    const again = e.get('x')
    expect(await settle(again, 1000)).toBe(true)
    expect(await again).toBeDefined()
    expect(n).toBe(2)
    // The first of two calls cancelled while the lookup is held: the second
    // still gets the path, from one lookup.
    const h = lookups([{ ms: 60_000 }], file('photos/file_9.jpg'))
    const k = downloads(h.api, host().impl)
    const cancel = new AbortController()
    const one = k.get('y', cancel.signal)
    void one.catch(() => {})
    const two = k.get('y')
    await settle(Promise.resolve(), 0)
    jest.advanceTimersByTime(5000)
    cancel.abort()
    expect(await settle(one, 1000)).toBe(true)
    await expect(one).rejects.toThrow('cancelled')
    expect(await settle(two, DOWNLOAD_WAIT_MS)).toBe(true)
    expect((await two).endsWith('-u1.jpg')).toBe(true)
    expect(h.at).toHaveLength(1)
  })

  test('S16 the server\'s shutdown ends download_attachment\'s fetch in flight with an error', async () => {
    jest.useFakeTimers()
    const stop = new AbortController()
    const signals: AbortSignal[] = []
    const d = downloads({ getFile: (_id: string, signal?: AbortSignal) => { signals.push(signal!); return held(60_000, () => file(), signal) } }, host().impl, stop.signal)
    const call = d.get('z')
    void call.catch(() => {})
    await settle(Promise.resolve(), 0)
    jest.advanceTimersByTime(5000)
    stop.abort()
    expect(await settle(call, 1000)).toBe(true)
    await expect(call).rejects.toThrow('the server is shutting down')
    expect(signals[0]!.aborted).toBe(true)
  })

  test('S17 a file work that ends takes its listener off the server\'s stop signal, whether it gave the transcript or gave up', async () => {
    jest.useFakeTimers()
    const { signal } = new AbortController()
    const added: unknown[] = []
    const removed: unknown[] = []
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((type: string, fn: EventListener, o?: AddEventListenerOptions) => { added.push(fn); add(type, fn, o) }) as typeof signal.addEventListener
    signal.removeEventListener = ((type: string, fn: EventListener, o?: EventListenerOptions) => { removed.push(fn); remove(type, fn, o) }) as typeof signal.removeEventListener
    const reasons: (string | undefined)[] = []
    for (const stt of [() => new Response('spoken'), () => new Response('no', { status: 400 })]) {
      const w = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, signal, fetchImpl: fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : stt())).impl, log: () => {} })
      expect(await settle(w, 1000)).toBe(true)
      reasons.push((await w).reason)
    }
    expect(reasons).toEqual([undefined, 'transcription HTTP 400: no'])
    expect(added).toHaveLength(2)
    expect(removed).toEqual(added)
  })

  test('S18 a give-up past the mark thrown outside a step\'s timing names its tries: an empty transcript after nine 500s, one after a download that trickled past the mark, and download_attachment\'s lookup with no file_path', async () => {
    jest.useFakeTimers()
    // Nine 500s, pauses of 2 s doubling to 60 s, carry the transcription past
    // the mark; the tenth try answers with no text.
    let answers = 0
    const nineThenEmpty = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : ++answers <= 9 ? new Response('busy', { status: 500 }) : new Response('  \n')))
    const busy = await first(transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: nineThenEmpty.impl, log: () => {} }))
    expect(busy.late).toBeDefined()
    expect(await settle(busy.late!, FILE_WINDOW_MS)).toBe(true)
    const gone = await busy.late!
    expect(gone.reason).toBe('empty transcript')
    expect(gone.tries).toEqual({ getFile: 1, download: 1, transcribe: 10 })
    expect(gaveUp(gone)).toBe('empty transcript; the server gave up after 10 tries')
    // A download receiving a chunk every 100 s for 500 s, then a transcription
    // answering with no text: each step tried once.
    const trickle = (async (input: string | URL | Request) => {
      if (!isDownload(String(input))) return new Response('  \n')
      let n = 0
      let cancelled = false
      return new Response(new ReadableStream<Uint8Array>({
        pull: c => new Promise<void>(resolve => setTimeout(() => { if (cancelled) return resolve(); if (n++ < 5) c.enqueue(new Uint8Array([n])); else c.close(); resolve() }, 100_000)),
        cancel: () => { cancelled = true },
      }))
    }) as typeof fetch
    const slow = await first(transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: trickle, log: () => {} }))
    expect(slow.late).toBeDefined()
    expect(await settle(slow.late!, FILE_WINDOW_MS)).toBe(true)
    const once = await slow.late!
    expect(once.reason).toBe('empty transcript')
    expect(once.tries).toBeUndefined()
    expect(gaveUp(once)).toBe('empty transcript; the server gave up after 1 try')
    // download_attachment's lookup answering with no file_path.
    const call = downloads({ getFile: async () => ({}) }, host().impl).get('n')
    void call.catch(() => {})
    expect(await settle(call, 1000)).toBe(true)
    await expect(call).rejects.toThrow('getFile gave no file_path; the server gave up after 1 try')
  })

  test('a transcription the API refuses for good comes back as the reason, so the message goes through untranscribed', async () => {
    jest.useFakeTimers()
    const f = fakeFetch(url => (isDownload(url) ? new Response(new Uint8Array([1])) : new Response('no', { status: 400 })))
    const t0 = Date.now()
    const w = transcribeTelegramFile({ api: lookups([]).api, token: 'T', inboxDir: inbox(), fileId: 'f', mime: 'audio/ogg', cfg, fetchImpl: f.impl, log: () => {} })
    expect(await settle(w, 1000)).toBe(true)
    expect(Date.now() - t0).toBe(0)
    const r = await w
    expect(r.text).toBeUndefined()
    expect(r.reason).toBe('transcription HTTP 400: no')
    expect(r.late).toBeUndefined()
  })
})

// What a work that comes back late looks like to a caller that awaits it.
export type { FileWork }
