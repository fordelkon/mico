import { describe, expect, it } from 'vitest'
import { hasMutatedWorkspaceFlag, MutatedWorkspaceDetailsSchema } from './code-mode'

describe('MutatedWorkspaceDetailsSchema and hasMutatedWorkspaceFlag', () => {
  it('user receives tool details with mutatedWorkspace true when checking mutation, then helper returns true', () => {
    expect(MutatedWorkspaceDetailsSchema.safeParse({ mutatedWorkspace: true }).success).toBe(true)
    expect(hasMutatedWorkspaceFlag({ mutatedWorkspace: true })).toBe(true)
    expect(hasMutatedWorkspaceFlag({ mutatedWorkspace: true, extra: 'ok' })).toBe(true)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['false flag', { mutatedWorkspace: false }],
    ['missing flag', {}],
    ['string flag', { mutatedWorkspace: 'true' }],
    ['number value', 42],
    ['string value', 'mutatedWorkspace'],
    ['array value', [true]]
  ])(
    'user receives %s when checking mutatedWorkspace flag, then helper safely returns false',
    (_label, value) => {
      expect(MutatedWorkspaceDetailsSchema.safeParse(value).success).toBe(false)
      expect(hasMutatedWorkspaceFlag(value)).toBe(false)
    }
  )
})
