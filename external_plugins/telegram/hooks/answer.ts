#!/usr/bin/env bun
// PreToolUse and PostToolBatch hook, registered with no `async`: Claude Code
// waits for it before each tool call runs and before the next model request,
// so its writes land in the order those events happen. On PostToolBatch it
// records the ids of the calls the answer just finished, per agent (the main
// session, or a subagent by its agent_id). On PreToolUse it writes
// answer-<Claude Code pid>, stamped with its own start, when this call is the
// first of a new model answer: its agent has started no call yet, or its
// newest started call is in that batch; then it records this call as the
// agent's newest. A call run for another session, and the plugin's own call at
// a turn's end (ownToolCall in typing.ts), write nothing. On any error
// it writes no answer mark, and when its record of this call cannot land it
// removes the batch record, so no later call of this answer reads as a first.
// Prints nothing and always exits 0: a hook failure must never block Claude.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { ANSWER_EVENTS, answerFiles, callFiles, hookClaudePid, hookInput, ownToolCall, stateDir, writeTurnEnd } from '../typing.ts'

const at = Date.now()

function put(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

// A file's text, or undefined when it does not exist; any other error throws.
function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

let batchFile: string | undefined
try {
  const input = hookInput(readFileSync(0, 'utf8'), ANSWER_EVENTS)
  // A call run for another session: no model of this session asked for it.
  // The plugin's own call at a turn's end: no model asked for it either.
  if (!input || input.session_id.startsWith('served:') || ownToolCall(input)) process.exit(0)
  const pid = hookClaudePid()
  const dir = stateDir()
  const calls = callFiles(dir, pid, typeof input.agent_id === 'string' ? input.agent_id : '')
  if (!calls || !pid) process.exit(0)
  if (input.hook_event_name === 'PostToolBatch') {
    const ids = Array.isArray(input.tool_calls)
      ? input.tool_calls.map((c: { tool_use_id?: unknown }) => c?.tool_use_id).filter((id: unknown): id is string => typeof id === 'string' && id !== '')
      : []
    put(calls.batch, ids.join('\n'))
    process.exit(0)
  }
  const id = input.tool_use_id
  if (typeof id !== 'string' || id === '') process.exit(0)
  batchFile = calls.batch
  const started = read(calls.started)
  const first = started === undefined || (read(calls.batch) ?? '').split('\n').includes(started)
  put(calls.started, id)
  batchFile = undefined
  if (first) writeTurnEnd(answerFiles(dir, [pid]), at)
} catch {
  if (batchFile) try { rmSync(batchFile, { force: true }) } catch {}
}
process.exit(0)
