import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it } from 'vitest'
import { createAgentSession, workspacePreset } from '../presets'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'

afterEach(removeTemporaryPaths)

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
