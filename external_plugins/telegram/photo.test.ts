// How each file of a reply to a person or a group goes (photo.ts): its route
// by its extension, the words that name its message, and its route once more
// after Telegram refuses it with a 400.
import { describe, expect, test } from 'bun:test'
import { asPhoto, fallbackOf, fileWords, routeOf } from './photo.ts'

describe('a file\'s route', () => {
  test('a .gif in either case goes as an animation', () => {
    for (const f of ['/w/demo.gif', '/w/DEMO.GIF', '/w/Demo.Gif']) expect({ f, route: routeOf(f) }).toEqual({ f, route: 'animation' })
  })

  test('a .jpg, .jpeg, .png or .webp in either case goes as a photo', () => {
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      for (const f of [`/w/chart${ext}`, `/w/chart${ext.toUpperCase()}`]) expect({ f, route: routeOf(f) }).toEqual({ f, route: 'photo' })
    }
  })

  test('anything else goes as a document: an .mp4, a .pdf, a name with no extension, a .gif.txt, and a file named .gif alone, which has no extension', () => {
    for (const f of ['/w/demo.mp4', '/w/report.pdf', '/w/README', '/w/demo.gif.txt', '/w/.gif']) expect({ f, route: routeOf(f) }).toEqual({ f, route: 'document' })
  })

  test('the photo test takes a .png in either case, and not a .pdf, a name with no extension or a .gif', () => {
    expect(asPhoto('/tmp/chart.png')).toBe(true)
    expect(asPhoto('/tmp/CHART.PNG')).toBe(true)
    expect(asPhoto('/tmp/report.pdf')).toBe(false)
    expect(asPhoto('/tmp/README')).toBe(false)
    expect(asPhoto('/tmp/demo.gif')).toBe(false)
  })
})

test('the words that name a file\'s message are its route and its name', () => {
  expect(fileWords('/w/demo.gif', 'animation')).toBe('(animation: demo.gif)')
  expect(fileWords('/w/chart.png', 'photo')).toBe('(photo: chart.png)')
  expect(fileWords('/w/notes.txt', 'document')).toBe('(document: notes.txt)')
  // To another bot a .png goes as a document, and is named so.
  expect(fileWords('/w/chart.png', 'document')).toBe('(document: chart.png)')
  // After a fallback the words follow the route the file went by.
  expect(fileWords('/w/demo.gif', 'photo')).toBe('(photo: demo.gif)')
})

test('an animation Telegram refuses with a 400 goes once more as a photo, and a photo or a document goes no further', () => {
  expect(fallbackOf('animation')).toBe('photo')
  expect(fallbackOf('photo')).toBeUndefined()
  expect(fallbackOf('document')).toBeUndefined()
})
