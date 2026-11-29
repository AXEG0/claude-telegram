// No file of the plugin holds an invisible character written as itself, so a
// line says what it shows: a reader sees nothing where one sits, and a
// comment, a string or a saved answer holding one reads as something it is
// not. Code, tests and fixtures write each as its escape text, such as
// \u{feff}. Invisible here is Unicode's format class (Cf): the byte order
// mark, the zero width space and non-joiner, the direction marks and
// controls, the word joiner, the soft hyphen and the tag characters among
// them. A zero width joiner between two emoji, as in the docs' and tests'
// joined emoji, is part of what shows and stays. Every .ts, .json, .jsonl and
// .md file, in every folder but node_modules, read with a byte order mark at
// its start kept, so one there is caught as well.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

const EMOJI = '\\p{Extended_Pictographic}'
const INVISIBLE = new RegExp(`(?!\\u{200d})\\p{Cf}|(?<!${EMOJI}[\\u{fe0f}\\u{1f3fb}-\\u{1f3ff}]?)\\u{200d}|\\u{200d}(?!${EMOJI})`, 'gu')
const TEXT = /\.(ts|json|jsonl|md)$/
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? (e.name === 'node_modules' ? [] : files(join(dir, e.name)))
    : TEXT.test(e.name) ? [relative(import.meta.dir, join(dir, e.name))] : [])

test('no line of the plugin holds an invisible character written as itself', () => {
  const all = files(import.meta.dir)
  for (const f of ['server.ts', 'invisible.test.ts', 'fixtures/uploads.ts', 'fixtures/live-check-telegram.json',
    'fixtures/transcripts/refusals.jsonl', 'hooks/hooks.json', 'skills/access/SKILL.md', 'README.md', 'ACCESS.md']) expect(all).toContain(f)
  const hits: string[] = []
  for (const f of all) {
    UTF8.decode(readFileSync(join(import.meta.dir, f))).split('\n').forEach((line, i) => {
      for (const m of line.matchAll(INVISIBLE)) hits.push(`${f}:${i + 1}: U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`)
    })
  }
  expect(hits).toEqual([])
})

test('the check flags each kind it names and leaves a joined emoji alone', () => {
  const flagged = (s: string) => [...s.matchAll(INVISIBLE)].map(m => m[0].codePointAt(0)!.toString(16))
  expect(flagged("'\u{feff}x'")).toEqual(['feff'])
  expect(flagged('a\u{200b}b\u{200c}c\u{200e}d\u{202e}e\u{2066}f\u{2060}g\u{ad}h\u{e0041}')).toEqual(['200b', '200c', '200e', '202e', '2066', '2060', 'ad', 'e0041'])
  expect(flagged('a\u{200d}b \u{1f469}\u{200d} \u{200d}\u{1f4bb}')).toEqual(['200d', '200d', '200d'])
  expect(flagged('\u{1f469}\u{200d}\u{1f4bb} \u{2764}\u{fe0f}\u{200d}\u{1f525} \u{1f937}\u{200d}\u{2642} \u{1f44d}\u{1f3fd}\u{200d}\u{1f525} \u{1f44d}\u{fe0f}')).toEqual([])
})
