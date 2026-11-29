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
// Node's imports alone, as typing.ts and textfiles.ts keep.
import { basename, extname } from 'node:path'

export const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp'])
export const ANIMATION_EXTS = new Set(['.gif'])

export type Route = 'photo' | 'animation' | 'document'

const extOf = (path: string) => extname(path).toLowerCase()

// The photo test, which the plugin calls only through routeOf.
export const asPhoto = (path: string): boolean => PHOTO_EXTS.has(extOf(path))

// A file's route, by its extension alone, Node's rule for it included: a file
// named `.gif` has no extension, so it goes as a document.
export function routeOf(path: string): Route {
  if (ANIMATION_EXTS.has(extOf(path))) return 'animation'
  return asPhoto(path) ? 'photo' : 'document'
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
// then. Each route is left at most once, so no form Telegram refused is sent
// again.
export function fallbackOf(route: Route): Route | undefined {
  return route === 'animation' ? 'photo' : undefined
}
