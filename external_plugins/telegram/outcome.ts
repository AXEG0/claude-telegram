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
// is. Nothing here sends again: a file Telegram refused with a 400
// (photoRefused) goes once more by its next route (fallbackOf in photo.ts)
// through a new call the reply makes, never one made here.

import { GrammyError, HttpError } from 'grammy'
import { GaveUp } from './buttons.ts'
import { neverLeft } from './flood.ts'
import { PHOTO_MAX_BYTES, type Route } from './photo.ts'

// moved: the new id Telegram gives a group it moved, as when a group becomes
// a supergroup, from its migrate_to_chat_id on a refusal.
export type Outcome =
  | { sent: 'no'; wait?: number; moved?: string; cause: string }
  | { sent: 'unknown'; cause: string }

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
    return neverLeft(code) ? { sent: 'no', cause } : { sent: 'unknown', cause }
  }
  if (err instanceof GaveUp) return { sent: 'unknown', cause: `Telegram did not answer within ${err.ms / 1000} s` }
  return undefined
}

// Telegram's description of a send of a file it refused with a 400, whatever
// the method, else undefined: the one refusal after which a file goes once
// more by its next route (fallbackOf in photo.ts). Every photo refusal
// Telegram names comes as a 400 (its size, its width and height, a format or a
// rule it never publishes, a group's ban on photos), and the Bot API
// documents no error text, so the status alone decides. Undefined for any other error: a 429 asks the bot to wait, any
// other 4xx concerns the chat, which the next route would meet too, and a send
// of unknown fate may still arrive, so a second send would be a second copy.
export function photoRefused(err: unknown): string | undefined {
  return err instanceof GrammyError && err.error_code === 400 ? err.description : undefined
}

// A send of a file that Telegram refused with a 400, and the route it went
// by, which the file's next send left.
export type Refusal = { route: Route; description: string }

// A route as the words of a reply name it: a photo, an animation or a
// document, both document routes alike.
export const asKind = (route: Route): string => route === 'photo' ? 'a photo' : route === 'animation' ? 'an animation' : 'a document'

// Each refusal of a file's sends, in order, led by the route it refused:
// `as an animation, Telegram answered 400: <description>`, joined by `; `.
export const refusalWords = (refusals: Refusal[]): string =>
  refusals.map(r => `as ${asKind(r.route)}, Telegram answered 400: ${r.description}`).join('; ')

// A file that went in another form than its first route: its message, its
// name, the route it went by, and why, each refusal before it or, for an image
// that went as a document from the start, its size over PHOTO_MAX_BYTES.
export type OtherForm = { id: number; name: string; route: Route; refusals: Refusal[]; size?: number }

// Why a file went in another form: its refusals, else its size.
const whyOther = (o: OtherForm): string => o.refusals.length > 0
  ? refusalWords(o.refusals)
  : `${o.size} bytes, over the ${PHOTO_MAX_BYTES} Telegram takes as a photo`

// The note naming each file that went in another form, as its message id, its
// name, the kind it went as and why: `; went in another form: 107 demo.gif as
// a photo (as an animation, Telegram answered 400: ...)`; empty when none did.
export const otherFormNote = (others: OtherForm[]): string => others.length === 0 ? ''
  : `; went in another form: ${others.map(o => `${o.id} ${o.name} as ${asKind(o.route)} (${whyOther(o)})`).join(', ')}`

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
// message may still arrive with them.
// refusals: each send of the part's file Telegram refused with a 400 before
// its last, which went by route; the cause then names each refusal in order,
// then the last call's own cause, `as an animation, Telegram answered 400:
// ...; as a photo, <its cause>`, after the verdict, and the outcome keeps
// every other key it had.
// others: the files already sent in another form, named at the end of the
// text.
export function stopped(p: {
  outcome: Outcome
  part: number
  total: number
  sent: number[]
  what?: string
  kept?: boolean
  refusals?: Refusal[]
  route?: Route
  others?: OtherForm[]
}): SendOutcome {
  const { part, total, sent } = p
  const outcome = p.refusals?.length && p.route
    ? { ...p.outcome, cause: `${refusalWords(p.refusals)}; as ${asKind(p.route)}, ${p.outcome.cause}` }
    : p.outcome
  const head = total > 1 ? `part ${part} of ${total}${p.what ? ` (${p.what})` : ''}: ` : ''
  const so = sent.length ? `${sent.length} message(s) (ids: ${sent.join(', ')})` : 'none'
  const left = part >= total ? 'none' : part + 1 === total ? `${total}` : `${part + 1} to ${total}`
  const never = left === 'none' ? left : `${part + 1 === total ? 'part' : 'parts'} ${left}`
  const tail = total > 1 ? `; sent so far: ${so}; never tried: ${never}` : ''
  const buttons = p.kept ? '; its buttons are kept, so a press on them counts if it arrives' : ''
  return new SendOutcome(`${head}${outcomeText(outcome)} (${outcome.cause})${tail}${buttons}${otherFormNote(p.others ?? [])}`, outcome, { part, total, never: left, kept: p.kept === true })
}
