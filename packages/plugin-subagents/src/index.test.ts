import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createSubagentsPlugin } from './index'

describe('@mico/plugin-subagents', () => {
  it('user enables SubagentsPlugin when delegating an explorer task, then child createSession runs with attenuated read-only tools', async () => {
    const childProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'target.txt' }, 'child-r1')]),
        fauxResponse('Observed evidence-42 in target.txt.')
      ]
    })

    const harness = await createKernelTestHarness({
      files: { 'target.txt': 'evidence-42\n' },
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnSubagent',
            { role: 'explorer', task: 'Read target.txt and report its value.' },
            'sub-1'
          )
        ]),
        fauxResponse('Subagent confirmed evidence-42.')
      ],
      plugins: [
        createSubagentsPlugin({
          provider: childProvider,
          parentPolicy: 'auto-approve'
        })
      ]
    })
    try {
      const result = await harness.prompt('Delegate reading target.txt')
      expect(result.text).toBe('Subagent confirmed evidence-42.')
      expect(result.toolTraces[0]?.isError).toBe(false)
      expect(result.toolTraces[0]?.output).toContain('evidence-42')
      expect(childProvider.getState().callCount).toBe(2)
      const childTools = childProvider.getState().requests[0]?.tools?.map((t) => t.name)
      expect(childTools).toEqual(['Read', 'Glob', 'Grep'])
    } finally {
      await harness.cleanup()
    }
  })
})
