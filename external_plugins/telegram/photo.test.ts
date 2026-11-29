// The one choice of how a file goes to a person, and the name its message
// takes from that choice (see photo.ts).
import { describe, expect, test } from 'bun:test'
import { asPhoto, fileWords } from './photo.ts'

describe('a file as a photo or a document', () => {
  test('a .png in either case goes as a photo, and a .pdf and a name with no extension as documents', () => {
    expect(asPhoto('/tmp/chart.png')).toBe(true)
    expect(asPhoto('/tmp/CHART.PNG')).toBe(true)
    expect(asPhoto('/tmp/report.pdf')).toBe(false)
    expect(asPhoto('/tmp/README')).toBe(false)
  })

  test('a file sent as a photo is named (photo: <name>), any other (document: <name>)', () => {
    expect(fileWords('/tmp/chart.png', true)).toBe('(photo: chart.png)')
    expect(fileWords('/tmp/report.pdf', false)).toBe('(document: report.pdf)')
    // To another bot a .png goes as a document, and is named so.
    expect(fileWords('/tmp/chart.png', false)).toBe('(document: chart.png)')
  })
})
