// How a file a reply sends goes to a person: as a photo, which Telegram
// compresses and shows inline, or as a document, the raw file, and the name
// the plugin gives the message it sends. The reply makes each file's choice
// once, before anything is sent, and the send, the memory of sent words and
// the stall's record all read that one choice, so they never disagree. To
// another bot every file goes as a document.
//
// This file carries no dependencies beyond Node's.

import { basename, extname } from 'path'

// .jpg/.jpeg/.png/.gif/.webp go as photos; everything else goes as documents.
export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])

// Whether a file goes to a person as a photo, by its extension in any case.
export function asPhoto(path: string): boolean {
  return PHOTO_EXTS.has(extname(path).toLowerCase())
}

// A file's message as the plugin names it: (photo: <name>) for one sent as a
// photo, (document: <name>) otherwise. A reaction or a press on the message
// quotes it, and the stall's record names a reply of files alone by it.
export function fileWords(path: string, photo: boolean): string {
  return `(${photo ? 'photo' : 'document'}: ${basename(path)})`
}
