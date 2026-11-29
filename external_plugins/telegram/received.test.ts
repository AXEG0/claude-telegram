import { describe, expect, test } from 'bun:test'
import { quotablePlain, richPlain } from './received.ts'

const emoji = (alternative_text: string) => ({ type: 'custom_emoji', custom_emoji_id: 'e1', alternative_text })

describe('richPlain', () => {
  test('a string is itself, and a run of pieces, nested or not, joins with nothing between', () => {
    expect(richPlain('plain words')).toBe('plain words')
    expect(richPlain(['one ', ['two ', ['three']], ' four'])).toBe('one two three four')
  })

  test('each piece kind a quote may hold reads as the words it holds', () => {
    for (const type of ['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'subscript', 'superscript']) {
      expect(richPlain({ type, text: ['the ', { type: 'bold', text: type }, ' words'] })).toBe(`the ${type} words`)
    }
    expect(richPlain({ type: 'date_time', text: 'tomorrow at noon', unix_time: 1_791_500_000, date_time_format: 'wDT' })).toBe('tomorrow at noon')
  })

  test('a custom emoji is its emoji and a formula its source', () => {
    expect(richPlain(['ok ', emoji('✅')])).toBe('ok ✅')
    expect(richPlain({ type: 'mathematical_expression', expression: 'e^{i\\pi} + 1 = 0' })).toBe('e^{i\\pi} + 1 = 0')
  })

  test('an anchor is nothing, and the words around it stay', () => {
    expect(richPlain(['before ', { type: 'anchor', name: 'part-2' }, 'after'])).toBe('before after')
  })

  test('a button piece is its button\'s label, a custom emoji in it included', () => {
    const button = { type: 'button', button: { text: ['Merge ', emoji('✅')], callback_data: 'merge' } }
    expect(richPlain(['Press ', button])).toBe('Press Merge ✅')
    expect(richPlain({ type: 'button', button: { text: 'Open', url: 'https://example.com' } })).toBe('Open')
  })

  test('a piece of a kind the reader does not know reads as the text it holds, or as nothing', () => {
    expect(richPlain({ type: 'some_later_kind', text: ['kept ', { type: 'italic', text: 'words' }] })).toBe('kept words')
    expect(richPlain(['a', { type: 'some_later_kind', value: 3 }, 'b'])).toBe('ab')
  })

  test('a value that is no rich text is nothing', () => {
    expect(richPlain(7)).toBe('')
    expect(richPlain(null)).toBe('')
    expect(richPlain(undefined)).toBe('')
    expect(richPlain(['a', null, 7, 'b'])).toBe('ab')
  })
})

describe('quotablePlain', () => {
  test('quoted texts join with one line feed each, and one text is that text alone', () => {
    expect(quotablePlain(['end of the first paragraph.', ['Start of ', { type: 'bold', text: 'the second' }]])).toBe('end of the first paragraph.\nStart of the second')
    expect(quotablePlain(['only one'])).toBe('only one')
  })

  test('a value that is not a list reads as one text', () => {
    expect(quotablePlain({ type: 'bold', text: 'one text' })).toBe('one text')
    expect(quotablePlain(undefined)).toBe('')
  })
})
