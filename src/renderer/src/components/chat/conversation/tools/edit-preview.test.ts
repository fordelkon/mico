import { describe, expect, it } from 'vitest'

import { editPreview } from './edit-preview'

describe('editPreview', () => {
  it('user edits separated lines in a block when reviewing the diff, then only changed lines count and long unchanged spans collapse', () => {
    const sharedMiddle = Array.from(
      { length: 8 },
      (_, index) => `const keep${index + 1} = ${index + 1}`
    )
    const oldText = [
      'const header = 0',
      'const first = 1',
      ...sharedMiddle,
      'const last = 2',
      'const footer = 3'
    ].join('\n')
    const newText = [
      'const header = 0',
      'const first = 10',
      ...sharedMiddle,
      'const last = 20',
      'const footer = 3'
    ].join('\n')

    const preview = editPreview({ oldText, newText })

    expect(preview.addedCount).toBe(2)
    expect(preview.removedCount).toBe(2)
    expect(preview.added).toEqual(['const first = 10', 'const last = 20'])
    expect(preview.removed).toEqual(['const first = 1', 'const last = 2'])
    expect(preview.lines.some((line) => line.kind === 'omitted' && line.omittedCount === 4)).toBe(
      true
    )
  })

  it('user rewrites more lines than the bounded diff limit when reviewing the diff, then the preview falls back cleanly', () => {
    const oldText = Array.from({ length: 140 }, (_, index) => `old line ${index}`).join('\n')
    const newText = Array.from({ length: 140 }, (_, index) => `new line ${index}`).join('\n')

    const preview = editPreview({ oldText, newText })

    expect(preview.removedCount).toBe(140)
    expect(preview.addedCount).toBe(140)
    expect(preview.lines).toHaveLength(280)
  })
})
