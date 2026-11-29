// How a file a reply sends goes to a person: as a photo, which Telegram
// compresses and shows inline, or as a document, the raw file, and the name
// the plugin gives the message it sends. The reply makes each file's choice
// once, before anything is sent, and the send, the memory of sent words and
// the stall's record all read that one choice, so they never disagree. To
// another bot every file goes as a document.
//
// Telegram takes a photo only within its limits: "The photo must be at most
// 10 MB in size. The photo's width and height must not exceed 10000 in total.
// Width and height ratio must be at most 20." (Bot API, sendPhoto), and
// refuses some for reasons it never publishes. The size is the one limit read
// before a send, so the choice takes it: an image over PHOTO_MAX_BYTES goes as
// a document from the start, since Telegram would refuse it as a photo only
// once its whole upload arrived. Every other refusal comes from Telegram
// itself, with a 400, and the reply then sends the same file once as a
// document in the photo's place, its choice and name turned to a document's
// before that send (server.ts).
//
// The server, the tests' stand-in for Telegram (fixtures/telegram-preload.ts)
// and the live check (live-check.ts) all read the rule here, so the stand-in
// cannot keep a bound the plugin has dropped. This file carries no
// dependencies beyond Node's.

import { basename, extname } from 'path'

// .jpg/.jpeg/.png/.gif/.webp go as photos; everything else goes as documents.
export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])

// The largest file Telegram takes as a photo, in bytes. TDLib's own constant
// for a photo (MAX_PHOTO_SIZE, td/telegram/files/FileLoaderUtils.cpp), 10 times
// 2 to the 20th, until the live check's edge search (bun live-check.ts --chat
// <chat id> --photo-edge) pins the size Telegram takes whose next byte it
// refuses.
export const PHOTO_MAX_BYTES = 10_485_760

// Whether a file of this size goes to a person as a photo: an image by its
// extension, in any case, no larger than PHOTO_MAX_BYTES.
export function asPhoto(path: string, size: number): boolean {
  return PHOTO_EXTS.has(extname(path).toLowerCase()) && size <= PHOTO_MAX_BYTES
}

// A file's message as the plugin names it: (photo: <name>) for one sent as a
// photo, (document: <name>) otherwise. A reaction or a press on the message
// quotes it, and the stall's record names a reply of files alone by it.
export function fileWords(path: string, photo: boolean): string {
  return `(${photo ? 'photo' : 'document'}: ${basename(path)})`
}
