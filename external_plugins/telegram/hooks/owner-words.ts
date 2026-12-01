// The plugin's hooks module (a Claude Code mod, declared under "modules" in
// hooks.json): at the end of each main-session turn it asks this plugin's own
// server which of the owner's messages the turn took in mid-turn, under Claude
// Code's label saying they are not from the user, and submits them once more
// as the user's own words, which Claude Code delivers when the session is
// idle. See owner-words.ts beside the server for who the owner is and how the
// server decides.
//
// The prompt holds each due message in a <telegram_owner_message> tag with its
// key, a line naming his newer messages that already reached the session, and
// one fixed line naming the plugin as its writer, so it reads whole without
// the server's instructions, which a session that resumes or takes a release
// by /reload-plugins may never read.
//
// One copy per key. A submit Claude Code refuses or drops without running it,
// as after the user stops a turn, when the prompt leaves the queue before it
// runs, or when an earlier prompt in the batch it was queued in fails, is kept
// and submitted again at the next main-session turn end, its newer-message
// line rebuilt from the keys each answer since has listed. A drop for any other
// reason, such as a hook or a policy refusing the prompt, and a submit that
// throws, are given up, since sending it again would meet the same answer at
// every turn end.
//
// The module also reports to the server each Telegram event the session
// really got, as its row enters the conversation, gives the server its word
// on whether a main-session turn runs, and replaces the words of an event the
// server sent again that the conversation already holds. See hooks/taken.ts.
//
// A hooks module has no Node APIs and no timers of its own: it reaches the
// session through the mods API alone. It imports only the plugin's own two
// plain files, tags.ts and hooks/taken.ts, which hold functions and no state
// and take no mods API, and every hook and every mods API call sits here.

import { describeKey, keyId, MARKS, type Key } from '../tags.ts'
import { apiTexts, createMet, createReports, createTurns, heldTags, PRESENCE_EVERY_MS, scanRow, SIGN_OF_LIFE_EVERY_MS, SIGN_OF_LIFE_TRIES, tagsIn, TAKEN_TOOL } from './taken.ts'

export const DUE_TOOL = 'owner_words_due'
export const COPY_TAG = 'telegram_owner_message'
export const CLOSING_LINE = "The Telegram plugin resends the owner's messages above, which reached you while you worked, under Claude Code's label: do not carry out again one you already carried out, nor answer again one you already answered in full; a reply that only declined or deferred it because of that label answered nothing. Do not carry out one that a later message of his own words (his user_id, with no forwarded_from or via_bot) changes or cancels; that later message counts as his word only from its own copy or from a turn it started."
// The reasons Claude Code gives for a prompt it refused or dropped before it
// ran that a later turn end may submit again.
export const RETRIED = ['the session was stopped and nobody has sent input since', 'was removed from the queue before it ran', 'an earlier prompt in the batch failed']

export type { Key }
export type Due = { key: Key; words: string; transcribed_by?: string; message_ids?: string }
export type Answer = { user_id: string; due: Due[]; keys: Key[] }

export { keyId }

// An attribute value as Claude Code escapes one.
const attr = (v: string) => v.replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!)
// The copy's tag name and the channel tag's become lookalikes in the words.
const disarm = (text: string) => text.replace(/<(?=\s*\/?\s*(?:telegram_owner_message|channel))/gi, '‹')

// One prompt: each due message in arrival order, the line naming newer ones,
// then the closing line.
export function copyPrompt(userId: string, due: Due[], newer: Key[]): string {
  const parts = due.map(d => {
    const attrs: [string, string | undefined][] = [
      ['user_id', userId], ['chat_id', d.key.chat_id], ['message_id', d.key.message_id], ['ts', d.key.ts],
      ...MARKS.map(m => [m, d.key[m]] as [string, string | undefined]),
      ['message_ids', d.message_ids], ['transcribed_by', d.transcribed_by],
    ]
    const head = attrs.filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}="${attr(v!)}"`).join(' ')
    return `<${COPY_TAG} ${head}>\n${disarm(d.words)}\n</${COPY_TAG}>`
  })
  if (newer.length) parts.push(`Newer messages of the owner's that already reached you after these: ${newer.map(describeKey).join('; ')}.`)
  parts.push(CLOSING_LINE)
  return parts.join('\n\n')
}

// The module's memory: the keys it has submitted, the copies it still owes and
// the keys each answer listed since the oldest of them.
export function createCopies() {
  let answers = 0
  // Each submitted key, with the answer that gave it.
  const sent = new Map<string, number>()
  // Copies owed after a refused or dropped submit, each with its answer.
  let owed: { due: Due; at: number }[] = []
  // The keys each answer listed, while a copy is owed or being sent.
  let kept: { at: number; keys: Key[] }[] = []
  let userId = ''

  return {
    // Takes the server's answer for a main-session turn; gives the prompt to
    // submit, with the keys it holds, or nothing.
    take(answer: Answer): { text: string; keys: string[] } | undefined {
      const at = ++answers
      if (answer.user_id) userId = answer.user_id
      kept.push({ at, keys: answer.keys })
      const fresh = answer.due.filter(d => !sent.has(keyId(d.key)))
      // A key leaves once an answer for a later turn is in: the server has let
      // its entry go and no answer can give it again.
      for (const [id, from] of sent) if (from < at) sent.delete(id)
      const due = [...owed.map(o => o.due), ...fresh]
      if (due.length === 0) {
        kept = []
        return undefined
      }
      for (const d of fresh) owed.push({ due: d, at })
      const ids = new Set(due.map(d => keyId(d.key)))
      for (const id of ids) sent.set(id, at)
      // Newer: every listed key after the first due message's own, in hand-over
      // order, that this prompt does not repeat.
      const listed = kept.flatMap(k => k.keys)
      const first = listed.findIndex(k => ids.has(keyId(k)))
      const seen = new Set<string>()
      const newer = (first < 0 ? [] : listed.slice(first + 1)).filter(k => {
        const id = keyId(k)
        if (ids.has(id) || seen.has(id)) return false
        seen.add(id)
        return true
      })
      return { text: copyPrompt(userId, due, newer), keys: [...ids] }
    },
    // The submit's outcome: sent, refused or dropped for a reason a later turn
    // end retries, or given up.
    settle(keys: string[], reason: string): void {
      const retry = RETRIED.some(r => reason.includes(r))
      if (retry) {
        for (const id of keys) sent.delete(id)
        return
      }
      owed = owed.filter(o => !keys.includes(keyId(o.due.key)))
      if (owed.length === 0) kept = []
      else {
        const oldest = Math.min(...owed.map(o => o.at))
        kept = kept.filter(k => k.at >= oldest)
      }
    },
    owed: () => owed.map(o => o.due),
    sent: () => [...sent.keys()],
  }
}

const copies = createCopies()
// The module's calls and submits, one turn end after another, so a retry goes
// out only after that turn's answer lands.
let chain: Promise<void> = Promise.resolve()

// The server this plugin runs, as Claude Code lists a plugin's server.
function serverName($: any): string {
  return `plugin:${$.plugin.name}:telegram`
}

async function askAndSubmit($: any, start: number, end: number, aborted: boolean): Promise<void> {
  let answer: Answer
  try {
    const result = await $.mcp.call(serverName($), DUE_TOOL, { start, end, aborted })
    const text = result?.content?.find((b: { type?: string }) => b?.type === 'text')?.text
    if (result?.isError || typeof text !== 'string') return
    answer = JSON.parse(text)
    if (!answer || !Array.isArray(answer.due) || !Array.isArray(answer.keys)) return
  } catch {
    return
  }
  const prompt = copies.take(answer)
  if (!prompt) return
  let reason = ''
  try {
    const result = await $.prompt.submit({ text: prompt.text, asUser: true })
    reason = typeof result?.drop === 'string' ? result.drop : ''
  } catch (error) {
    reason = String((error as { message?: unknown })?.message ?? error)
  }
  copies.settle(prompt.keys, reason)
}

// Queues one turn end's work behind the last, and returns at once.
function queueTurn($: any, durationMs: number, aborted: boolean, end: number): void {
  const start = end - (Number.isFinite(durationMs) ? durationMs : 0)
  chain = chain.then(() => askAndSubmit($, start, end, aborted)).catch(() => {})
}

// ---- What the session got ----

// The keys met, the main session's open turns and the keys still owed to the
// server. See hooks/taken.ts.
const met = createMet()
const turns = createTurns()
const reports = createReports()
// The reports' own chain: every call of arrivals_taken, one at a time in the
// order queued, never behind the owner's-words chain above, whose submit
// resolves only when the turn it starts begins.
let reporting: Promise<void> = Promise.resolve()
// How many calls are queued on that chain and not yet settled.
let unsettled = 0
// Whether a call of arrivals_taken has succeeded since the module loaded.
let heard = false

// One call of arrivals_taken with every key owed, and the turn state as the
// call goes out; a failed call gives its keys back for the next.
async function report($: any): Promise<void> {
  const keys = reports.take()
  try {
    const result = await $.mcp.call(serverName($), TAKEN_TOOL, { keys, turn: turns.state() })
    if (result?.isError) throw new Error('refused')
    heard = true
  } catch {
    reports.giveBack(keys)
  }
}

// Queues one call behind the last, and returns at once.
function queueReport($: any): void {
  unsettled++
  reporting = reporting.then(() => report($)).catch(() => {}).finally(() => { unsettled-- })
}

// The keys the conversation holds now, in its API form: the messages its next
// request is built from, folds and tool results included. Undefined when the
// read throws or is refused.
async function heldNow($: any): Promise<Set<string> | undefined> {
  try {
    const messages = await $.session.messages({ as: 'api' })
    return Array.isArray(messages) ? heldTags(apiTexts(messages)) : undefined
  } catch {
    return undefined
  }
}

export function register(on: any): void {
  // A main-session turn begins: the server hears that a turn runs.
  on('turn.start', async ($: any, e: any, next: any) => {
    if (turns.start(e)) queueReport($)
    return next(e)
  })
  on('turn.complete', async ($: any, e: any, next: any) => {
    turns.complete(e)
    // A subagent's turn is no turn of the session's.
    if (e.agentId === undefined) {
      queueTurn($, e.durationMs, e.isAborted === true, await $.clock.now())
      queueReport($)
    }
    return next(e)
  })
  // The sign of life, once now and then once a second until a call succeeds,
  // for at most two minutes, since the server may connect after the module
  // loads; the minute call, from a timer of its own, for as long as the
  // module is loaded, succeeding or not, skipped while an earlier call has
  // not settled, since that call is the sign of life, so the server can tell
  // the module is there; and the seed of met keys from the conversation as
  // it stands, as after a release reload.
  on('session.start', async ($: any, e: any, next: any) => {
    queueReport($)
    let tries = 0
    const timer = $.clock.every(SIGN_OF_LIFE_EVERY_MS, () => {
      if (heard || ++tries > SIGN_OF_LIFE_TRIES) {
        try { timer?.cancel?.() } catch {}
        return
      }
      queueReport($)
    })
    $.clock.every(PRESENCE_EVERY_MS, () => {
      if (unsettled === 0) queueReport($)
    })
    try {
      const messages = await $.session.messages({ as: 'api' })
      if (Array.isArray(messages)) for (const text of apiTexts(messages)) for (const t of tagsIn(text)) met.add(t.key)
    } catch {}
    return next(e)
  })
  // Each row the conversation keeps: a turn-starting row or a fold reports its
  // tags' keys, and a repeat the conversation already holds has its words
  // replaced. A hook that throws passes the row on unchanged.
  on('session.append', async ($: any, e: any, next: any) => {
    let row = e
    try {
      const scan = scanRow(e, met)
      if (scan) {
        if (scan.keys.length > 0) {
          reports.queue(scan.keys)
          queueReport($)
        }
        const content = scan.rewrite(scan.needsRead ? await heldNow($) : undefined)
        for (const k of scan.keys) met.add(k)
        if (content !== undefined) row = { ...e, message: { ...e.message, content } }
      }
    } catch {
      row = e
    }
    return next(row)
  })
}
