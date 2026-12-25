import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CHANNEL_ENTRY, channelMode, leavesTo } from './polling.ts'
import fixture from './fixtures/channel-argv.json'

const dirs: string[] = []
function tree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tg-proc-'))
  dirs.push(dir)
  return dir
}
function processAt(dir: string, pid: number, parent: number, argv: string[], comm = 'process'): void {
  const entry = join(dir, String(pid))
  mkdirSync(entry, { recursive: true })
  writeFileSync(join(entry, 'cmdline'), argv.join('\0') + '\0')
  writeFileSync(join(entry, 'stat'), `${pid} (${comm}) S ${parent} 0 0 0\n`)
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('polling ownership from the server\'s own ancestors', () => {
  test('a real channel argv, through its bun-run wrapper, polls', () => {
    const dir = tree()
    processAt(dir, 20, 30, ['bun', 'run', '--cwd', '/plugin', '--silent', 'start'])
    processAt(dir, 30, 1, fixture.argv)
    expect(channelMode(20, dir)).toEqual({ poll: true })
  })

  test.each([
    ['claude', '-p', 'hello'],
    ['/Users/someone/.local/bin/claude', 'mcp', 'list'],
    ['claude', '--continue'],
    ['claude', '-p', `explain ${CHANNEL_ENTRY}`],
    ['claude', '--channels=' + CHANNEL_ENTRY],
    ['claude', CHANNEL_ENTRY + '-other'],
  ])('a session without the exact channel entry is send-only: %j', (...argv) => {
    const dir = tree()
    processAt(dir, 20, 1, argv)
    expect(channelMode(20, dir)).toEqual({ poll: false })
  })

  test('an absolute claude path with the exact channel entry polls', () => {
    const dir = tree()
    processAt(dir, 20, 1, ['/usr/local/bin/claude', '--channels', CHANNEL_ENTRY])
    expect(channelMode(20, dir)).toEqual({ poll: true })
  })

  test('a polling server names its Claude Code process by pid and start time, read past a name with spaces and parentheses', () => {
    const dir = tree()
    processAt(dir, 20, 30, ['bun'])
    processAt(dir, 30, 1, fixture.argv)
    writeFileSync(join(dir, '30', 'stat'), `30 (a (b) c) S 1 ${Array(17).fill(0).join(' ')} 4711 0\n`)
    expect(channelMode(20, dir)).toEqual({ poll: true, session: '30-4711' })
  })

  test('a nested claude -p does not inherit its outer session\'s channel', () => {
    const dir = tree()
    processAt(dir, 20, 30, ['claude', '-p', 'hello'])
    processAt(dir, 30, 1, fixture.argv)
    expect(channelMode(20, dir)).toEqual({ poll: false })
  })

  test('an unrelated process with the channel entry does not enable polling', () => {
    const dir = tree()
    processAt(dir, 20, 1, ['claude-helper', CHANNEL_ENTRY])
    expect(channelMode(20, dir)).toEqual({ poll: false })
  })

  test('readable ancestors without Claude are send-only, including unusual comm', () => {
    const dir = tree()
    processAt(dir, 20, 30, ['bun', 'server.ts'], 'bun (run) wrapper')
    processAt(dir, 30, 1, ['bash'])
    expect(channelMode(20, dir)).toEqual({ poll: false })
  })

  test('an unreadable process tree keeps polling with a loud warning', () => {
    const result = channelMode(20, tree())
    expect(result.poll).toBe(true)
    expect(result.warning).toContain('WARNING: cannot read Claude ancestor process tree; polling as before')
  })

  test('a missing ancestor is uncertain, not a readable non-channel tree', () => {
    const dir = tree()
    processAt(dir, 20, 30, ['bun'])
    expect(channelMode(20, dir).warning).toContain('WARNING')
  })

  test('a malformed stat or a cyclic tree warns instead of hanging', () => {
    const dir = tree()
    processAt(dir, 20, 20, ['bun'])
    expect(channelMode(20, dir).warning).toContain('invalid ancestor chain')
    writeFileSync(join(dir, '20', 'stat'), 'broken')
    expect(channelMode(20, dir).warning).toContain('invalid parent')
  })
})

// One channel session, pid 30, whose own server, 21, runs under its bun-run
// wrapper, 20. Each case starts another server whose parent is pid 40.
describe('which server leaves the bot to the live one', () => {
  const session = (dir: string): void => {
    processAt(dir, 30, 1, fixture.argv)
    processAt(dir, 20, 30, ['bun', 'run', 'start'])
    processAt(dir, 21, 20, ['bun', 'server.ts'])
  }
  const leaves = (dir: string, env: Record<string, string>, holder = 21) => {
    const mode = channelMode(40, dir, env)
    expect(mode.poll).toBe(true)
    return leavesTo(holder, mode, dir)
  }

  test('one started by a command of the session leaves it, its own session\'s or another\'s', () => {
    const dir = tree()
    session(dir)
    processAt(dir, 40, 30, ['bash', '-c', 'bun server.ts'])
    expect(leaves(dir, { CLAUDE_PID: '30' })).toBe(true)
    processAt(dir, 50, 1, fixture.argv)
    processAt(dir, 51, 50, ['bun', 'server.ts'])
    expect(leaves(dir, { CLAUDE_PID: '30' }, 51)).toBe(true)
  })

  test('one started by a command takes over from an orphan, and leaves a holder whose tree cannot be read', () => {
    const dir = tree()
    session(dir)
    processAt(dir, 40, 30, ['bash'])
    processAt(dir, 60, 1, ['bun', 'server.ts'])
    expect(leaves(dir, { CLAUDE_PID: '30' }, 60)).toBe(false)
    expect(leaves(dir, { CLAUDE_PID: '30' }, 70)).toBe(true)
  })

  test('the server a reload starts in the same session takes over, through a shell too', () => {
    const dir = tree()
    session(dir)
    processAt(dir, 40, 30, ['bun', 'run', 'start'])
    expect(leaves(dir, {})).toBe(false)
    processAt(dir, 40, 30, ['/bin/bash', '-c', 'bun run start'])
    expect(leaves(dir, {})).toBe(false)
  })

  test('a new session takes over, also one started from a command of the session that holds the bot', () => {
    const dir = tree()
    session(dir)
    processAt(dir, 50, 1, fixture.argv)
    processAt(dir, 40, 50, ['bun', 'run', 'start'])
    expect(leaves(dir, {})).toBe(false)
    processAt(dir, 50, 30, fixture.argv)
    expect(leaves(dir, { CLAUDE_PID: '30' })).toBe(false)
  })

  test('with its own process tree unreadable, a server takes over as before', () => {
    const dir = tree()
    session(dir)
    const mode = channelMode(40, dir, { CLAUDE_PID: '30' })
    expect(mode.warning).toContain('WARNING')
    expect(leavesTo(21, mode, dir)).toBe(false)
  })
})
