import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatProvider } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { CodingAgent } from '@mico/coding-agent'
import type { TurnStreamEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  removeTemporaryPaths,
  runTurn
} from './__tests__/test-helpers'
import { ToolApprovals } from './governance/approvals'

const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'original'
}
const message = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'request' }] }

async function setup(provider: ChatProvider) {
  const { database, runtime } = await createSessionStore()
  const session = runtime.createSession({ title: 'Recovery', defaultProfile: null })
  const models = await createModels(() => provider, configuration, 'original-entry')
  return { database, runtime, session, models }
}

describe('TurnExecutor recovery', () => {
  afterEach(removeTemporaryPaths)

  it.each([true, false])(
    'user reopens when a worker settles (wait=%s), then only its parent receives the report once',
    async (wait) => {
      const directory = await createTemporaryWorkspace('mico-notice-db-')
      const cwd = await createTemporaryWorkspace('mico-notice-workspace-')
      const first = await createSessionStore({ directory })
      const { id: sessionId } = first.runtime.createSession({
        cwd,
        projectId: 'project',
        title: 'Background',
        defaultProfile: null
      })
      const release = Promise.withResolvers<void>()
      const worker = createFauxChatProvider({ responses: [fauxResponse('PRIVATE_FINDING')] })
      const parent = createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('SpawnAgent', {
              role: 'explorer',
              task: 'Check',
              background: true,
              detached: !wait
            })
          ]),
          ...(wait
            ? [
                () => {
                  release.resolve()
                  return fauxResponse([fauxToolCall('WaitAgents', { runIds: ['run_notice'] })])
                }
              ]
            : []),
          fauxResponse('Background work launched'),
          ...Array.from({ length: 6 }, () => fauxResponse('Done'))
        ]
      })
      const models = await createModels(() => parent)
      let restricted = false
      const open = (runtime: typeof first.runtime) =>
        new CodingAgent({
          runtime,
          models,
          getTitleOptions: disableTitles,
          skillPreferences: isolatedSkillPreferences,
          toolProfile: 'full',
          requestApproval: async () => true,
          resolveTurnPolicy: () => ({
            onlyBuiltInTools: restricted ? ['Read', 'SpawnAgent'] : undefined,
            subagents: {
              enabled: true,
              createRunId: () => 'run_notice',
              provider: {
                getModelCapabilities: async () => null,
                stream: async (input) => {
                  await release.promise
                  return worker.stream(input)
                }
              }
            }
          })
        })
      const agent = open(first.runtime)
      const settled = Promise.withResolvers<void>()
      const unsubscribe = agent.subscribeSubagentEvents((_id, event) => {
        if (event.type === 'run_snapshot' && event.run.state === 'completed') settled.resolve()
      })
      try {
        const events = await runTurn(agent, { sessionId, requestId: 'start', userMessage: message })
        expect(events.at(-1)?.type).toBe('finish')
        const messages = parent.getState().requests.at(-1)?.messages ?? []
        const results = JSON.stringify(messages.filter((item) => item.role === 'tool'))
        expect(results.includes('PRIVATE_FINDING')).toBe(wait)
        expect(JSON.stringify(messages.filter((item) => item.role === 'user'))).not.toContain(
          'PRIVATE_FINDING'
        )
        release.resolve()
        await settled.promise
      } finally {
        unsubscribe()
        await agent.drain()
        agent.dispose()
        first.database.close()
      }

      const reopened = await createSessionStore({ directory })
      const restored = open(reopened.runtime)
      const received = async (
        requestId: string,
        id = sessionId,
        approvalMode: 'ask' | 'plan' = 'ask'
      ) => {
        const events = await runTurn(restored, {
          sessionId: id,
          requestId,
          userMessage: message,
          approvalMode
        })
        expect(events.at(-1)?.type).toBe('finish')
        const messages = parent.getState().requests.at(-1)?.messages ?? []
        return JSON.stringify(messages.filter((item) => item.role === 'user')).includes(
          'PRIVATE_FINDING'
        )
      }
      try {
        const other = reopened.runtime.createSession({
          cwd,
          projectId: 'project',
          title: 'Other',
          defaultProfile: null
        })
        expect(await received('other', other.id)).toBe(false)
        const head = reopened.runtime.listBranches(sessionId)[0].headNodeId
        if (!head) throw new Error('Expected a saved branch head.')
        reopened.runtime.branchSession(sessionId, head)
        expect(await received('fork')).toBe(false)
        reopened.runtime.switchBranch(sessionId, 'main')
        restricted = true
        expect(await received('limited')).toBe(false)
        restricted = false
        expect(await received('policy', sessionId, 'plan')).toBe(false)
        expect(await received('eligible')).toBe(!wait)
        expect(await received('later')).toBe(false)
      } finally {
        await restored.drain()
        restored.dispose()
        reopened.database.close()
      }
    }
  )

  it('user stops a live tool batch when one sibling settled, then its known result remains durable and displayed', async () => {
    const cwd = await createTemporaryWorkspace('mico-live-sibling-')
    await writeFile(join(cwd, 'known.txt'), 'known result')
    await writeFile(join(cwd, 'waiting.txt'), 'waiting result')
    const waiting = Promise.withResolvers<void>()
    const known = Promise.withResolvers<void>()
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'tool-input-available' as const,
            toolCallId: 'known',
            toolName: 'Read',
            input: { file_path: 'known.txt' },
            dynamic: true
          }
          yield {
            type: 'tool-input-available' as const,
            toolCallId: 'waiting',
            toolName: 'Read',
            input: { file_path: 'waiting.txt' },
            dynamic: true
          }
        }
      })
    }
    const { database, runtime, models } = await setup(provider)
    const session = runtime.createSession({
      title: 'Project',
      defaultProfile: null,
      projectId: 'project',
      cwd
    })
    const executor = new CodingAgent({
      requestApproval: new ToolApprovals().request,
      models,
      runtime,
      getTitleOptions: disableTitles,
      skillPreferences: isolatedSkillPreferences,
      operations: {
        read: {
          readWindow: async (targetPath, _offset, _limit, signal) => {
            if (targetPath.endsWith('waiting.txt')) {
              waiting.resolve()
              await new Promise<never>((_resolve, reject) => {
                const onAbort = () => reject(signal.reason ?? new Error('Read aborted'))
                if (signal.aborted) onAbort()
                else signal.addEventListener('abort', onAbort, { once: true })
              })
            }
            return { text: 'known result', linesReturned: 1, hasMore: false }
          }
        }
      }
    })
    executor.startTurn(
      {
        ownerId: 'window',
        request: { sessionId: session.id, requestId: 'tools', userMessage: message }
      },
      (event) => {
        if (
          event.type === 'chunk' &&
          event.chunk.type === 'tool-output-available' &&
          event.chunk.toolCallId === 'known'
        ) {
          known.resolve()
        }
      }
    )
    await Promise.all([waiting.promise, known.promise])
    await executor.abortTurn({ ownerId: 'window', requestId: 'tools' })
    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [{ type: 'tool-trace', toolCallId: 'known', state: 'output-available' }],
      metadata: { completionState: 'stopped' }
    })
    const settlements = database.connection
      .prepare("SELECT COUNT(*) AS count FROM tool_ledger WHERE state = 'settled'")
      .get()
    expect(settlements).toEqual({ count: 1 })
  })

  it('user stops a pending response when sending again, then cancellation acknowledges durable settlement first', async () => {
    const started = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => ({
        async *[Symbol.asyncIterator]() {
          started.resolve()
          await released.promise
          yield* []
        }
      })
    }
    const { database, runtime, session, models } = await setup(provider)
    const executor = new CodingAgent({
      requestApproval: new ToolApprovals().request,
      models,
      runtime,
      getTitleOptions: disableTitles,
      skillPreferences: isolatedSkillPreferences
    })
    const events: TurnStreamEvent[] = []
    executor.startTurn(
      {
        ownerId: 'window',
        request: { sessionId: session.id, requestId: 'pending', userMessage: message }
      },
      (event) => events.push(event)
    )
    await started.promise
    let acknowledged = false
    const stopped = Promise.resolve(
      executor.abortTurn({ ownerId: 'window', requestId: 'pending' })
    ).then(() => {
      acknowledged = true
    })
    await Promise.resolve()
    expect(events.at(-1)).toEqual({ type: 'cancelled', requestId: 'pending' })
    expect(acknowledged).toBe(false)
    expect(database.connection.prepare('SELECT status FROM runs').get()).toEqual({
      status: 'running'
    })
    released.resolve()
    await stopped
    expect(database.connection.prepare('SELECT status FROM runs').get()).toEqual({
      status: 'cancelled'
    })
    expect(() =>
      runtime.startTurn({
        sessionId: session.id,
        requestId: 'next',
        userMessage: message,
        profile: models.toProfile(configuration, 'original-entry', 'none')
      })
    ).not.toThrow()
  })

  it('user quits during model capability lookup when setup is pending, then no run is created after storage closes', async () => {
    const capabilities = Promise.withResolvers<null>()
    const stream = vi.fn<ChatProvider['stream']>(async () => ({
      async *[Symbol.asyncIterator]() {}
    }))
    const { database, runtime, session, models } = await setup({
      stream,
      getModelCapabilities: () => capabilities.promise
    })
    const executor = new CodingAgent({
      requestApproval: new ToolApprovals().request,
      models,
      runtime,
      getTitleOptions: disableTitles,
      skillPreferences: isolatedSkillPreferences
    })
    vi.useFakeTimers()
    try {
      const events: TurnStreamEvent[] = []
      executor.startTurn(
        {
          ownerId: 'window',
          request: { sessionId: session.id, requestId: 'pending', userMessage: message }
        },
        (event) => events.push(event)
      )
      executor.dispose()
      const drained = executor.drain(10)
      await vi.advanceTimersByTimeAsync(10)
      await drained
      expect(database.connection.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({
        count: 0
      })
      database.close()
      capabilities.resolve(null)
      await vi.advanceTimersByTimeAsync(0)
      expect(stream).not.toHaveBeenCalled()
      expect(events).toEqual([{ type: 'cancelled', requestId: 'pending' }])
    } finally {
      vi.useRealTimers()
    }
  })
})
