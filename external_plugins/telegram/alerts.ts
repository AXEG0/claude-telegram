// Tells the owner when the Claude Code session may be stuck, and when it is
// back. Two clocks run on the same activity: the session's prompts, tool calls
// (their start and their end), subagent tool calls and turn ends, as the
// plugin's hooks record them (see typing.ts).
//
// - The stuck notice: a turn that types into a chat and shows no activity for
//   TELEGRAM_STUCK_MINUTES (10 unless set). It goes to that chat, or to the
//   owner chat when that chat is another bot's (see bots.ts).
// - The idle backstop: no activity at all for TELEGRAM_ALERT_IDLE_MINUTES (45
//   unless set), whether or not a turn types. It catches a session that hangs
//   with no message waiting, so it suits a session that runs a turn on a
//   schedule, such as a heartbeat every 30 minutes. It runs only with a chat to
//   tell, only in the server that polls, and goes to the health chat, or to the
//   owner chat with none.
//
// TELEGRAM_ALERT_CHAT names the owner chat. TELEGRAM_HEALTH_CHAT names the
// health chat, which gets the idle alert and its back to normal alone, and
// nothing else: no permission prompt, no answer, no owner's words and no
// notice that stands in for a bot's chat. The first sign after either
// notice that Claude's model answered, the first tool call of a model answer
// (hooks/answer.ts) or a turn that ends without an error, sends one "back to
// normal" message to each chat that got one. A prompt, a tool call's end and
// a turn that ends on an error run the clocks but are no such sign. A chat a
// run of failures told gets that run's own back to normal instead (see
// carried() in failures.ts).
//
// This file carries no dependencies beyond Node's, like typing.ts.

import { NO_ASKS } from './asks.ts'
import { CAP_MS, PROMPT_GRACE_MS } from './typing.ts'

export const STUCK_MINUTES = CAP_MS / 60_000
export const IDLE_MINUTES = 45

// What goes missing without an owner chat.
export const NO_OWNER = `the idle alert is off, ${NO_ASKS}, and the notices of what the permission hook allowed and of a bot's turn go nowhere`
// What goes missing without an owner chat while a health chat keeps the idle alert.
export const NO_OWNER_BUT_HEALTH = `${NO_ASKS}, and the notices of what the permission hook allowed and of a bot's turn go nowhere`

export type AlertConfig = {
  capMs: number
  // The owner's chat, from TELEGRAM_ALERT_CHAT: the idle alert without a
  // health chat, permission prompts (see asks.ts), the notices of what the
  // permission hook allowed (see permit.ts), and a bot's notices.
  owner?: string
  // The health chat, from TELEGRAM_HEALTH_CHAT: the idle alert and its back to
  // normal, in the owner chat's place, and nothing else. Set only when that
  // variable names a chat; without it they go to the owner chat.
  health?: string
  idleMs: number
  warnings: string[]
}

export function alertConfig(env: NodeJS.ProcessEnv = process.env): AlertConfig {
  const warnings: string[] = []
  const minutes = (name: string, fallback: number): number => {
    const raw = env[name]?.trim()
    if (!raw) return fallback
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
    warnings.push(`telegram channel: ${name}=${raw} is not a positive number of minutes; using ${fallback}\n`)
    return fallback
  }
  const capMs = minutes('TELEGRAM_STUCK_MINUTES', STUCK_MINUTES) * 60_000
  const chatOf = (name: string) => {
    const raw = env[name]?.trim()
    return { raw, id: raw && /^-?\d+$/.test(raw) ? raw : undefined }
  }
  const owner = chatOf('TELEGRAM_ALERT_CHAT')
  const health = chatOf('TELEGRAM_HEALTH_CHAT')
  if (owner.raw && !owner.id) {
    warnings.push(`telegram channel: TELEGRAM_ALERT_CHAT=${owner.raw} is not a chat id; ${health.id ? NO_OWNER_BUT_HEALTH : NO_OWNER}\n`)
  }
  if (health.raw && !health.id) {
    warnings.push(`telegram channel: TELEGRAM_HEALTH_CHAT=${health.raw} is not a chat id; the idle alert ${owner.id ? 'goes to TELEGRAM_ALERT_CHAT' : 'is off'}\n`)
  }
  // The idle time is read only when the idle alert has a chat to go to.
  const idleMs = (health.id ?? owner.id) ? minutes('TELEGRAM_ALERT_IDLE_MINUTES', IDLE_MINUTES) * 60_000 : IDLE_MINUTES * 60_000
  return { capMs, ...(owner.id ? { owner: owner.id } : {}), ...(health.id ? { health: health.id } : {}), idleMs, warnings }
}

export function duration(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000))
    return s === 1 ? '1 second' : `${s} seconds`
  }
  const m = Math.round(ms / 60_000)
  return m === 1 ? '1 minute' : `${m} minutes`
}

export const stuckText = (capMs: number) =>
  `⚠️ No turn end seen in ${duration(capMs)}: Claude may be stuck, or was interrupted. Typing has stopped.`

export const idleText = (idleMs: number) =>
  `⚠️ No activity in this Claude Code session for ${duration(idleMs)}: no prompt, tool call or turn end. It may be stuck.`

export const RECOVERED_TEXT = '✅ Back to normal: Claude is active again.'

export type IdleAlarm = {
  tick(): void
  pause(): void
  resume(): void
}

export function createIdleAlarm(opts: {
  // The last activity the hooks recorded: tool calls, prompts, subagent tool
  // calls and turn ends.
  activityAt: () => number
  // The newest sign that the model answered, for the recovery alone: owed
  // from the first alert until an answer after it, once however many alerts
  // came between.
  answeredAt: () => number
  idleMs: number
  onIdle: () => void
  onRecover: () => void
  now?: () => number
}): IdleAlarm {
  const now = opts.now ?? Date.now
  // The server's start counts as activity, so a fresh session never alerts at once.
  let since = now()
  let alertedAt = 0
  let owedSince = 0
  let pausedAt = 0

  return {
    tick() {
      const activity = Math.max(opts.activityAt(), since)
      if (owedSince && opts.answeredAt() > owedSince) {
        owedSince = 0
        opts.onRecover()
      }
      if (alertedAt) {
        if (activity <= alertedAt) return
        alertedAt = 0
      }
      // A permission prompt waits on the owner. Claude's own activity past the
      // grace shows it was answered in the terminal, as in typing.ts.
      if (pausedAt) {
        if (activity <= pausedAt + PROMPT_GRACE_MS) return
        pausedAt = 0
      }
      const t = now()
      if (t - activity >= opts.idleMs) {
        alertedAt = t
        owedSince ||= t
        opts.onIdle()
      }
    },
    pause() {
      if (!pausedAt) pausedAt = now()
    },
    // An answer in Telegram: the clock restarts from it.
    resume() {
      if (!pausedAt) return
      pausedAt = 0
      since = Math.max(since, now())
    },
  }
}
