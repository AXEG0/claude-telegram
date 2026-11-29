import { describe, expect, test } from 'bun:test'
import { CONTENT_FIELDS, ENVELOPE_FIELDS, messageKind, quotablePlain, readRich, richFileMeta, richOf, richPlain } from './received.ts'
// Every field the Bot API 10.5 reference lists for the Message type, in its
// order, read from the reference.
import referenceFields from './fixtures/message-fields.json'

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

const p = (text: unknown) => ({ type: 'paragraph', text })
const both = (blocks: unknown[]) => { const r = readRich({ blocks }); return [r.markdown, r.plain] }
const media = (type: string, file: object, extra: object = {}) => ({ type, [type]: { file_unique_id: `u-${type}`, ...file }, ...extra })

describe('readRich: each block kind Telegram sends, in both forms', () => {
  // Every receivable block kind of Bot API 10.5; thinking is for drafts only.
  const cases: [string, unknown, string, string][] = [
    ['paragraph', p('words'), 'words', 'words'],
    ['footer', { type: 'footer', text: 'small print' }, 'small print', 'small print'],
    ['heading', { type: 'heading', text: 'Title', size: 3 }, '### Title', 'Title'],
    ['pre', { type: 'pre', text: 'echo hi', language: 'bash' }, '```bash\necho hi\n```', 'echo hi'],
    ['mathematical_expression', { type: 'mathematical_expression', expression: 'E=mc^2' }, '<tg-math>E=mc^2</tg-math>', 'E=mc^2'],
    ['divider', { type: 'divider' }, '---', ''],
    ['anchor', { type: 'anchor', name: 'top' }, '', ''],
    ['list', { type: 'list', items: [
      { label: '1.', blocks: [p('one')] },
      { label: '2.', has_checkbox: true, is_checked: true, blocks: [p('two'), { type: 'list', items: [{ label: '•', blocks: [p('inner')] }] }] },
      { label: '•', has_checkbox: true, blocks: [p('three')] },
    ] }, '1. one\n2. [x] two\n   - inner\n- [ ] three', 'one\ntwo\ninner\nthree'],
    ['blockquote', { type: 'blockquote', blocks: [p('quoted'), p('more')], credit: 'Someone' }, '> quoted\n>\n> more\n> — Someone', 'quoted\nmore\nSomeone'],
    ['expandable_blockquote', { type: 'expandable_blockquote', text: 'long quote', credit: 'A' }, '> long quote\n> — A', 'long quote\nA'],
    ['pullquote', { type: 'pullquote', text: 'pulled', credit: 'B' }, '> pulled\n> — B', 'pulled\nB'],
    ['collage', { type: 'collage', blocks: [media('video', { file_id: 'c1' })], caption: { text: 'two shots', credit: 'me' } }, '(file 1: video)\ntwo shots\n— me', 'two shots\nme'],
    ['slideshow', { type: 'slideshow', blocks: [media('animation', { file_id: 's1' })], caption: { text: 'slides' } }, '(file 1: animation)\nslides', 'slides'],
    ['table', { type: 'table', cells: [[{ text: 'Name', is_header: true }, { text: 'Value' }], [{ text: 'a' }, { text: ['x', { type: 'bold', text: 'y' }] }]], caption: 'Totals' },
      '| Name | Value |\n| --- | --- |\n| a | x**y** |\n\nTotals', 'Totals\nName\nValue\na\nxy'],
    ['details', { type: 'details', summary: 'More', blocks: [p('hidden')] }, '<details><summary>More</summary>\n\nhidden\n\n</details>', 'More\nhidden'],
    ['map', { type: 'map', location: { latitude: 41.7, longitude: 44.8 }, zoom: 15, width: 300, height: 200, caption: { text: 'here' } }, '(map: 41.7, 44.8)\nhere', 'here'],
    ['animation', media('animation', { file_id: 'an1' }, { caption: { text: 'loop' } }), '(file 1: animation)\nloop', 'loop'],
    ['audio', media('audio', { file_id: 'au1', file_name: 'song.mp3', title: 'Song' }), '(file 1: audio song.mp3)', ''],
    ['document', media('document', { file_id: 'd1', file_name: 'plan.pdf' }, { caption: { text: 'the plan', credit: 'ops' } }), '(file 1: document plan.pdf)\nthe plan\n— ops', 'the plan\nops'],
    ['photo', { type: 'photo', photo: [{ file_id: 'small', file_unique_id: 'u1', width: 90, height: 90 }, { file_id: 'big', file_unique_id: 'u2', width: 1280, height: 1280 }] }, '(file 1: photo)', ''],
    ['video', media('video', { file_id: 'v1' }), '(file 1: video)', ''],
    ['voice_note', media('voice_note', { file_id: 'vn1' }), '(file 1: voice_note)', ''],
    ['buttons', { type: 'buttons', buttons: [{ text: 'Open', url: 'https://example.com' }, { text: 'Later', callback_data: 'x' }] }, '(buttons: [Open](https://example.com), Later)', ''],
  ]

  test('the cases cover the 23 block kinds a received message can hold', () => {
    expect(new Set(cases.map(c => c[0])).size).toBe(23)
  })

  for (const [kind, block, markdown, plain] of cases) {
    test(kind, () => {
      expect(both([block])).toEqual([markdown, plain])
    })
  }

  test('a list label that is a letter or a numeral keeps its place, a bare one gaining a period', () => {
    expect(both([{ type: 'list', items: [
      { label: 'a', type: 'a', value: 1, blocks: [p('first')] },
      { label: 'B)', type: 'A', value: 2, blocks: [p('second')] },
      { label: 'iv.', type: 'i', value: 4, blocks: [p('fourth')] },
      { label: '3', type: '1', value: 3, blocks: [p('third')] },
    ] }])).toEqual(['a. first\nB) second\niv. fourth\n3. third', 'first\nsecond\nfourth\nthird'])
  })

  test('a photo block\'s file is its largest size', () => {
    expect(readRich({ blocks: [cases.find(c => c[0] === 'photo')![1]] }).files).toEqual([{ kind: 'photo', file_id: 'big' }])
  })

  test('each inline piece in the Markdown form and the plain form', () => {
    const text = [
      'plain ', { type: 'bold', text: 'bold' }, ' ', { type: 'italic', text: 'it' }, ' ', { type: 'strikethrough', text: 'gone' }, ' ',
      { type: 'code', text: 'x()' }, ' ', { type: 'spoiler', text: 'secret' }, ' ', { type: 'marked', text: 'hi' }, ' ',
      { type: 'url', text: 'site', url: 'https://example.com' }, ' ', { type: 'url', text: 'https://example.com', url: 'https://example.com' }, ' ',
      { type: 'mathematical_expression', expression: 'x^2' }, ' ', { type: 'custom_emoji', custom_emoji_id: '5', alternative_text: '👍' },
      { type: 'anchor', name: 'a' }, ' ', { type: 'underline', text: 'u' }, ' ', { type: 'mention', text: '@someone', username: 'someone' }, ' ',
      { type: 'date_time', text: 'noon', unix_time: 0, date_time_format: 't' }, ' ', { type: 'reference_link', text: 'note', reference_name: 'n' },
    ]
    expect(both([p(text)])).toEqual([
      'plain **bold** *it* ~~gone~~ `x()` ||secret|| ==hi== [site](https://example.com) https://example.com <tg-math>x^2</tg-math> 👍 u @someone noon note',
      'plain bold it gone x() secret hi site https://example.com x^2 👍 u @someone noon note',
    ])
  })

  test('a table cell holding | keeps it as text, not a column', () => {
    expect(both([{ type: 'table', cells: [[{ text: 'a|b' }, { text: 'c' }], [{ text: 'd' }, {}]] }])).toEqual([
      '| a\\|b | c |\n| --- | --- |\n| d |  |',
      'a|b\nc\nd',
    ])
  })
})

describe('readRich: quotations as each Bot API release writes them', () => {
  test('a 10.4 expandable quotation holds text alone, and reads it once', () => {
    expect(both([{ type: 'expandable_blockquote', text: 'said once' }])).toEqual(['> said once', 'said once'])
  })

  test('a 10.5 expandable quotation of one paragraph holds blocks and the same text, and reads it once', () => {
    expect(both([{ type: 'expandable_blockquote', blocks: [p('said once')], text: 'said once', credit: 'C' }])).toEqual(['> said once\n> — C', 'said once\nC'])
  })

  test('a 10.5 expandable quotation of two blocks holds blocks and an empty text, and reads its blocks', () => {
    expect(both([{ type: 'expandable_blockquote', blocks: [p('first'), p('second')], text: '' }])).toEqual(['> first\n>\n> second', 'first\nsecond'])
  })
})

describe('readRich: what the walk does not know', () => {
  test('a block of an unknown kind is named and read by its text and its blocks both', () => {
    expect(both([{ type: 'poem', text: 'line one', blocks: [p('stanza')] }])).toEqual(['(poem)\nline one\nstanza', 'line one\nstanza'])
  })

  test('a block of an unknown kind is read by its caption, credit, summary, cells and items too', () => {
    const block = { type: 'gallery', caption: { text: 'cap', credit: 'cred' }, summary: 'sum', cells: [[{ text: 'cell' }]], items: [{ label: '•', blocks: [p('item')] }] }
    expect(both([block])).toEqual(['(gallery)\ncap\n— cred\nsum\ncell\nitem', 'cap\ncred\nsum\ncell\nitem'])
  })

  test('a piece of an unknown kind is read by the text it holds', () => {
    expect(both([p(['a ', { type: 'sparkle', text: { type: 'bold', text: 'shiny' } }, ' b'])])).toEqual(['a **shiny** b', 'a shiny b'])
  })

  test('nesting to Telegram\'s 16 levels reads the innermost words', () => {
    let block: unknown = p('deep')
    for (let i = 0; i < 16; i++) block = { type: 'blockquote', blocks: [block] }
    expect(both([block])).toEqual([`${'> '.repeat(16)}deep`, 'deep'])
  })

  test('empty blocks read as nothing, and a message of media alone reads as its placeholders, never as empty', () => {
    expect(both([])).toEqual(['', ''])
    expect(readRich({}).markdown).toBe('')
    expect(both([{ type: 'photo', photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] }, media('voice_note', { file_id: 'n' })]))
      .toEqual(['(file 1: photo)\n\n(file 2: voice_note)', ''])
  })
})

describe('readRich: the plain form is Telegram\'s own join of quotable texts', () => {
  // Built from the reference's list under ReplyParameters.quote_rich_texts:
  // the text of a paragraph, a heading, a preformatted block, a footer or a
  // formula; the text and the credit of a block quotation or a pull
  // quotation; the summary of a details block; the caption and each cell of
  // a table; the text and the credit of a caption of a media block, a
  // collage, a slideshow or a map; and texts nested in lists, quotations,
  // details, collages and slideshows. Anchors, dividers and buttons give none.
  test('a sample holding every quotable text', () => {
    const blocks = [
      p('t1'), { type: 'heading', text: 't2', size: 1 }, { type: 'pre', text: 't3' }, { type: 'footer', text: 't4' },
      { type: 'mathematical_expression', expression: 't5' }, { type: 'anchor', name: 'x' }, { type: 'divider' },
      { type: 'blockquote', blocks: [p('t6')], credit: 't7' }, { type: 'pullquote', text: 't8', credit: 't9' },
      { type: 'details', summary: 't10', blocks: [p('t11')] },
      { type: 'table', caption: 't12', cells: [[{ text: 't13' }, { text: 't14' }]] },
      media('document', { file_id: 'd' }, { caption: { text: 't15', credit: 't16' } }),
      { type: 'collage', blocks: [p('t17')], caption: { text: 't18', credit: 't19' } },
      { type: 'slideshow', blocks: [p('t20')], caption: { text: 't21' } },
      { type: 'map', location: { latitude: 0, longitude: 0 }, caption: { text: 't22', credit: 't23' } },
      { type: 'list', items: [{ label: '•', blocks: [p('t24')] }] },
      { type: 'buttons', buttons: [{ text: 'not quotable', callback_data: 'x' }] },
    ]
    const telegram = Array.from({ length: 24 }, (_, i) => `t${i + 1}`)
    expect(readRich({ blocks }).plain).toBe(quotablePlain(telegram))
    expect(readRich({ blocks }).plain).toBe(telegram.join('\n'))
  })

  test('richPlain and quotablePlain, the two functions the plain form rests on', () => {
    expect(richPlain('as is')).toBe('as is')
    expect(richPlain(['a', { type: 'italic', text: ['b', { type: 'custom_emoji', custom_emoji_id: '1', alternative_text: '🙂' }] }])).toBe('ab🙂')
    expect(richPlain({ type: 'mathematical_expression', expression: 'x' })).toBe('x')
    expect(richPlain({ type: 'anchor', name: 'n' })).toBe('')
    expect(richPlain(2 ** 32)).toBe('')
    expect(richPlain(null)).toBe('')
    expect(quotablePlain(['one', { type: 'bold', text: 'two' }])).toBe('one\ntwo')
    expect(quotablePlain(['only'])).toBe('only')
  })

  // Telegram's server writes a button piece as type button and button, the
  // label in that button's own text, a RichText that may hold a custom emoji.
  test('a URL button piece in a paragraph reads as its label, a link in the Markdown form', () => {
    const piece = { type: 'button', button: { text: ['Open ', { type: 'custom_emoji', custom_emoji_id: '9', alternative_text: '🚀' }], url: 'https://example.com/go' } }
    expect(both([p(['Next: ', piece])])).toEqual(['Next: [Open 🚀](https://example.com/go)', 'Next: Open 🚀'])
  })
})

describe('readRich: files', () => {
  const blocks = [
    media('document', { file_id: 'd1', file_name: 'a<b>[c];d,e.pdf', mime_type: 'application/pdf', file_size: 120 }),
    { type: 'photo', photo: [{ file_id: 'p-small', file_unique_id: 'u', width: 1, height: 1 }, { file_id: 'p-big', file_unique_id: 'v', width: 2, height: 2 }] },
    { type: 'details', summary: 'more', blocks: [media('document', { file_id: 'd2', file_name: 'x,y.txt' })] },
  ]

  test('each file is numbered in the text in the order its id is listed, and its name cleaned for the tag', () => {
    const r = readRich({ blocks })
    expect(r.markdown).toBe('(file 1: document a_b__c__d,e.pdf)\n\n(file 2: photo)\n\n<details><summary>more</summary>\n\n(file 3: document x,y.txt)\n\n</details>')
    expect(r.files.map(f => f.file_id)).toEqual(['d1', 'p-big', 'd2'])
  })

  test('the tag carries the first file\'s attributes and every id with one name each, a comma in a name becoming _ in the list', () => {
    expect(richFileMeta(readRich({ blocks }).files)).toEqual({
      attachment_kind: 'document',
      attachment_file_id: 'd1',
      attachment_size: '120',
      attachment_mime: 'application/pdf',
      attachment_name: 'a_b__c__d,e.pdf',
      attachment_file_ids: 'd1,p-big,d2',
      attachment_names: 'a_b__c__d_e.pdf,,x_y.txt',
    })
  })

  test('one file carries no lists, and none carries nothing', () => {
    expect(richFileMeta(readRich({ blocks: [blocks[1]] }).files)).toEqual({ attachment_kind: 'photo', attachment_file_id: 'p-big' })
    expect(richFileMeta([])).toEqual({})
  })
})

describe('readRich: mention pieces', () => {
  test('a mention piece gives its username and a text mention its user, in nested pieces too', () => {
    const user = { id: 9, is_bot: true, first_name: 'B', username: 'test_bot' }
    const name = user.username.toUpperCase()
    const r = readRich({ blocks: [p(['hi ', { type: 'mention', text: `@${name}`, username: name }]), { type: 'blockquote', blocks: [p({ type: 'bold', text: { type: 'text_mention', text: 'you', user } })] }] })
    expect(r.mentions).toEqual([{ type: 'mention', username: name }, { type: 'text_mention', user }])
  })

  test('richOf reads a message\'s rich content, and nothing for a message without it', () => {
    expect(richOf({ rich_message: { blocks: [p('x')] } })?.markdown).toBe('x')
    expect(richOf({ text: 'x' })).toBeUndefined()
  })
})

describe('messageKind', () => {
  // Each fixture's keys in the order Telegram's Bot API server writes them:
  // the envelope first, older forward fields after forward_origin, a venue's
  // location before its venue, and each alias before the field it stands for.
  const envelope = { message_id: 1, from: { id: 1, is_bot: false, first_name: 'O' }, chat: { id: 1, type: 'private' }, date: 0 }
  const legacyForward = { forward_from: { id: 5, is_bot: false, first_name: 'F' }, forward_date: 0 }

  test('a poll, a contact, a checklist, a story and a pin are each named by their field', () => {
    expect(messageKind({ ...envelope, poll: { id: 'p', question: 'q', options: [] } })).toBe('poll')
    expect(messageKind({ ...envelope, contact: { phone_number: '1', first_name: 'C' } })).toBe('contact')
    expect(messageKind({ ...envelope, checklist: { title: 't', tasks: [] } })).toBe('checklist')
    expect(messageKind({ ...envelope, story: { chat: { id: 1, type: 'private' }, id: 1 } })).toBe('story')
    expect(messageKind({ ...envelope, pinned_message: { message_id: 3, date: 0, chat: { id: 1, type: 'private' } } })).toBe('pinned_message')
  })

  test('a forwarded poll, with forward_origin and the older forward fields before it, is a poll', () => {
    const m = { ...envelope, forward_origin: { type: 'user', date: 0, sender_user: legacyForward.forward_from }, ...legacyForward, poll: { id: 'p', question: 'q', options: [] } }
    expect(Object.keys(m).indexOf('forward_from')).toBeLessThan(Object.keys(m).indexOf('poll'))
    expect(messageKind(m)).toBe('poll')
  })

  test('a forward from a hidden user, forward_sender_name before its contact, is a contact', () => {
    const m = { ...envelope, forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'H' }, forward_sender_name: 'H', forward_date: 0, contact: { phone_number: '1', first_name: 'C' } }
    expect(messageKind(m)).toBe('contact')
  })

  test('a venue, written with its location first, is a venue', () => {
    const location = { latitude: 1, longitude: 2 }
    expect(messageKind({ ...envelope, location, venue: { location, title: 'T', address: 'A' } })).toBe('venue')
  })

  test('a join and a leave are named by the reference\'s fields, never the aliases written before them', () => {
    const u = { id: 4, is_bot: false, first_name: 'J' }
    expect(messageKind({ ...envelope, new_chat_participant: u, new_chat_member: u, new_chat_members: [u] })).toBe('new_chat_members')
    expect(messageKind({ ...envelope, left_chat_participant: u, left_chat_member: u })).toBe('left_chat_member')
  })

  test('a forward of a kind a later Bot API adds is named by that kind, never by an older forward field', () => {
    expect(messageKind({ ...envelope, forward_origin: { type: 'user', date: 0 }, ...legacyForward, forward_signature: 's', hologram: { id: 'h' } })).toBe('hologram')
    // A forward from a channel and one from a hidden user, each with the older
    // forward fields the server writes for it.
    const channel = { id: -10, type: 'channel', title: 'C' }
    expect(messageKind({ ...envelope, forward_origin: { type: 'channel', date: 0, chat: channel, message_id: 2 }, forward_from_chat: channel, forward_from_message_id: 2, forward_signature: 's', forward_date: 0, hologram: { id: 'h' } })).toBe('hologram')
    expect(messageKind({ ...envelope, forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'H' }, forward_sender_name: 'H', forward_date: 0, hologram: { id: 'h' } })).toBe('hologram')
  })

  test('a message of a kind a later Bot API adds, with receiver_chat in its envelope, is named by that kind', () => {
    expect(messageKind({ ...envelope, receiver_chat: { id: 2, type: 'private' }, hologram: { id: 'h' } })).toBe('hologram')
  })

  test('a message holding no content field, such as a screenshot notice, is unknown', () => {
    expect(messageKind({ ...envelope })).toBe('unknown')
  })

  test('every field the reference lists for the Message type is in exactly one of the two lists', () => {
    const content = new Set<string>(CONTENT_FIELDS)
    const env = new Set<string>(ENVELOPE_FIELDS)
    for (const field of referenceFields as string[]) expect([field, content.has(field) !== env.has(field)]).toEqual([field, true])
    // The content list keeps the reference's order.
    expect((referenceFields as string[]).filter(f => content.has(f))).toEqual([...CONTENT_FIELDS])
  })
})
