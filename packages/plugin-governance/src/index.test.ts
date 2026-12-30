import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createGovernancePlugin } from './index'

describe('@mico/plugin-governance', () => {
  it('user enables GovernancePlugin when reading a secret, then outputs redact tokens and taint persists', async () => {
    const fakeSecret = `ghp_${'A'.repeat(36)}`
    let lastTaintTier: string | undefined

    const harness = await createKernelTestHarness({
      files: { 'notes.txt': `token=${fakeSecret}\n` },
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' }, 'r-1')]),
        fauxResponse('Read completed safely.')
      ],
      plugins: [
        createGovernancePlugin({
          onTaintChange: (_sessionId, taint) => {
            lastTaintTier = taint.sensitivityTier
          }
        })
      ]
    })
    try {
      const result = await harness.prompt('Read notes.txt')
      expect(result.toolTraces[0]?.output).not.toContain(fakeSecret)
      expect(lastTaintTier).toBe('sensitive_secret')
    } finally {
      await harness.cleanup()
    }
  })
})
