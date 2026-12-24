// The hooks module that notes what Claude reads (hooks/reads.ts), run for a
// stand-in Claude Code: its rows go through the module's own hooks, and its
// files land in the state folder. One call is one loaded copy of the module.
import { mkdirSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export type Notice = { content: string; meta: Record<string, string> }
const escape = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// A channel event as Claude Code writes it into a row.
export const tagOf = (n: Notice, source = 'plugin:telegram:telegram') =>
  `<channel source="${source}" ${Object.entries(n.meta).map(([k, v]) => `${k}="${escape(v)}"`).join(' ')}>\n${n.content}\n</channel>`

export async function loadReader(dir: string, pid: number, env: Record<string, string> = { TELEGRAM_STATE_DIR: dir }) {
  const mod = await import(`../hooks/reads.ts?test=${Math.random()}`)
  const hooks = new Map<string, { match?: { door: string[] }; fn: (...args: any[]) => any }>()
  mod.register((event: string, ...rest: any[]) => { hooks.set(event, { fn: rest.at(-1), ...(rest.length > 1 ? { match: rest[0] } : {}) }) })
  // What happened, in order: each save, and each row or start let through.
  const log: string[] = []
  const fail = { writes: 0 }
  const $ = {
    env: { get: async (k: string) => env[k] },
    process: { hookEnv: async () => ({ CLAUDE_PID: String(pid) }) },
    fs: {
      write: async (path: string, data: string) => {
        if (fail.writes > 0) { fail.writes--; throw new Error('ENOSPC') }
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, data)
      },
      rename: async (from: string, to: string) => { await Bun.sleep(1); renameSync(from, to); log.push('saved') },
    },
  }
  const pass = (what: string) => async (e: unknown) => { log.push(what); return e }
  await hooks.get('session.start')!.fn($, {}, pass('started'))
  return {
    log, fail,
    // A row on its way into the conversation; false when the module does not
    // listen for its kind.
    async row(door: string, text: string, extra: object = {}): Promise<boolean> {
      const hook = hooks.get('session.append')!
      if (!hook.match!.door.includes(door)) return false
      await hook.fn($, { door, message: { type: 'user', content: [{ type: 'text', text }] }, ...extra }, pass('kept'))
      return true
    },
    async reads(...events: Notice[]): Promise<void> {
      for (const n of events) await this.row('prompt', tagOf(n))
    },
  }
}
