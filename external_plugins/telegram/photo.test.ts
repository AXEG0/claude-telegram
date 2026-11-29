// Which file a reply sends as a photo (photo.ts): an image by its extension,
// in any case, no larger than the size Telegram takes as a photo.
import { expect, test } from 'bun:test'
import { asPhoto, PHOTO_EXTS, PHOTO_MAX_BYTES } from './photo.ts'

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
