// Speech to text for inbound voice notes, audio files and video notes. The
// server downloads the file to the inbox and sends it to OpenAI's
// /v1/audio/transcriptions, then hands Claude the transcript as the message
// text, with the audio path beside it for a second listen.
//
// Configuration, from the environment or the channel's .env:
//   TELEGRAM_STT_OPENAI_KEY  OpenAI API key; STT is off without it
//   TELEGRAM_STT_MODEL       default gpt-transcribe
//   TELEGRAM_STT_LANGUAGES   optional languages to pin, comma-separated, e.g. en,zh
//
// The key has its own name so an ambient OPENAI_API_KEY meant for something
// else never reaches this call.
//
// Each step of a message's file work (the lookup, the download and the
// transcription) is tried again after a passing failure: a 5xx, a 429 that is
// no billing or quota refusal, a connection that fails, an answer that is not
// JSON, or a try with no answer for FILE_LIMIT_MS (a download: one that
// receives nothing for that long). Any other answer ends the work at once, as
// before. Failures are read by their codes and machine fields alone, never by
// their wording. The pauses grow from PAUSE_MS, doubling, to PAUSE_MAX_MS,
// unless the answer names its wait. The message is handed on at FILE_LIMIT_MS
// from its arrival whatever the work's state, and the work runs on until
// FILE_WINDOW_MS from it: what it makes then comes back as the late result.

import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { GrammyError, HttpError } from 'grammy'

export const STT_KINDS = new Set(['voice', 'audio', 'video_note'])
// From a message's arrival, or its replay: the mark at which the message is
// handed on whatever its file work's state, so this bounds how long one
// message can hold its own sender's later messages. Also each try's cut: a
// lookup or a transcription with no answer for this long, and a download that
// receives nothing for this long, is a failed try. The longest audio file the
// transcription accepts took 65 s, and the slowest lookup seen that succeeded
// took 119 s.
export const FILE_LIMIT_MS = 300_000
// From a message's arrival, or its replay: how long its file work runs on
// past the mark, its late result following the message.
export const FILE_WINDOW_MS = 60 * 60 * 1000
// The first pause after a failed try, doubled after each further one, and the
// longest.
export const PAUSE_MS = 2_000
export const PAUSE_MAX_MS = 60_000
// download_attachment's bound on one call: Claude Code moves a call still
// running at two minutes to the background, where its result is likely lost.
export const DOWNLOAD_WAIT_MS = 90_000
// The Bot API serves files up to this size.
export const STT_MAX_BYTES = 20 * 1024 * 1024
// OpenAI's billing, spend and quota refusals, which a retry never restores:
// a 429 whose error.code is one of these, or whose error.type is
// insufficient_quota, ends the work at once.
export const BILLING_CODES = [
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]

export type SttConfig = {
  apiKey: string
  model: string
  languages?: string
  endpoint: string
}

export function sttConfig(env: NodeJS.ProcessEnv = process.env): SttConfig | undefined {
  const apiKey = env.TELEGRAM_STT_OPENAI_KEY?.trim()
  if (!apiKey) return undefined
  return {
    apiKey,
    model: env.TELEGRAM_STT_MODEL?.trim() || 'gpt-transcribe',
    languages: env.TELEGRAM_STT_LANGUAGES?.trim() || undefined,
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
  }
}

// The API picks its decoder from the upload's extension and rejects `oga`,
// Telegram's name for a voice note's OGG/Opus, so name the upload after the
// container.
const EXT_BY_MIME: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'video/ogg': 'ogg',
  'application/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'mp4',
  'video/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
}
const EXT_BY_SUFFIX: Record<string, string> = { oga: 'ogg', opus: 'ogg' }

export function uploadName(mime: string | undefined, filePath: string | undefined): string | undefined {
  const byMime = mime ? EXT_BY_MIME[mime.toLowerCase()] : undefined
  if (byMime) return `audio.${byMime}`
  const suffix = filePath?.includes('.') ? filePath.split('.').pop()!.toLowerCase() : ''
  const ext = EXT_BY_SUFFIX[suffix] ?? (Object.values(EXT_BY_MIME).includes(suffix) ? suffix : undefined)
  return ext ? `audio.${ext}` : undefined
}

// A refused transcription, with what the retry rule reads: the status, the
// Retry-After header's whole seconds, and the body whole, while the message
// keeps the body cut to 300 characters.
export class TranscriptionError extends Error {
  constructor(readonly status: number, readonly body: string, readonly retryAfter?: number) {
    super(`transcription HTTP ${status}: ${body.slice(0, 300)}`)
  }
}

// The whole seconds a Retry-After header names, or undefined for none or a
// date.
function retryAfterOf(res: Response): number | undefined {
  const v = res.headers.get('retry-after')?.trim()
  return v && /^\d+$/.test(v) ? Number(v) : undefined
}

export async function transcribe(
  audio: Uint8Array,
  name: string,
  cfg: SttConfig,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const form = new FormData()
  form.append('file', new Blob([audio]), name)
  form.append('model', cfg.model)
  // The API takes several languages as repeated fields, not one joined value.
  for (const lang of (cfg.languages ?? '').split(',').map(l => l.trim()).filter(Boolean)) {
    form.append('languages', lang)
  }
  form.append('response_format', 'text')
  const res = await fetchImpl(cfg.endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form,
    signal,
  })
  const body = await res.text()
  if (!res.ok) throw new TranscriptionError(res.status, body, retryAfterOf(res))
  return body.trim()
}

// Whether a transcription 429's body is a billing, spend or quota refusal,
// read from its JSON fields alone.
export function lastingRefusal(body: string): boolean {
  try {
    const error = (JSON.parse(body) as { error?: { type?: unknown; code?: unknown } } | null)?.error
    return error?.type === 'insufficient_quota' || (typeof error?.code === 'string' && BILLING_CODES.includes(error.code))
  } catch {
    return false
  }
}

type FileApi = {
  getFile(fileId: string, signal?: AbortSignal): Promise<{ file_path?: string; file_unique_id?: string }>
}

// Each file step's time in ms, for the record.
export type Steps = { getFile?: number; download?: number; transcribe?: number }
// Each file step's count of tries.
export type Tries = { getFile?: number; download?: number; transcribe?: number }
// A message's file work: the file saved, the transcript, or the reason it
// went on without them, the step and the cause. tries is each step's count of
// tries, set when any step ran more than once. A work still trying at the
// mark comes back with its latest reason and until, the window's end in epoch
// ms, and late, which settles with what the work makes once it ends.
export type FileWork = {
  path?: string
  text?: string
  reason?: string
  steps: Steps
  tries?: Tries
  // The step whose failure ended the work, for gaveUp.
  failed?: Step
  until?: number
  late?: Promise<FileWork>
}

type Step = keyof Steps
const STEP_NAMES: Record<Step, string> = { getFile: 'getFile', download: 'download', transcribe: 'transcription' }
const stepNamed = (step: Step, text: string) => (text.includes(STEP_NAMES[step]) ? text : `${STEP_NAMES[step]}: ${text}`)
const textOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

// The step a work read back from its result line gave up in, which that line
// does not keep. Its steps ran in order, so it is the last one its tries name.
// A line with no tries ran each step once, so whichever step it was counts one
// try: the transcription when the file was saved, else the download.
export function failedStep(tries: Tries | undefined, saved: boolean): keyof Steps {
  const named = (['transcribe', 'download', 'getFile'] as const).find(step => tries?.[step] !== undefined)
  return named ?? (saved ? 'transcribe' : 'download')
}

// The step a work's failure came in: the one its step's timing marked, or, for
// a failure thrown outside that timing, such as an empty transcript or a lookup
// with no file_path, the last step that started; none when no step started.
function failedOf(job: { failed?: Step; tries: Tries }): { failed?: Step } {
  const step = job.failed ?? (Object.keys(job.tries).length > 0 ? failedStep(job.tries, false) : undefined)
  return step ? { failed: step } : {}
}

// What a work that gave up says: its last cause, the tries of the step it
// failed in, and that the server gave up.
export function gaveUp(work: FileWork): string {
  const n = work.failed ? work.tries?.[work.failed] ?? (work.tries ? undefined : 1) : undefined
  return `${work.reason ?? 'unknown'}; the server gave up${n !== undefined ? ` after ${n} ${n === 1 ? 'try' : 'tries'}` : ''}`
}

// The work's running step, timed, its tries, the latest failed try's reason,
// and the signal its calls take, which the work's own end aborts: its window
// or the server's shutdown. No try starts at or after startBy.
type Job = {
  signal: AbortSignal
  // Rejects once the signal aborts, for every try's race.
  ended: Promise<never>
  steps: Steps
  tries: Tries
  step?: Step
  since: number
  reason?: string
  failed?: Step
  saved?: string
  startBy: number
  endAt: number
  name: string
  log: (line: string) => void
}

// A failed try: its cause, whether it can pass, and the seconds the answer
// named to wait.
class TryFailure extends Error {
  constructor(message: string, readonly passing: boolean, readonly waitS?: number) {
    super(message)
  }
}
// The work's own end: never tried again.
class WorkEnded extends Error {}

const sleep = (ms: number, job: Job) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  job.ended.catch(err => { clearTimeout(timer); reject(err) })
})

// Runs one step's tries under the retry rule: each try with its own cut, raced
// with the work's end, so a call that ignores its signal never holds the work.
// cut is the try's clock: a lookup's or a transcription's runs from the try's
// start, a download's starts again with each chunk it receives.
async function retried<T>(
  job: Job,
  step: Step,
  once: (signal: AbortSignal, rearm: () => void) => Promise<T>,
  classify: (err: unknown) => TryFailure,
  cutText: string,
): Promise<T> {
  for (let n = 1; ; n++) {
    if (job.signal.aborted) throw new WorkEnded('the work ended')
    if (Date.now() >= job.startBy) {
      throw new Error(job.endAt === Infinity || job.reason === undefined
        ? `${STEP_NAMES[step]} not started: ${FILE_LIMIT_MS / 1000} s had passed since the fetch began`
        : job.reason)
    }
    job.tries[step] = n
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let cutFail: (err: TryFailure) => void = () => {}
    const cut = new Promise<never>((_, reject) => { cutFail = reject })
    const rearm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        cutFail(new TryFailure(`${STEP_NAMES[step]} ${cutText} ${FILE_LIMIT_MS / 1000} s`, true))
        controller.abort()
      }, FILE_LIMIT_MS)
    }
    const stop = () => controller.abort()
    job.signal.addEventListener('abort', stop, { once: true })
    rearm()
    try {
      return await Promise.race([once(controller.signal, rearm), cut, job.ended])
    } catch (err) {
      if (job.signal.aborted || err instanceof WorkEnded) throw new WorkEnded('the work ended')
      const failure = err instanceof TryFailure ? err : classify(err)
      const reason = stepNamed(step, failure.message)
      job.reason = reason
      if (!failure.passing) throw new Error(reason)
      const named = failure.waitS !== undefined && Number.isFinite(failure.waitS) && failure.waitS >= 0
      const pause = named ? failure.waitS! * 1000 : Math.min(PAUSE_MS * 2 ** (n - 1), PAUSE_MAX_MS)
      // A named wait past the window ends the work at once, with that answer
      // as the reason; so does any pause past the last moment a try may start
      // in a fetch with no window of its own.
      if (named && Date.now() + pause > job.endAt) throw new Error(reason)
      if (job.endAt === Infinity && Date.now() + pause >= job.startBy) throw new Error(reason)
      job.log(`${job.name}: ${STEP_NAMES[step]} try ${n} failed, next try in ${pause / 1000} s: ${reason}`)
      await sleep(pause, job)
    } finally {
      clearTimeout(timer)
      job.signal.removeEventListener('abort', stop)
    }
  }
}

// A lookup's failure by its class and machine fields: a Bot API answer of 500
// or above, or 429, with its retry_after, or a call that never got a JSON
// answer, are passing; anything else lasts.
function lookupFailure(err: unknown): TryFailure {
  if (err instanceof GrammyError) {
    const code = err.error_code
    const wait = err.parameters?.retry_after
    return new TryFailure(err.message, code >= 500 || code === 429, typeof wait === 'number' ? wait : undefined)
  }
  if (err instanceof HttpError) return new TryFailure(err.message, true)
  return new TryFailure(textOf(err), false)
}
// A download's failure: a TryFailure its try built from the status, or a
// fetch that threw, which is passing.
function downloadFailure(err: unknown): TryFailure {
  return new TryFailure(textOf(err), true)
}
// A transcription's failure: 500 or above, or a 429 that is no billing or
// quota refusal, with its Retry-After, are passing, and so is a fetch that
// threw; any other status lasts.
function transcriptionFailure(err: unknown): TryFailure {
  if (err instanceof TranscriptionError) {
    const passing = err.status >= 500 || (err.status === 429 && !lastingRefusal(err.body))
    return new TryFailure(err.message, passing, err.retryAfter)
  }
  return new TryFailure(textOf(err), true)
}

// A step's error names the step: a call that throws outright, such as a
// connection reset or a full disk, says only what failed, not where. The
// step's time covers all its tries.
async function timed<T>(job: Job, step: Step, run: () => Promise<T>): Promise<T> {
  job.step = step
  job.since = Date.now()
  try {
    return await run()
  } catch (err) {
    if (err instanceof WorkEnded) throw err
    job.failed = step
    throw new Error(stepNamed(step, textOf(err)))
  } finally {
    if (!job.signal.aborted) {
      job.steps[step] = Date.now() - job.since
      job.step = undefined
    }
  }
}

type WorkOpts = {
  // The arrival, or the replay, that the mark and the window count from.
  from?: number
  // The mark: FILE_LIMIT_MS unless given.
  limitMs?: number
  // The window's end, epoch ms: from + FILE_WINDOW_MS unless given, as a
  // resumed work's stored one is.
  until?: number
  // The server's shutdown, which ends the work at once.
  signal?: AbortSignal
  // What each failed try's log line names, such as the message.
  name?: string
  log?: (line: string) => void
}

const logLine = (line: string) => process.stderr.write(`telegram channel: ${line}\n`)

// Each step's tries, when any step ran more than once.
const triesOf = (tries: Tries): { tries?: Tries } => (Object.values(tries).some(n => (n ?? 0) > 1) ? { tries: { ...tries } } : {})

// Runs the work, its signal to every call, until its window's end, counted
// from `from`, or the server's shutdown; the race ends it then even when a
// call ignores its signal. What comes back settles at the mark or at the
// work's end, whichever is first: at the mark, with the work's latest reason,
// until and late.
function withinWindow(opts: WorkOpts, run: (job: Job) => Promise<Omit<FileWork, 'steps'>>): Promise<FileWork> {
  const from = opts.from ?? Date.now()
  const markMs = opts.limitMs ?? FILE_LIMIT_MS
  const endAt = opts.until ?? from + FILE_WINDOW_MS
  const controller = new AbortController()
  const ended = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new WorkEnded('the work ended')), { once: true }))
  ended.catch(() => {})
  const job: Job = {
    signal: controller.signal, ended, steps: {}, tries: {}, since: Date.now(),
    startBy: endAt, endAt, name: opts.name ?? 'a file', log: opts.log ?? logLine,
  }
  // The running step's time so far.
  const stepsNow = (): Steps => {
    const steps = { ...job.steps }
    if (job.step) steps[job.step] = Date.now() - job.since
    return steps
  }
  const still = (ms: number) => `${job.step ? STEP_NAMES[job.step] : 'the work'} still running after ${ms / 1000} s`
  // The mark's timer is set before the work starts, so at the mark a first
  // try that started with the work still reads as running, not as cut.
  let late: Promise<FileWork> | undefined
  let markTimer: ReturnType<typeof setTimeout> | undefined
  const mark = new Promise<FileWork>(resolve => {
    markTimer = setTimeout(() => resolve({
      reason: job.reason ?? still(markMs),
      ...(job.saved !== undefined ? { path: job.saved } : {}),
      steps: stepsNow(),
      ...triesOf(job.tries),
      until: endAt,
      late: late!,
    }), Math.max(0, from + markMs - Date.now()))
  })
  let endTimer: ReturnType<typeof setTimeout> | undefined
  // The server's stop, which the work's end takes off the signal, so a server's
  // lifetime signal holds no listener for a work that has ended.
  let onStop: (() => void) | undefined
  const end = new Promise<Omit<FileWork, 'steps'> & { steps?: Steps }>(resolve => {
    const finish = (reason: string) => {
      const steps = stepsNow()
      resolve({ reason, steps, ...(job.step ? { failed: job.step } : {}) })
      controller.abort()
    }
    endTimer = setTimeout(() => finish(job.reason ?? still(endAt - from)), Math.max(0, endAt - Date.now()))
    if (opts.signal?.aborted) finish('the server is shutting down')
    else {
      onStop = () => finish('the server is shutting down')
      opts.signal?.addEventListener('abort', onStop, { once: true })
    }
  })
  late = Promise.race([
    run(job).catch(err => ({ reason: textOf(err), ...failedOf(job) })),
    end,
  ]).then(out => {
    const steps = 'steps' in out && out.steps ? out.steps : { ...job.steps }
    const path = out.path ?? (out.reason !== undefined ? job.saved : undefined)
    return { ...out, ...(path !== undefined ? { path } : {}), steps, ...triesOf(job.tries) }
  }).finally(() => {
    clearTimeout(endTimer)
    if (onStop) opts.signal?.removeEventListener('abort', onStop)
  })
  return Promise.race([late, mark]).finally(() => clearTimeout(markTimer))
}

type FileOpts = WorkOpts & {
  api: FileApi
  token: string
  inboxDir: string
  fileId: string
  fetchImpl?: typeof fetch
}

// The part of a saved file's name, <time>-<id>.<ext>, that its id takes: the
// file's file_unique_id, which Telegram keeps the same for one file, with
// every character outside [a-zA-Z0-9_-] taken out, or `file` when none is
// left. fetchFile builds the name with it, and the replay reads with it
// whether a path the record holds is a message's own file.
export function inboxId(fileUniqueId: string | undefined): string {
  return (fileUniqueId ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'file'
}

// Reads a download's body in chunks, each chunk starting its cut again, so a
// large file on a slow link finishes and only a stalled one is cut.
async function readBody(res: Response, signal: AbortSignal, rearm: () => void): Promise<Uint8Array> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array(await res.arrayBuffer())
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const parts: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      rearm()
      parts.push(value)
      size += value.byteLength
    }
    const body = new Uint8Array(size)
    let at = 0
    for (const p of parts) { body.set(p, at); at += p.byteLength }
    return body
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

// getFile, then the download into the inbox, the inbox write included, each
// timed and each tried under the retry rule: the one fetch of photos, speech
// and download_attachment alike. ext gives the saved file's extension from
// Telegram's file_path, or throws when the file cannot be used; idOf, the
// name's id from its file_unique_id. A failed download is tried again with
// the same link.
async function fetchFile(job: Job, opts: FileOpts, ext: (filePath: string) => string, idOf: (unique?: string) => string = inboxId): Promise<{ path: string; bytes: Uint8Array }> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const file = await timed(job, 'getFile', () => retried(job, 'getFile', signal => opts.api.getFile(opts.fileId, signal), lookupFailure, 'gave no answer within'))
  if (!file.file_path) throw new Error('getFile gave no file_path')
  const suffix = ext(file.file_path)
  const path = join(opts.inboxDir, `${Date.now()}-${idOf(file.file_unique_id)}.${suffix}`)
  const bytes = await timed(job, 'download', async () => {
    const body = await retried(job, 'download', async (signal, rearm) => {
      const res = await fetchImpl(`https://api.telegram.org/file/bot${opts.token}/${file.file_path}`, { signal })
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        throw new TryFailure(`download HTTP ${res.status}`, res.status >= 500 || res.status === 429, retryAfterOf(res))
      }
      rearm()
      return readBody(res, signal, rearm)
    }, downloadFailure, 'received nothing for')
    mkdirSync(opts.inboxDir, { recursive: true })
    writeFileSync(path, body)
    return body
  })
  job.saved = path
  return { path, bytes }
}

// A work's stderr line once it ends with a reason, at once or when its late
// result comes.
function said(work: FileWork, what: string): FileWork {
  const say = (w: FileWork) => { if (w.reason !== undefined) process.stderr.write(`telegram channel: ${what}: ${w.reason}\n`) }
  if (work.late) void work.late.then(say)
  else say(work)
  return work
}

const photoExt = (filePath: string) => (filePath.includes('.') ? filePath.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '') : '') || 'jpg'

// Downloads a photo into the inbox. Whenever it cannot, the reason comes back,
// after a line on stderr, and the photo reaches Claude as an attachment.
export async function fetchPhoto(opts: FileOpts): Promise<FileWork> {
  const work = await withinWindow(opts, async job => {
    const { path } = await fetchFile(job, opts, photoExt)
    return { path }
  })
  return said(work, 'photo download failed')
}

// Downloads a Telegram file into the inbox and transcribes it. Whenever it
// cannot, the reason comes back, after a line on stderr, with the saved file
// when the download finished: the message then reaches Claude untranscribed,
// with the reason. A failed transcription is tried again from the saved file.
export async function transcribeTelegramFile(opts: FileOpts & {
  mime?: string
  size?: number
  cfg: SttConfig
}): Promise<FileWork> {
  const work = await withinWindow(opts, async job => {
    if (opts.size != null && opts.size > STT_MAX_BYTES) throw new Error(`file is ${opts.size} bytes`)
    let name = ''
    const { path, bytes } = await fetchFile(job, opts, filePath => {
      const upload = uploadName(opts.mime, filePath)
      if (!upload) throw new Error(`no transcribable container for ${opts.mime ?? filePath}`)
      name = upload
      return upload.split('.').pop()!
    })
    const text = await timed(job, 'transcribe', () => retried(job, 'transcribe',
      signal => transcribe(bytes, name, opts.cfg, signal, opts.fetchImpl ?? fetch), transcriptionFailure, 'gave no answer within'))
    if (!text) throw new Error('empty transcript')
    return { path, text }
  })
  return said(work, 'speech to text failed')
}

// download_attachment's fetches: one per file_id at a time, each under the
// retry rule with no try of any step starting once FILE_LIMIT_MS have passed
// since it began, and each call bounded at DOWNLOAD_WAIT_MS. A call for a
// file_id whose fetch runs joins it; a fetch that got the file keeps its
// path, which a later call gets at once while the file is still in the inbox;
// one that failed leaves, so the next call starts afresh. A call's cancel ends
// only its own wait; the server's shutdown ends every fetch.
export function createDownloads(opts: {
  api: FileApi
  token: string
  inboxDir: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  waitMs?: number
  log?: (line: string) => void
}) {
  type Fetching = { startBy: number; promise: Promise<string>; path?: string }
  const fetching = new Map<string, Fetching>()
  // Today's naming: the file_path's extension or bin, the file_unique_id or dl.
  const ext = (filePath: string) => (filePath.includes('.') ? filePath.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '') : '') || 'bin'
  const idOf = (unique?: string) => (unique ?? '').replace(/[^a-zA-Z0-9_-]/g, '') || 'dl'

  function begin(fileId: string): Fetching {
    const now = Date.now()
    const startBy = now + FILE_LIMIT_MS
    const controller = new AbortController()
    const ended = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new WorkEnded('the server is shutting down')), { once: true }))
    ended.catch(() => {})
    const stop = () => controller.abort()
    if (opts.signal?.aborted) stop()
    else opts.signal?.addEventListener('abort', stop, { once: true })
    const job: Job = {
      signal: controller.signal, ended, steps: {}, tries: {}, since: now, startBy, endAt: Infinity,
      name: `download_attachment ${fileId}`, log: opts.log ?? logLine,
    }
    const entry: Fetching = { startBy, promise: undefined as unknown as Promise<string> }
    entry.promise = Promise.race([fetchFile(job, { ...opts, fileId }, ext, idOf), ended]).then(({ path }) => {
      entry.path = path
      return path
    }, err => {
      if (fetching.get(fileId) === entry) fetching.delete(fileId)
      if (err instanceof WorkEnded || controller.signal.aborted) throw new Error('the server is shutting down; nothing was downloaded')
      throw new Error(gaveUp({ reason: textOf(err), steps: job.steps, tries: job.tries, ...failedOf(job) }))
    }).finally(() => opts.signal?.removeEventListener('abort', stop))
    entry.promise.catch(() => {})
    return entry
  }

  return {
    // The file's path in the inbox, or an error: the fetch's last cause and
    // tries, or, past the bound, that Telegram is still slow to hand it over.
    async get(fileId: string, signal?: AbortSignal): Promise<string> {
      let entry = fetching.get(fileId)
      if (entry?.path !== undefined) {
        if (existsSync(entry.path)) return entry.path
        fetching.delete(fileId)
        entry = undefined
      }
      if (!entry) {
        entry = begin(fileId)
        fetching.set(fileId, entry)
      }
      const until = new Date(entry.startBy).toISOString()
      let timer: ReturnType<typeof setTimeout> | undefined
      let onCancel: (() => void) | undefined
      const bound = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `Telegram is still slow to hand over this file: the server starts tries for it until ${until}, and the same call again picks up that fetch`,
        )), opts.waitMs ?? DOWNLOAD_WAIT_MS)
        onCancel = () => reject(new Error('the call was cancelled; the fetch goes on'))
        if (signal?.aborted) onCancel()
        else signal?.addEventListener('abort', onCancel, { once: true })
      })
      try {
        return await Promise.race([entry.promise, bound])
      } finally {
        clearTimeout(timer)
        if (onCancel) signal?.removeEventListener('abort', onCancel)
      }
    },
  }
}
