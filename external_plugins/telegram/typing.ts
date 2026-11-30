// Keeps Telegram's "typing…" on while Claude's turn runs: from an inbound
// message, or from any tool call or prompt in this session, until the turn
// ends. Telegram clears the indicator after about 5 seconds, or as soon as
// the bot sends a message, so it is re-sent every REFRESH_MS while the turn
// runs. The plugin's Stop, StopFailure and SessionEnd hook (hooks/turn-end.ts)
// marks the end of a turn by writing the time into a file named for the
// session; the server reads only the files that name its own session.
//
// This file carries no dependencies beyond Node's, so the hook can import it
// before `bun install` has run.

import { execFileSync } from 'child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const REFRESH_MS = 4000
// A turn whose end never reaches the hook (an interrupt, a hung turn) stops
// typing this long after its last activity, and onCap tells the chat. The
// first sign after that that Claude's model answered (answeredAt) calls
// onRecover. TELEGRAM_STUCK_MINUTES sets it; see alerts.ts.
export const CAP_MS = 10 * 60 * 1000
// Claude's own activity this long after a permission prompt appears means the
// prompt was answered in the terminal. The busy hook of the call that raised
// the prompt runs alongside it, within the hook's timeout in hooks.json.
export const PROMPT_GRACE_MS = 5000

// The same directory server.ts computes as STATE_DIR, for the hook.
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TELEGRAM_STATE_DIR
    ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'channels', 'telegram')
}

// A session is named twice: by its session id, and by the pid of the Claude
// Code process, which survives /clear when the session id changes. The hook
// writes its Claude Code pid; the server reads the files of all its
// ancestors, one of which is that process.
export function markerFiles(dir: string, sessionId?: string, pids: number[] = []): string[] {
  const files: string[] = []
  if (sessionId && /^[\w-]+$/.test(sessionId)) files.push(join(dir, 'turns', `session-${sessionId}`))
  for (const pid of pids) if (pid > 1) files.push(join(dir, 'turns', `pid-${pid}`))
  return files
}

export function writeTurnEnd(files: string[], at: number = Date.now()): void {
  for (const f of files) {
    mkdirSync(join(f, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(f, String(at))
  }
}

// hooks/busy.ts touches busy-<Claude Code pid> on every tool call and prompt
// of Claude's own, and subagent-<pid> on every tool call of a subagent's.
export function busyFiles(dir: string, pids: number[]): string[] {
  return pids.filter(pid => pid > 1).map(pid => join(dir, 'turns', `busy-${pid}`))
}

export function subagentFiles(dir: string, pids: number[]): string[] {
  return pids.filter(pid => pid > 1).map(pid => join(dir, 'turns', `subagent-${pid}`))
}

// hooks/answer.ts writes answer-<Claude Code pid> with its start time on the
// first PreToolUse of each model answer, Claude's own and a subagent's: the
// model answered just before. A later call of the same answer is no answer.
export function answerFiles(dir: string, pids: number[]): string[] {
  return pids.filter(pid => pid > 1).map(pid => join(dir, 'turns', `answer-${pid}`))
}

// Per agent, the main session's or a subagent's: started-<pid>[-<agent_id>]
// holds the tool_use_id of its newest call, and batch-<pid>[-<agent_id>] the
// ids of its newest batch that PostToolBatch reported done. A call is the
// first of a new answer when the agent has no started call yet, or its newest
// started call is in that batch. An agent_id that is no file name has none.
export function callFiles(dir: string, pid: number | undefined, agentId: string): { started: string; batch: string } | undefined {
  if (!pid || pid <= 1) return
  if (agentId && !/^[\w-]+$/.test(agentId)) return
  const key = agentId ? `${pid}-${agentId}` : `${pid}`
  return { started: join(dir, 'turns', `started-${key}`), batch: join(dir, 'turns', `batch-${key}`) }
}

export function readBusyAt(files: string[]): number {
  let latest = 0
  for (const f of files) {
    try {
      const at = statSync(f).mtimeMs
      if (at > latest) latest = at
    } catch {}
  }
  return latest
}

export function readTurnEnd(files: string[]): number {
  let latest = 0
  for (const f of files) {
    try {
      const at = parseInt(readFileSync(f, 'utf8'), 10)
      if (at > latest) latest = at
    } catch {}
  }
  return latest
}

// The first few ancestors, nearest first. The server starts under a `bun run`
// wrapper whose parent is Claude Code. No name match: Claude Code's process
// name differs between installs.
export function ancestorPids(start: number = process.ppid, depth = 4): number[] {
  const pids: number[] = []
  let pid = start
  while (pids.length < depth && pid > 1) {
    pids.push(pid)
    try {
      pid = parseInt(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(), 10)
    } catch {
      break
    }
  }
  return pids
}

// The hook's Claude Code pid: CLAUDE_PID, which Claude Code sets for the
// processes it starts, or else the hook's nearest ancestor.
export function hookClaudePid(env: NodeJS.ProcessEnv = process.env): number | undefined {
  return Number(env.CLAUDE_PID) || ancestorPids(process.ppid, 1)[0]
}

// The events hooks.json runs each marking hook on.
export const TURN_END_EVENTS = ['Stop', 'StopFailure', 'SessionEnd'] as const
export const BUSY_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit'] as const
// hooks/answer.ts runs on these with no `async`: Claude Code waits for it before
// each tool call runs and before the next model request, so its writes land
// in the order the events happen.
export const ANSWER_EVENTS = ['PreToolUse', 'PostToolBatch'] as const

// The plugin's own call at a turn's end, owner_words_due under whatever server
// prefix Claude Code gives it (see owner-words.ts): no model answer asks for
// it, so hooks/busy.ts marks no activity for it and hooks/answer.ts no answer.
export function ownToolCall(input: { tool_name?: unknown }): boolean {
  return typeof input.tool_name === 'string' && /(^|__)owner_words_due$/.test(input.tool_name)
}

// Its other fields stay unchecked, for each hook to read as it needs.
export type HookInput<E extends string> = { hook_event_name: E; session_id: string; [field: string]: unknown }

// What a marking hook acts on: a JSON object that names one of the hook's own
// events exactly and carries a non-empty text session_id, as every input
// Claude Code sends does. Any shell started inside a session inherits its
// CLAUDE_PID, so a hook script run there by hand would mark that session's
// turn; given nothing, text, or JSON without its own event or such a session,
// the hook now writes nothing. An object of that shape, built by hand or
// copied, still marks, as a real hook would.
export function hookInput<E extends string>(raw: string, events: readonly E[]): HookInput<E> | undefined {
  let input: { hook_event_name?: unknown; session_id?: unknown } | null
  try {
    input = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!events.includes(input?.hook_event_name as E)) return undefined
  if (typeof input?.session_id !== 'string' || !input.session_id) return undefined
  return input as HookInput<E>
}

// A chat and, in a chat with topics, the topic a message came from. Typing,
// the stuck notice and its back to normal are kept for each, under one key:
// the chat's id alone outside a topic, as before, or the chat and the topic.
export type Place = { chat: string; topic?: string }
export const placeKey = (chat: string, topic?: string): string => topic === undefined ? chat : `${chat}:${topic}`
export function placeOf(key: string): Place {
  const at = key.indexOf(':')
  return at < 0 ? { chat: key } : { chat: key.slice(0, at), topic: key.slice(at + 1) }
}

export type Typing = {
  start(chatId: string, topic?: string): void
  tick(): void
  pause(): void
  resume(): void
  active(): string[]
  // Drops a chat, in every topic: no further typing call, stuck notice or
  // recovery for it, until it starts again.
  forget(chatId: string): void
}

export function createTyping(opts: {
  // Each gets the chat and, in a topic, the topic.
  send: (chatId: string, topic?: string) => void
  turnEndedAt: () => number
  onCap?: (chatId: string, topic?: string) => void
  onRecover?: (chatId: string, topic?: string) => void
  // The last activity in this session, and the chat, with its topic, to type
  // into for a turn no message started.
  busyAt?: () => number
  chat?: () => string | Place | undefined
  // The last tool call of a subagent. A foreground subagent works inside the
  // turn, so this keeps the turn's typing clear of the cap; it never starts
  // typing, nor brings back a turn that has ended.
  subagentAt?: () => number
  // The newest sign that Claude's model answered: the first tool call of a
  // model answer (hooks/answer.ts), or a turn that ends without an error. It
  // drives the recovery alone; activity keeps driving typing and the cap.
  answeredAt?: () => number
  now?: () => number
  capMs?: number
}): Typing {
  const now = opts.now ?? Date.now
  const capMs = opts.capMs ?? CAP_MS
  // Each typing chat and topic by its key (placeKey), and when its turn began.
  const since = new Map<string, number>()
  // Chats and topics told the turn may be stuck, and when.
  const capped = new Map<string, number>()
  let paused = false
  let pausedAt = 0
  const send = (key: string) => { const p = placeOf(key); opts.send(p.chat, p.topic) }

  return {
    start(chatId, topic) {
      const key = placeKey(chatId, topic)
      since.set(key, now())
      if (!paused) send(key)
    },
    tick() {
      const ended = opts.turnEndedAt()
      const busy = opts.busyAt?.() ?? 0
      const sub = opts.subagentAt?.() ?? 0
      const t = now()
      const working = busy > ended
      // A prompt answered in the terminal. The activity that shows it moves
      // the start below, so the cap counts from there. A subagent can work
      // while Claude's own prompt waits, so its activity resumes nothing.
      if (paused && busy > pausedAt + PROMPT_GRACE_MS) paused = false
      // Only the model's answer after a stuck notice means Claude is back: a
      // prompt, a tool call's end or a failed turn's end does not.
      const answered = opts.answeredAt?.() ?? 0
      for (const [key, at] of capped) {
        if (answered <= at) continue
        capped.delete(key)
        const p = placeOf(key)
        opts.onRecover?.(p.chat, p.topic)
      }
      // The last chat and its topic, under the key a message's own typing
      // takes, so a turn a message started types once.
      if (working && t - busy < capMs) {
        const last = opts.chat?.()
        const chat = typeof last === 'string' ? last : last && placeKey(last.chat, last.topic)
        if (chat && !since.has(chat)) since.set(chat, busy)
      }
      if (since.size === 0) return
      for (let [chatId, began] of since) {
        // Activity moves the start forward, so the cap counts from the last of it.
        if (working && busy > began) since.set(chatId, (began = busy))
        if (ended >= began) {
          since.delete(chatId)
          continue
        }
        if (sub > began) since.set(chatId, (began = sub))
        // A permission prompt waits on the owner, so it does not count.
        if (!paused && t - began >= capMs) {
          since.delete(chatId)
          capped.set(chatId, t)
          const p = placeOf(chatId)
          opts.onCap?.(p.chat, p.topic)
          continue
        }
        if (!paused) send(chatId)
      }
      if (since.size === 0) paused = false
    },
    // A permission prompt waits on the owner, not on Claude, and each prompt
    // starts its own wait. With no chat typing there is nothing to hold, and
    // no tick would clear the pause.
    pause() {
      if (since.size > 0) {
        paused = true
        pausedAt = now()
      }
    },
    resume() {
      if (!paused) return
      paused = false
      const held = now() - pausedAt
      // Activity during the prompt already moved the start; none goes past now.
      for (const [chatId, began] of since) since.set(chatId, Math.min(began + held, now()))
    },
    active() {
      return [...since.keys()]
    },
    forget(chatId) {
      // A refusal of the chat holds for each of its topics.
      for (const key of [...since.keys()]) if (placeOf(key).chat === chatId) since.delete(key)
      for (const key of [...capped.keys()]) if (placeOf(key).chat === chatId) capped.delete(key)
    },
  }
}
