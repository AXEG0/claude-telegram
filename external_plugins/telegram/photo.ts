// How each file of a reply to a person or a group goes: its route, made once
// before any send and read by everything that names the message, and the
// route it takes once more after Telegram refuses it with a 400.
//
// .jpg/.jpeg/.png/.webp go as photos (Telegram compresses + shows inline); a
// .gif goes as an animation, which Telegram plays, where a photo of it shows
// its first frame alone, though one Telegram does not take as moving, such as
// a GIF of one picture, arrives as a GIF file; everything else goes as a
// document (raw file, no compression). To another bot every file goes as a
// document.
//
// Telegram takes a photo only within its limits: "The photo must be at most
// 10 MB in size. The photo's width and height must not exceed 10000 in total.
// Width and height ratio must be at most 20." (Bot API, sendPhoto), and
// refuses some for reasons it never publishes. The size is the one limit read
// before a send, so the route takes it: an image over PHOTO_MAX_BYTES goes as
// a document from the start, since Telegram would refuse it as a photo only
// once its whole upload arrived. Every other refusal comes from Telegram
// itself, with a 400, and the reply then sends the same file once more by
// fallbackOf's route, the file's route and name turned to that route's before
// that send (server.ts).
//
// The server, the tests' stand-in for Telegram (fixtures/telegram-preload.ts)
// and the live check (live-check.ts) all read the rule here, so the stand-in
// cannot keep a bound the plugin has dropped. Node's imports alone, as
// typing.ts and textfiles.ts keep.
import { basename, extname } from 'node:path'

export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp'])
export const ANIMATION_EXTS = new Set(['.gif'])

// 'image-document' is an image that goes as a document in a photo's or an
// animation's place, sent with Telegram's content type detection off;
// 'document' is every other document, sent as it always went.
export type Route = 'photo' | 'animation' | 'document' | 'image-document'

const extOf = (path: string) => extname(path).toLowerCase()

// The largest file Telegram takes as a photo, in bytes. TDLib's own constant
// for a photo (MAX_PHOTO_SIZE, td/telegram/files/FileLoaderUtils.cpp), 10 times
// 2 to the 20th, until the live check's edge search (bun live-check.ts --chat
// <chat id> --photo-edge) pins the size Telegram takes whose next byte it
// refuses.
export const PHOTO_MAX_BYTES = 10_485_760

// Whether a file of this size goes to a person as a photo: an image by its
// extension, in any case, no larger than PHOTO_MAX_BYTES. The photo test,
// which the plugin calls only through routeOf.
export const asPhoto = (path: string, size: number): boolean =>
  PHOTO_EXTS.has(extOf(path)) && size <= PHOTO_MAX_BYTES

// A file's route, by its extension, Node's rule for it included, and its
// size: a .gif goes as an animation whatever its size, since the plugin's own
// 50 MB check is the limit sendAnimation publishes; an image within
// PHOTO_MAX_BYTES as a photo; an image over it as a document from the start,
// 'image-document'; anything else as a document, a file named `.gif`
// included, which has no extension.
export function routeOf(path: string, size: number): Route {
  if (ANIMATION_EXTS.has(extOf(path))) return 'animation'
  if (asPhoto(path, size)) return 'photo'
  return PHOTO_EXTS.has(extOf(path)) ? 'image-document' : 'document'
}

// The words that name the message a file went as, for a reaction and the
// stall's record: (photo: chart.png), (animation: demo.gif) or
// (document: notes.txt). Every route that is not a photo or an animation is a
// document.
export const fileWords = (path: string, route: Route): string =>
  `(${route === 'photo' || route === 'animation' ? route : 'document'}: ${basename(path)})`

// The route a file takes once more after Telegram refuses its send with a
// 400, or none. An animation goes once more as a photo, the route a .gif took
// before it went as an animation, so a chat that keeps out animations and
// takes photos, such as a group whose settings keep out GIFs, gets what it got
// then, and one over PHOTO_MAX_BYTES as a document, as any image over that
// bound goes from the start; a photo goes once more as a document. Each route
// is left at most once and only toward a document, so a .gif makes at most
// three calls, any other image two, and no form Telegram refused is sent
// again.
export function fallbackOf(route: Route, size: number): Route | undefined {
  if (route === 'animation') return size > PHOTO_MAX_BYTES ? 'image-document' : 'photo'
  return route === 'photo' ? 'image-document' : undefined
}
