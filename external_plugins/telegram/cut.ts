// Where a text the plugin sends may be cut. Every cutter of a text a person
// or a group reads cuts through cutAt, so no cut splits a character: an emoji
// with its variation selector, a flag, a family emoji or a letter with its
// accent stays in one message unless the limit is shorter than that one
// character. A reply to another bot keeps code points whole instead, through
// splitsPair (see botTextPieces in bots.ts), since the receiving plugin glues
// its pieces back.
//
// This file imports nothing, so permit.ts, which the permission hook loads
// before `bun install` has run, can use it.

// Whether i falls between the two halves of a surrogate pair.
export function splitsPair(text: string, i: number): boolean {
  const high = text.charCodeAt(i - 1), low = text.charCodeAt(i)
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// The last place at or before at, and at least 1, where text may be cut,
// counted in UTF-16 units: between two graphemes; else, when the first
// grapheme is longer than at, between two code points; else, when at is
// shorter than the first character, right after that character. It never
// returns 0 for a text that is not empty, so no cutter loops, and returns the
// text's length when the text is no longer than at. A grapheme boundary
// depends only on what comes before it and the character after it, so only
// text.slice(0, at + 2) is read, and a cut costs its window, not the text.
export function cutAt(text: string, at: number): number {
  if (at >= text.length) return text.length
  const limit = Math.max(1, Math.floor(at))
  let last = 0
  for (const { index } of GRAPHEMES.segment(text.slice(0, limit + 2))) {
    if (index > limit) break
    last = index
  }
  if (last > 0) return last
  if (!splitsPair(text, limit)) return limit
  return limit > 1 ? limit - 1 : 2
}
