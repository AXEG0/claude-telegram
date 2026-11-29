// What the tests' fixtures read of a Bot API call's body, shared by the
// stand-in for Telegram (telegram-preload.ts) and the live check's replay of
// Telegram (live-check-replay.ts), so both count an upload's bytes alike: the
// call's fields, and the byte count of each file it uploads. Also how a byte
// count in Telegram's saved words (live-check-telegram.json) is filled in.
// It sets up nothing when loaded, so either fixture can load it.
import { PHOTO_MAX_BYTES } from '../photo.ts'

// A call's fields, as text, and the byte count of each file it uploads, by
// the field that carries it. The body is read to its end, as Telegram reads
// it: a JSON body gives its fields, a multipart body its fields with each
// file as `file:<its name>`.
export async function requestFields(options?: RequestInit): Promise<{ fields: Record<string, unknown>; sizes: Record<string, number> }> {
  const body = options?.body
  if (body == null) return { fields: {}, sizes: {} }
  if (typeof body === 'string') return { fields: JSON.parse(body), sizes: {} }
  const chunks: Buffer[] = []
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk))
  return multipartFields(Buffer.concat(chunks), new Headers(options!.headers).get('content-type') ?? '')
}
// The fields of a multipart body as grammY writes it (payloadToMultipartItr in
// its payload.js): each part opens with `--<boundary>` and a line break, its
// headers end at an empty line, and `\r\n--<boundary>` ends it, `--` after the
// last one closing the body. A file's part names the file after `;filename=`,
// unquoted, to the end of its line (filePart there, which refuses only a line
// break in the name), so a name holding a `;` or opening with a quote is read
// whole. A field's text is its UTF-8 bytes as they are, as Telegram reads
// them, so a U+FEFF at a field's start stays: a live read kept the caption
// '\ufeffx' whole (the live check's caption-ufeff-start, 2026-11-26), which
// Response.formData() read as 'x'.
const FIELD_TEXT = new TextDecoder('utf-8', { ignoreBOM: true })
function multipartFields(body: Buffer, type: string): { fields: Record<string, unknown>; sizes: Record<string, number> } {
  const boundary = /;\s*boundary=("?)([^";]+)\1/.exec(type)?.[2]
  if (!boundary) throw new Error(`the test fixture finds no boundary in the content type ${JSON.stringify(type)}`)
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  // The body's first boundary has no line break before it.
  const whole = Buffer.concat([Buffer.from('\r\n'), body])
  const fields: Record<string, unknown> = {}
  const sizes: Record<string, number> = {}
  for (let at = whole.indexOf(delimiter); at !== -1;) {
    const start = at + delimiter.length
    if (whole.subarray(start, start + 2).toString() === '--') break
    const next = whole.indexOf(delimiter, start)
    if (next === -1) throw new Error('the test fixture finds no closing boundary in a multipart body')
    const part = whole.subarray(start + 2, next)
    const split = part.indexOf('\r\n\r\n')
    const head = split === -1 ? '' : part.subarray(0, split).toString()
    const name = /\bname="([^"]*)"/.exec(head)?.[1]
    if (name === undefined) throw new Error(`the test fixture finds no field name in a multipart part: ${JSON.stringify(head)}`)
    const file = /;filename=([^\r\n]*)/.exec(head)
    fields[name] = file ? `file:${file[1]}` : FIELD_TEXT.decode(part.subarray(split + 4))
    if (file) sizes[name] = part.length - split - 4
    at = next
  }
  return { fields, sizes }
}

// Telegram's words saved in live-check-telegram.json hold each byte count as
// a placeholder, never as its digits: {upload} for the byte count of the
// case's upload and {max} for PHOTO_MAX_BYTES (photo.ts). These are the words
// with both filled in; upload gives the upload's byte count, asked only when
// the words hold {upload}.
export function withCounts(words: string, upload: () => number): string {
  return words.replaceAll('{max}', String(PHOTO_MAX_BYTES)).replace(/\{upload\}/g, () => String(upload()))
}
