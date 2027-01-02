import type { ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { providerFinish } from '@mico/ai-providers'
import type { TurnStartRequest, TurnStreamEvent } from '@mico/protocol'
import { ToolPermissionDataSchema } from '@mico/protocol/schemas'
import { afterEach, describe, expect, it } from 'vitest'
import { Memories } from '../memory'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  removeTemporaryPaths,
  runTurn,
  textReply
} from './__tests__/test-helpers'
import { SessionHost } from './host/session-host'

async function* remember(): AsyncIterable<ProviderStreamPart> {
  yield {
    type: 'tool-input-available',
    toolCallId: 'remember',
    toolName: 'RememberMemory',
    input: {
      scope: 'project',
      key: 'answer-style',
      sourceQuote: 'concise Chinese answers',
      category: 'feedback',
      summary: 'Prefer concise Chinese answers.',
      content: 'For this project, the user prefers concise Chinese answers.'
    }
  }
  yield providerFinish({ reason: 'tool-calls' })
}

async function* forget(): AsyncIterable<ProviderStreamPart> {
  yield {
    type: 'tool-input-available',
    toolCallId: 'forget',
    toolName: 'ForgetMemory',
    input: { scope: 'project', key: 'answer-style', expectedRevision: 1 }
  }
  yield providerFinish({ reason: 'tool-calls' })
}

function send(sessionHost: SessionHost, request: TurnStartRequest): Promise<TurnStreamEvent[]> {
  return runTurn(sessionHost.agent, request, (event) => {
    if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
      const permission = ToolPermissionDataSchema.parse(event.chunk.data)
      if (permission.state === 'pending')
        sessionHost.respondToPermission('window', {
          approvalId: permission.approvalId,
          decision: 'allow'
        })
    }
  })
}

function request(sessionId: string, requestId: string): TurnStartRequest {
  return {
    sessionId,
    requestId,
    userMessage: { role: 'user', parts: [{ type: 'text', text: 'Continue with this project.' }] }
  }
}

function includesPreference(input: ChatProviderStreamInput): boolean {
  return input.messages.some((message) =>
    message.parts.some(
      (part) => part.type === 'text' && part.text.includes('Prefer concise Chinese answers.')
    )
  )
}

describe('Conversation memory', () => {
  afterEach(removeTemporaryPaths)

  it('user saves a preference when starting a chat, then new project chats reuse it until forgotten', async () => {
    const directory = await createTemporaryWorkspace('mico-memory-conversation-')
    const alpha = await createTemporaryWorkspace('mico-memory-alpha-')
    const beta = await createTemporaryWorkspace('mico-memory-beta-')
    const { database } = await createSessionStore()
    const inputs: ChatProviderStreamInput[] = []
    let calls = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        inputs.push(input)
        calls += 1
        if (calls === 1) return remember()
        if (calls === 4) return forget()
        return textReply('Done.')
      }
    }))
    const firstMemories = new Memories({ directory })
    const first = new SessionHost({
      database,
      models,
      memories: firstMemories,
      getTitleOptions: disableTitles,
      skillPreferences: isolatedSkillPreferences
    })
    try {
      const original = first.sessions.createSession({
        title: 'Learning',
        projectId: 'alpha',
        cwd: alpha,
        defaultProfile: null
      })
      const learn = request(original.id, 'learn')
      learn.userMessage.parts = [
        { type: 'text', text: 'Please remember I prefer concise Chinese answers for this project.' }
      ]
      const events = await send(first, learn)
      expect(events.at(-1)?.type).toBe('finish')
      expect(
        events.some(
          (event) => event.type === 'chunk' && event.chunk.type === 'data-tool-permission'
        )
      ).toBe(true)
    } finally {
      await first.agent.drain().finally(() => firstMemories.close())
    }

    const memories = new Memories({ directory })
    const reopened = new SessionHost({
      database,
      models,
      memories,
      getTitleOptions: disableTitles,
      skillPreferences: isolatedSkillPreferences
    })
    try {
      await memories.openContext({ projectId: 'alpha' }).remember({
        scope: 'project',
        category: 'reference',
        key: 'import-policy',
        summary: 'Check the importer contract.',
        content: 'Full importer record stays on demand.'
      })
      const citation = {
        scope: 'project',
        projectId: 'alpha',
        key: 'answer-style',
        revision: 1
      } as const
      const anchor = memories.getSourceAnchor(citation)
      if (!anchor) throw new Error('Expected a source event for the approved memory.')
      expect(reopened.sessions.getMemorySource(anchor, 'alpha')).toMatchObject({
        sessionTitle: 'Learning',
        turnOrdinal: 1,
        quoteMatched: true,
        excerpt: 'Please remember I prefer concise Chinese answers for this project.'
      })
      expect(reopened.sessions.getMemorySource(anchor, 'beta')).toBeNull()
      const otherProject = reopened.sessions.createSession({
        title: 'Other project',
        projectId: 'beta',
        cwd: beta,
        defaultProfile: null
      })
      expect((await send(reopened, request(otherProject.id, 'isolated'))).at(-1)?.type).toBe(
        'finish'
      )
      expect(includesPreference(inputs.at(-1)!)).toBe(false)

      const sameProject = reopened.sessions.createSession({
        title: 'New chat in alpha',
        projectId: 'alpha',
        cwd: alpha,
        defaultProfile: null
      })
      const reuse = request(sameProject.id, 'reuse')
      const correction = 'Forget answer-style and continue with import-policy.'
      reuse.userMessage.parts = [{ type: 'text', text: correction }]
      expect((await send(reopened, reuse)).at(-1)?.type).toBe('finish')
      const step1 = inputs.at(-2)!
      const step2 = inputs.at(-1)!
      expect(memories.getSourceAnchor(citation)).toBeNull()
      expect(includesPreference(step1)).toBe(true)
      // Mid-turn prefix stays byte-identical after ForgetMemory so KV cache is preserved;
      // the deletion receipt at the tail supersedes the earlier memory reference.
      expect(step2.messages.slice(0, step1.messages.length)).toEqual(step1.messages)
      expect(step2.messages.at(-1)).toMatchObject({
        role: 'tool',
        parts: [
          expect.objectContaining({
            toolName: 'ForgetMemory',
            isError: false,
            output: expect.stringContaining('"key":"answer-style"')
          })
        ]
      })
      const projection = JSON.stringify(step2.messages)
      expect(projection).toContain('Check the importer contract.')
      expect(projection).not.toContain('Full importer record stays on demand.')
      expect(reopened.sessions.loadSession(sameProject.id).messages[0]?.parts).toEqual([
        { type: 'text', text: correction }
      ])

      const afterDeletion = reopened.sessions.createSession({
        title: 'After deletion',
        projectId: 'alpha',
        cwd: alpha,
        defaultProfile: null
      })
      expect((await send(reopened, request(afterDeletion.id, 'forgotten'))).at(-1)?.type).toBe(
        'finish'
      )
      expect(includesPreference(inputs.at(-1)!)).toBe(false)

      // The deletion receipt remains in replay when this key is later restored.
      await memories.openContext({ projectId: 'alpha' }).remember({
        scope: 'project',
        category: 'feedback',
        key: 'answer-style',
        expectedRevision: 2,
        summary: 'Prefer detailed explanations.',
        content: 'Provide reasons behind recommendations.'
      })
      expect((await send(reopened, request(sameProject.id, 'restored'))).at(-1)?.type).toBe(
        'finish'
      )
      expect(JSON.stringify(inputs.at(-1)?.messages)).toContain('Prefer detailed explanations.')
    } finally {
      await reopened.agent.drain().finally(() => memories.close())
    }
  })
})
