// Every hook script hooks.json registers, run by hand from a shell inside a
// Claude Code session, which inherits the session's CLAUDE_PID, with nothing,
// text, an empty array, an empty object, an input for an event no hook runs
// on, or closed stdin, writes nothing and answers nothing.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadModule } from './fixtures/mods.ts'

// Each test's folders go when it ends.
const made: string[] = []
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'hooks-')); made.push(dir); return dir }
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const ROOT = import.meta.dir
const hooks: Record<string, { hooks: { command: string }[] }[]> =
  JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks
const commands = [...new Set(Object.values(hooks).flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command))))]

const notHookInput: [string, string][] = [
  ['nothing', ''],
  ['text', 'not json'],
  ['an empty array', '[]'],
  ['an empty object', '{}'],
  ['an event no hook runs on', JSON.stringify({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup' })],
]

describe('a hook script run without hook input', () => {
  test('the sweep covers the four hook scripts, and any registered later', () => {
    expect(commands.map(c => c.match(/hooks\/([\w-]+\.ts)/)?.[1])).toEqual(expect.arrayContaining(['busy.ts', 'permission.ts', 'subagent.ts', 'turn-end.ts']))
  })

  for (const command of commands) {
    test.each(notHookInput)(`${command} writes and prints nothing, given %s`, (_, stdin) => {
      const dir = scratch()
      const r = Bun.spawnSync(['sh', '-c', command], {
        stdin: new TextEncoder().encode(stdin),
        env: { PATH: process.env.PATH!, HOME: process.env.HOME!, CLAUDE_PLUGIN_ROOT: ROOT, TELEGRAM_STATE_DIR: dir, CLAUDE_PID: '4242' },
      })
      expect(r.exitCode).toBe(0)
      expect(r.stdout.toString()).toBe('')
      expect(readdirSync(dir)).toEqual([])
    })

    // Bun opens a closed stdin on /dev/null, so a hook reads it as empty and
    // takes the same path as given nothing; this row guards a runtime whose
    // read throws instead.
    test(`${command} writes and prints nothing with its stdin closed`, () => {
      const dir = scratch()
      const r = Bun.spawnSync(['sh', '-c', `${command} <&-`], {
        env: { PATH: process.env.PATH!, HOME: process.env.HOME!, CLAUDE_PLUGIN_ROOT: ROOT, TELEGRAM_STATE_DIR: dir, CLAUDE_PID: '4242' },
      })
      expect(r.exitCode).toBe(0)
      expect(r.stdout.toString()).toBe('')
      expect(readdirSync(dir)).toEqual([])
    })
  }
})

// The plugin's own call at a turn's end marks no activity, nor a model's
// answer, whatever server prefix its tool name carries (see owner-words.ts);
// any other tool still does.
describe('busy.ts, answer.ts and the hooks module\'s call', () => {
  const run = (script: string, event: string, tool: string) => {
    const dir = scratch()
    const r = Bun.spawnSync(['bun', join(ROOT, 'hooks', script)], {
      stdin: new TextEncoder().encode(JSON.stringify({ session_id: 'sess-1', hook_event_name: event, tool_name: tool, tool_input: {}, tool_use_id: 'toolu_1' })),
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, CLAUDE_PLUGIN_ROOT: ROOT, TELEGRAM_STATE_DIR: dir, CLAUDE_PID: '4242' },
    })
    expect(r.exitCode).toBe(0)
    return readdirSync(dir)
  }

  // 26. The report of what the session kept marks no activity either.
  for (const [script, event] of [['busy.ts', 'PreToolUse'], ['busy.ts', 'PostToolUse'], ['busy.ts', 'PostToolUseFailure'], ['answer.ts', 'PreToolUse']]) {
    test(`26. ${script} on ${event} naming arrivals_taken writes nothing`, () => {
      expect(run(script!, event!, 'mcp__plugin_telegram_telegram__arrivals_taken')).toEqual([])
      expect(run(script!, event!, 'arrivals_taken')).toEqual([])
    })
  }

  for (const [script, event] of [['busy.ts', 'PreToolUse'], ['busy.ts', 'PostToolUse'], ['busy.ts', 'PostToolUseFailure'], ['answer.ts', 'PreToolUse']]) {
    test(`${script} on ${event} naming owner_words_due writes nothing; naming another tool it marks`, () => {
      expect(run(script!, event!, 'mcp__plugin_telegram_telegram__owner_words_due')).toEqual([])
      expect(run(script!, event!, 'owner_words_due')).toEqual([])
      expect(run(script!, event!, 'mcp__plugin_telegram_telegram__reply')).not.toEqual([])
    })
  }
})

// Claude Code loads the hooks module only by its entry under "modules" in
// hooks.json, and the module reaches its own server by the name .mcp.json
// gives that server (see hooks/owner-words.ts).
describe('the hooks module declaration', () => {
  test('hooks.json declares owner-words.ts beside its hooks, that file exports register, and the server the module calls is the one .mcp.json starts', async () => {
    const config = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
    expect(config.modules).toEqual(['./owner-words.ts'])
    expect(Object.keys(config.hooks)).toEqual(expect.arrayContaining(['Stop', 'PreToolUse', 'PermissionRequest']))
    for (const name of config.modules) {
      const file = join(ROOT, 'hooks', name)
      expect(existsSync(file)).toBe(true)
      expect(typeof (await import(file)).register).toBe('function')
    }
    const m = await loadModule()
    await m.turnComplete({ durationMs: 1000 })
    await m.settle()
    expect(m.calls.map(c => c.server.split(':').at(-1))).toEqual(['telegram'])
    expect(Object.keys(JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8')).mcpServers)).toContain('telegram')
  })
})
