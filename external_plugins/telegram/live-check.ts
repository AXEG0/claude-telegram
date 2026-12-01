#!/usr/bin/env bun
// The live check: every rule for plain texts and captions that the tests'
// stand-in for Telegram (fixtures/telegram-preload.ts) keeps, its photo rules
// and its answer to an animation, run against Telegram itself and against the
// stand-in, naming each case where the two differ. The stand-in keeps a text
// and a caption by the plugin's own rule in bots.ts, so a case that differs in
// what is kept is a place where the plugin's rule and Telegram part. It
// refuses a photo over PHOTO_MAX_BYTES (photo.ts), and an upload of no bytes,
// in Telegram's words: the photo cases send a photo Telegram must take,
// photos at that bound and a byte over it, a .webp photo beside a PNG of the
// same pixels, and an empty document, each refusal kept with its code. Its
// animation cases send a GIF of twenty frames that moves and one of a single
// frame by sendAnimation, as the plugin sends a .gif, and read whether the
// answer holds an animation, or a document alone and its type.
// Rich messages, whose answers the stand-in also shapes, are not covered by
// these cases: --rich-breaks, below, reads them from Telegram alone.
//
//   TELEGRAM_LIVE_CHECK_TOKEN=<bot token> bun live-check.ts --chat <chat id> [--pace <ms>]
//   TELEGRAM_LIVE_CHECK_TOKEN=<bot token> bun live-check.ts --chat <chat id> [--pace <ms>] --photo-edge
//
// With --photo-edge it runs no case and no stand-in: it searches for the size
// Telegram takes as a photo whose next byte it refuses, which sets
// PHOTO_MAX_BYTES, up to the plugin's own 50MB cap (photoEdge, below). It
// exits 0 when it prints that size, and 2 when it settles nothing or refuses
// its arguments, always saying why.
//
//   TELEGRAM_LIVE_CHECK_TOKEN=<bot token> bun live-check.ts --chat <chat id> [--pace <ms>] --rich-breaks
//
// With --rich-breaks it runs no case and no stand-in, since the stand-in
// parses no Markdown: it sends each line-break shape of rich-breaks.ts as a
// rich message, as rich.ts's pass writes it, and each shape the pass changes
// once more as it went before the pass, and reads how Telegram parsed each
// from its answer (richBreaks, below). It exits 0 when every line the pass
// breaks comes back on its own line, each such shape as written before comes
// back joined, a <details> summary written across two lines comes back as the
// same one line in both forms, as Telegram shows every summary, and a shape
// the pass leaves because a <br> already breaks the line or a formula or
// picture stands as a block there comes back that way;
// 1 when any differs, or, before any call, when the pass changes a shape it
// should leave; and 2 when it could not run every shape or delete every
// message. A shape that differs is printed with Telegram's reading of each
// form, and one Telegram refused with each form's answer.
//
// The token comes only from TELEGRAM_LIVE_CHECK_TOKEN and the chat only from
// --chat, both named by the person running it: without either it refuses
// before any call. Every case first runs through the stand-in, in a process
// of its own that never sees the token (fixtures/live-check-stand-in.ts), and
// then through Telegram: each message goes to the chat silently, and each
// message Telegram took is deleted as soon as its case is read; a run that
// stops partway deletes what it took before it stops. Calls to Telegram go
// --pace milliseconds apart, 1000 unless set, as Telegram asks a bot to send
// a chat at most about one message a second, and a 429 waits out its
// retry_after and sends the call again. A call answered with a 5xx, or whose
// connection fails, stops the run, since Telegram may still have taken it;
// when that call was a send, it warns that one silent message it cannot name
// may be left in the chat. It prints one line for each case, the
// stand-in's answer beside Telegram's where they differ, and never any part
// of the token. It exits 0 when every case agrees, 1 when any differs, and 2
// when it refused, could not run every case, or could not delete a message.
// It is no test file, so `bun test` never runs it, and CI has no token for it.
import { Bot, InputFile } from 'grammy'
import { spawnSync } from 'child_process'
import { join } from 'path'
import { crc32, deflateSync } from 'zlib'
import { botTextPieces, telegramClean, telegramTrim } from './bots.ts'
import { PHOTO_MAX_BYTES } from './photo.ts'
import { richMarkdown, richTextPlain } from './rich.ts'
import { BREAK_SHAPES, passChanges, type BreakShape } from './rich-breaks.ts'

type Method = 'sendMessage' | 'sendPhoto' | 'sendDocument' | 'sendMediaGroup' | 'sendAnimation' | 'editMessageText' | 'editMessageCaption'
// A case sends its value as a text, a document's caption or the first
// caption of an album of two documents, or edits a message to it: a text
// edit edits a text message, or a document with `on: 'file'`; a caption edit
// edits a captioned document, or a text message with `on: 'text'`. A photo
// case sends its picture (pictureOf) as a photo, and `empty` sends a document
// of no bytes, each with no value. An animation case sends the GIF its value
// names (GIFS), with no caption.
export type Case = { name: string; method: Method; value: string; on?: 'text' | 'file'; empty?: true }
// What Telegram, or the stand-in, answered a case's call: a refusal and its
// description, its code kept for a photo case and an empty document, or the
// text, the caption or each album member's caption it kept (null for none),
// or, for a photo case, whether its answer holds a photo, or, for a text
// edit, that it took the edit, or, for an animation case, what its answer
// holds (animationSeen).
export type Seen = { refused: string; code?: number } | { photo: boolean } | { text: string | null } | { caption: string | null } | { captions: (string | null)[] } | { edited: true } | { animation: boolean } | { document: string | null }

const text = (name: string, value: string): Case => ({ name, method: 'sendMessage', value })
const caption = (name: string, value: string): Case => ({ name, method: 'sendDocument', value })
const album = (name: string, value: string): Case => ({ name, method: 'sendMediaGroup', value })
const animation = (name: string, gif: keyof typeof GIFS): Case => ({ name, method: 'sendAnimation', value: gif })
const textEdit = (name: string, value: string, on?: 'file'): Case => ({ name, method: 'editMessageText', value, ...(on ? { on } : {}) })
const captionEdit = (name: string, value: string, on?: 'text'): Case => ({ name, method: 'editMessageCaption', value, ...(on ? { on } : {}) })
const x = (n: number) => 'x'.repeat(n)
const lines = Array.from({ length: 25 }, () => 'l'.repeat(40)).join('\r\n')
// 1025 code points in 513 grapheme clusters: 512 pairs of 'x' and U+0301, then 'x'.
const combining = 'x\u0301'.repeat(512) + 'x'
// Each character a caption of nothing but it is checked with, by its name.
const ALONE: [string, string][] = [
  ['nbsp', '\u00a0'], ['u200b', '\u200b'], ['u0333', '\u0333'], ['u2000', '\u2000'], ['u2009', '\u2009'], ['u200a', '\u200a'],
  ['u200c', '\u200c'], ['u200d', '\u200d'], ['u200e', '\u200e'], ['u200f', '\u200f'], ['u202f', '\u202f'], ['u2800', '\u2800'],
  ['u3000', '\u3000'], ['ufeff', '\ufeff'], ['u2060', '\u2060'], ['nbsp-u200b', '\u00a0\u200b'], ['u1680', '\u1680'], ['u180e', '\u180e'],
  ['u2001', '\u2001'], ['u2002', '\u2002'], ['u2003', '\u2003'], ['u2004', '\u2004'], ['u2005', '\u2005'], ['u2006', '\u2006'],
  ['u2007', '\u2007'], ['u2008', '\u2008'], ['u205f', '\u205f'], ['ufffc', '\ufffc'], ['ue0000', '\u{e0000}'], ['ue0001', '\u{e0001}'],
  ['ue0020', '\u{e0020}'], ['ue0041', '\u{e0041}'], ['ue007f', '\u{e007f}'], ['ue0080', '\u{e0080}'],
  ['u0085-u009f', '\x85\x9f'], ['u200b-tab-u200b', '\u200b\t\u200b'],
]
// A long reply to another bot goes in the pieces botTextPieces cuts from the
// text as the rule keeps it: here a text with a tab at its first cut, which
// moves back off the space the tab becomes, and a carriage return at its
// second, each piece sent as a text of its own, which Telegram must keep as
// sent: 4,094, 4,096 and 100 characters.
const PIECES = botTextPieces(telegramTrim(x(4095) + '\t' + 'y'.repeat(4094) + '\r' + 'z'.repeat(100)))
// Each one-character entry of ALONE that is one of the rule's blank
// characters, which a bot's piece can start or end with: each at both ends of
// 'x', as text-nbsp-ends reads the no-break space.
const BLANK_ENDS = ALONE.filter(([name, value]) => name !== 'nbsp' && [...value].length === 1 && telegramClean(value) === value && telegramTrim(value) === '')

// The GIFs the animation cases send, built here with no dependency, every
// byte fixed, once per process: a 64 by 64 GIF89a with a global table of four
// colours, red, blue, black and white. The moving one loops forever (a
// NETSCAPE2.0 block) over twenty frames, 2 s in all, each a different
// picture: a blue square of 16 by 16 on red that comes in from the left four
// pixels a frame, its left edge at -16 in the first frame, which is all red;
// the still one is that first frame alone, with no loop block. Each frame has
// a graphic control block (left in place, a delay of 10 hundredths of a
// second, no transparent colour), an image descriptor of the whole screen with
// no table of its own, and its pixels, row by row, as LZW codes three bits
// wide (minimum code size 2), packed from the low bit into sub-blocks of 255
// bytes: a clear code and the codes of two pixels, each of any colour,
// repeated, then the end code. Once a third pixel code follows a clear, a
// decoder reads the next code four bits wide; with two, every code stays
// three bits wide and no table grows, the plain form every GIF decoder reads.
// So every frame is the same length, whatever its picture: the moving GIF is
// 46,745 bytes and the still one 2,361. Telegram keeps a GIF of one picture,
// and the check's earlier GIF of two one-colour frames of a tenth of a second
// each, as a GIF document, and took GIFs of twenty frames over 2 s that move
// as animations (a run of this check and sends beside it, 2026-11-29).
// The GIFs' side, in pixels, apart from the photo cases' SIDE below.
const GIF_SIDE = 64
// A frame's pixels, row by row, each the index of its colour in the table.
export type Frame = Uint8Array
// Frame k of the moving GIF.
export const squareFrame = (k: number): Frame => Uint8Array.from({ length: GIF_SIDE * GIF_SIDE }, (_, i) => {
  const [x, y] = [i % GIF_SIDE, Math.floor(i / GIF_SIDE)]
  return x >= 4 * k - 16 && x < 4 * k && y >= 24 && y < 40 ? 1 : 0
})
export const MOVING_FRAMES = 20
export function buildGif(frames: Frame[], loop: boolean): Uint8Array {
  const bytes: number[] = []
  const ascii = (s: string) => bytes.push(...[...s].map(ch => ch.charCodeAt(0)))
  const u16 = (n: number) => bytes.push(n & 0xff, n >> 8)
  ascii('GIF89a')
  u16(GIF_SIDE); u16(GIF_SIDE)
  bytes.push(0x91, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255)
  if (loop) { bytes.push(0x21, 0xff, 0x0b); ascii('NETSCAPE2.0'); bytes.push(0x03, 0x01, 0x00, 0x00, 0x00) }
  for (const pixels of frames) {
    bytes.push(0x21, 0xf9, 0x04, 0x04); u16(10); bytes.push(0x00, 0x00)
    bytes.push(0x2c); u16(0); u16(0); u16(GIF_SIDE); u16(GIF_SIDE); bytes.push(0x00)
    const packed: number[] = []
    let bits = 0, held = 0
    const code = (c: number) => {
      bits |= c << held
      held += 3
      for (; held >= 8; held -= 8) { packed.push(bits & 0xff); bits >>= 8 }
    }
    for (let i = 0; i < GIF_SIDE * GIF_SIDE; i += 2) { code(4); code(pixels[i]!); code(pixels[i + 1]!) }
    code(5)
    if (held) packed.push(bits & 0xff)
    bytes.push(2)
    for (let i = 0; i < packed.length; i += 255) {
      const part = packed.slice(i, i + 255)
      bytes.push(part.length, ...part)
    }
    bytes.push(0)
  }
  bytes.push(0x3b)
  return Uint8Array.from(bytes)
}
export const GIFS = {
  moving: buildGif(Array.from({ length: MOVING_FRAMES }, (_, k) => squareFrame(k)), true),
  still: buildGif([squareFrame(0)], false),
}

// The stand-in's rules for a text are the plugin's rule for a caption
// (telegramTrim in bots.ts): what it keeps of a text message, and its refusal
// of a text message, or a text edit, with nothing left, "message text is
// empty" for an empty text and "text must be non-empty" for any other; it
// refuses a text edit of a file and a caption edit of a text. Its rules for a
// caption are the plugin's own (telegramTrim, telegramClean and captionLength
// in bots.ts): what it keeps of a caption, sent with a file, with an album's
// first file or as an edit, none when nothing is left, and its refusal of a
// caption over 1024 code points once cleaned, sent or as an edit, each in
// Telegram's words. Each case reads one of them at an edge Telegram may draw
// elsewhere; the differences from Telegram that the rule itself names in
// bots.ts are left out. The stand-in answers an animation with a message
// holding the animation and its document, and a GIF of one picture sent as an
// animation with a GIF document alone, as Telegram does: the two cases at the
// end send the moving GIF and the still one by sendAnimation, as the plugin
// sends a .gif, and read what Telegram's answer holds.
export const CASES: Case[] = [
  text('text-ends', '  \n kept \n  '),
  text('text-inside', 'a \n b'),
  text('text-empty', ''),
  text('text-spaces-only', ' \n \n '),
  text('text-tab-ends', '\tx\t'),
  text('text-cr', 'a\rb'),
  text('text-control', 'a\x01b'),
  text('text-u2028', 'a\u2028b'),
  text('text-u0333', 'a\u0333b'),
  text('text-nbsp-ends', '\u00a0x\u00a0'),
  text('text-tabs-cr-only', ' \t\r '),
  text('text-nbsp-only', '\u00a0'),
  text('text-u200b-only', '\u200b'),
  ...PIECES.map((piece, i) => text(`text-bot-piece-${i + 1}`, piece)),
  text('text-lone-high-end', 'x\ud83d'),
  text('text-lone-low-start', '\ude00x'),
  ...BLANK_ENDS.map(([name, value]) => text(`text-${name}-ends`, value + 'x' + value)),
  text('text-u0301-start', '\u0301x'),
  text('text-ufe0f-start', '\ufe0fx'),
  text('text-u200e-u200f', 'a\u200e\u200fb'),
  text('text-u200e-cr-u200f', 'a\u200e\r\u200fb'),
  textEdit('text-edit-ends', ' \n edited \n '),
  textEdit('text-edit-spaces-only', ' \n '),
  textEdit('text-edit-tabs-cr-only', ' \t\r '),
  textEdit('text-edit-nbsp-only', '\u00a0'),
  textEdit('text-edit-u200b-only', '\u200b'),
  textEdit('text-edit-of-file', 'edited', 'file'),
  captionEdit('caption-edit-of-text', 'edited', 'text'),
  caption('caption-ends', ' \n x \n '),
  caption('caption-inside', 'a \n b'),
  caption('caption-spaces-only', ' \n '),
  caption('caption-tab-ends', '\tx\t'),
  caption('caption-tab-inside', 'a\tb'),
  caption('caption-control-ends', '\x01x\x01'),
  caption('caption-x00', 'a\x00b'),
  caption('caption-x01', 'a\x01b'),
  caption('caption-x0b', 'a\x0bb'),
  caption('caption-x0c', 'a\x0cb'),
  caption('caption-x1f', 'a\x1fb'),
  caption('caption-x7f', 'a\x7fb'),
  caption('caption-c1', 'a\x85b\x9fc'),
  caption('caption-lf', 'a\nb'),
  caption('caption-cr', 'a\rb'),
  caption('caption-u2027', 'a\u2027b'),
  caption('caption-u2028', 'a\u2028b'),
  caption('caption-u2029', 'a\u2029b'),
  caption('caption-u202a', 'a\u202ab'),
  caption('caption-u202b', 'a\u202bb'),
  caption('caption-u202e', 'a\u202eb'),
  caption('caption-u202f', 'a\u202fb'),
  caption('caption-u030a', 'a\u030ab'),
  caption('caption-u0333', 'a\u0333b'),
  caption('caption-u033f', 'a\u033fb'),
  caption('caption-u200b', 'a\u200bb'),
  caption('caption-u200e-u200f', 'a\u200e\u200fb'),
  caption('caption-u200e-cr-u200f', 'a\u200e\r\u200fb'),
  caption('caption-nbsp-ends', '\u00a0x\u00a0'),
  // Response.formData() drops a U+FEFF at a field's start, so the stand-in reads
  // an upload's fields as their bytes are, keeping this whole as Telegram does.
  caption('caption-ufeff-start', '\ufeffx'),
  caption('caption-tabs-cr-only', ' \t\r '),
  ...ALONE.map(([name, value]) => caption(`caption-only-${name}`, value)),
  caption('caption-1024-in-tabs', '\t' + x(1024) + '\t'),
  caption('caption-1024-and-cr', x(1024) + '\r'),
  caption('caption-1024-crlf-lines', lines),
  caption('caption-1024-emoji', '\u{1f600}'.repeat(1024)),
  caption('caption-1025-emoji', '\u{1f600}'.repeat(1025)),
  caption('caption-1025', x(1025)),
  caption('caption-nbsp-and-1024', '\u00a0' + x(1024)),
  caption('caption-1025-combining', combining),
  caption('caption-1025-nbsp', '\u00a0'.repeat(1025)),
  caption('caption-1500-tabs', '\t'.repeat(1500)),
  album('album-tab-ends', '\tx\t'),
  album('album-1025', x(1025)),
  captionEdit('caption-edit-ends', ' \n edited \n '),
  captionEdit('caption-edit-tab-ends', '\tedited\t'),
  captionEdit('caption-edit-tab-inside', 'a\tb'),
  captionEdit('caption-edit-c1', 'a\x85b\x9fc'),
  captionEdit('caption-edit-1024-emoji', '\u{1f600}'.repeat(1024)),
  captionEdit('caption-edit-1025-emoji', '\u{1f600}'.repeat(1025)),
  captionEdit('caption-edit-mixed', 'a\x00b\x0cc\u202ad\u202be\u030af\u0333g\u033fh\u2027i\u202fj\r'),
  captionEdit('caption-edit-tabs-cr-only', ' \t\r '),
  ...['nbsp', 'u200b', 'u0333', 'u2009', 'u200c', 'u202f', 'ufeff', 'u2060', 'ue0080', 'u0085-u009f', 'u200b-tab-u200b'].map(name =>
    captionEdit(`caption-edit-only-${name}`, ALONE.find(([n]) => n === name)![1])),
  // The photo cases and the empty document, then the animation cases, come
  // last, so a run that stops partway reaches them last. photo-control is a picture Telegram must take
  // as a photo, or the run settles nothing about size; the two edge cases,
  // at PHOTO_MAX_BYTES and a byte over it, differ only in that byte, so a
  // refusal of one and not the other is a refusal of its size; photo-webp
  // and photo-webp-png hold the same pixels, so a refusal of the WebP alone
  // is a refusal of its format. Telegram refuses an upload of no bytes
  // however it is sent, which the plugin's refusal of an empty file before
  // any send rests on.
  ...['photo-control', 'photo-at-bound', 'photo-over-bound', 'photo-webp', 'photo-webp-png'].map((name): Case => ({ name, method: 'sendPhoto', value: '' })),
  { name: 'document-empty', method: 'sendDocument', value: '', empty: true },
  // The animation cases: a GIF that moves and a GIF of one picture.
  animation('animation-gif', 'moving'),
  animation('animation-gif-still', 'still'),
]

// The photo cases' pictures. Every size case is a PNG of one width and
// height, 4096 by 4096 RGBA, inside every published limit (width plus height
// 8192, ratio 1): its first rows hold noise from a fixed seed and the rest
// are blank, compressed with zlib at level 6, the builder setting the noise
// rows from the size it measures, and a text chunk of tens of kilobytes at
// most makes up its last bytes. Its bytes are pixels any decoder must read,
// never a long chunk a decoder may skip. 4096 by 4096 RGBA holds up to 67 MB,
// past the plugin's own 50MB cap, so the edge search can rise as far as any
// file the plugin sends. The seed makes every build of a size the same bytes,
// in the stand-in's process and in Telegram's run alike.
export const SIDE = 4096
const ROW = SIDE * 4 + 1
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const TEXT_KEY = Buffer.from('Comment\0', 'latin1')
// The most bytes the text chunk's text takes.
export const TEXT_MAX = 40_000
function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  out.set(data, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length)
  return out
}
function header(width: number, height: number): Buffer {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width, 0)
  data.writeUInt32BE(height, 4)
  data[8] = 8 // bits per sample
  data[9] = 6 // RGBA
  return pngChunk('IHDR', data)
}
// The pixels of a size case with this many noise rows, as an IDAT chunk.
function noiseImage(rows: number): Buffer {
  const raw = Buffer.alloc(ROW * SIDE)
  let s = 0x2545f491
  for (let r = 0; r < rows; r++) {
    for (let at = r * ROW + 1; at < (r + 1) * ROW; at += 4) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5
      raw.writeInt32LE(s | 0, at)
    }
  }
  return pngChunk('IDAT', deflateSync(raw, { level: 6 }))
}
// The bytes of a size case around its pixels: signature, header, text chunk
// head and end.
const AROUND = PNG_SIGNATURE.length + 25 + 12 + TEXT_KEY.length + 12
// The compressed pixels of a size case of total bytes, whose text chunk then
// takes 0 to TEXT_MAX bytes of text.
function imageFor(total: number): Buffer {
  let rows = Math.max(0, Math.floor((total - AROUND - 80_000) / ROW))
  for (let tries = 0; tries < 40; tries++) {
    const image = noiseImage(rows)
    const room = total - AROUND - image.length
    if (room >= 0 && room <= TEXT_MAX) return image
    const next = room < 0 ? rows - Math.ceil(-room / (ROW - 100)) : rows + Math.floor((room - TEXT_MAX / 4) / (ROW + 100))
    if (next < 0 || next > SIDE || next === rows) break
    rows = next
  }
  throw new Error(`live-check: no ${SIDE} by ${SIDE} picture comes to ${total} bytes`)
}
const sized = (image: Buffer, total: number) => Buffer.concat([PNG_SIGNATURE, header(SIDE, SIDE), image,
  pngChunk('tEXt', Buffer.concat([TEXT_KEY, Buffer.alloc(total - AROUND - image.length, 0x78)])), pngChunk('IEND', new Uint8Array(0))])
// A size case of exactly total bytes.
export function sizePng(total: number): Buffer {
  return sized(imageFor(total), total)
}
// The edge pair: cases of total and total + 1 bytes from one compressed
// image, differing only in one byte of the text chunk.
export function sizePair(total: number): [Buffer, Buffer] {
  const image = imageFor(total)
  return [sized(image, total), sized(image, total + 1)]
}
// A PNG of 64 by 64 pixels of one colour: photo-webp's twin.
export function webpTwin(): Buffer {
  const raw = Buffer.alloc((64 * 4 + 1) * 64)
  for (let r = 0; r < 64; r++) for (let x = 0; x < 64; x++) raw.set([0x2a, 0x7f, 0xd4, 0xff], r * (64 * 4 + 1) + 1 + x * 4)
  return Buffer.concat([PNG_SIGNATURE, header(64, 64), pngChunk('IDAT', deflateSync(raw, { level: 6 })), pngChunk('IEND', new Uint8Array(0))])
}
// photo-webp's picture: the twin made once by libwebp's own encoder
// (`cwebp -lossless`, libwebp 1.5.0), its 44 bytes as the encoder wrote them,
// which libwebp's decoder, dwebp, reads back to the twin's pixels. Node has no
// WebP encoder, so the bytes are kept here as they are, never rebuilt.
export const WEBP_BYTES = Uint8Array.of(
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, // RIFF, 36 bytes after these 8, WEBP
  0x56, 0x50, 0x38, 0x4c, 0x17, 0x00, 0x00, 0x00, 0x2f, // a VP8L chunk of 23 bytes, from its signature byte
  0x3f, 0xc0, 0x0f, 0x00, 0x07, 0xd0, 0xbf, 0xaa, 0x94, 0xba, 0xff, 0x01,
  0x20, 0x21, 0xfc, 0x7f, 0xaf, 0x45, 0xf4, 0x3f, 0xf5, 0x03, 0x00) // the last byte pads the chunk to an even length
export const CONTROL_BYTES = 1_000_000
// The picture each photo case sends, under a name with its own extension,
// since the plugin uploads a file under its own name and Telegram reads its
// extension; each built once per process, the edge pair from one image.
const pictures = new Map<string, Buffer>()
// The bytes of the picture a photo case sends.
export function pictureBytes(name: string): Buffer {
  if (!pictures.has(name)) {
    if (name === 'photo-control') pictures.set(name, sizePng(CONTROL_BYTES))
    else if (name === 'photo-at-bound' || name === 'photo-over-bound') {
      const [at, over] = sizePair(PHOTO_MAX_BYTES)
      pictures.set('photo-at-bound', at).set('photo-over-bound', over)
    } else if (name === 'photo-webp') pictures.set(name, Buffer.from(WEBP_BYTES))
    else if (name === 'photo-webp-png') pictures.set(name, webpTwin())
    else throw new Error(`live-check: no picture for ${name}`)
  }
  return pictures.get(name)!
}
export function pictureOf(name: string): InputFile {
  return new InputFile(pictureBytes(name), name === 'photo-webp' ? 'live-check-photo.webp' : 'live-check.png')
}

// The text or caption of the message an edit case edits, which no case's
// value is kept as, so no edit answers "message is not modified".
const BASE = 'the message before its edit'
const FILE = new TextEncoder().encode('A file the live check sends and deletes.\n')
const file = () => new InputFile(FILE, 'live-check.txt')
// A GIF goes under the extension the plugin's own send of a GIF carries,
// since Telegram reads it.
const gifFile = (c: Case) => new InputFile(GIFS[c.value as keyof typeof GIFS], 'live-check.gif')
// What an animation case's answer, or the update it bridged, holds: an
// animation, which Telegram's answer holds beside its document, else a
// document alone with its type, as Telegram answers a GIF it keeps as a GIF
// document, else neither.
export function animationSeen(m: { animation?: unknown; document?: { mime_type?: string } } | undefined): Seen {
  if (m?.animation !== undefined) return { animation: true }
  if (m?.document !== undefined) return { document: m.document.mime_type ?? null }
  return { animation: false }
}

export type Raw = (method: string, payload: Record<string, unknown>) => Promise<any>
export type Run = {
  // The Bot API call, through grammY.
  raw: Raw
  // Where a case sends, and where it edits and deletes.
  sendTo: string | number
  editIn: string | number
  pace: number
  // Told each wait a 429 asks for.
  note?: (line: string) => void
  // Called once each case is read, before its messages are deleted.
  read?: (c: Case, seen: Seen) => void
}
// maybeLeft names the send a run stopped on when that send got no clean
// answer, a 5xx or a failed connection, so Telegram may have taken it and left
// one message the run could neither read nor delete.
export type Outcome = { cases: { name: string; seen: Seen }[]; stopped?: string; maybeLeft?: string; undeleted: number[] }

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type Asked = { ok: true; result: any } | { ok: false; description: string; code: number }
// The calls of a run: each goes run.pace milliseconds after the last, and a
// 429 waits out its retry_after and sends the call again. A failed connection
// or a 5xx is no answer about the case: Telegram may have taken the call, so
// it is thrown, and thrownBy names its method.
function asker(run: Pick<Run, 'raw' | 'pace' | 'note'>) {
  const state: { thrownBy?: string } = {}
  const ask = async (method: string, payload: Record<string, unknown>): Promise<Asked> => {
    state.thrownBy = undefined
    for (;;) {
      await pause(run.pace)
      try {
        return { ok: true, result: await run.raw(method, payload) }
      } catch (err) {
        const e = err as { error_code?: number; description?: string; parameters?: { retry_after?: number } }
        if (typeof e?.error_code !== 'number' || typeof e.description !== 'string' || e.error_code >= 500) {
          state.thrownBy = method
          throw err
        }
        const wait = e.parameters?.retry_after
        if (e.error_code === 429 && typeof wait === 'number') {
          run.note?.(`Telegram asks to wait ${wait} s before ${method}; waiting`)
          await pause(wait * 1000)
          continue
        }
        return { ok: false, description: e.description, code: e.error_code }
      }
    }
  }
  return { ask, state }
}

// Runs each case in turn, and deletes each message Telegram took once its
// case is read. A run that stops partway, on a call that got no clean answer
// or a message an edit case could not send, deletes every message
// still undeleted before it returns. The outcome names each message it could
// not delete.
export async function runCases(run: Run): Promise<Outcome> {
  // The method of the call whose failure stopped the run, if one did, in
  // state.thrownBy.
  const { ask, state } = asker(run)
  const taken = new Set<number>()
  const took = (result: any) => {
    for (const m of Array.isArray(result) ? result : [result]) if (typeof m?.message_id === 'number') taken.add(m.message_id)
  }
  const undeleted: number[] = []
  const remove = async () => {
    for (const id of [...taken]) {
      taken.delete(id)
      let gone = false
      try { gone = (await ask('deleteMessage', { chat_id: run.editIn, message_id: id })).ok } catch {}
      if (!gone) undeleted.push(id)
    }
  }
  const cases: Outcome['cases'] = []
  try {
    for (const c of CASES) {
      let target: number | undefined
      if (c.method === 'editMessageText' || c.method === 'editMessageCaption') {
        const ofText = c.method === 'editMessageText' ? c.on !== 'file' : c.on === 'text'
        const base = ofText
          ? await ask('sendMessage', { chat_id: run.sendTo, text: BASE, disable_notification: true })
          : await ask('sendDocument', { chat_id: run.sendTo, document: file(), caption: BASE, disable_notification: true })
        if (!base.ok) throw new Error(`the message ${c.name} edits was refused: ${base.description}`)
        took(base.result)
        target = (base.result as { message_id: number }).message_id
      }
      const a = c.method === 'sendPhoto' ? await ask(c.method, { chat_id: run.sendTo, photo: pictureOf(c.name), disable_notification: true })
        : c.empty ? await ask(c.method, { chat_id: run.sendTo, document: new InputFile(new Uint8Array(0), 'live-check.txt'), disable_notification: true })
        : c.method === 'sendMessage' ? await ask(c.method, { chat_id: run.sendTo, text: c.value, disable_notification: true })
        : c.method === 'sendDocument' ? await ask(c.method, { chat_id: run.sendTo, document: file(), caption: c.value, disable_notification: true })
        : c.method === 'sendMediaGroup' ? await ask(c.method, { chat_id: run.sendTo, disable_notification: true, media: [
            { type: 'document', media: file(), caption: c.value }, { type: 'document', media: file() }] })
        : c.method === 'sendAnimation' ? await ask(c.method, { chat_id: run.sendTo, animation: gifFile(c), disable_notification: true })
        : c.method === 'editMessageText' ? await ask(c.method, { chat_id: run.editIn, message_id: target, text: c.value })
        : await ask(c.method, { chat_id: run.editIn, message_id: target, caption: c.value })
      let seen: Seen
      // Only a photo case and the empty document keep a refusal's code, so no
      // saved answer of another case changes.
      if (!a.ok) seen = c.method === 'sendPhoto' || c.empty ? { refused: a.description, code: a.code } : { refused: a.description }
      else {
        if (c.method.startsWith('send')) took(a.result)
        const r = a.result
        seen = c.method === 'sendPhoto' ? { photo: Array.isArray(r.photo) }
          : c.method === 'sendMessage' ? { text: r.text ?? null }
          : c.method === 'sendMediaGroup' ? { captions: (r as any[]).map(m => m.caption ?? null) }
          : c.method === 'sendAnimation' ? animationSeen(r)
          : c.method === 'editMessageText' || r === true ? { edited: true }
          : { caption: r.caption ?? null }
      }
      cases.push({ name: c.name, seen })
      run.read?.(c, seen)
      await remove()
    }
    return { cases, undeleted }
  } catch (err) {
    const maybeLeft = state.thrownBy?.startsWith('send') ? state.thrownBy : undefined
    return { cases, stopped: err instanceof Error ? err.message : String(err), ...(maybeLeft ? { maybeLeft } : {}), undeleted }
  } finally {
    await remove()
  }
}

// A text as a line can show it: quoted, each character outside printable
// ASCII escaped, and a run of more than eight of one character written once
// with its count.
export function quote(s: string): string {
  const one = (ch: string) => {
    if (ch === '"' || ch === '\\') return '\\' + ch
    if (ch === '\n') return '\\n'
    if (ch === '\t') return '\\t'
    if (ch === '\r') return '\\r'
    const cp = ch.codePointAt(0)!
    if (cp >= 0x20 && cp < 0x7f) return ch
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`
  }
  const chars = [...s]
  let out = ''
  for (let i = 0; i < chars.length;) {
    let j = i
    while (j < chars.length && chars[j] === chars[i]) j++
    out += j - i > 8 ? `{${one(chars[i]!)}\u00d7${j - i}}` : chars.slice(i, j).map(one).join('')
    i = j
  }
  return `"${out}"`
}
export function show(seen: Seen): string {
  if ('refused' in seen) return seen.code !== undefined ? `refused ${seen.code}: ${seen.refused}` : `refused: ${seen.refused}`
  if ('photo' in seen) return seen.photo ? 'photo' : 'no photo'
  if ('text' in seen) return seen.text === null ? 'no text' : `text ${quote(seen.text)}`
  if ('caption' in seen) return seen.caption === null ? 'no caption' : `caption ${quote(seen.caption)}`
  if ('captions' in seen) return `captions [${seen.captions.map(c => c === null ? 'none' : quote(c)).join(', ')}]`
  if ('animation' in seen) return seen.animation ? 'animation' : 'no animation or document'
  if ('document' in seen) return seen.document === null ? 'document of no type' : `document ${seen.document}`
  return 'edited'
}

// The plugin's own cap on a file it sends, 50MB (MAX_ATTACHMENT_BYTES in
// server.ts): the edge search sends nothing larger.
export const PLUGIN_CAP = 50 * 1024 * 1024
export type EdgeRun = Pick<Run, 'raw' | 'sendTo' | 'editIn' | 'pace'> & {
  // Its progress and its result, and why it settles nothing.
  say: (line: string) => void
  warn: (line: string) => void
  // The size cases, sizePng and sizePair unless a test gives its own.
  build?: (size: number) => Uint8Array
  pair?: (size: number) => [Uint8Array, Uint8Array]
}
class Unsettled extends Error {}
// The edge search: the size Telegram takes as a photo whose next byte it
// refuses, which sets PHOTO_MAX_BYTES (photo.ts). It sends photo-control's
// size first, and settles nothing unless Telegram takes it as a photo. It then
// sends 10,000,000 and 10,485,761 bytes, the strict reading of "10 MB" and a
// byte past TDLib's constant. While the smaller is refused, it becomes the
// larger and a new smaller sits halfway down to the control's size; while the
// larger is taken, it becomes the smaller and a new larger sits twice as far
// above it, up to the plugin's own cap, where a taken case is sent once more
// and, taken again, is the bound. Short of the cap, it halves the gap until a
// taken case and a refused case sit one byte apart, builds those two from one
// compressed image and sends them once more: when they answer as before, it
// prints the size taken as the bound with the refusal's code and words. Each
// case goes silently and each message Telegram took is deleted once read. It
// settles nothing, naming why, on a 5xx or a failed connection, a take whose
// answer holds no photo (once its message is deleted), a message it could not
// delete, or a case answering otherwise on its second send. It returns the
// exit: 0 with a bound printed, 2 when it settles nothing.
export async function photoEdge(run: EdgeRun): Promise<number> {
  const { ask } = asker({ raw: run.raw, pace: run.pace, note: run.say })
  const build = run.build ?? sizePng
  const pairOf = run.pair ?? sizePair
  type Answer = { taken: true } | { taken: false; refusal: string }
  const shown = (a: Answer) => a.taken ? 'photo' : `refused ${a.refusal}`
  const send = async (size: number, bytes: Uint8Array): Promise<Answer> => {
    let a: Asked
    try {
      a = await ask('sendPhoto', { chat_id: run.sendTo, photo: new InputFile(bytes, 'live-check.png'), disable_notification: true })
    } catch (err) {
      throw new Unsettled(`the photo of ${size} bytes got no clean answer (${err instanceof Error ? err.message : err}), so Telegram may have taken it: one silent message it cannot name may be left in the chat; delete it by hand`)
    }
    if (!a.ok) {
      const answer: Answer = { taken: false, refusal: `${a.code}: ${a.description}` }
      run.say(`photo-edge: ${size} bytes: ${shown(answer)}`)
      return answer
    }
    const id = a.result?.message_id
    let gone = false
    try { gone = typeof id === 'number' && (await ask('deleteMessage', { chat_id: run.editIn, message_id: id })).ok } catch {}
    if (!gone) throw new Unsettled(`the message ${id} Telegram took for ${size} bytes could not be deleted; delete it by hand`)
    if (!Array.isArray(a.result.photo)) {
      const holds = ['document', 'animation', 'sticker', 'video', 'text'].find(k => a.result[k] !== undefined) ?? 'no kind it reads'
      throw new Unsettled(`Telegram took ${size} bytes with no photo in its answer, its message holding ${holds === 'no kind it reads' ? holds : `a ${holds}`}, so the answer cannot be read as the size`)
    }
    run.say(`photo-edge: ${size} bytes: photo`)
    return { taken: true }
  }
  try {
    if (!(await send(CONTROL_BYTES, build(CONTROL_BYTES))).taken) {
      throw new Unsettled(`Telegram did not take the control of ${CONTROL_BYTES} bytes as a photo`)
    }
    let lo = 10_000_000, hi = 10_485_761
    let loAnswer = await send(lo, build(lo))
    let hiAnswer = await send(hi, build(hi))
    while (!loAnswer.taken) {
      if (lo <= CONTROL_BYTES) throw new Unsettled(`Telegram refused the control's size of ${CONTROL_BYTES} bytes, which it took at first`)
      hi = lo
      hiAnswer = loAnswer
      lo = Math.floor((lo + CONTROL_BYTES) / 2)
      loAnswer = await send(lo, build(lo))
    }
    while (hiAnswer.taken) {
      if (hi >= PLUGIN_CAP) {
        const again = await send(PLUGIN_CAP, build(PLUGIN_CAP))
        if (!again.taken) throw new Unsettled(`the case at the plugin's own cap, ${PLUGIN_CAP} bytes, taken as a photo at first, was ${shown(again)} on its second send`)
        run.say(`photo-edge: the bound is ${PLUGIN_CAP} bytes, the plugin's own cap: Telegram took it as a photo twice, and the plugin sends no larger file`)
        return 0
      }
      const gap = hi - lo
      lo = hi
      hi = Math.min(hi + 2 * gap, PLUGIN_CAP)
      hiAnswer = await send(hi, build(hi))
    }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      const answer = await send(mid, build(mid))
      if (answer.taken) lo = mid
      else hi = mid
    }
    const [atBytes, overBytes] = pairOf(lo)
    const at = await send(lo, atBytes)
    const over = await send(lo + 1, overBytes)
    if (!at.taken || over.taken) {
      throw new Unsettled(`the final pair answered otherwise on its second send: ${lo} bytes ${shown(at)}, ${lo + 1} bytes ${shown(over)}`)
    }
    run.say(`photo-edge: the bound is ${lo} bytes: Telegram takes ${lo} bytes as a photo and refuses ${lo + 1} bytes, ${shown(over)}`)
    return 0
  } catch (err) {
    if (!(err instanceof Unsettled)) throw err
    run.warn(`live-check: the photo edge search settles nothing: ${err.message}`)
    return 2
  }
}

// Each piece of rich text Telegram's reading of a rich message holds, in
// order, at any depth of its blocks: its plain text, line breaks kept. A
// block's text sits under text, a details block's summary under summary, and
// a caption's text and credit under caption and credit (Bot API, Rich
// messages), so each is read; a caption that holds a text and a credit is
// walked. A piece with no text of its own, such as an anchor, reads as
// nothing, so it never hides the text around it.
const TEXT_FIELDS = new Set(['text', 'summary', 'caption', 'credit'])
export function readingTexts(blocks: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x)
      return
    }
    if (!v || typeof v !== 'object') return
    for (const [key, x] of Object.entries(v)) {
      const richText = typeof x === 'string' || Array.isArray(x) || (!!x && typeof x === 'object' && 'type' in x)
      if (TEXT_FIELDS.has(key) && richText) out.push(plainOf(x))
      else walk(x)
    }
  }
  walk(blocks)
  return out
}
function plainOf(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(plainOf).join('')
  if (!v || typeof v !== 'object') return ''
  return 'text' in v ? plainOf((v as { text?: unknown }).text) : richTextPlain(v) ?? ''
}
const breaksIn = (texts: string[]) => texts.join('').split('\n').length - 1
// What a reader sees of the texts, line breaks and spacing aside.
const seenAs = (texts: string[]) => texts.map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ')

// The verdict on one shape, from Telegram's reading of what was sent: the
// blocks of the pass's form, and, for a shape the pass changes, of the form
// before it. ok is undefined for a shape whose reading is only shown.
export function judgeBreaks(shape: BreakShape, added: number, pass: unknown, before?: unknown): { ok: boolean | undefined; line: string } {
  const texts = readingTexts(pass)
  const types = Array.isArray(pass) ? pass.map(b => (b as { type?: unknown })?.type) : []
  const shown = `${types.length} block(s) ${JSON.stringify(types)}, text ${texts.map(quote).join(' | ')}`
  if (shape.judge === 'shown') return { ok: undefined, line: shown }
  if (shape.judge === 'br') {
    const lines = texts.length === 1 ? texts[0]!.split('\n').map(l => l.trim()) : []
    return { ok: lines.length === 2 && lines.every(Boolean), line: `one line break at the <br> wanted; ${shown}` }
  }
  if (shape.judge === 'block') {
    const ends = Array.isArray(pass) && pass.length === 3 ? [readingTexts([pass[0]]), readingTexts([pass[2]])].map(seenAs) : []
    const ok = ends.length === 2 && types[0] === 'paragraph' && types[2] === 'paragraph' && types[1] !== 'paragraph' &&
      ends[0] === 'intro' && ends[1] === 'after'
    return { ok, line: `a block of its own between the two lines wanted; ${shown}` }
  }
  const beforeTexts = readingTexts(before)
  // A shape Telegram shows on one line whatever is sent, a <details> summary:
  // both forms read the same, character for character, so a space the pass
  // adds there shows, and no line breaks.
  if (shape.judge === 'one-line') {
    const ok = texts.length > 0 && JSON.stringify(texts) === JSON.stringify(beforeTexts) && breaksIn(texts) === 0
    return { ok, line: `the same one line in both forms wanted; with the pass ${texts.map(quote).join(' | ')}, before it ${beforeTexts.map(quote).join(' | ')}` }
  }
  const got = breaksIn(texts) - breaksIn(beforeTexts)
  const same = seenAs(texts) === seenAs(beforeTexts)
  return {
    ok: got === added && same,
    line: `${added} line break(s) added by the pass, ${got} read (${breaksIn(texts)} with the pass, ${breaksIn(beforeTexts)} before it)` +
      `${same ? '' : `; the text differs besides: ${quote(seenAs(texts))} against ${quote(seenAs(beforeTexts))}`}`,
  }
}

// Each form's answer to a shape one of whose forms Telegram refused: the
// pass's form and the form before it, or the form a shape the pass leaves
// went in. An edit whose first form was refused sent no edit.
type Form = { blocks: unknown } | { refused: string }
const answerOf = (f: Form) => 'refused' in f ? `refused ${f.refused}` : 'taken'
function refusals(shape: BreakShape, pass: Form, earlier: Form | undefined): string {
  if (earlier === undefined) return answerOf(pass)
  if (shape.edit && 'refused' in earlier) return `before the pass ${answerOf(earlier)}, so the pass's edit was not sent`
  return `with the pass ${answerOf(pass)}; before it ${answerOf(earlier)}`
}

export type BreakRun = Pick<Run, 'raw' | 'sendTo' | 'editIn' | 'pace'> & {
  say: (line: string) => void
  warn: (line: string) => void
  // The pass's form of a text, and with breaks false the form before it:
  // richMarkdown unless a test gives its own.
  render?: (md: string, breaks: boolean) => string
}
// The line-break mode: each shape of rich-breaks.ts, as the pass writes it,
// and each shape the pass changes as it went before the pass, sent silently
// as rich messages (an edit shape's pass form as an edit of its earlier form),
// each read from Telegram's answer and judged (judgeBreaks), and each message
// deleted once read. Before any call it checks that the pass leaves byte for
// byte every shape it should leave and changes every shape it should change,
// and returns 1 when it does not. It returns 0 when every judged shape holds,
// 1 when any differs, and 2 when a call got no clean answer or a message
// could not be deleted.
export async function richBreaks(run: BreakRun): Promise<number> {
  const render = run.render ?? richMarkdown
  const wrong = BREAK_SHAPES.filter(s => (render(s.md, true) === render(s.md, false)) === passChanges(s))
  if (wrong.length) {
    run.warn(`live-check: the pass ${wrong.map(s => passChanges(s) ? `leaves ${s.name}, which it should change` : `changes ${s.name}, which it should leave`).join('; ')}; nothing was sent`)
    return 1
  }
  const { ask, state } = asker({ raw: run.raw, pace: run.pace, note: run.say })
  const taken = new Set<number>()
  const undeleted: number[] = []
  const remove = async () => {
    for (const id of [...taken]) {
      taken.delete(id)
      let gone = false
      try { gone = (await ask('deleteMessage', { chat_id: run.editIn, message_id: id })).ok } catch {}
      if (!gone) undeleted.push(id)
    }
  }
  // Sends one form, or edits message to it, and returns Telegram's blocks,
  // or its refusal.
  const send = async (markdown: string, message?: number): Promise<{ blocks: unknown } | { refused: string }> => {
    const a = message === undefined
      ? await ask('sendRichMessage', { chat_id: run.sendTo, rich_message: { markdown }, disable_notification: true })
      : await ask('editMessageText', { chat_id: run.editIn, message_id: message, rich_message: { markdown } })
    if (!a.ok) return { refused: `${a.code}: ${a.description}` }
    if (message === undefined && typeof a.result?.message_id === 'number') taken.add(a.result.message_id)
    return { blocks: a.result?.rich_message?.blocks }
  }
  const differ: string[] = []
  let done = 0
  try {
    for (const shape of BREAK_SHAPES) {
      const passed = render(shape.md, true)
      const before = render(shape.md, false)
      const added = (passed.length - before.length) / 2
      let pass: { blocks: unknown } | { refused: string }
      let earlier: { blocks: unknown } | { refused: string } | undefined
      if (!passChanges(shape)) pass = await send(passed)
      else if (shape.edit) {
        earlier = await send(before)
        const id = [...taken].at(-1)
        pass = 'blocks' in earlier && id !== undefined ? await send(passed, id) : earlier
      } else {
        earlier = await send(before)
        await remove()
        pass = await send(passed)
      }
      await remove()
      done++
      // A refusal names each form's answer, so a refusal the pass brings is
      // told from one of the shape as written.
      if ('refused' in pass || (earlier && 'refused' in earlier)) {
        differ.push(shape.name)
        run.say(`DIFFERS  ${shape.name}: ${refusals(shape, pass, earlier)}`)
        continue
      }
      const verdict = judgeBreaks(shape, added, (pass as { blocks: unknown }).blocks, earlier && (earlier as { blocks: unknown }).blocks)
      if (verdict.ok === false) differ.push(shape.name)
      run.say(`${verdict.ok === undefined ? 'shown   ' : verdict.ok ? 'ok      ' : 'DIFFERS '} ${shape.name}: ${verdict.line}`)
      // A shape that differs is printed with Telegram's reading of each form,
      // so its case is read in the log.
      if (verdict.ok === false) {
        run.say(`         with the pass, Telegram read: ${JSON.stringify((pass as { blocks: unknown }).blocks)}`)
        if (earlier) run.say(`         before it, Telegram read: ${JSON.stringify((earlier as { blocks: unknown }).blocks)}`)
      }
    }
  } catch (err) {
    await remove()
    run.warn(`live-check: the line-break run stopped after ${done} of ${BREAK_SHAPES.length} shapes: ${err instanceof Error ? err.message : err}`)
    if (state.thrownBy?.startsWith('send')) run.warn(`live-check: the ${state.thrownBy} it stopped on got no clean answer, so Telegram may have taken it: one silent message it cannot name may be left in the chat; delete it by hand`)
    if (undeleted.length) run.warn(`live-check: ${undeleted.length} messages it sent could not be deleted: ${undeleted.join(', ')}`)
    return 2
  }
  const judged = BREAK_SHAPES.filter(s => s.judge !== 'shown').length
  run.say(`${judged - differ.length} of ${judged} judged shapes hold` + (differ.length ? `; ${differ.length} differ: ${differ.join(', ')}` : ''))
  if (undeleted.length) {
    run.warn(`live-check: ${undeleted.length} messages it sent could not be deleted: ${undeleted.join(', ')}`)
    return 2
  }
  return differ.length ? 1 : 0
}

// Every part of a token a line could hold: the whole, the bot's id before
// its colon and the secret after it.
function masker(token: string): (line: string) => string {
  const parts = [token, ...token.split(':')].filter(p => p.length >= 4).sort((a, b) => b.length - a.length)
  return line => parts.reduce((l, p) => l.split(p).join('<token>'), line)
}

const USAGE = 'usage: TELEGRAM_LIVE_CHECK_TOKEN=<bot token> bun live-check.ts --chat <chat id> [--pace <ms>] [--photo-edge] [--rich-breaks]'

async function main(): Promise<number> {
  const token = process.env.TELEGRAM_LIVE_CHECK_TOKEN ?? ''
  const mask = masker(token)
  // Its own output, not the server's, so it writes to its own stdout and stderr.
  const say = (line: string) => { process.stdout.write(mask(line) + '\n') }
  const warn = (line: string) => { process.stderr.write(mask(line) + '\n') }
  const args = process.argv.slice(2)
  let chat: string | undefined
  let pace = 1000
  // --photo-edge and --rich-breaks are bare flags; every other option takes a
  // value.
  let edge = false
  let breaks = false
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--photo-edge') { edge = true; i--; continue }
    if (args[i] === '--rich-breaks') { breaks = true; i--; continue }
    const [flag, value] = [args[i], args[i + 1]]
    if (flag === '--chat' && value !== undefined && /^(-?\d+|@\w+)$/.test(value)) chat = value
    else if (flag === '--pace' && value !== undefined && /^\d+$/.test(value)) pace = Number(value)
    else { warn(`live-check: ${flag} ${value ?? ''} is not an option it takes; nothing was sent\n${USAGE}`); return 2 }
  }
  if (!token) { warn(`live-check: no token: set TELEGRAM_LIVE_CHECK_TOKEN to the bot's token; nothing was sent\n${USAGE}`); return 2 }
  if (!chat) { warn(`live-check: no chat: name it with --chat; nothing was sent\n${USAGE}`); return 2 }
  if (edge && breaks) { warn(`live-check: --photo-edge and --rich-breaks are two runs; name one; nothing was sent\n${USAGE}`); return 2 }
  // The line-break mode compares nothing with the stand-in, so it runs none.
  if (breaks) {
    const bot = new Bot(token)
    const target = /^-?\d+$/.test(chat) ? Number(chat) : chat
    return richBreaks({ raw: (method, payload) => (bot.api.raw as any)[method](payload), sendTo: target, editIn: target, pace, say, warn })
  }
  // The edge search compares nothing, so it runs no stand-in.
  if (edge) {
    const bot = new Bot(token)
    const target = /^-?\d+$/.test(chat) ? Number(chat) : chat
    return photoEdge({ raw: (method, payload) => (bot.api.raw as any)[method](payload), sendTo: target, editIn: target, pace, say, warn })
  }

  // The stand-in's run, in a process of its own whose environment holds
  // nothing of this one's but where programs and the temp folder are.
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', 'TMPDIR']) if (process.env[name] !== undefined) env[name] = process.env[name]!
  const child = spawnSync(process.execPath, [join(import.meta.dir, 'fixtures', 'live-check-stand-in.ts')], { env, encoding: 'utf8', timeout: 120_000 })
  let stand: { cases: { name: string; seen: Seen; bridged?: Seen }[] }
  try {
    if (child.status !== 0) throw new Error(`it exited ${child.status ?? child.signal}`)
    stand = JSON.parse(child.stdout)
  } catch (err) {
    warn(`live-check: the stand-in's run failed (${err instanceof Error ? err.message : err}); nothing was sent\n${child.stderr ?? ''}`)
    return 2
  }

  const bot = new Bot(token)
  const target = /^-?\d+$/.test(chat) ? Number(chat) : chat
  const live = await runCases({ raw: (method, payload) => (bot.api.raw as any)[method](payload), sendTo: target, editIn: target, pace, note: say })
  const same = (a: Seen | undefined, b: Seen | undefined) => JSON.stringify(a) === JSON.stringify(b)
  const differ: string[] = []
  for (const { name, seen } of live.cases) {
    const s = stand.cases.find(c => c.name === name)
    const bridgedDiffers = s?.bridged !== undefined && !same(seen, s.bridged)
    if (s && same(seen, s.seen) && !bridgedDiffers) { say(`same     ${name}: ${show(seen)}`); continue }
    differ.push(name)
    say(`DIFFERS  ${name}: Telegram ${show(seen)}; the stand-in ${s ? show(s.seen) : 'ran no such case'}` +
      (bridgedDiffers ? `; the update it bridged ${show(s!.bridged!)}` : ''))
  }
  say(`${live.cases.length - differ.length} of ${CASES.length} cases agree` + (differ.length ? `; ${differ.length} differ: ${differ.join(', ')}` : ''))
  if (live.stopped !== undefined) warn(`live-check: the run stopped after ${live.cases.length} of ${CASES.length} cases: ${live.stopped}`)
  if (live.maybeLeft !== undefined) warn(`live-check: the ${live.maybeLeft} it stopped on got no clean answer, so Telegram may have taken it: one silent message it cannot name may be left in the chat; delete it by hand`)
  if (live.undeleted.length) warn(`live-check: ${live.undeleted.length} messages it sent could not be deleted: ${live.undeleted.join(', ')}`)
  if (live.stopped !== undefined || live.undeleted.length) return 2
  return differ.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main()
