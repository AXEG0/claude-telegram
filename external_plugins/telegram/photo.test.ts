// The one choice of how a file goes to a person, and the name its message
// takes from that choice (see photo.ts): an image by its extension, in any
// case, no larger than the size Telegram takes as a photo.
import { describe, expect, test } from 'bun:test'
import { asPhoto, fileWords, PHOTO_EXTS, PHOTO_MAX_BYTES } from './photo.ts'

describe('a file as a photo or a document', () => {
  test('a .png in either case goes as a photo, and a .pdf and a name with no extension as documents', () => {
    expect(asPhoto('/tmp/chart.png', 1000)).toBe(true)
    expect(asPhoto('/tmp/CHART.PNG', 1000)).toBe(true)
    expect(asPhoto('/tmp/report.pdf', 1000)).toBe(false)
    expect(asPhoto('/tmp/README', 1000)).toBe(false)
  })

  test('each listed extension, in either case, goes as a photo, and a name with no extension or another one does not', () => {
    expect([...PHOTO_EXTS]).toEqual(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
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

  test('a file sent as a photo is named (photo: <name>), any other (document: <name>)', () => {
    expect(fileWords('/tmp/chart.png', true)).toBe('(photo: chart.png)')
    expect(fileWords('/tmp/report.pdf', false)).toBe('(document: report.pdf)')
    // To another bot a .png goes as a document, and is named so.
    expect(fileWords('/tmp/chart.png', false)).toBe('(document: chart.png)')
  })
})
