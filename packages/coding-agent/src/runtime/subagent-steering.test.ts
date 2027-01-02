import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultAbortableDelay } from '../agents/orchestration/planning/fork-stagger'
import { InMemorySessionStore } from '../session/store/memory-session-store'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { CodingAgent } from './coding-agent'
import { createTestModels, runAgentTurn } from './__tests__/test-helpers'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

it.each(['automatic', 'explicit'])(
  'user steers when the %s wait starts, then work continues with the correction',
  async (mode) => {
    vi.useFakeTimers()
    const runId = 'run_steer'
    const waiting = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const worker = createFauxChatProvider({ responses: [fauxResponse('Worker finished')] })
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('SpawnAgent', { task: 'Inspect', background: true })]),
        mode === 'automatic'
          ? () => {
              waiting.resolve()
              return fauxResponse('Checking the result.')
            }
          : fauxResponse([fauxToolCall('WaitAgents', { runIds: [runId], timeoutMs: 10_000 })]),
        fauxResponse([fauxToolCall('WaitAgents', { runIds: [runId] })]),
        fauxResponse('Finished')
      ]
    })
    const runtime = new InMemorySessionStore()
    const { id: sessionId } = runtime.createSession({
      cwd: await createTemporaryWorkspace('mico-steer-wait-')
    })
    const agent = new CodingAgent({
      runtime,
      models: createTestModels(parent),
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      requestApproval: async () => true,
      toolProfile: 'full',
      subagents: {
        createRunId: () => runId,
        delay(ms, signal) {
          waiting.resolve()
          return defaultAbortableDelay(ms, signal)
        },
        provider: {
          ...worker,
          async stream(request) {
            await release.promise
            return worker.stream(request)
          }
        }
      }
    })

    try {
      const requestId = 'parent'
      const turn = runAgentTurn(agent, sessionId, requestId, 'Inspect and wait')
      await waiting.promise
      const hostWait = agent.getSubagentCoordinator(sessionId)?.wait({ runIds: [runId] })
      const request = { sessionId, requestId, id: 'steer', text: 'Focus on tests' }
      expect(() => agent.steerTurn({ ownerId: 'other', request })).toThrow(/No matching/)
      await vi.advanceTimersByTimeAsync(0)
      expect(parent.getState().requests).toHaveLength(2)

      agent.steerTurn({ ownerId: 'window-1', request })
      await vi.advanceTimersByTimeAsync(0)
      const requests = parent.getState().requests
      expect(requests).toHaveLength(3)
      const messages = requests[2].messages
      expect(JSON.stringify(messages)).toContain(request.text)
      const waits = messages.flatMap((item) =>
        item.role === 'tool'
          ? item.parts
              .filter((part) => part.toolName === 'WaitAgents')
              .map((part) => JSON.parse(part.output))
          : []
      )
      expect(waits).toMatchObject(
        mode === 'automatic'
          ? []
          : [
              {
                interrupted: true,
                timedOut: false,
                completed: [],
                pending: [{ runId }]
              }
            ]
      )
      release.resolve()
      expect(await hostWait).toMatchObject({
        completed: [{ runId, state: 'completed', summary: 'Worker finished' }]
      })
      expect((await turn).at(-1)).toMatchObject({ type: 'finish' })
      expect(parent.getState().requests).toHaveLength(4)
    } finally {
      release.resolve()
      await agent.drain()
      agent.dispose()
    }
  }
)
