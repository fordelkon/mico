import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { providerFinish, type ProviderStreamPart } from '@mico/ai-providers'
import { ToolPermissionDataSchema } from '@mico/coding-agent/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { Conversations } from './conversations'
import { SessionRuntimeService } from './runtime'
import {
  createModels,
  createRuntime,
  createTemporaryWorkspace,
  isTitleStream,
  removeTemporaryPaths
} from './test-helpers'

afterEach(removeTemporaryPaths)

const userMessage = {
  role: 'user' as const,
  parts: [{ type: 'text' as const, text: 'private question' }]
}
const assistant = {
  role: 'assistant' as const,
  parts: [{ type: 'text' as const, text: 'private answer' }]
}
const profile = {
  modelEntryId: 'model',
  providerId: 'provider',
  modelId: 'model',
  thinkingEffort: 'default' as const,
  configurationDigest: 'digest'
}

describe('Session diagnostics', () => {
  it('user inspects a run when tools repeat a denial, then counts and usage omit the private content', async () => {
    const cwd = await createTemporaryWorkspace('mico-diagnostics-')
    await writeFile(join(cwd, 'private.txt'), 'private result')
    const { database } = await createRuntime()
    let calls = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) =>
        (async function* (): AsyncIterable<ProviderStreamPart> {
          if (isTitleStream(input)) {
            yield { type: 'text-delta', id: 'title', delta: 'private title' }
            yield providerFinish({ reason: 'stop', usage: { totalTokens: 999 } })
            return
          }
          if (++calls <= 2) {
            yield {
              type: 'tool-input-available',
              toolCallId: 'write-' + calls,
              toolName: 'Write',
              input: { file_path: 'private.txt', content: 'private content' }
            }
            if (calls === 2)
              yield {
                type: 'tool-input-available',
                toolCallId: 'read',
                toolName: 'Read',
                input: { file_path: 'private.txt' }
              }
            yield providerFinish({
              reason: 'tool-calls',
              usage:
                calls === 1
                  ? { totalTokens: 12, inputTokens: 9, outputTokens: 3 }
                  : { inputTokens: 88 }
            })
            return
          }
          yield { type: 'text-delta', id: 'answer', delta: 'private answer' }
          yield providerFinish({ reason: 'stop', usage: { inputTokens: 5, outputTokens: 2 } })
        })()
    }))
    const agent = new Conversations({ database, models })
    const sessionId = agent.createSession({
      title: 'private conversation',
      projectId: 'p',
      cwd,
      defaultProfile: null
    }).id
    const requestId = 'private request'
    let prompts = 0
    const terminal = await new Promise<string>((resolve) => {
      agent.startTurn(
        { ownerId: 'window', request: { sessionId, requestId, userMessage } },
        (event) => {
          if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
            const permission = ToolPermissionDataSchema.parse(event.chunk.data)
            if (permission.state === 'pending') {
              prompts++
              agent.steerTurn({
                ownerId: 'window',
                request: { sessionId, requestId, id: 'private id', text: 'private update' }
              })
              agent.respondToPermission('window', {
                approvalId: permission.approvalId,
                decision: 'deny'
              })
            }
          }
          if (event.type === 'finish' || event.type === 'error') resolve(event.type)
        }
      )
    })
    await agent.drain()
    expect(terminal).toBe('finish')
    expect(prompts).toBe(1)
    const report = agent.getSessionDiagnostics(sessionId)
    expect(report).toMatchObject({
      turns: 1,
      runs: 1,
      modelSteps: 3,
      toolCalls: 3,
      toolFailures: 2,
      toolSuccesses: 1,
      updatesReceived: 1,
      updatesApplied: 1,
      recent: [
        {
          turnOrdinal: 1,
          attempt: 1,
          status: 'completed',
          permissionDenials: 2,
          repeatedFailures: 1,
          reportedTokens: 19,
          tokenSteps: 2,
          sampled: false
        }
      ]
    })
    expect(JSON.stringify(report)).not.toMatch(/private|Write|Read|denied by/i)
    const restored = new SessionRuntimeService({ database })
    const source = restored.getCompactionSource(sessionId)!
    restored.acceptContextCheckpoint({
      sessionId,
      sourceDigest: source.sourceDigest,
      coverage: { throughSequence: source.throughSequence },
      summary: 'private summary'
    })
    expect(restored.getSessionDiagnostics(sessionId)).toEqual({ ...report, checkpoints: 1 })
  })

  it('user reopens after a retry when records are oversized, then missing usage differs from zero', async () => {
    const { database } = await createRuntime()
    let now = 10
    const runtime = new SessionRuntimeService({ database, now: () => now })
    const sessionId = runtime.createSession({ title: 'one', defaultProfile: profile }).id
    const other = runtime.createSession({ title: 'two', defaultProfile: profile }).id
    const options = { sessionId, profile, userMessage, retry: false }
    const run = runtime.beginTurn({ ...options, requestId: 'first' })
    run.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'x'.repeat(256 * 1024) }] },
      usage: { totalTokens: 100 }
    })
    now = 32
    run.fail({ code: 'provider_error', message: 'private error' })
    const retry = runtime.beginTurn({ ...options, requestId: 'second', retry: true })
    retry.recordModelStep({ index: 1, assistant, usage: { totalTokens: 0 } })
    const during = runtime.getSessionDiagnostics(sessionId)
    expect(during).toMatchObject({
      runs: 2,
      turns: 1,
      modelSteps: 2,
      failedRuns: 1,
      recent: [
        {
          attempt: 2,
          status: 'running',
          elapsedMs: null,
          sampled: false,
          reportedTokens: 0,
          tokenSteps: 1
        },
        {
          attempt: 1,
          status: 'failed',
          elapsedMs: 22,
          sampled: true,
          reportedTokens: null,
          tokenSteps: 0
        }
      ]
    })
    expect(runtime.getSessionDiagnostics(other)).toMatchObject({
      sessionId: other,
      runs: 0,
      turns: 0,
      recent: []
    })
    expect(() => runtime.getSessionDiagnostics('missing')).toThrow(/session/i)
    now = 1_000_000
    runtime.recoverInterruptedRuns()
    expect(runtime.getSessionDiagnostics(sessionId)).toMatchObject({
      interruptedRuns: 1,
      recent: [{ status: 'interrupted', elapsedMs: null }, during.recent[1]]
    })
  })
})
