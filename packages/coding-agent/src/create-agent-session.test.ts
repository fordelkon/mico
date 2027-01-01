import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StepLimitError } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentSession, type SessionOptions } from './create-agent-session'
import { defineExtension } from './extensions/types'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

afterEach(removeTemporaryPaths)

describe('createAgentSession', () => {
  it.each([
    { work: 7_000, expected: { text: 'Denied.' }, calls: 2 },
    {
      work: 10_000,
      expected: { error: expect.stringContaining('time limit'), limit: 'time' },
      calls: 1
    }
  ])(
    'user waits for approval when work takes $work ms, then the model runs $calls times',
    async ({ work, expected, calls }) => {
      const cwd = await createTemporaryWorkspace('mico-active-budget-')
      await writeFile(join(cwd, 'note.txt'), 'note')
      let now = 1_000_000
      const provider = createFauxChatProvider({
        responses: [
          () => {
            now += work
            return fauxResponse([fauxToolCall('Read', { file_path: 'note.txt' }, 'read')])
          },
          fauxResponse('Denied.')
        ]
      })
      const requestApproval = vi.fn<() => Promise<boolean>>(async () => {
        now += 6_000
        return false
      })
      const session = await createAgentSession({
        provider,
        cwd,
        tools: { profile: 'read-only' },
        policy: { approval: requestApproval },
        limits: { maxDurationMs: 8_000 },
        extensions: [
          defineExtension({
            name: 'confirm-read',
            setup(api) {
              api.onToolCall(() => ({ action: 'ask', reason: 'Confirm read.' }))
            }
          })
        ]
      })
      const wall = vi.spyOn(Date, 'now').mockImplementation(() => now)
      const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const outcome = await session.prompt('Read note.txt').then(
          (result) => ({ text: result.text }),
          (error: Error) =>
            error instanceof StepLimitError
              ? { error: error.message, limit: error.limit }
              : { error: error.message }
        )
        expect(outcome).toEqual(expected)
        expect(requestApproval).toHaveBeenCalledOnce()
        expect(provider.getState().callCount).toBe(calls)
      } finally {
        wall.mockRestore()
        monotonic.mockRestore()
        await session.dispose()
      }
    }
  )

  it('user opens a saved session when a write was denied, then the reply survives without a file change', async () => {
    const cwd = await createTemporaryWorkspace('mico-session-options-')
    const sessionFile = join(cwd, 'session.jsonl')
    const note = join(cwd, 'note.txt')
    await writeFile(note, 'unchanged')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'note.txt', content: 'changed' })]),
        fauxResponse('Denied.')
      ]
    })
    const options: SessionOptions = {
      cwd,
      provider,
      tools: { profile: 'minimal', includeTools: ['Write'] },
      policy: { approval: 'deny-all' },
      limits: { maxSteps: 2 },
      context: { systemPrompt: 'Only report the result.' },
      storage: { sessionFile }
    }

    const session = await createAgentSession(options)
    try {
      const result = await session.prompt('Write note.txt')
      expect(result.toolTraces[0]?.errorKind).toBe('denied')
      expect(await readFile(note, 'utf8')).toBe('unchanged')
      const [request] = provider.getState().requests
      expect(request.tools?.map((tool) => tool.name)).toEqual(['Write'])
      expect(request.messages[0]).toMatchObject({
        role: 'system',
        parts: [
          expect.objectContaining({ text: expect.stringContaining('Only report the result.') })
        ]
      })
    } finally {
      await session.dispose()
    }

    const reopened = await createAgentSession({ cwd, provider, storage: { sessionFile } })
    try {
      expect(reopened.history.messages().at(-1)).toMatchObject({
        role: 'assistant',
        parts: [{ type: 'text', text: 'Denied.' }]
      })
    } finally {
      await reopened.dispose()
    }
  })
})
