import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { providerFinish, type ProviderStreamPart } from '@mico/ai-providers'
import { ToolPermissionDataSchema } from '@mico/coding-agent/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionHost } from './session-host'
import { SqliteSessionStore } from './sqlite-session-store'
import {
  createModels,
  createSessionStore,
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
    const { database } = await createSessionStore()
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
    const agent = new SessionHost({ database, models })
    const sessionId = agent.sessions.createSession({
      title: 'private conversation',
      projectId: 'p',
      cwd,
      defaultProfile: null
    }).id
    const requestId = 'private request'
    let prompts = 0
    const terminal = await new Promise<string>((resolve) => {
      agent.agent.startTurn(
        { ownerId: 'window', request: { sessionId, requestId, userMessage } },
        (event) => {
          if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
            const permission = ToolPermissionDataSchema.parse(event.chunk.data)
            if (permission.state === 'pending') {
              prompts++
              agent.agent.steerTurn({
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
    await agent.agent.drain()
    expect(terminal).toBe('finish')
    expect(prompts).toBe(1)
    const report = agent.sessions.getSessionDiagnostics(sessionId)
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
    const restored = new SqliteSessionStore({ database })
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
    const { database } = await createSessionStore()
    let now = 10
    const runtime = new SqliteSessionStore({ database, now: () => now })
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

  it('user inspects a run when structured errorKind and legacy denials coexist with cacheWriteTokens, then counts and usage persist', async () => {
    const { database } = await createSessionStore()
    const runtime = new SqliteSessionStore({ database })
    const sessionId = runtime.createSession({ title: 'structured', defaultProfile: profile }).id
    const run = runtime.beginTurn({
      sessionId,
      requestId: 'structured-denials',
      profile,
      userMessage,
      retry: false
    })

    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-structured-denied',
            toolName: 'Write',
            argumentsJson: JSON.stringify({ file_path: 'a.txt', content: 'one' })
          },
          {
            type: 'tool-call',
            toolCallId: 'call-legacy-denied',
            toolName: 'Bash',
            argumentsJson: JSON.stringify({ command: 'rm -rf tmp' })
          },
          {
            type: 'tool-call',
            toolCallId: 'call-not-found',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'missing.txt' })
          }
        ]
      },
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cachedInputTokens: 4,
        cacheWriteTokens: 120
      }
    })

    const customDenialOutput = 'Permission required for Write. No approval interface is available.'
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-structured-denied',
        toolName: 'Write',
        output: customDenialOutput,
        isError: true
      },
      trace: {
        toolCallId: 'call-structured-denied',
        toolName: 'Write',
        input: { file_path: 'a.txt', content: 'one' },
        output: customDenialOutput,
        isError: true,
        errorKind: 'denied',
        durationMs: 14,
        startedAt: 100,
        finishedAt: 114
      }
    })

    const legacyDenialOutput =
      'Permission denied by the user for Bash. The operation was not executed. Do not repeat this operation during this turn.'
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-legacy-denied',
        toolName: 'Bash',
        output: legacyDenialOutput,
        isError: true
      },
      trace: {
        toolCallId: 'call-legacy-denied',
        toolName: 'Bash',
        input: { command: 'rm -rf tmp' },
        output: legacyDenialOutput,
        isError: true,
        startedAt: 115,
        finishedAt: 120
      }
    })

    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-not-found',
        toolName: 'Read',
        output: 'File not found.',
        isError: true
      },
      trace: {
        toolCallId: 'call-not-found',
        toolName: 'Read',
        input: { file_path: 'missing.txt' },
        output: 'File not found.',
        isError: true,
        errorKind: 'not_found',
        durationMs: 3,
        startedAt: 121,
        finishedAt: 124
      }
    })

    run.complete(assistant)

    const report = runtime.getSessionDiagnostics(sessionId)
    expect(report).toMatchObject({
      turns: 1,
      runs: 1,
      modelSteps: 1,
      toolCalls: 3,
      toolFailures: 3,
      toolSuccesses: 0,
      recent: [
        {
          turnOrdinal: 1,
          attempt: 1,
          status: 'completed',
          permissionDenials: 2,
          reportedTokens: 25,
          tokenSteps: 1,
          sampled: false
        }
      ]
    })

    const modelStepRow = database.connection
      .prepare(
        "SELECT payload_json FROM runtime_events WHERE run_id = ? AND kind = 'model_step_accepted'"
      )
      .pluck()
      .get(run.runId)
    expect(JSON.parse(String(modelStepRow))).toMatchObject({
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cachedInputTokens: 4,
        cacheWriteTokens: 120
      }
    })

    const settledRow = database.connection
      .prepare(
        "SELECT payload_json FROM runtime_events WHERE run_id = ? AND kind = 'tool_execution_settled' AND json_extract(payload_json, '$.result.toolCallId') = ?"
      )
      .pluck()
      .get(run.runId, 'call-structured-denied')
    expect(JSON.parse(String(settledRow))).toMatchObject({
      trace: {
        errorKind: 'denied',
        durationMs: 14
      }
    })
  })

  it('user inspects cache token diagnostics when steps report cached reads and writes, then totals aggregate cleanly without breaking IPC', async () => {
    const { database } = await createSessionStore()
    const runtime = new SqliteSessionStore({ database })
    const sessionId = runtime.createSession({ title: 'cache-metrics', defaultProfile: profile }).id

    const first = runtime.beginTurn({
      sessionId,
      requestId: 'turn-1',
      profile,
      userMessage,
      retry: false
    })
    first.recordModelStep({
      index: 1,
      assistant,
      usage: {
        inputTokens: 1_000,
        outputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 800,
        totalTokens: 1_100
      }
    })
    first.recordModelStep({
      index: 2,
      assistant,
      usage: {
        inputTokens: 1_200,
        outputTokens: 150,
        cachedInputTokens: 800,
        cacheWriteTokens: 200,
        totalTokens: 1_350
      }
    })
    first.complete(assistant)

    const second = runtime.beginTurn({
      sessionId,
      requestId: 'turn-2',
      profile,
      userMessage,
      retry: false
    })
    second.recordModelStep({
      index: 1,
      assistant,
      usage: {
        inputTokens: 500,
        outputTokens: 50,
        totalTokens: 550
      }
    })
    second.complete(assistant)

    // Strict IPC diagnostics stays schema-clean and unchanged.
    const ipcReport = runtime.getSessionDiagnostics(sessionId)
    expect(ipcReport).toMatchObject({
      sessionId,
      turns: 2,
      runs: 2,
      modelSteps: 3
    })

    // Cache token summary aggregates cachedInputTokens and cacheWriteTokens cleanly,
    // distinguishing absent cache metrics (null) from explicit zeros.
    const cacheSummary = runtime.getSessionCacheDiagnostics(sessionId)
    expect(cacheSummary).toEqual({
      sessionId,
      reportedTokens: 3_000,
      inputTokens: 2_700,
      outputTokens: 300,
      cachedInputTokens: 800,
      cacheWriteTokens: 1_000,
      tokenSteps: 3,
      cachedSteps: 2,
      cacheWriteSteps: 2,
      recent: [
        {
          turnOrdinal: 2,
          attempt: 1,
          status: 'completed',
          reportedTokens: 550,
          inputTokens: 500,
          outputTokens: 50,
          cachedInputTokens: null,
          cacheWriteTokens: null,
          tokenSteps: 1,
          cachedSteps: 0,
          cacheWriteSteps: 0,
          sampled: false
        },
        {
          turnOrdinal: 1,
          attempt: 1,
          status: 'completed',
          reportedTokens: 2_450,
          inputTokens: 2_200,
          outputTokens: 250,
          cachedInputTokens: 800,
          cacheWriteTokens: 1_000,
          tokenSteps: 2,
          cachedSteps: 2,
          cacheWriteSteps: 2,
          sampled: false
        }
      ]
    })
  })
})
