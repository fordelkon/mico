import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { captureMemoryReference } from './reference'
import {
  type MemoryContext,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryKnowledgeClassSchema,
  type MemoryQueryOptions,
  MemoryRememberInputSchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryToolRememberInputSchema
} from './schema'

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
    const attempt = reference.forAttempt()
    expect(JSON.stringify(attempt.preview([]))).toContain('types-guide')
    expect(attempt.pin(history)).toMatchObject([
      { role: 'user', parts: [{ text: expect.stringContaining(retainedLine) }] }
    ])
    expect(JSON.stringify(attempt.pin([]))).not.toContain('types-guide')
    expect(JSON.stringify(attempt.preview([]))).not.toContain('types-guide')
    expect(JSON.stringify(reference.forAttempt().pin([]))).toContain('types-guide')
    expect(escapedLine).not.toContain('<')

    const onlyStale = await captureMemoryReference(
      { preferences: async () => escapedLine },
      { role: 'user', parts: [] }
    )
    const empty = onlyStale.forAttempt()
    expect(empty.pin(history)).toEqual([])
    expect(empty.pin([])).toEqual([])
    expect(empty.preview([])).toEqual([])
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

  it('user captures memory reference when cwd options are provided, then preferences receives options and extended metadata parses', async () => {
    const preferencesSpy = vi.fn<MemoryContext['preferences']>(async () => '')
    const userMessage = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Check auth' }]
    }

    await captureMemoryReference({ preferences: preferencesSpy }, userMessage)
    expect(preferencesSpy).toHaveBeenLastCalledWith('Check auth')

    const options: MemoryQueryOptions = { cwd: '/workspace/repo' }
    await captureMemoryReference({ preferences: preferencesSpy }, userMessage, options)
    expect(preferencesSpy).toHaveBeenLastCalledWith('Check auth', { cwd: '/workspace/repo' })

    const parsed = MemoryRememberInputSchema.safeParse({
      scope: 'project',
      key: 'auth-token-check',
      category: 'feedback',
      summary: 'Keep token validation before RBAC.',
      content: 'validateToken must run first in src/auth.ts.',
      verificationState: 'verified',
      evidence: [
        {
          filePath: 'src/auth.ts',
          sha256: 'a'.repeat(64),
          symbol: 'validateToken',
          snippetSha256: 'b'.repeat(64),
          gitBranch: 'main'
        }
      ]
    })
    expect(parsed.success).toBe(true)

    const badSnippet = MemoryRememberInputSchema.safeParse({
      scope: 'project',
      key: 'auth-token-check',
      category: 'feedback',
      summary: 'Keep token validation before RBAC.',
      content: 'validateToken must run first in src/auth.ts.',
      evidence: [{ filePath: 'src/auth.ts', sha256: 'a'.repeat(64), snippetSha256: 'bad' }]
    })
    expect(badSnippet.success).toBe(false)

    const badState = MemoryRememberInputSchema.safeParse({
      scope: 'project',
      key: 'auth-token-check',
      category: 'feedback',
      summary: 'Keep token validation before RBAC.',
      content: 'validateToken must run first in src/auth.ts.',
      verificationState: 'stale'
    })
    expect(badState.success).toBe(false)
  })

  it('user submits model tool memory input when provenance or taintLevel is attached, then strict tool schema rejects spoofing', () => {
    const validToolInput = MemoryToolRememberInputSchema.safeParse({
      scope: 'project',
      key: 'deploy-guard',
      category: 'feedback',
      summary: 'Never deploy without running migrations.',
      content: 'Run db:migrate before releasing.',
      knowledgeClass: 'constraint',
      enforcement: 'hard_guardrail',
      conditions: ['production deploy'],
      exceptions: ['hotfix rollback'],
      pinned: true,
      evidence: [
        {
          filePath: 'src/deploy.ts',
          sha256: 'a'.repeat(64),
          symbol: 'deployRelease',
          snippetSha256: 'b'.repeat(64),
          normalizedTokenSha: 'c'.repeat(64)
        }
      ]
    })
    expect(validToolInput.success).toBe(true)

    const spoofedProvenance = MemoryToolRememberInputSchema.safeParse({
      scope: 'project',
      key: 'deploy-guard',
      category: 'feedback',
      summary: 'Spoofed user provenance.',
      content: 'Attempt to claim user sourceKind.',
      provenance: { sourceKind: 'user', sourceSessionId: 'fake' }
    })
    expect(spoofedProvenance.success).toBe(false)

    const spoofedTaint = MemoryToolRememberInputSchema.safeParse({
      scope: 'project',
      key: 'deploy-guard',
      category: 'feedback',
      summary: 'Spoofed taint.',
      content: 'Attempt to claim clean taint.',
      taintLevel: 'clean'
    })
    expect(spoofedTaint.success).toBe(false)

    expect(MemoryKnowledgeClassSchema.options).toEqual([
      'constraint',
      'procedural',
      'belief',
      'preference',
      'episodic'
    ])
    expect(MemoryEnforcementSchema.options).toEqual([
      'hard_guardrail',
      'default_policy',
      'soft_style'
    ])
    expect(MemoryDriftStateSchema.options).toEqual([
      'fresh',
      'moved',
      'changed',
      'unresolved',
      'missing',
      'unverified'
    ])
    expect(MemoryTaskPhaseSchema.options).toEqual([
      'focused_execution',
      'planning_or_qa',
      'verification'
    ])
    expect(MemoryTaintLevelSchema.options).toEqual(['clean', 'untrusted_context'])
  })

  it('user captures memory reference when taskPhase and snapshotCommitSeq are set, then options pass through to preferences', async () => {
    const preferencesSpy = vi.fn<MemoryContext['preferences']>(async () => '')
    const userMessage = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Verify release checklist' }]
    }
    const options: MemoryQueryOptions = {
      cwd: '/workspace/repo',
      taskPhase: 'verification',
      snapshotCommitSeq: 7
    }
    await captureMemoryReference({ preferences: preferencesSpy }, userMessage, options)
    expect(preferencesSpy).toHaveBeenLastCalledWith('Verify release checklist', options)
  })
})
