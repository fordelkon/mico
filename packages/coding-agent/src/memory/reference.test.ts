import { describe, expect, it } from 'vitest'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { currentMemoryReference } from './reference'
import { MemoryRememberInputSchema } from './schema'

describe('Memory reference and schema contracts', () => {
  it('user updates a recalled memory when summaries contain escaped angle brackets, then stale summary lines are retired', () => {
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

    const result = currentMemoryReference(`${escapedLine}\n${retainedLine}`, history)
    expect(result).toBe(retainedLine)
    expect(escapedLine).not.toContain('<')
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
