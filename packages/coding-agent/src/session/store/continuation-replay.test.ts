import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createAgentSession } from '../../create-agent-session'
import { defineExtension } from '../../extensions/types'

describe('Session continuation replay', () => {
  it('user repairs a draft when an extension asks to continue, then both prompts replay in order', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Draft'), fauxResponse('Bad format'), fauxResponse('Done')]
    })
    const session = await createAgentSession({
      provider,
      cwd: null,
      extensions: [
        defineExtension({
          name: 'review',
          setup(api) {
            api.onAfterModelStep(({ step }) =>
              step.index === 1
                ? { action: 'continue', continuationPrompt: 'Check the draft.' }
                : undefined
            )
          }
        })
      ],
      validateResponse: (text) => (text === 'Done' ? null : 'Expected Done')
    })
    try {
      const result = await session.prompt('Review')
      const replay = result.messages.filter((message) => message.role === 'user')
      const sent = provider
        .getState()
        .requests[2].messages.filter((message) => message.role === 'user')
      expect(replay).toEqual(sent)
      expect(replay.map((message) => message.parts[0])).toEqual([
        { type: 'text', text: 'Review' },
        { type: 'text', text: 'Check the draft.' },
        { type: 'text', text: expect.stringContaining('Expected Done') }
      ])
    } finally {
      await session.dispose()
    }
  })

  it('user stops when output is truncated, then unused recovery stays out of replay', async () => {
    const session = await createAgentSession({
      provider: createFauxChatProvider({
        responses: [fauxResponse('Draft', { finishReason: 'length' })]
      }),
      cwd: null,
      extensions: [
        defineExtension({
          name: 'stop',
          setup(api) {
            api.onAfterModelStep(() => ({ action: 'stop' }))
          }
        })
      ]
    })
    try {
      const result = await session.prompt('Review')
      expect(result.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    } finally {
      await session.dispose()
    }
  })
})
