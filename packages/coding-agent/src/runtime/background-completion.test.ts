import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it } from 'vitest'
import { createTestAgentSession } from '../__tests__/session-test-helper'
import { createAgentSession, workspacePreset } from '../presets'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'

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
  const test = await createTestAgentSession({
    toolProfile: 'full',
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
      ...workspacePreset,
      cwd: await createTemporaryWorkspace('mico-final-report-'),
      discoverGuidance: false,
      discoverSkills: false,
      approval: 'auto-approve',
      maxSteps,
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
