import type { ChatProviderMessage } from '@mico/ai-providers'
import type { MemoryContext, MemoryQueryOptions } from '@mico/protocol'
import { describe, expect, it, vi } from 'vitest'
import { captureMemoryReference } from './memory-reference'

describe('Turn memory references', () => {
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

  it('user captures memory reference when cwd options are provided, then preferences receives the workspace', async () => {
    const preferencesSpy = vi.fn<MemoryContext['preferences']>(async () => '')
    const userMessage = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Check auth' }]
    }

    const options: MemoryQueryOptions = { cwd: '/workspace/repo' }
    await captureMemoryReference({ preferences: preferencesSpy }, userMessage, options)
    expect(preferencesSpy).toHaveBeenLastCalledWith('Check auth', { cwd: '/workspace/repo' })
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
