import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubagentCoordinator } from '../agents/orchestration/coordinator'
import { createAgentSession } from '../create-agent-session'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

it('user resumes with a short wait when work takes longer, then the report arrives later', async () => {
  vi.useFakeTimers()
  const runId = 'run_slow_reply'
  const resumed = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const worker = createFauxChatProvider({
    responses: [fauxResponse('First result'), fauxResponse('Verified the follow-up')]
  })
  const parent = createFauxChatProvider({
    responses: [
      fauxResponse([fauxToolCall('SpawnAgent', { task: 'Inspect', timeoutMs: 8_000 })]),
      fauxResponse([
        fauxToolCall('SendAgent', { runId, message: 'Verify', wait: true, timeoutMs: 1_000 })
      ]),
      fauxResponse('Working'),
      fauxResponse('Report received')
    ]
  })
  let coordinator: SubagentCoordinator | undefined
  const session = await createAgentSession({
    cwd: await createTemporaryWorkspace('mico-resume-timeout-'),
    provider: parent,
    subagents: {
      createRunId: () => runId,
      onCoordinatorCreated: (instance) => {
        coordinator = instance
      },
      provider: {
        ...worker,
        async stream(request) {
          if (worker.getState().callCount > 0) {
            resumed.resolve()
            await reply.promise
          }
          return worker.stream(request)
        }
      }
    },
    context: {
      promptPreset: 'standard',
      discoverSkills: false,
      discoverGuidance: false
    },
    policy: {
      approval: 'auto-approve'
    },
    tools: {
      profile: 'full'
    }
  })
  try {
    const turn = session.prompt('Inspect, then verify')
    await resumed.promise
    await vi.advanceTimersByTimeAsync(1_500)
    expect((await turn).text).toBe('Working')
    reply.resolve()
    expect(await coordinator?.wait({ runIds: [runId] })).toMatchObject({
      completed: [{ runId, state: 'completed', budget: { timeoutMs: 8_000 } }]
    })
    await session.prompt('Collect the report')
    const input = JSON.stringify(parent.getState().requests.at(-1)?.messages)
    expect(input.match(/Verified the follow-up/g)).toHaveLength(1)
  } finally {
    reply.resolve()
    await session.dispose()
  }
})
