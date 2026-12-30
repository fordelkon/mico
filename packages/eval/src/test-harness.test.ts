import { access } from 'node:fs/promises'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createTestHarness } from '@mico/agent-runtime/testing'

describe('createTestHarness', () => {
  it('user runs a scripted turn when using createTestHarness, then files, auto-approved tools, events, usage, and cleanup work', async () => {
    const harness = await createTestHarness({
      files: { 'src/note.txt': 'before\n' },
      responses: [
        fauxResponse(
          [
            fauxToolCall(
              'Edit',
              { file_path: 'src/note.txt', old_string: 'before', new_string: 'after' },
              'edit-1'
            )
          ],
          { usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } }
        ),
        fauxResponse('Updated src/note.txt.', {
          usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 }
        })
      ]
    })

    const workspaceDir = harness.cwd
    try {
      const turn = await harness.prompt('Update src/note.txt')
      expect(turn.text).toBe('Updated src/note.txt.')
      expect(await harness.readFile('src/note.txt')).toBe('after\n')

      await harness.writeFile('nested/extra.txt', 'extra\n')
      expect(await harness.readFile('nested/extra.txt')).toBe('extra\n')

      expect(harness.getAssistantTexts()).toEqual(['Updated src/note.txt.'])
      expect(harness.getToolTraces()).toHaveLength(1)
      expect(harness.getToolTraces()[0]?.toolName).toBe('Edit')
      expect(harness.getToolTraces()[0]?.isError).toBe(false)
      expect(harness.events.length).toBeGreaterThan(0)
      expect(harness.eventsOfType('tool_execution_end')).toHaveLength(1)
      expect(harness.getTotalUsage().totalTokens).toBe(125)

      harness.appendResponses([fauxResponse('Follow-up ok.')])
      const second = await harness.prompt('Confirm')
      expect(second.text).toBe('Follow-up ok.')
      expect(harness.getAssistantTexts()).toEqual(['Updated src/note.txt.', 'Follow-up ok.'])

      harness.setResponses([fauxResponse('Reset queue ok.')])
      const third = await harness.prompt('Third')
      expect(third.text).toBe('Reset queue ok.')
    } finally {
      await harness.cleanup()
    }

    await expect(access(workspaceDir)).rejects.toThrow(/ENOENT/)
  })

  it('user sets approval to deny-all when calling createTestHarness, then mutating tools are denied', async () => {
    const harness = await createTestHarness({
      policy: { approval: 'deny-all' },
      files: { 'src/note.txt': 'original\n' },
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/note.txt', old_string: 'original', new_string: 'mutated' },
            'edit-denied'
          )
        ]),
        fauxResponse('Denied as expected.')
      ]
    })

    try {
      const turn = await harness.prompt('Try editing')
      expect(turn.text).toBe('Denied as expected.')
      expect(await harness.readFile('src/note.txt')).toBe('original\n')
      expect(harness.getToolTraces()[0]?.errorKind).toBe('denied')
    } finally {
      await harness.cleanup()
    }
  })
})
