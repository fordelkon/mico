import { type ChatProviderMessage, createChatProvider } from '@mico/ai-providers'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TEST_PROFILE,
  TOOL_CALL_FIXTURE,
  createSessionStore,
  removeTemporaryPaths
} from './__tests__/test-helpers'

const prompt = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Read the file.' }] }

afterEach(removeTemporaryPaths)

async function setup() {
  const { database, runtime: service } = await createSessionStore()
  const session = service.createSession({ title: 'Replay', defaultProfile: TEST_PROFILE })
  const begin = (requestId: string, retry = false) =>
    service.beginTurn({
      sessionId: session.id,
      requestId,
      userMessage: prompt,
      profile: TEST_PROFILE,
      retry
    })
  return { database, service, session, begin }
}

describe('Checkpoint provider replay', () => {
  it.each(['journal', 'legacy'] as const)(
    'user resumes %s history when compacted, then summary reaches the provider before continuation',
    async (mode) => {
      const { database, service, session, begin } = await setup()
      begin('covered').complete({ role: 'assistant', parts: [{ type: 'text', text: 'Covered.' }] })
      const source = service.getCompactionSource(session.id)
      if (!source) throw new Error('Expected source.')
      const tail = begin('tail')
      const assistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
        ...TOOL_CALL_FIXTURE.assistant,
        replay: { provider: 'openai-responses', responseId: 'old-chain' },
        providerMetadata: { vendor: { tag: 'retain' } },
        parts: [
          {
            type: 'reasoning',
            text: 'Reasoning.',
            providerMetadata: { anthropic: { signature: 'signed' } }
          },
          ...TOOL_CALL_FIXTURE.assistant.parts
        ]
      }
      if (mode === 'journal') {
        tail.recordModelStep({ index: 1, assistant })
        tail.recordToolExecutionStarted({ index: 1, toolCallId: 'read', startedAt: 1 })
        tail.recordToolExecutionSettled(TOOL_CALL_FIXTURE.settlement)
      } else tail.recordStep({ index: 1, assistant, toolResults: [TOOL_CALL_FIXTURE.result] })
      const final = {
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'Tail.' }]
      }
      if (mode === 'journal') tail.recordModelStep({ index: 2, assistant: final })
      else tail.recordStep({ index: 2, assistant: final, toolResults: [] })
      tail.complete(final)
      const history = () =>
        database.connection.prepare('SELECT * FROM session_nodes ORDER BY session_sequence').all()
      const before = history()
      const transcript = service.loadSession(session.id).messages
      service.acceptContextCheckpoint({
        sessionId: session.id,
        summary: 'Summary.',
        coverage: { throughSequence: source.throughSequence },
        sourceDigest: source.sourceDigest
      })
      const current = begin('current')
      const bodies: unknown[] = []
      const provider = createChatProvider(
        { provider: 'openai-responses', baseUrl: 'https://example.test/v1', modelId: 'model' },
        {
          createId: () => 'id',
          fetch: async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)))
            return new Response(
              'event: response.completed\ndata: {"response":{"id":"new-chain"}}\n\n',
              { headers: { 'content-type': 'text/event-stream' } }
            )
          }
        }
      )
      const send = async (messages: ChatProviderMessage[]) => {
        for await (const _part of await provider.stream({
          messages,
          thinkingEffort: 'none',
          signal: new AbortController().signal
        })) {
          /* Consume the actual serialized request. */
        }
      }
      await send(current.replayMessages)
      expect(bodies[0]).toMatchObject({
        input: [
          {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: expect.stringMatching(/^Historical conversation checkpoint:.*"Summary\."$/s)
              }
            ]
          },
          { role: 'user', content: [{ type: 'input_text', text: 'Read the file.' }] },
          { type: 'function_call', call_id: 'read', name: 'Read', arguments: '{"file_path":"a"}' },
          { type: 'function_call_output', call_id: 'read', output: 'contents' },
          { role: 'assistant', content: [{ type: 'output_text', text: 'Tail.' }] },
          { role: 'user', content: [{ type: 'input_text', text: 'Read the file.' }] }
        ]
      })
      expect(bodies[0]).not.toHaveProperty('previous_response_id')
      expect(
        current.replayMessages.filter((message) => message.role === 'assistant')
      ).toContainEqual(
        expect.objectContaining({
          parts: assistant.parts,
          providerMetadata: assistant.providerMetadata
        })
      )
      current.fail({ code: 'provider_error', message: 'Offline' })
      const retry = begin('retry', true)
      expect(retry.replayMessages).toEqual(current.replayMessages)
      await send(retry.replayMessages)
      expect(bodies[1]).toEqual(bodies[0])
      expect(history().slice(0, before.length)).toEqual(before)
      expect(service.loadSession(session.id).messages).toEqual([...transcript, prompt])
      retry.recordModelStep({
        index: 1,
        assistant: {
          role: 'assistant',
          parts: [{ type: 'text', text: 'New.' }],
          replay: { provider: 'openai-responses', responseId: 'new-chain' }
        }
      })
      retry.complete({ role: 'assistant', parts: [{ type: 'text', text: 'New.' }] })
      await send(begin('next').replayMessages)
      expect(bodies[2]).toMatchObject({
        previous_response_id: 'new-chain',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Read the file.' }] }]
      })
    }
  )

  it('user compacts again when a checkpoint exists, then covered history stays summarized', async () => {
    const { service, session, begin } = await setup()
    begin('covered').complete({ role: 'assistant', parts: [{ type: 'text', text: 'Old detail.' }] })
    const original = service.getCompactionSource(session.id)
    if (!original) throw new Error('Expected source.')
    service.acceptContextCheckpoint({
      sessionId: session.id,
      summary: 'Current checkpoint.',
      coverage: { throughSequence: original.throughSequence },
      sourceDigest: original.sourceDigest
    })

    const repeated = service.getCompactionSource(session.id)
    expect(repeated?.messages).toEqual([
      {
        role: 'user',
        parts: [{ type: 'text', text: expect.stringContaining('Current checkpoint.') }]
      }
    ])
    expect(repeated?.sourceDigest).toBe(original.sourceDigest)
    begin('uncovered').complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'New detail.' }]
    })
    const incremental = service.getCompactionSource(session.id)
    expect(incremental?.messages).toEqual([
      ...repeated!.messages,
      prompt,
      { role: 'assistant', parts: [{ type: 'text', text: 'New detail.' }] }
    ])
  })
})
