import { describe, expect, it } from 'vitest'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { captureMemoryReference } from './reference'
import { MemoryRememberInputSchema } from './schema'

describe('Memory reference and schema contracts', () => {
  it('user updates a recalled memory when summaries contain escaped angle brackets, then stale summary lines are retired', async () => {
    const escapedLine = JSON.stringify({
      scope: 'project',
      key: 'types-guide',
      category: 'reference',
      summary: 'Prefer Array<string> over string[].',
      revision: 1,
      updatedAt: 100
    }).replaceAll('<', '\\u003c')
    const retainedLine = JSON.stringify({
      scope: 'user',
      key: 'language',
      category: 'user',
      summary: 'Answer concisely.',
      revision: 1,
      updatedAt: 100
    })
    const history: ChatProviderMessage[] = [
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'RememberMemory',
            isError: false,
            output: JSON.stringify({
              scope: 'project',
              key: 'types-guide',
              revision: 2,
              deleted: false
            })
          }
        ]
      }
    ]

    const reference = await captureMemoryReference(
      { preferences: async () => `${escapedLine}\n${retainedLine}` },
      { role: 'user', parts: [] }
    )
    expect(JSON.stringify(reference.preview([]))).toContain('types-guide')
    const pinned = reference.forAttempt()
    expect(pinned(history)).toMatchObject([
      { role: 'user', parts: [{ text: expect.stringContaining(retainedLine) }] }
    ])
    expect(JSON.stringify(pinned([]))).not.toContain('types-guide')
    expect(JSON.stringify(reference.forAttempt()([]))).toContain('types-guide')
    expect(escapedLine).not.toContain('<')

    const onlyStale = await captureMemoryReference(
      { preferences: async () => escapedLine },
      { role: 'user', parts: [] }
    )
    const attempt = onlyStale.forAttempt()
    expect(attempt(history)).toEqual([])
    expect(attempt([])).toEqual([])
  })

  it('user validates memory input when optional evidence and provenance are supplied, then valid metadata parses and malformed hashes reject', () => {
    const base = {
      scope: 'project' as const,
      key: 'auth-flow',
      category: 'reference' as const,
      summary: 'Auth middleware order.',
      content: 'Session lookup runs before authorization.'
    }
    const valid = MemoryRememberInputSchema.safeParse({
      ...base,
      evidence: [{ filePath: 'src/auth.ts', sha256: 'a'.repeat(64) }],
      provenance: { sourceSessionId: 'sess-1', sourceKind: 'user' }
    })
    expect(valid.success).toBe(true)

    const invalidHash = MemoryRememberInputSchema.safeParse({
      ...base,
      evidence: [{ filePath: 'src/auth.ts', sha256: 'not-a-sha256' }]
    })
    expect(invalidHash.success).toBe(false)
  })
})
