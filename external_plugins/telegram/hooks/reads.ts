// A part of the plugin's hooks module (module.ts): it notes each Telegram
// message as read just before Claude Code keeps the row that holds it, and so
// before the model's request, since Claude Code waits for a session.append
// hook. After Claude Code ends, the next server sends again
// what was handed over after the last message noted (../unread.ts).
//
// Each loaded copy of the module keeps one file, reads/<random>.json in the
// server's state folder: Claude Code's pid, when the copy loaded, and the last
// keys it read. The file is there from session.start on, since a copy that
// replaces another tells the server that a note may be missing. A save goes
// to a temporary name and is renamed, one after another; one that fails lets
// the row through, and its keys go with the next.
import { keyId, type Key } from './owner-words.ts'

// The keys a file keeps, each once. Only the newest one read matters to the
// server, but a row can quote many old tags after it.
export const KEYS_KEPT = 1000
// The rows a channel message comes in as: one that starts a turn and one
// folded into a running turn, beside commands and notices. None of these
// quotes a tag as a tool's result or the model's answer can, and naming them
// keeps Claude Code from telling the model, in every session under managed
// settings, that the hook was skipped for other rows.
export const DOORS = ['prompt', 'delivery', 'command', 'notice']

const name = crypto.randomUUID()
const loaded = Date.now()
let keys: string[] = []
let place: { dir: string; pid: number } | undefined
let chain: Promise<void> = Promise.resolve()

const decode = (v: string) => v.replace(/&(amp|lt|gt|quot|apos);/g, (_, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n]!)

// The key of each channel tag of this plugin's server in a text, its source
// told as the server tells it (channelTags in ../owner-words.ts).
function keysIn(text: string): string[] {
  return [...text.matchAll(/<channel\s([^>]*)>/g)].flatMap(tag => {
    const attrs = Object.fromEntries([...tag[1]!.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1]!, decode(m[2]!)]))
    return /(^|:)telegram$/.test(attrs.source ?? '') && attrs.chat_id && attrs.message_id && attrs.ts ? [keyId(attrs as Key)] : []
  })
}

// The state folder as the server finds it (server.ts), and Claude Code's pid.
async function locate($: any): Promise<{ dir: string; pid: number }> {
  const state = await $.env.get('TELEGRAM_STATE_DIR')
    ?? `${await $.env.get('CLAUDE_CONFIG_DIR') ?? `${await $.env.get('HOME')}/.claude`}/channels/telegram`
  return { dir: `${state}/reads`, pid: Number((await $.process.hookEnv()).CLAUDE_PID) }
}

function save($: any): Promise<void> {
  return chain = chain.then(async () => {
    place ??= await locate($)
    const file = `${place.dir}/${name}`
    await $.fs.write(`${file}.tmp`, JSON.stringify({ pid: place.pid, loaded, keys }))
    await $.fs.rename(`${file}.tmp`, `${file}.json`)
  }).catch(() => {})
}

export function register(on: any): void {
  on('session.start', async ($: any, e: any, next: any) => {
    await save($)
    return next(e)
  })
  on('session.append', { door: DOORS }, async ($: any, e: any, next: any) => {
    // A subagent's row is not the session's.
    const read = e.agentId !== undefined ? [] : e.message.content.flatMap((b: { type: string; text?: string }) =>
      b.type === 'text' ? keysIn(b.text ?? '') : [])
    if (read.length > 0) {
      keys = [...new Set([...keys, ...read])].slice(-KEYS_KEPT)
      await save($)
    }
    return next(e)
  })
}
