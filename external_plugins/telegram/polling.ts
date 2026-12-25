// Only the Claude Code session that loaded this plugin as a channel may
// consume updates. MCP probes and ordinary sessions still serve outbound tools.

import { readFileSync } from 'fs'
import { basename, join } from 'path'

export const CHANNEL_ENTRY = 'plugin:telegram@claude-telegram'

// The update kinds the polling server asks Telegram for, named here rather
// than taken from grammY's default list, which grows with grammY: the twenty
// kinds that list held up to grammY 1.41, and reactions, which Telegram sends
// only to a bot that asks for them.
export const UPDATE_KINDS = [
  'message',
  'edited_message',
  'channel_post',
  'edited_channel_post',
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
  'inline_query',
  'chosen_inline_result',
  'callback_query',
  'shipping_query',
  'pre_checkout_query',
  'purchased_paid_media',
  'poll',
  'poll_answer',
  'my_chat_member',
  'chat_join_request',
  'chat_boost',
  'removed_chat_boost',
  'message_reaction',
] as const

// How long after Claude Code's initialized notification the server hands on its
// first event. Claude Code drops a channel event that comes before it listens,
// with no error, and names no moment from which it keeps one. On 25 starts it
// listened within 0.9 s of that notification; the rest is room for a slow
// machine. Telegram and arrivals.jsonl keep what waits.
export const LISTEN_MS = 10_000

// session names the Claude Code process a polling server was started by, as
// "<pid>-<start time>", so a pid used again is told apart. See unread.ts.
// byHand: a command of that session started the server, not Claude Code itself.
export type ChannelMode = { poll: boolean; warning?: string; session?: string; byHand?: true }

// The fields of /proc/<pid>/stat after the process's name: its state, its
// parent's pid, and at 19 its start time. The name is parenthesised and can
// itself contain spaces or parentheses.
export function statOf(pid: number, proc: string = '/proc'): string[] {
  const stat = readFileSync(join(proc, String(pid), 'stat'), 'utf8')
  return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
}

function sessionOf(pid: number, proc: string): { session?: string } {
  try {
    const start = statOf(pid, proc)[19]
    return start ? { session: `${pid}-${start}` } : {}
  } catch {
    return {}
  }
}

// The nearest Claude Code process from start up, start included, or none.
// Throws when the tree cannot be read.
function nearestClaude(start: number, proc: string): { pid: number; argv: string[] } | undefined {
  const seen = new Set<number>()
  let pid = start
  while (pid > 1) {
    if (seen.has(pid) || seen.size >= 64) throw new Error('invalid ancestor chain')
    seen.add(pid)
    const argv = readFileSync(join(proc, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean)
    if (argv[0] && basename(argv[0]) === 'claude') return { pid, argv }
    const parent = Number(statOf(pid, proc)[1])
    if (!Number.isSafeInteger(parent) || parent < 0) {
      throw new Error(`invalid parent for pid=${pid}`)
    }
    pid = parent
  }
  return undefined
}

export function channelMode(start: number = process.ppid, proc: string = '/proc', env: NodeJS.ProcessEnv = process.env): ChannelMode {
  try {
    // Stop at our nearest Claude ancestor. A nested `claude -p` must not
    // inherit channel mode from the interactive session that launched it.
    const claude = nearestClaude(start, proc)
    if (!claude?.argv.slice(1).includes(CHANNEL_ENTRY)) return { poll: false }
    // Claude Code sets CLAUDE_PID to its own pid for the commands and hooks it
    // runs, and not for an MCP server, which can only inherit the pid of an
    // outer Claude Code. A shell in between tells nothing: with
    // CLAUDE_CODE_SHELL_PREFIX, Claude Code starts its MCP servers through one.
    const byHand = Number(env.CLAUDE_PID) === claude.pid
    return { poll: true, ...sessionOf(claude.pid, proc), ...(byHand ? { byHand: true } : {}) }
  } catch (err) {
    // Preserve polling on hosts where /proc is unavailable or unreadable.
    // Make the uncertainty explicit rather than silently disabling a channel.
    return {
      poll: true,
      warning: `telegram channel: WARNING: cannot read Claude ancestor process tree; polling as before: ${err}\n`,
    }
  }
}

// Whether a server leaves the bot to holder, the live server bot.pid names. A
// server Claude Code started never does: it is a new session's, or follows a
// reload. One started by hand takes over only from an orphan, which has no
// Claude Code above it: Claude Code does not start a session's own server
// again once it is ended. A holder whose tree cannot be read keeps the bot.
export function leavesTo(holder: number, mode: ChannelMode, proc: string = '/proc'): boolean {
  if (!mode.byHand) return false
  try {
    return nearestClaude(holder, proc) !== undefined
  } catch {
    return true
  }
}
