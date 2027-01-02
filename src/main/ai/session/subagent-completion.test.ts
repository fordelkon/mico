import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it } from 'vitest'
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

afterEach(removeTemporaryPaths)

it('user delegates work when a report arrives during the reply, then the same parent run acknowledges it in SQLite', async () => {
  const { database } = await createSessionStore()
  const release = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  const parent = createFauxChatProvider({
    responses: [
      fauxResponse([fauxToolCall('SpawnAgent', { task: 'Check files.', background: true })]),
      fauxResponse('Waiting for a result.'),
      fauxResponse('Review complete.')
    ]
  })
  const host = new SessionHost({
    database,
    getTitleOptions: disableTitles,
    skillPreferences: isolatedSkillPreferences,
    models: await createModels(() => ({
      getModelCapabilities: async () => null,
      async stream(input) {
        if (parent.getState().callCount === 1) {
          release.resolve()
          await settled.promise
        }
        return parent.stream(input)
      }
    })),
    subagents: {
      provider: {
        getModelCapabilities: async () => null,
        async stream() {
          await release.promise
          return textReply('LATE_FINDING')
        }
      },
      eventSink: {
        emit(event) {
          if (event.type === 'run_snapshot' && event.run.state === 'completed') settled.resolve()
        }
      }
    }
  })
  const { id: sessionId } = host.sessions.createSession({
    title: 'Delegate a review',
    defaultProfile: null,
    projectId: 'project',
    cwd: await createTemporaryWorkspace('mico-durable-notice-')
  })
  try {
    const events = await runTurn(host.agent, {
      sessionId,
      requestId: 'review',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Delegate a review.' }] }
    })
    expect(events.at(-1)?.type).toBe('finish')
    const [run] = await host.listSubagentRuns({ sessionId })
    const notice = database.connection
      .prepare('SELECT delivered_by, notice FROM subagent_notices WHERE subagent_run_id = ?')
      .get(run.runId)
    expect(notice).toEqual({ delivered_by: run.parentRunId, notice: null })
    expect(JSON.stringify(parent.getState().requests[2].messages)).toContain('LATE_FINDING')
  } finally {
    release.resolve()
    await host.dispose()
  }
})
