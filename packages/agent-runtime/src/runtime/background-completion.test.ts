import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it } from 'vitest'
import { createTestHarness } from '../testing'
import { createAgentSession } from '../presets'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tests/tools/test-helpers'

afterEach(removeTemporaryPaths)

it('user delegates a batch when a worker asks for help, then both reports reach the same turn', async () => {
  const answer = Promise.withResolvers<void>()
  const verify = Promise.withResolvers<void>()
  const explorer = createFauxChatProvider({
    responses: [
      fauxResponse([fauxToolCall('MessageParent', { message: 'WHICH_SOURCE' })]),
      fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' })]),
      fauxResponse('SOURCE_FINDING')
    ]
  })
  const verifier = createFauxChatProvider({ responses: [fauxResponse('VERIFIED_FINDING')] })
  const test = await createTestHarness({
    files: { 'notes.txt': 'Evidence' },
    responses: [
      fauxResponse([
        fauxToolCall('SpawnAgent', {
          agents: [{ task: 'Review the source' }, { task: 'Verify the result', role: 'verifier' }]
        })
      ]),
      fauxResponse([
        fauxToolCall('SendAgent', { runId: 'run_explorer', message: 'USE_NOTES', wait: false })
      ]),
      () => {
        answer.resolve()
        return fauxResponse('Reviewing the evidence.')
      },
      () => {
        verify.resolve()
        return fauxResponse('Checking the result.')
      },
      fauxResponse('Both checks complete.')
    ],
    subagents: {
      createRunId: (role) => 'run_' + role,
      provider: {
        ...explorer,
        async stream(input) {
          if (explorer.getState().callCount === 1) await answer.promise
          return explorer.stream(input)
        }
      },
      resolveProvider: ({ id }) =>
        id === 'verifier'
          ? {
              provider: {
                ...verifier,
                async stream(input) {
                  await verify.promise
                  return verifier.stream(input)
                }
              }
            }
          : undefined
    },
    tools: {
      profile: 'full'
    }
  })
  try {
    const result = await test.prompt('Check the source and verify the result.')
    expect(result.text).toBe('Both checks complete.')
    const { requests } = test.provider.getState()
    expect(requests).toHaveLength(5)
    expect(JSON.stringify(requests[1].messages)).toContain('WHICH_SOURCE')
    expect(JSON.stringify(explorer.getState().requests.at(-1)?.messages)).toContain('USE_NOTES')
    expect(JSON.stringify(requests[3].messages)).toContain('SOURCE_FINDING')
    const final = JSON.stringify(requests[4].messages)
    for (const evidence of ['WHICH_SOURCE', 'SOURCE_FINDING', 'VERIFIED_FINDING']) {
      expect(final.split(evidence)).toHaveLength(2)
    }
  } finally {
    answer.resolve()
    verify.resolve()
    await test.cleanup()
  }
})

it.each([
  { maxSteps: 4, steps: 3, reply: 'Review complete.' },
  { maxSteps: 2, steps: 2, reply: 'Review pending.' }
])(
  'user sets $maxSteps steps when a worker finishes during the reply, then the parent takes $steps steps and reports once',
  async ({ maxSteps, steps, reply }) => {
    const release = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<void>()
    const worker = createFauxChatProvider({ responses: [fauxResponse('WORKER_EVIDENCE')] })
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('SpawnAgent', { task: 'Review files.', background: true })]),
        fauxResponse('Review pending.'),
        fauxResponse('Review complete.'),
        fauxResponse('Next question.')
      ]
    })
    const session = await createAgentSession({
      cwd: await createTemporaryWorkspace('mico-final-report-'),
      provider: {
        getModelCapabilities: async () => null,
        async stream(input) {
          if (parent.getState().callCount === 1) {
            release.resolve()
            await settled.promise
          }
          return parent.stream(input)
        }
      },
      subagents: {
        provider: {
          getModelCapabilities: async () => null,
          async stream(input) {
            await release.promise
            return worker.stream(input)
          }
        },
        eventSink: {
          emit(event) {
            if (event.type === 'run_snapshot' && event.run.state === 'completed') settled.resolve()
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
      limits: {
        maxSteps
      },
      tools: {
        profile: 'full'
      }
    })
    try {
      const result = await session.prompt('Delegate a review.')
      expect(result.steps).toHaveLength(steps)
      expect(result.text).toBe(reply)
      await session.prompt('Check the latest results.')
      const { requests } = parent.getState()
      expect(requests).toHaveLength(steps + 1)
      expect(JSON.stringify(requests[2].messages)).toContain('WORKER_EVIDENCE')
      expect(
        JSON.stringify(requests.map((request) => request.messages)).match(/WORKER_EVIDENCE/g)
      ).toHaveLength(1)
    } finally {
      release.resolve()
      await session.dispose()
    }
  }
)

it('user delegates a forked batch when the parent step cache is warm, then all forked workers start concurrently without cold-cache delay', async () => {
  const enteredForkWorkers: string[] = []
  const allEntered = Promise.withResolvers<void>()
  const releaseWorkers = Promise.withResolvers<void>()
  const workerProvider = createFauxChatProvider({
    responses: Array.from({ length: 4 }, (_, idx) => fauxResponse(`FORK_DONE_${idx}`))
  })

  const test = await createTestHarness({
    files: { 'readme.txt': 'hello' },
    responses: [
      fauxResponse([
        fauxToolCall('SpawnAgent', {
          agents: Array.from({ length: 4 }, (_, idx) => ({
            role: 'explorer',
            task: `Inspect FORK_BATCH_${idx}`,
            contextMode: 'fork'
          }))
        })
      ]),
      fauxResponse('All 4 warm fork workers completed.')
    ],
    subagents: {
      forkStaggerMs: 5_000,
      provider: {
        ...workerProvider,
        async stream(request) {
          const text = JSON.stringify(request.messages)
          const match = /FORK_BATCH_(\d+)/.exec(text)
          const tag = match ? `FORK_BATCH_${match[1]}` : 'UNKNOWN'
          enteredForkWorkers.push(tag)
          if (enteredForkWorkers.length === 4) {
            allEntered.resolve()
            releaseWorkers.resolve()
          }
          await releaseWorkers.promise
          return workerProvider.stream(request)
        }
      }
    },
    tools: {
      profile: 'full'
    },
    context: {
      cacheRetention: 'short'
    }
  })

  try {
    const startedAt = Date.now()
    const result = await test.prompt('Spawn 4 forked explorers in parallel.')
    await allEntered.promise
    const elapsedMs = Date.now() - startedAt
    expect(result.text).toBe('All 4 warm fork workers completed.')
    expect(enteredForkWorkers).toHaveLength(4)
    // If 5,000ms cold-cache stagger had fired while workers blocked on all 4 entering concurrently,
    // the test would have waited >= 5,000ms instead of completing in < 1,000ms!
    expect(elapsedMs).toBeLessThan(2_500)
  } finally {
    releaseWorkers.resolve()
    await test.cleanup()
  }
})
