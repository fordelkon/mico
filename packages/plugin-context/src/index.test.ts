import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createContextPlugin } from './index'

describe('@mico/plugin-context', () => {
  it('user enables ContextPlugin when starting a session, then ReadToolResult and observation guidance register cleanly', async () => {
    const harness = await createKernelTestHarness({
      responses: [fauxResponse('Ready to inspect observations.')],
      plugins: [createContextPlugin()]
    })
    try {
      expect(harness.session.tools.list()).toEqual([
        'Read',
        'Write',
        'Edit',
        'Bash',
        'ReadToolResult'
      ])
      const result = await harness.prompt('Ready?')
      expect(result.text).toBe('Ready to inspect observations.')
      const systemMessages = (harness.provider.getState().requests[0]?.messages ?? [])
        .filter((message) => message.role === 'system')
        .flatMap((message) => message.parts.map((part) => (part.type === 'text' ? part.text : '')))
        .join('\n')
      expect(systemMessages).toContain('Observation Retrieval')
    } finally {
      await harness.cleanup()
    }
  })

  it('user enables ContextPlugin with frontier verification gate when editing without tests, then gate nudges until verification passes', async () => {
    const harness = await createKernelTestHarness({
      files: {
        'src/math.mjs': 'export const add = (a, b) => a - b\n',
        'test/math.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/math.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse('Fixed without running tests.'),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/math.test.mjs' }, 'b1')]),
        fauxResponse('Fixed and verified.')
      ],
      plugins: [
        createContextPlugin({
          frontier: {
            localContext: false,
            editFeedback: false,
            verificationGate: { maxUnverifiedNudges: 1 }
          }
        })
      ]
    })

    try {
      const result = await harness.prompt('Fix add in src/math.mjs.')
      expect(result.text).toBe('Fixed and verified.')
      const continuations = harness.events.filter((event) => event.type === 'continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('without running a passing test/verification command')
    } finally {
      await harness.cleanup()
    }
  })
})
