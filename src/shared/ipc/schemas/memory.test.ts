import { describe, expect, it } from 'vitest'

import { MemoryItemSchema, MemoryRequestSchema } from './memory'

describe('memory IPC schemas', () => {
  it('user saves memory content when multi-byte UTF-8 exceeds 4 KiB, then validation rejects by UTF-8 bytes rather than UTF-16 length', () => {
    const baseSave = {
      action: 'save' as const,
      key: 'utf8-budget',
      scope: 'user' as const,
      summary: 'UTF-8 budget check',
      category: 'user' as const,
      expectedRevision: 0
    }

    // 1,365 CJK characters = 4,095 UTF-8 bytes (<= 4,096)
    expect(MemoryRequestSchema.safeParse({ ...baseSave, content: '偏'.repeat(1365) }).success).toBe(
      true
    )

    // 1,366 CJK characters = 4,098 UTF-8 bytes (> 4,096) despite only 1,366 UTF-16 code units
    const overByteLimit = MemoryRequestSchema.safeParse({
      ...baseSave,
      content: '偏'.repeat(1366)
    })
    expect(overByteLimit.success).toBe(false)
    expect(overByteLimit.error?.issues[0]?.message).toBe(
      'Memory content must not exceed 4 KiB of UTF-8 text.'
    )

    // Exact 4,096 ASCII bytes pass; 4,097 fail with the same message
    expect(MemoryRequestSchema.safeParse({ ...baseSave, content: 'x'.repeat(4096) }).success).toBe(
      true
    )
    const overAsciiLimit = MemoryItemSchema.safeParse({
      key: 'utf8-budget',
      scope: 'user',
      summary: 'UTF-8 budget check',
      content: 'x'.repeat(4097),
      category: 'user',
      revision: 1,
      updatedAt: 1
    })
    expect(overAsciiLimit.success).toBe(false)
    expect(overAsciiLimit.error?.issues[0]?.message).toBe(
      'Memory content must not exceed 4 KiB of UTF-8 text.'
    )
  })
})
