// What a failed send or edit tells Claude (outcome.ts), read from the errors
// grammY's own client raises against a real local socket wherever one can
// raise them, so a Bun or grammY release that names them differently fails
// here.
import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { Api, GrammyError, HttpError } from 'grammy'
import { GaveUp, withinLimit } from './buttons.ts'
import { inStall, outcomeOf, outcomeText, photoRefused, SendOutcome, stallVerdict, stopped, UNKNOWN_EDIT, UNKNOWN_SEND } from './outcome.ts'
import { PHOTO_MAX_BYTES } from './photo.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

// A local server that does what it is told with each request's socket.
function serve(onRequest: (socket: Socket) => void): Promise<string> {
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => onRequest(socket))
  })
  servers.push(server)
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)))
}
const answer = (status: string, type: string, body: string) => (socket: Socket) =>
  socket.end(`HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
const json = (body: object) => answer('200 OK', 'application/json', JSON.stringify(body))

// The error a send to root raises.
async function sendError(root: string, timeoutSeconds?: number): Promise<unknown> {
  return new Api('1:test', { apiRoot: root, ...(timeoutSeconds ? { timeoutSeconds } : {}) }).sendMessage(1, 'x').then(() => undefined, err => err)
}

describe('not sent', () => {
  test('a 429 reads as not sent with the wait Telegram asks for', async () => {
    const err = await sendError(await serve(json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } })))
    expect(err).toBeInstanceOf(GrammyError)
    const o = outcomeOf(err)
    expect(o).toEqual({ sent: 'no', wait: 7, cause: 'Telegram answered 429: Too Many Requests: retry after 7' })
    expect(outcomeText(o!)).toBe('not sent; Telegram asks to wait 7 s')
    expect(outcomeText(o!, true)).toBe('not edited; Telegram asks to wait 7 s')
  })

  test('any other 4xx reads as not sent', async () => {
    for (const [code, description] of [[400, 'Bad Request: chat not found'], [403, 'Forbidden: bot was blocked by the user']] as const) {
      const o = outcomeOf(await sendError(await serve(json({ ok: false, error_code: code, description }))))
      expect(o).toEqual({ sent: 'no', cause: `Telegram answered ${code}: ${description}` })
      expect(outcomeText(o!)).toBe('not sent')
    }
  })

  test('a 4xx that names the id Telegram moved a group to keeps that id, and no other outcome gains it', async () => {
    const upgraded = 'Bad Request: group chat was upgraded to a supergroup chat'
    const o = outcomeOf(await sendError(await serve(json({ ok: false, error_code: 400, description: upgraded, parameters: { migrate_to_chat_id: -1009 } }))))
    expect(o).toEqual({ sent: 'no', cause: `Telegram answered 400: ${upgraded}`, moved: '-1009' })
    expect(outcomeText(o!)).toBe('not sent')
    const today = [
      [json({ ok: false, error_code: 400, description: upgraded }), { sent: 'no', cause: `Telegram answered 400: ${upgraded}` }],
      [json({ ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the group chat' }), { sent: 'no', cause: 'Telegram answered 403: Forbidden: bot was kicked from the group chat' }],
      [json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } }), { sent: 'no', wait: 7, cause: 'Telegram answered 429: Too Many Requests: retry after 7' }],
      [answer('502 Bad Gateway', 'application/json', JSON.stringify({ ok: false, error_code: 502, description: 'Bad Gateway', parameters: { migrate_to_chat_id: -1009 } })), { sent: 'unknown', cause: 'Telegram answered 502: Bad Gateway' }],
    ] as const
    for (const [reply, outcome] of today) {
      const got = outcomeOf(await sendError(await serve(reply)))
      expect(got).toEqual(outcome)
      expect('moved' in got!).toBe(false)
    }
  })

  test('a refused connection reads as not sent', async () => {
    const closed = createServer()
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as { port: number }).port
    await new Promise<void>(resolve => closed.close(() => resolve()))
    const o = outcomeOf(await sendError(`http://127.0.0.1:${port}`))
    expect(o?.sent).toBe('no')
    expect(o && 'wait' in o).toBe(false)
  })

  test('a name the lookup cannot find reads as not sent', async () => {
    const o = outcomeOf(await sendError('http://no-such-host.invalid'))
    expect(o?.sent).toBe('no')
  }, 15_000)
})

describe('unknown', () => {
  test('a 5xx, as Telegram\'s 504 after it held a send, reads as unknown, whether its body is JSON or a gateway\'s page', async () => {
    const answered = outcomeOf(await sendError(await serve(answer('504 Gateway Timeout', 'application/json', JSON.stringify({ ok: false, error_code: 504, description: 'Gateway Timeout' })))))
    expect(answered).toEqual({ sent: 'unknown', cause: 'Telegram answered 504: Gateway Timeout' })
    expect(outcomeText(answered!)).toBe(UNKNOWN_SEND)
    expect(outcomeText(answered!, true)).toBe(UNKNOWN_EDIT)
    expect(outcomeOf(await sendError(await serve(answer('504 Gateway Time-out', 'text/html', '<html>504 Gateway Time-out</html>'))))?.sent).toBe('unknown')
  })

  test('grammY\'s own timeout reads as unknown', async () => {
    const err = await sendError(await serve(() => {}), 0.3)
    expect(String((err as { error?: Error }).error?.message)).toContain('timed out after 0.3 seconds')
    expect(outcomeOf(err)).toEqual({ sent: 'unknown', cause: "Request to 'sendMessage' timed out after 0.3 seconds" })
  })

  test('a connection dropped before the answer reads as unknown', async () => {
    const o = outcomeOf(await sendError(await serve(socket => socket.destroy())))
    expect(o?.sent).toBe('unknown')
    expect(o?.cause).toContain('ECONNRESET')
  })

  test('a call under the button lock that gave up waiting reads as unknown', async () => {
    const err = await withinLimit(() => new Promise(() => {}), 50).then(() => undefined, e => e)
    expect(err).toBeInstanceOf(GaveUp)
    expect(outcomeOf(err)).toEqual({ sent: 'unknown', cause: 'Telegram did not answer within 0.05 s' })
  })

  test('the texts say what to do', () => {
    expect(UNKNOWN_SEND).toBe('delivery unknown: Telegram may still deliver it, even minutes later; do not resend unless the recipient says it did not arrive')
    expect(UNKNOWN_EDIT).toBe('edit outcome unknown; repeating the same edit is safe')
  })
})

test('an error that did not come from the call to Telegram is left as it is', () => {
  expect(outcomeOf(new Error('the username Telegram gives for 7 is chat 8, not 7'))).toBeUndefined()
  expect(outcomeOf('text')).toBeUndefined()
})

describe('a reply that stopped', () => {
  const unknown = { sent: 'unknown' as const, cause: 'Telegram answered 504: Gateway Timeout' }
  test('names the part, how it ended and why, the messages already sent with their ids, and the parts never tried', () => {
    const e = stopped({ outcome: unknown, part: 2, total: 4, sent: [100] })
    expect(e).toBeInstanceOf(SendOutcome)
    expect(e.outcome).toBe(unknown)
    expect(e.message).toBe(`part 2 of 4: ${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); sent so far: 1 message(s) (ids: 100); never tried: parts 3 to 4`)
    expect(stopped({ outcome: { sent: 'no', wait: 3, cause: 'c' }, part: 2, total: 3, sent: [], what: 'an album of 3 documents' }).message)
      .toBe('part 2 of 3 (an album of 3 documents): not sent; Telegram asks to wait 3 s (c); sent so far: none; never tried: part 3')
    expect(stopped({ outcome: unknown, part: 3, total: 3, sent: [1, 2] }).message)
      .toBe(`part 3 of 3: ${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); sent so far: 2 message(s) (ids: 1, 2); never tried: none`)
  })

  test('of one part says only how it ended, and that its buttons are kept when told', () => {
    expect(stopped({ outcome: unknown, part: 1, total: 1, sent: [] }).message).toBe(`${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout)`)
    expect(stopped({ outcome: unknown, part: 1, total: 1, sent: [], kept: true }).message)
      .toBe(`${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); its buttons are kept, so a press on them counts if it arrives`)
  })
})

describe('a file Telegram refused with a 400', () => {
  test('gives Telegram\'s description for a 400 whatever the method, and nothing for a 403, a 429, a 502 or a network error', async () => {
    const description = 'Bad Request: not enough rights to send animations to the chat'
    const refusal = await new Api('1:test', { apiRoot: await serve(json({ ok: false, error_code: 400, description })) })
      .sendAnimation(1, 'file-id').then(() => undefined, err => err)
    expect(refusal).toBeInstanceOf(GrammyError)
    expect(photoRefused(refusal)).toBe(description)
    expect(photoRefused(await sendError(await serve(json({ ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }))))).toBe('Bad Request: PHOTO_INVALID_DIMENSIONS')
    for (const [code, words] of [[403, 'Forbidden: bot was blocked by the user'], [429, 'Too Many Requests: retry after 7'], [502, 'Bad Gateway']] as const) {
      expect(photoRefused(await sendError(await serve(json({ ok: false, error_code: code, description: words }))))).toBeUndefined()
    }
    const dropped = await sendError(await serve(socket => socket.destroy()))
    expect(outcomeOf(dropped)?.sent).toBe('unknown')
    expect(photoRefused(dropped)).toBeUndefined()
    expect(photoRefused(new Error('Bad Request'))).toBeUndefined()
  })

  const ANIMATION = { route: 'animation' as const, description: 'Bad Request: not enough rights to send animations to the chat' }
  const PHOTO = { route: 'photo' as const, description: 'Bad Request: not enough rights to send photos to the chat' }

  test('a stop after two refusals names each, led by the route it refused, then the last call\'s own cause, after the verdict, and keeps the outcome\'s other keys', () => {
    const outcome = { sent: 'no' as const, wait: 3, cause: 'Telegram answered 429: Too Many Requests: retry after 3' }
    const e = stopped({ outcome, part: 2, total: 2, sent: [100], refusals: [ANIMATION], route: 'photo' })
    expect(e.message).toBe(`part 2 of 2: not sent; Telegram asks to wait 3 s (as an animation, Telegram answered 400: ${ANIMATION.description}; as a photo, Telegram answered 429: Too Many Requests: retry after 3); sent so far: 1 message(s) (ids: 100); never tried: none`)
    expect(e.outcome).toEqual({ sent: 'no', wait: 3, cause: `as an animation, Telegram answered 400: ${ANIMATION.description}; as a photo, Telegram answered 429: Too Many Requests: retry after 3` })
    const refusedTwice = stopped({ outcome: { sent: 'no', cause: `Telegram answered 400: ${PHOTO.description}` }, part: 1, total: 1, sent: [], refusals: [ANIMATION, PHOTO], route: 'document' })
    expect(refusedTwice.message).toBe(`not sent (as an animation, Telegram answered 400: ${ANIMATION.description}; as a photo, Telegram answered 400: ${PHOTO.description}; as a document, Telegram answered 400: ${PHOTO.description})`)
  })

  test('the verdict of such a stop whose last call is unknown comes before its cause, so the stall\'s reading finds it', () => {
    const e = stopped({ outcome: { sent: 'unknown', cause: 'Telegram answered 504: Gateway Timeout' }, part: 2, total: 2, sent: [100], refusals: [ANIMATION], route: 'photo', kept: true })
    expect(e.message).toBe(`part 2 of 2: ${UNKNOWN_SEND} (as an animation, Telegram answered 400: ${ANIMATION.description}; as a photo, Telegram answered 504: Gateway Timeout); sent so far: 1 message(s) (ids: 100); never tried: none; its buttons are kept, so a press on them counts if it arrives`)
    expect(inStall(e.message, 'then')).toStartWith('part 2 of 2: delivery unknown: Telegram has left this bot\'s sends unanswered since then;')
  })

  test('a stop names each file already sent in another form at the end of its own text, after the kept buttons\' words', () => {
    const unknown = { sent: 'unknown' as const, cause: 'Telegram answered 504: Gateway Timeout' }
    const e = stopped({ outcome: unknown, part: 3, total: 3, sent: [100, 101], kept: true, others: [{ id: 101, name: 'demo.gif', route: 'photo', refusals: [ANIMATION] }] })
    expect(e.message).toBe(`part 3 of 3: ${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); sent so far: 2 message(s) (ids: 100, 101); never tried: none; its buttons are kept, so a press on them counts if it arrives; went in another form: 101 demo.gif as a photo (as an animation, Telegram answered 400: ${ANIMATION.description})`)
    expect(stopped({ outcome: unknown, part: 2, total: 3, sent: [100], others: [] }).message).toBe(`part 2 of 3: ${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); sent so far: 1 message(s) (ids: 100); never tried: part 3`)
  })
})

describe('a photo Telegram refused', () => {
  test('reads as Telegram\'s words for a 400 alone: never for a 403, a 429, a 5xx or an error with no answer', async () => {
    const answered = async (code: number, description: string) =>
      sendError(await serve(json({ ok: false, error_code: code, description, ...(code === 429 ? { parameters: { retry_after: 7 } } : {}) })))
    expect(photoRefused(await answered(400, 'Bad Request: PHOTO_INVALID_DIMENSIONS'))).toBe('Bad Request: PHOTO_INVALID_DIMENSIONS')
    for (const [code, description] of [[403, 'Forbidden: bot was blocked by the user'], [429, 'Too Many Requests: retry after 7'], [502, 'Bad Gateway']] as const) {
      const err = await answered(code, description)
      expect(err).toBeInstanceOf(GrammyError)
      expect(photoRefused(err)).toBeUndefined()
    }
    const dropped = await sendError(await serve(socket => socket.destroy()))
    expect(dropped).toBeInstanceOf(HttpError)
    expect(photoRefused(dropped)).toBeUndefined()
    expect(photoRefused(new Error('Bad Request: PHOTO_INVALID_DIMENSIONS'))).toBeUndefined()
  })

  test('a stop\'s note of the images that went as documents ends its text, after the kept buttons\' words, each with its refusal or its size', () => {
    const others = [
      { id: 101, name: 'thin.png', route: 'image-document' as const, refusals: [{ route: 'photo' as const, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }] },
      { id: 102, name: 'big.png', route: 'image-document' as const, refusals: [], size: PHOTO_MAX_BYTES + 1 },
    ]
    const note = `; went in another form: 101 thin.png as a document (as a photo, Telegram answered 400: Bad Request: PHOTO_INVALID_DIMENSIONS), 102 big.png as a document (${PHOTO_MAX_BYTES + 1} bytes, over the ${PHOTO_MAX_BYTES} Telegram takes as a photo)`
    const unknown = { sent: 'unknown' as const, cause: 'Telegram answered 504: Gateway Timeout' }
    expect(stopped({ outcome: unknown, part: 3, total: 3, sent: [100, 101], kept: true, others }).message).toBe(
      `part 3 of 3: ${UNKNOWN_SEND} (Telegram answered 504: Gateway Timeout); sent so far: 2 message(s) (ids: 100, 101); never tried: none; its buttons are kept, so a press on them counts if it arrives${note}`)
    expect(stopped({ outcome: { sent: 'no', cause: 'c' }, part: 3, total: 3, sent: [100, 101], others }).message).toBe(
      `part 3 of 3: not sent (c); sent so far: 2 message(s) (ids: 100, 101); never tried: none${note}`)
  })

  test('the stall replaces the verdict of a stop whose cause names the photo\'s refusal and then the document\'s 504', () => {
    const cause = 'as a photo, Telegram answered 400: Bad Request: PHOTO_INVALID_DIMENSIONS; as a document, Telegram answered 504: Gateway Timeout'
    const e = stopped({ outcome: { sent: 'unknown', cause }, part: 2, total: 3, sent: [100] })
    const since = '2026-11-29T12:00:00.000Z'
    expect(inStall(e.message, since)).toBe(`part 2 of 3: ${stallVerdict(since)} (${cause}); sent so far: 1 message(s) (ids: 100); never tried: part 3`)
    // The photo's refusal and the document's own outcome, as the reply hands
    // them over, read the same.
    const refused = stopped({ outcome: { sent: 'unknown', cause: 'Telegram answered 504: Gateway Timeout' }, part: 2, total: 3, sent: [100], refusals: [{ route: 'photo', description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }], route: 'image-document' })
    expect(refused.message).toBe(e.message)
  })
})
