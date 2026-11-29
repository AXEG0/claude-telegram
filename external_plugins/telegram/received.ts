// The plain words of rich content the bot receives: one RichText, such as a
// paragraph of a rich message replied to, or the texts of a quote a person
// chose from a rich message. Lenient on purpose: a piece of a kind this reader
// does not know reads as the text it holds, so a newer Bot API piece keeps
// its words, and a piece with no text reads as nothing while the rest stays.

type Piece = { type?: unknown; text?: unknown; alternative_text?: unknown; expression?: unknown; button?: { text?: unknown } | null }

// The plain form of one RichText: a string as itself; an array, a run of
// pieces, as their plain forms with nothing between; a custom emoji as its
// emoji; a formula as its source; an anchor as nothing; a button piece as its
// button's label, itself rich text; every other piece by the text it holds;
// any other value as nothing. Telegram counts a rich text the same way,
// custom emoji alternative text and formula source included.
export function richPlain(x: unknown): string {
  if (typeof x === 'string') return x
  if (Array.isArray(x)) return x.map(richPlain).join('')
  if (!x || typeof x !== 'object') return ''
  const piece = x as Piece
  switch (piece.type) {
    case 'custom_emoji': return typeof piece.alternative_text === 'string' ? piece.alternative_text : ''
    case 'mathematical_expression': return typeof piece.expression === 'string' ? piece.expression : ''
    case 'anchor': return ''
    case 'button': return richPlain(piece.button?.text)
    default: return richPlain(piece.text)
  }
}

// Quoted texts as one plain text: each through richPlain, joined by line
// feeds, Telegram's own rule for the plain text of a rich message's quotable
// texts. A quote from a rich message holds one element per quoted text, so a
// quote across two paragraphs reads as two lines, never glued. A value that is
// not a list reads as one text.
export function quotablePlain(texts: unknown): string {
  return Array.isArray(texts) ? texts.map(richPlain).join('\n') : richPlain(texts)
}
