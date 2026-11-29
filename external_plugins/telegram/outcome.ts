// What a failed send or edit tells Claude: whether the message went, so it
// knows whether sending it again is safe. Telegram's Bot API has no
// idempotency key, so a send Telegram took but never answered can still
// arrive, even minutes later, and a second copy would arrive beside it.
//
// - Not sent: Telegram answered with a 4xx, a 429 with the wait it asks for,
//   or the request never left, its connection refused or its host's name not
//   found.
// - Unknown: Telegram answered with a 5xx, or no answer came: a timeout, a
//   dropped connection or any other network error, or a call made under the
//   button lock that gave up waiting.
//
// Any other error did not come from the call to Telegram, and is left as it
// is. Nothing here sends again: a photo Telegram refused with a 400
// (photoRefused) goes once more as a document through a new call the reply
// makes, never one made here.

import { GrammyError, HttpError } from 'grammy'
import { GaveUp } from './buttons.ts'

// moved: the new id Telegram gives a group it moved, as when a group becomes
// a supergroup, from its migrate_to_chat_id on a refusal.
export type Outcome =
  | { sent: 'no'; wait?: number; moved?: string; cause: string }
  | { sent: 'unknown'; cause: string }

// The codes of a request that never left: Bun names a refused connection
// ConnectionRefused up to 1.3 (a name not found too) and ECONNREFUSED from
// 1.4, where a name not found is ENOTFOUND, or EAI_AGAIN while the lookup
// itself fails.
const NEVER_LEFT = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

export const UNKNOWN_SEND = 'delivery unknown: Telegram may still deliver it, even minutes later; do not resend unless the recipient says it did not arrive'
export const UNKNOWN_EDIT = 'edit outcome unknown; repeating the same edit is safe'

// The verdict of a send or edit whose outcome is unknown on a server that
// polls the bot, while Telegram has left the bot's sends unanswered since
// since: one event names the send once Telegram answers a write again, and
// says what to do. See stall.ts.
export const stallVerdict = (since: string, edit = false) =>
  `${edit ? 'edit outcome unknown' : 'delivery unknown'}: Telegram has left this bot's sends unanswered since ${since}; do not send it again yet: once Telegram answers a write again, one event names this send and says what to do`

// A result that names its outcome unknown, today's verdict in it replaced by
// stallVerdict's; undefined for a result that names none.
export function inStall(message: string, since: string): string | undefined {
  for (const [verdict, edit] of [[UNKNOWN_SEND, false], [UNKNOWN_EDIT, true]] as const) {
    const at = message.indexOf(verdict)
    if (at !== -1) return message.slice(0, at) + stallVerdict(since, edit) + message.slice(at + verdict.length)
  }
  return undefined
}

export function outcomeOf(err: unknown): Outcome | undefined {
  if (err instanceof GrammyError) {
    const cause = `Telegram answered ${err.error_code}: ${err.description}`
    if (err.error_code === 429) {
      const wait = err.parameters?.retry_after
      return { sent: 'no', ...(typeof wait === 'number' ? { wait } : {}), cause }
    }
    if (err.error_code >= 400 && err.error_code < 500) {
      const moved = err.parameters?.migrate_to_chat_id
      return { sent: 'no', ...(Number.isInteger(moved) ? { moved: String(moved) } : {}), cause }
    }
    return { sent: 'unknown', cause }
  }
  if (err instanceof HttpError) {
    const inner = err.error as { code?: unknown; message?: unknown } | undefined
    const text = typeof inner?.message === 'string' ? inner.message : err.message
    const code = typeof inner?.code === 'string' ? inner.code : undefined
    const cause = code && !text.includes(code) ? `${code}: ${text}` : text
    return NEVER_LEFT.has(code ?? '') ? { sent: 'no', cause } : { sent: 'unknown', cause }
  }
  if (err instanceof GaveUp) return { sent: 'unknown', cause: `Telegram did not answer within ${err.ms / 1000} s` }
  return undefined
}

// Telegram's words for a photo it refused with a 400, which a document of the
// same file can still take: every photo refusal Telegram names comes as a 400
// (its size, its width and height, a format or a rule it never publishes, a
// group's ban on photos), and the Bot API documents no error text, so the
// status alone decides. Undefined for any other error: a 429 asks the bot to
// wait, any other 4xx concerns the chat, which a document would meet too, and
// a photo of unknown fate may still arrive, so a document would be a second
// copy.
export function photoRefused(err: unknown): string | undefined {
  return err instanceof GrammyError && err.error_code === 400 ? err.description : undefined
}

// The verdict alone: not sent (and the wait asked for), or unknown.
export function outcomeText(o: Outcome, edit = false): string {
  if (o.sent === 'unknown') return edit ? UNKNOWN_EDIT : UNKNOWN_SEND
  const not = edit ? 'not edited' : 'not sent'
  return o.wait !== undefined ? `${not}; Telegram asks to wait ${o.wait} s` : not
}

// Where a reply of several parts stopped: the part, of how many, the parts
// never tried, and whether that part carried the reply's buttons, now kept.
export type Stop = { part: number; total: number; never: string; kept: boolean }

// A send of a reply that failed with a known outcome: thrown by the reply
// tool, so its result says no "failed" when the outcome is unknown.
export class SendOutcome extends Error {
  constructor(message: string, readonly outcome: Outcome, readonly stop?: Stop) {
    super(message)
  }
}

// The result of a reply that stopped at one of its parts (a text part, a file,
// or to another bot an album): the part, how it ended, the messages already
// sent and the parts never tried. A reply of one part says only how it ended.
// kept: the part carried the reply's buttons, whose record is kept, since the
// message may still arrive with them. note: the reply's own words on the
// messages already sent, such as the images that went as documents, at the
// end of the text.
export function stopped(p: {
  outcome: Outcome
  part: number
  total: number
  sent: number[]
  what?: string
  kept?: boolean
  note?: string
}): SendOutcome {
  const { outcome, part, total, sent } = p
  const head = total > 1 ? `part ${part} of ${total}${p.what ? ` (${p.what})` : ''}: ` : ''
  const so = sent.length ? `${sent.length} message(s) (ids: ${sent.join(', ')})` : 'none'
  const left = part >= total ? 'none' : part + 1 === total ? `${total}` : `${part + 1} to ${total}`
  const never = left === 'none' ? left : `${part + 1 === total ? 'part' : 'parts'} ${left}`
  const tail = total > 1 ? `; sent so far: ${so}; never tried: ${never}` : ''
  const buttons = p.kept ? '; its buttons are kept, so a press on them counts if it arrives' : ''
  return new SendOutcome(`${head}${outcomeText(outcome)} (${outcome.cause})${tail}${buttons}${p.note ?? ''}`, outcome, { part, total, never: left, kept: p.kept === true })
}
