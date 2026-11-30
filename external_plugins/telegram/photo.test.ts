// How each file of a reply to a person or a group goes (photo.ts): its route
// by its extension and its size, the words that name its message, and its
// route once more after Telegram refuses it with a 400.
import { describe, expect, test } from 'bun:test'
import { asPhoto, fallbackOf, fileWords, PHOTO_EXTS, PHOTO_MAX_BYTES, routeOf } from './photo.ts'

describe('a file\'s route', () => {
  test('a .gif in either case goes as an animation', () => {
    for (const f of ['/w/demo.gif', '/w/DEMO.GIF', '/w/Demo.Gif']) expect({ f, route: routeOf(f, 1000) }).toEqual({ f, route: 'animation' })
  })

  test('a .jpg, .jpeg, .png or .webp in either case goes as a photo', () => {
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      for (const f of [`/w/chart${ext}`, `/w/chart${ext.toUpperCase()}`]) expect({ f, route: routeOf(f, 1000) }).toEqual({ f, route: 'photo' })
    }
  })

  test('anything else goes as a document: an .mp4, a .pdf, a name with no extension, a .gif.txt, and a file named .gif alone, which has no extension', () => {
    for (const f of ['/w/demo.mp4', '/w/report.pdf', '/w/README', '/w/demo.gif.txt', '/w/.gif']) expect({ f, route: routeOf(f, 1000) }).toEqual({ f, route: 'document' })
  })

  test('over the size Telegram takes as a photo, a .gif is still an animation, a .png goes as a document in a photo\'s place, and a .txt stays a document', () => {
    expect(routeOf('/w/demo.gif', PHOTO_MAX_BYTES + 1)).toBe('animation')
    expect(routeOf('/w/big.png', PHOTO_MAX_BYTES)).toBe('photo')
    expect(routeOf('/w/big.png', PHOTO_MAX_BYTES + 1)).toBe('image-document')
    expect(routeOf('/w/notes.txt', PHOTO_MAX_BYTES + 1)).toBe('document')
  })

  test('the photo test takes a .png in either case, and not a .pdf, a name with no extension or a .gif', () => {
    expect(asPhoto('/tmp/chart.png', 1000)).toBe(true)
    expect(asPhoto('/tmp/CHART.PNG', 1000)).toBe(true)
    expect(asPhoto('/tmp/report.pdf', 1000)).toBe(false)
    expect(asPhoto('/tmp/README', 1000)).toBe(false)
    expect(asPhoto('/tmp/demo.gif', 1000)).toBe(false)
  })

  test('each listed extension, in either case, goes as a photo, and a name with no extension or another one does not', () => {
    expect([...PHOTO_EXTS]).toEqual(['.jpg', '.jpeg', '.png', '.webp'])
    for (const ext of PHOTO_EXTS) {
      expect(asPhoto(`/w/shot${ext}`, 1000)).toBe(true)
      expect(asPhoto(`/w/shot${ext.toUpperCase()}`, 1000)).toBe(true)
    }
    expect(asPhoto('/w/Shot.Png', 1000)).toBe(true)
    for (const name of ['/w/shot', '/w/png', '/w/shot.png.txt', '/w/shot.pdf', '/w/.png']) expect(asPhoto(name, 1000)).toBe(false)
  })

  test('an image at the size Telegram takes as a photo goes as a photo, and one a byte over it does not', () => {
    expect(PHOTO_MAX_BYTES).toBe(10_485_760)
    expect(asPhoto('/w/shot.png', PHOTO_MAX_BYTES)).toBe(true)
    expect(asPhoto('/w/shot.png', PHOTO_MAX_BYTES + 1)).toBe(false)
    expect(asPhoto('/w/notes.txt', PHOTO_MAX_BYTES)).toBe(false)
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
  // A document in an image's place is named a document.
  expect(fileWords('/w/big.png', 'image-document')).toBe('(document: big.png)')
})

test('after a 400 an animation goes once more as a photo, or over the size Telegram takes as a photo as a document in its place, a photo goes as a document, and a document goes no further', () => {
  expect(fallbackOf('animation', 1000)).toBe('photo')
  expect(fallbackOf('animation', PHOTO_MAX_BYTES)).toBe('photo')
  expect(fallbackOf('animation', PHOTO_MAX_BYTES + 1)).toBe('image-document')
  expect(fallbackOf('photo', 1000)).toBe('image-document')
  expect(fallbackOf('photo', PHOTO_MAX_BYTES + 1)).toBe('image-document')
  expect(fallbackOf('document', 1000)).toBeUndefined()
  expect(fallbackOf('image-document', 1000)).toBeUndefined()
})
