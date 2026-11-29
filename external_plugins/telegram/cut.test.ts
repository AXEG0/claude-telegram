import { describe, expect, test } from 'bun:test'
import { cutAt, splitsPair } from './cut.ts'

// Whether a text holds half of a surrogate pair on its own.
const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)

describe('cutAt', () => {
  test('cuts at the limit when it falls between two graphemes', () => {
    expect(cutAt('abcdef', 3)).toBe(3)
    expect(cutAt('x'.repeat(5000), 4096)).toBe(4096)
  })

  test('moves the cut back off a surrogate pair, a family emoji, a flag, a letter with its accent and a CRLF', () => {
    // U+1F600 is two UTF-16 units: a cut at 4096 would fall between them.
    expect(cutAt('x'.repeat(4095) + '\u{1F600}' + 'y'.repeat(10), 4096)).toBe(4095)
    // The family emoji, five code points joined by U+200D, eight units.
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'
    for (let at = 4095; at < 4095 + family.length; at++) expect(cutAt('x'.repeat(4095) + family + 'y', at)).toBe(4095)
    // The flag U+1F1E9 U+1F1EA, two regional indicators, four units.
    const flag = '\u{1F1E9}\u{1F1EA}'
    for (let at = 4095; at < 4095 + flag.length; at++) expect(cutAt('x'.repeat(4095) + flag + 'y', at)).toBe(4095)
    expect(cutAt('x'.repeat(4095) + 'e\u0301' + 'y', 4096)).toBe(4095)
    expect(cutAt('x'.repeat(4095) + '\r\n' + 'y', 4096)).toBe(4095)
  })

  test('cuts a run of 3,000 U+1F600 at 4096 exactly, since 4096 falls between two of them', () => {
    expect(cutAt('\u{1F600}'.repeat(3000), 4096)).toBe(4096)
    expect(cutAt('\u{1F600}'.repeat(3000), 4095)).toBe(4094)
  })

  test('cuts a grapheme longer than the limit between two code points, never inside a pair', () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'
    expect(cutAt(family, 4)).toBe(3)
    expect(cutAt(family, 3)).toBe(3)
    expect(cutAt(family, 2)).toBe(2)
    expect(cutAt('e\u0301\u0301\u0301', 2)).toBe(2)
  })

  test('gives U+1F600 under a limit of 1 its whole two units, and never returns 0', () => {
    expect(cutAt('\u{1F600}yyy', 1)).toBe(2)
    expect(cutAt('\u{1F600}yyy', 0)).toBe(2)
    expect(cutAt('xyz', 0)).toBe(1)
    const texts = ['\u{1F600}', 'x\u{1F600}', '\u{1F1E9}\u{1F1EA}', '\u{1F468}\u200d\u{1F469}', 'e\u0301', '\r\n', 'ab', '\ud83d\ud83d', '\ude00\ude00']
    for (const text of texts) {
      for (let at = 0; at < text.length; at++) {
        const cut = cutAt(text + 'tail', at)
        expect(cut).toBeGreaterThan(0)
        expect(splitsPair(text + 'tail', cut)).toBe(false)
        expect(wellFormed((text + 'tail').slice(0, cut)) || !wellFormed(text)).toBe(true)
      }
    }
  })

  test('returns the whole length of a text no longer than the limit', () => {
    expect(cutAt('abc', 3)).toBe(3)
    expect(cutAt('abc', 10)).toBe(3)
    expect(cutAt('', 4096)).toBe(0)
  })

  test('keeps whole every grapheme it can at every limit over generated texts', () => {
    const pool = ['x', ' ', '\n', '\r\n', '\u{1F600}', '\u{1F1E9}\u{1F1EA}', '\u{1F469}\u200d\u{1F4BB}', 'e\u0301', '\u2764\ufe0f', '1\ufe0f\u20e3', '\u00a0']
    let seed = 7
    const rand = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n }
    const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    for (let t = 0; t < 200; t++) {
      let text = ''
      while (text.length < 60) text += pool[rand(pool.length)]
      const bounds = new Set(Array.from(graphemes.segment(text), s => s.index))
      const first = Math.min(...[...bounds].filter(b => b > 0), text.length)
      for (let at = 1; at < text.length; at++) {
        const cut = cutAt(text, at)
        expect(splitsPair(text, cut)).toBe(false)
        if (at < first) {
          // The first grapheme is longer than the limit: a code point boundary.
          expect(cut).toBeLessThanOrEqual(Math.max(at, 2))
          continue
        }
        expect(cut).toBeLessThanOrEqual(at)
        expect(bounds.has(cut)).toBe(true)
        expect([...bounds].some(b => b > cut && b <= at)).toBe(false)
      }
    }
  })
})

describe('splitsPair', () => {
  test('is true only between the two halves of a surrogate pair', () => {
    expect(splitsPair('a\u{1F600}b', 2)).toBe(true)
    expect(splitsPair('a\u{1F600}b', 1)).toBe(false)
    expect(splitsPair('a\u{1F600}b', 3)).toBe(false)
    expect(splitsPair('\u{1F1E9}\u{1F1EA}', 2)).toBe(false)
  })
})
