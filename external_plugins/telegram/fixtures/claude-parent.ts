// A real process with argv[0] set to claude by the integration test. Its
// child is the production server, with only Telegram HTTP replaced offline.
import { spawn } from 'child_process'
import { join } from 'path'

// A server under a driven clock (clock.ts) also gets the offline fake.
const preload = process.env.TELEGRAM_TEST_CLOCK_NOW ? 'clock.ts' : 'telegram-preload.ts'
const server = [
  '--preload', join(import.meta.dir, preload),
  join(import.meta.dir, '..', 'server.ts'),
]
// Started through a shell, as CLAUDE_CODE_SHELL_PREFIX has it ('shell'), or by
// a command of the session, which also gets CLAUDE_PID ('command').
const launch = process.env.TELEGRAM_TEST_LAUNCH
const child = launch
  ? spawn('sh', ['-c', '"$@"; exit $?', 'sh', process.execPath, ...server], {
    stdio: 'inherit',
    env: { ...process.env, ...(launch === 'command' ? { CLAUDE_PID: String(process.pid) } : {}) },
  })
  : spawn(process.execPath, server, { stdio: 'inherit' })
child.on('exit', code => process.exit(code ?? 1))
child.on('error', err => { console.error(err); process.exit(1) })
