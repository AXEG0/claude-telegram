// The no-follow open of text_files (see textfiles.ts): a link put at a file's
// real path after that path resolves makes the open fail, so the link's
// target is never read. The link takes the file's place inside the resolve
// itself, so the test runs no race. Every other path resolves as it would.
import { afterAll, expect, mock, test } from 'bun:test'
import * as fsp from 'fs/promises'
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(tmpdir(), 'textfiles-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const swapped = join(dir, 'note.md')
const secret = join(dir, 'secret.md')
const resolve = fsp.realpath
mock.module('fs/promises', () => ({
  ...fsp,
  realpath: async (...args: Parameters<typeof fsp.realpath>) => {
    const real = await resolve(...args)
    if (args[0] === swapped) {
      unlinkSync(swapped)
      symlinkSync(secret, swapped)
    }
    return real
  },
}))
const { filesArgument, readTextFiles, textArgument } = await import('./textfiles.ts')

// A file with nothing Telegram keeps as text is refused by name before any
// call, as an empty one is (see telegramTrim in bots.ts); one Telegram keeps
// is read.
test('a file of only no-break spaces, U+200B, the two mixed, 0x01 or U+2028 holds no text, while one of U+2060 alone is read', async () => {
  for (const [name, text] of [['nbsp', '\u00a0\u00a0'], ['u200b', '\u200b'], ['mixed', '\u00a0\u200b\n\u00a0'], ['x01', '\x01'], ['u2028', '\u2028\u2028']]) {
    const path = join(dir, `${name}.md`)
    writeFileSync(path, text)
    await expect(readTextFiles([path], join(dir, 'state'), 'nothing was sent')).rejects.toThrow(`text_files: ${path} holds no text, so nothing was sent`)
  }
  const joiner = join(dir, 'u2060.md')
  writeFileSync(joiner, '\u2060')
  expect((await readTextFiles([joiner], join(dir, 'state'), 'nothing was sent')).text).toBe('\u2060')
})

test('a link put at a file\'s real path after the path resolves makes the open fail, and its target is not read', async () => {
  writeFileSync(swapped, 'The text meant to go.')
  writeFileSync(secret, 'SECRET-CONTENT')
  const read = readTextFiles([swapped], join(dir, 'state'), 'nothing was sent')
  await expect(read).rejects.toThrow(`text_files: ${swapped} cannot be opened (ELOOP), so nothing was sent`)
})

// The shape of reply's files, which decides whether a reply may leave out
// both text and text_files, and the text check each tool runs (see
// textfiles.ts).
const SHAPE = 'files must be a list of absolute paths, such as ["/tmp/chart.png"], so nothing was sent'
test('files: absent, null, an empty list or an empty string is no files, a list of strings is the files, and any other shape is refused', () => {
  for (const args of [{}, { files: null }, { files: [] }, { files: '' }]) expect(filesArgument(args, 'nothing was sent')).toEqual([])
  expect(filesArgument({ files: ['/tmp/a.pdf', '/tmp/b.png'] }, 'nothing was sent')).toEqual(['/tmp/a.pdf', '/tmp/b.png'])
  for (const files of ['/tmp/chart.png', 5, ['/tmp/a.pdf', 5]]) expect(() => filesArgument({ files }, 'nothing was sent')).toThrow(SHAPE)
})

test('text and text_files: both and an empty text_files list are refused whatever the third argument, and neither only when it names the refusal', () => {
  const NEITHER = 'pass text, text_files or files'
  for (const neither of [undefined, NEITHER]) {
    expect(() => textArgument({ text: 'x', text_files: ['/tmp/a.md'] }, 'nothing was sent', neither)).toThrow('pass text or text_files, not both, so nothing was sent')
    expect(() => textArgument({ text_files: [] }, 'nothing was sent', neither)).toThrow('text_files must be a non-empty list of absolute paths, such as ["/tmp/digest.md"], so nothing was sent')
    expect(textArgument({ text: '' }, 'nothing was sent', neither)).toBe('text')
    expect(textArgument({ text_files: ['/tmp/a.md'] }, 'nothing was sent', neither)).toBe('text_files')
  }
  expect(textArgument({}, 'nothing was edited')).toBeUndefined()
  expect(() => textArgument({}, 'nothing was sent', NEITHER)).toThrow(`${NEITHER}, so nothing was sent`)
})
