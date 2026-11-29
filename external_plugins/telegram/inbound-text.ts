// A message's words as a file. A message whose content holds words someone
// wrote or spoke (a text, a caption, a rich message's Markdown, a transcript,
// an edit's new text, or a burst holding any of them, joined) still reaches
// Claude inline, and its tag also names text_path: a file in the inbox's texts
// folder holding exactly the content that notification carries, as UTF-8, the
// lookalikes of the owner-words rule included (see owner-words.ts). So a
// session keeps the words, or passes them on in text_files, by that path,
// never by typing them out again.
//
// Each file is created once and never changed: its name is the time it was
// written in epoch milliseconds, the server's pid and its number in that
// server, and it is opened so that an existing file fails the write, so an
// edit or a replayed message gets a file of its own and no file an older tag
// names ever changes. The folder is owner-only (0700), and so is an inbox its
// first file makes; each file is 0600.
//
// Two bounds hold the folder. The turn-end hook deletes a file untouched for a
// week, as it does under logs/. And the server counts the disk the files take,
// each file the larger of its length and its blocks (diskOf in log.ts): at its
// first text after a start, and whenever its count passes TEXTS_MAX, it looks
// at the folder and deletes the oldest others down to TEXTS_FLOOR. The count
// is what the last look left plus each file written since, read from the
// handle that wrote it, so a look comes at most once for each slice of
// TEXTS_MAX less TEXTS_FLOOR written; a file the hook deleted meanwhile leaves
// the count high, which never brings a look sooner.
//
// A file that cannot be written never stops the message: it goes on without
// text_path, and the server log names why, once for each run of failures,
// never the content. Nothing in the plugin reads these files back: the record
// of arrivals stays the replay's, and the owner's words stay in memory.
//
// The server hands createTexts a resolved folder: the state folder can be
// given as a relative path, and text_files takes only an absolute one.

import { closeSync, fstatSync, mkdirSync, openSync, writeFileSync } from 'fs'
import { join } from 'path'
import { diskOf, pruneOldest } from './log.ts'

export const TEXTS_MAX = 64 * 1024 * 1024
export const TEXTS_FLOOR = 48 * 1024 * 1024
export const TEXT_NAME = /^\d+-\d+-\d+\.txt$/

export type TextsOptions = {
  now?: () => number
  log?: (line: string) => void
  prune?: typeof pruneOldest
  max?: number
  floor?: number
}

export function createTexts(dir: string, opts: TextsOptions = {}) {
  const now = opts.now ?? Date.now
  const log = opts.log ?? (line => { process.stderr.write(line) })
  const prune = opts.prune ?? pruneOldest
  const max = opts.max ?? TEXTS_MAX
  const floor = opts.floor ?? TEXTS_FLOOR
  let made = 0
  // The disk the folder's files take as this server counts them; none before
  // its first look.
  let count: number | undefined
  let failing = false
  return {
    // The tag's text_path for content, or nothing when it cannot be written.
    keep(content: string): { text_path?: string } {
      const name = `${now()}-${process.pid}-${++made}.txt`
      const path = join(dir, name)
      let written: number
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const fd = openSync(path, 'wx', 0o600)
        try {
          writeFileSync(fd, content, 'utf8')
          written = diskOf(fstatSync(fd))
        } finally {
          closeSync(fd)
        }
      } catch (err) {
        if (!failing) log(`telegram channel: a message's text was not saved as a file: ${err instanceof Error ? err.message : String(err)}\n`)
        failing = true
        return {}
      }
      failing = false
      count = count === undefined ? undefined : count + written
      if (count === undefined || count > max) count = prune(dir, TEXT_NAME, name, floor, true)
      return { text_path: path }
    },
  }
}
