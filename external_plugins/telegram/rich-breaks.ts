// The line-break shapes of rich.ts's pass, which rich.test.ts holds to their
// exact output and the live check's line-break mode (live-check.ts) sends to
// Telegram: each as the pass writes it, from the branch's own richMarkdown,
// and each shape the pass changes once more as it went before the pass, so
// the live read proves where the pass puts its spaces as well as how
// Telegram reads them.
//
// judge says what Telegram's reading must show:
// - 'breaks': the pass changes it; the pass's form comes back with a line
//   break at each line ending it broke and no other change, and the form
//   before the pass comes back with those lines joined.
// - 'one-line': the pass changes it, yet Telegram shows it on one line
//   whatever is sent, as it shows every <details> summary; both forms come
//   back as the same reading, character for character, with no line break.
// - 'br': the pass leaves it, as a <br> already breaks the line there; it
//   comes back with one line break, at the tag.
// - 'block': the pass leaves it, as a formula block or a picture stands as a
//   block of its own there; it comes back as a block between the two lines.
// - 'shown': the pass leaves it, and Telegram's reading is printed, never
//   judged.
// edit sends the shape as an edit of a message just sent, through
// editMessageText, in place of a new message.
export type BreakShape = { name: string; md: string; judge: 'breaks' | 'one-line' | 'br' | 'block' | 'shown'; edit?: true }
// Whether the pass changes the shape, so it goes in both forms.
export const passChanges = (shape: BreakShape): boolean => shape.judge === 'breaks' || shape.judge === 'one-line'

const PHOTO = 'https://telegram.org/example/photo.jpg'
// A time, in seconds since 1970, which Telegram shows in the reader's own zone.
export const TIME = 2 ** 30

export const BREAK_SHAPES: BreakShape[] = [
  // The reported shape, as a new message and as an edit.
  { name: 'reported', md: 'line\n• a\n• b\nclosing', judge: 'breaks' },
  { name: 'reported-edit', md: 'line\n• a\n• b\nclosing', judge: 'breaks', edit: true },
  // Every container.
  { name: 'list-item', md: '- a\n  continued\n- b\nclosing', judge: 'breaks' },
  { name: 'quote-lazy', md: '> a\nb', judge: 'breaks' },
  { name: 'details', md: '<details><summary>S</summary>\n\nline a\nline b\n\n</details>', judge: 'breaks' },
  { name: 'bare-link', md: 'see https://x.y/z\nnext', judge: 'breaks' },
  { name: 'bold', md: '**a\nb**', judge: 'breaks' },
  { name: 'link-text', md: '[a\nb](https://x.y)', judge: 'breaks' },
  { name: 'u-element', md: '<u>a\nb</u>', judge: 'breaks' },
  { name: 'img-mid-line', md: `intro <img src="${PHOTO}"> more\nline two\nline three`, judge: 'breaks' },
  { name: 'void-mid-line', md: 'intro <input type="checkbox"> more\nline two\nline three', judge: 'breaks' },
  { name: 'image-mid-line', md: `intro ![](${PHOTO}) more\nline two\nline three`, judge: 'breaks' },
  // A time as the page's Rich Markdown sample writes one, with its format.
  // Telegram refuses a time written with no format as a photo whose address is
  // invalid (RICH_MESSAGE_PHOTO_URL_INVALID), before the pass and with it
  // alike, so that form reads nothing of the pass; the pass treats both forms
  // by one rule, any tg://time address.
  { name: 'time-image-format', md: `at ![12:37](tg://time?unix=${TIME}&format=t)\nnext`, judge: 'breaks' },
  { name: 'summary-two-lines', md: '<details><summary>first\nsecond</summary>\n\nbody\n</details>', judge: 'one-line' },
  { name: 'escaped-backslash', md: 'x\\\\\ny', judge: 'breaks' },
  { name: 'crlf', md: 'a\r\nb', judge: 'breaks' },
  { name: 'marks', md: '==a==\n==b==', judge: 'breaks' },
  // What the pass leaves: a <br> already breaking the line, a block standing
  // on its own line, and five shapes whose reading is only printed.
  { name: 'br-end', md: 'a<br>\nb', judge: 'br' },
  { name: 'br-start', md: 'a\n<br>b', judge: 'br' },
  { name: 'math-block', md: 'intro\n<tg-math-block>x^2</tg-math-block>\nafter', judge: 'block' },
  { name: 'photo', md: `intro\n![](${PHOTO})\nafter`, judge: 'block' },
  { name: 'math-two-lines', md: 'a <tg-math>x +\ny</tg-math> b', judge: 'shown' },
  { name: 'code-two-lines', md: 'a <code>x\ny</code> b', judge: 'shown' },
  { name: 'above-details', md: 'intro\n<details><summary>S</summary>\n\nbody\n</details>', judge: 'shown' },
  // Telegram ends a footnote at its first line: a second line written right
  // under the definition comes back as a paragraph of its own, and one
  // indented under it as a code block, each outside the footnote, so the pass
  // leaves every line inside a footnote definition as written. The second
  // shape, a paragraph indented under the definition, is the third form.
  { name: 'footnote', md: 'Text[^1]\n\n[^1]: first\nsecond', judge: 'shown' },
  { name: 'footnote-paragraph', md: 'Text[^1]\n\n[^1]: first\n\n    second\n    third', judge: 'shown' },
  // The existing tests' texts whose expected output the pass changes
  // (rich.test.ts, the table corpus), each once more.
  { name: 'corpus-two-lines', md: 'line one\nline two\n| a | b |\n|---|---|', judge: 'breaks' },
  { name: 'corpus-quote-lazy', md: '> para\nlazy\n> | a | b |\n> |---|---|', judge: 'breaks' },
  { name: 'corpus-indented', md: 'para\n    | a | b |\n    |---|---|', judge: 'breaks' },
  { name: 'corpus-lone-cr', md: 'para\n| a | b |\r\r|---|---|', judge: 'breaks' },
]
