import * as providers from '@mico/ai-providers/testing'
import * as coding from '@mico/agent-runtime'
import { expect, it } from 'vitest'
import { runContextHistory } from './context-history.mjs'

it('user reopens and branches a compacted session, then the model sees one retained read per request', async () => {
  const report = await runContextHistory(coding, providers)
  expect(report).toEqual({
    continued: { toolResults: 1, userTurns: 2 },
    resumed: { toolResults: 1, userTurns: 3 },
    branched: { toolResults: 1, userTurns: 2 }
  })
})

// Inject a regression only at the provider boundary. The actual session file stays intact.
function corruptRequest(marker, corrupt) {
  return {
    ...providers,
    createFauxChatProvider(options) {
      const provider = providers.createFauxChatProvider(options)
      return {
        ...provider,
        stream(input) {
          const latest = input.messages.at(-1)
          if (!latest.parts.some((part) => part.text === marker)) {
            return provider.stream(input)
          }
          return provider.stream({ ...input, messages: corrupt(input.messages) })
        }
      }
    }
  }
}

it.each([
  ['duplicates', (result) => [result, result]],
  ['loses', () => []],
  ['misattributes', (result) => [{ ...result, toolCallId: 'other-call' }]]
])(
  'user resumes when replay %s a read result, then the history probe rejects it',
  async (_, corrupt) => {
    const faulty = corruptRequest('HISTORY_RESUME', (messages) =>
      messages.map((message) =>
        message.role === 'tool' ? { ...message, parts: message.parts.flatMap(corrupt) } : message
      )
    )
    await expect(runContextHistory(coding, faulty)).rejects.toThrow(/resumed.*tool/i)
  }
)

it('user branches when the main reply leaks, then the history probe rejects it', async () => {
  const faulty = corruptRequest('HISTORY_BRANCH', (messages) => [
    ...messages.slice(0, -1),
    { role: 'assistant', parts: [{ type: 'text', text: 'HISTORY_MAIN' }] },
    messages.at(-1)
  ])
  await expect(runContextHistory(coding, faulty)).rejects.toThrow(/branched.*visible history/i)
})
