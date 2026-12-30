import { adaptLegacyExtension } from '@mico/coding-agent'
import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createEditFeedbackAndBreakerExtension } from './index'

describe('edit-feedback', () => {
  it('user edits a file repeatedly when Edit fails twice, then breaker blocks until Read and diff shows on success', async () => {
    const testHarness = await createKernelTestHarness({
      files: { 'src/a.ts': 'export const val = 1\nexport const keep = 2\n' },
      plugins: [
        adaptLegacyExtension(createEditFeedbackAndBreakerExtension({ maxConsecutiveFailures: 2 }))
      ],
      responses: [
        // 1st failed edit
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'nope1', new_string: 'x' },
            'e1'
          )
        ]),
        // 2nd failed edit
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'nope2', new_string: 'x' },
            'e2'
          )
        ]),
        // 3rd edit must be blocked by circuit breaker
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'val = 1', new_string: 'val = 2' },
            'e3'
          )
        ]),
        // Read resets circuit breaker
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        // Now Edit succeeds and includes windowed diff in output
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'val = 1', new_string: 'val = 2' },
            'e4'
          )
        ]),
        fauxResponse('Done.')
      ]
    })

    try {
      await testHarness.prompt('Update val.')
      const traces = testHarness.getToolTraces()
      expect(traces[2].isError).toBe(true)
      expect(traces[2].errorKind).toBe('blocked')
      expect(traces[2].output).toContain('Edit circuit breaker')
      expect(traces[4].isError).toBe(false)
      expect(traces[4].output).toContain('@@ -1,2 +1,2 @@')
      expect(traces[4].output).toContain('+ export const val = 2')
    } finally {
      await testHarness.cleanup()
    }
  })
})
