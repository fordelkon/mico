import { TextGeneration } from '@mico/agent-core'
import { type ChatProvider, providerFinish } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { describe, expect, it, vi } from 'vitest'
import { prepareTextRequest, TitleGenerator } from './title-generator'

describe('TitleGenerator', () => {
  it('user chooses a title model when starting a chat, then only that model receives the title request at its own depth', async () => {
    const titleProvider = createFauxChatProvider({
      responses: [fauxResponse('Project notes')],
      capabilities: { selectableEfforts: ['low', 'high'], defaultEffort: 'high' }
    })
    const conversation = createFauxChatProvider()
    const renamed = Promise.withResolvers<string>()
    const textGeneration = new TextGeneration()
    const generator = new TitleGenerator({
      textGeneration,
      getTitleOptions: () => ({
        enabled: true,
        instructions: '',
        thinkingEffort: 'low',
        resolveProvider: () => titleProvider
      }),
      renameIfCurrentTitle: (_id, _previous, next) => {
        renamed.resolve(next)
        return null
      }
    })
    generator.maybeGenerate({
      sessionId: 'session',
      provider: conversation,
      sourceText: 'Review my notes',
      signal: new AbortController().signal
    })
    expect(await renamed.promise).toBe('Project notes')
    expect(conversation.getState().callCount).toBe(0)
    expect(titleProvider.getState().requests[0].thinkingEffort).toBe('low')
    await textGeneration.drain()
  })

  it('user sees a title capped at 50 characters when generation returns more, then the rest is trimmed', async () => {
    const textGeneration = new TextGeneration()
    const renameAttempt = Promise.withResolvers<string>()
    const renameIfCurrentTitle = vi.fn<
      ConstructorParameters<typeof TitleGenerator>[0]['renameIfCurrentTitle']
    >((_sessionId, _currentTitle, title) => {
      renameAttempt.resolve(title)
      return null
    })
    const generator = new TitleGenerator({ textGeneration, renameIfCurrentTitle })
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta' as const, id: 'title', delta: `Title: "${'😀'.repeat(51)}"!` }
          yield providerFinish({ reason: 'stop' })
        }
      })
    }

    generator.maybeGenerate({
      sessionId: 'session',
      provider,
      sourceText: 'Hello',
      signal: new AbortController().signal
    })

    expect(await renameAttempt.promise).toBe('😀'.repeat(50))
    expect(renameIfCurrentTitle).toHaveBeenCalledWith('session', 'New chat', '😀'.repeat(50))
    await textGeneration.drain()
  })

  it('user prepares a plain text request when generating a title, then system and user turns are built without summary framing', () => {
    const controller = new AbortController()
    const request = prepareTextRequest({
      instructions: 'Write a concise title.',
      text: 'Refactor compaction codec',
      signal: controller.signal
    })
    expect(request).toEqual({
      messages: [
        { role: 'system', parts: [{ type: 'text', text: 'Write a concise title.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Refactor compaction codec' }] }
      ],
      thinkingEffort: 'none',
      signal: controller.signal
    })
  })
})
