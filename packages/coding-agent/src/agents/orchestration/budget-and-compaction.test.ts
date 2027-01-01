import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TextGeneration } from '@mico/agent-core'
import {
  providerFinish,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type JsonObject,
  type ProviderStreamPart,
  type ProviderUsage
} from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import {
  DEFAULT_SUBAGENT_PROFILES,
  SUBAGENT_SPILL_BYTES,
  type SubagentProfile,
  type SubagentStreamEvent
} from '@mico/protocol'
import * as z from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBashTool } from '../../tools/shell/bash-tool'
import { registerTool } from '../../tools/core/contract'
import { createEditTool } from '../../tools/filesystem/edit-tool'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../../tools/filesystem/search-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { decodeCheckpointPayload } from '../../context/compaction/section-parsers'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import { TurnObservations } from '../../context/observations/projection-state'
import { createReadToolResult } from '../../tools/context/read-tool-result'
import { defaultShellAnalyzer } from '../../governance/shell'
import { ToolRegistry, type ToolRegistryOptions } from '../../tools/core/registry'
import { SubagentBudgetGuard } from './policies/budget-guard'
import { maybeCompactSubagentHistory } from './policies/compaction'
import { InMemorySubagentRunStore } from './state/in-memory-run-store'
import { createZodOutputValidator } from './execution/runner'
import { SubagentCoordinator } from './coordinator'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

function makeProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

function textChunk(delta: string, id = 't1'): ProviderStreamPart {
  return { type: 'text-delta', id, delta }
}

function toolCallChunk(
  toolCallId: string,
  toolName: string,
  input: JsonObject
): ProviderStreamPart {
  return { type: 'tool-input-available', toolCallId, toolName, input }
}

function finishPart(
  reason: 'stop' | 'tool-calls' | 'length' = 'stop',
  usage?: ProviderUsage
): ProviderStreamPart {
  return usage !== undefined ? providerFinish({ reason, usage }) : providerFinish({ reason })
}

function buildRegistry(cwd: string, options: ToolRegistryOptions = {}) {
  const observations = new TurnObservations()
  const tools = [
    registerTool(createReadTool()),
    registerTool(createGlobTool()),
    registerTool(createGrepTool()),
    registerTool(createReadToolResult(observations))
  ]
  return {
    observations,
    registry: new ToolRegistry(cwd, tools, options)
  }
}

describe('Unified SubagentRunner budget wrap-up, CAS spillover, compaction, and validation', () => {
  it('user removes count limits when delegating, then time and output limits still apply', async () => {
    vi.useFakeTimers()
    const timeout = new AbortController()
    const guard = new SubagentBudgetGuard({
      config: {
        maxSteps: 0,
        maxToolCalls: 0,
        maxInputTokens: 4096,
        maxOutputTokens: 100,
        timeoutMs: 2000
      },
      onTimeout: () => timeout.abort()
    })
    guard.startClock()
    const step = {
      index: 1,
      assistant: { role: 'assistant' as const, parts: [] },
      toolResults: []
    }
    guard.recordToolCalls(80)
    guard.recordStepEnd(step, { outputTokens: 50 })
    expect(guard.getRemainingToolCalls()).toBeGreaterThan(0)
    expect(guard.softWarningPrompt()).toBeUndefined()
    expect(guard.detectForcedWrapUpReason()).toBeUndefined()
    guard.recordStepEnd({ ...step, index: 2 }, { outputTokens: 35 })
    const warning = guard.softWarningPrompt()
    expect(warning).toContain('output tokens 85/100')
    expect(warning).not.toMatch(/Infinity|NaN|0 step|0 tool call|\/0\b/)
    guard.recordStepEnd({ ...step, index: 3 }, { outputTokens: 15 })
    expect(guard.detectForcedWrapUpReason()).toBe('output_token_limit')
    expect(guard.snapshot()).toMatchObject({ stepsUsed: 3, toolCallsUsed: 80 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(timeout.signal.aborted).toBe(true)
  })

  it('user resumes a failed JSON task when the reply is prose, then receives repaired JSON', async () => {
    const cwd = await createTemporaryWorkspace('mico-resume-json-')
    const runStore = new InMemorySubagentRunStore()
    const options = {
      sessionId: 'resume-json',
      parentRegistry: buildRegistry(cwd).registry,
      runStore,
      provider: createFauxChatProvider({
        responses: ['Invalid', 'Still invalid', 'Pass', '{"passed":true}'].map((s) =>
          fauxResponse(s)
        )
      })
    }
    const { runs } = await new SubagentCoordinator(options).spawn({
      task: 'Check the tests.',
      outputFormat: 'json'
    })
    expect(runs[0].state).toBe('failed')
    const resumed = await new SubagentCoordinator(options).send({
      runId: runs[0].runId,
      message: 'Check again.'
    })
    expect(resumed).toMatchObject({
      delivery: 'resumed',
      state: 'completed',
      structuredOutput: { passed: true }
    })
  })

  it('user resumes a JSON task when its last result was false, then validation continues', async () => {
    const cwd = await createTemporaryWorkspace('mico-legacy-json-')
    const runStore = new InMemorySubagentRunStore()
    const coordinator = new SubagentCoordinator({
      sessionId: 'legacy-json',
      parentRegistry: buildRegistry(cwd).registry,
      runStore,
      provider: createFauxChatProvider({
        responses: [fauxResponse('false'), fauxResponse('true')]
      })
    })
    await coordinator.spawn({ task: 'Check readiness.', outputFormat: 'json' })
    const [run] = await coordinator.list()
    const history = runStore.loadWorkerHistory(run.runId)
    if (!history) throw new Error('Expected a saved worker history')
    expect(history.outputFormat).toBe('json')
    const result = await coordinator.send({ runId: run.runId, message: 'Check again.' })
    expect(result.structuredOutput).toBe(true)
  })

  it('user forks and resumes when tool definitions are large, then each assignment counts the catalog once', async () => {
    const cwd = await createTemporaryWorkspace('mico-fork-catalog-')
    const { registry } = buildRegistry(cwd)
    const profile = { ...DEFAULT_SUBAGENT_PROFILES.explorer, id: 'reader', maxInputTokens: 4_096 }
    const tools = [
      ...registry.definitions,
      {
        name: 'Catalog',
        description: 'Available operation. '.repeat(400),
        inputSchema: { type: 'object' }
      }
    ]
    const coordinator = new SubagentCoordinator({
      sessionId: 'fork-catalog',
      parentRegistry: registry,
      profiles: [profile],
      getForkContext: () => ({
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Investigate the workspace.' }] }],
        tools
      }),
      provider: makeProvider(async () =>
        streamParts(textChunk('Investigation complete.'), finishPart())
      )
    })
    const { runs } = await coordinator.spawn({
      task: 'Check configuration.',
      role: profile.id,
      contextMode: 'fork'
    })
    expect(runs[0]).toMatchObject({ state: 'completed', effectiveContextMode: 'fork' })
    const started = (await coordinator.list())[0].budget
    expect(started.inputTokensUsed).toBeGreaterThan(2_048)
    expect(started.inputTokensUsed).toBeLessThan(profile.maxInputTokens)
    const resumed = await coordinator.send({ runId: runs[0].runId, message: 'Check tests.' })
    expect(resumed).toMatchObject({ delivery: 'resumed', state: 'completed' })
    const continued = (await coordinator.list())[0].budget
    expect(continued.inputTokensUsed).toBeGreaterThan(started.inputTokensUsed)
    expect(continued.inputTokensUsed).toBeLessThan(profile.maxInputTokens)
  })

  it('user sets a deadline when a final report is slow, then the worker releases its slot', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-wrap-timeout-')
    await writeFile(join(cwd, 'sample.txt'), 'sample data')
    const coordinator = new SubagentCoordinator({
      sessionId: 'wrap-timeout',
      parentRegistry: buildRegistry(cwd).registry,
      provider: makeProvider(async (request) => {
        if (request.toolChoice === 'none') {
          await vi.advanceTimersByTimeAsync(1_500)
          request.signal?.throwIfAborted()
          return streamParts(textChunk('Late report'), finishPart())
        }
        await vi.advanceTimersByTimeAsync(1_000)
        return streamParts(
          toolCallChunk('read', 'Read', { file_path: 'sample.txt' }),
          finishPart('tool-calls')
        )
      })
    })
    const { runs } = await coordinator.spawn({
      task: 'Read and summarize.',
      timeoutMs: 2_000,
      maxSteps: 1
    })
    expect(runs[0].state).toBe('timeout')
    expect(runs[0].error).toContain('2000ms')
    expect(coordinator.activeWorkerCount).toBe(0)
  })

  it.each(['explorer', 'coder'] as const)(
    'user sets an output cap when %s reports reasoning, then tools stay available until the cap',
    async (role) => {
      const cwd = await createTemporaryWorkspace('mico-reasoning-budget-')
      await writeFile(join(cwd, 'sample.txt'), 'sample data')
      const requests: ChatProviderStreamInput[] = []
      const coordinator = new SubagentCoordinator({
        sessionId: 'reasoning-budget',
        parentRegistry: buildRegistry(cwd).registry,
        turnLimits: { unlimitedCoderSteps: true },
        defaultMaxOutputTokens: 100,
        provider: makeProvider(async (request) => {
          requests.push(request)
          if (request.toolChoice === 'none' || requests.length > 2) {
            return streamParts(textChunk('Summary'), finishPart())
          }
          return streamParts(
            toolCallChunk(`read-${requests.length}`, 'Read', { file_path: 'sample.txt' }),
            finishPart('tool-calls', { outputTokens: 60, reasoningTokens: 45 })
          )
        })
      })
      const { runs } = await coordinator.spawn({ role, task: 'Read twice and summarize.' })
      expect(runs[0].state).toBe('partial_budget')
      expect(requests).toHaveLength(3)
      expect(requests[1].toolChoice).not.toBe('none')
      expect(requests[2].toolChoice).toBe('none')
    }
  )

  it('user continues a worker when a read finishes, then the checkpoint includes the full exchange', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-checkpoint-')
    await writeFile(join(cwd, 'example.txt'), 'checkpoint evidence')
    const runStore = new InMemorySubagentRunStore()
    let checkpoint: ReturnType<typeof runStore.loadWorkerHistory> = null
    let requests = 0
    const provider = makeProvider(async () => {
      if (++requests === 1) {
        return streamParts(
          toolCallChunk('read-1', 'Read', { file_path: 'example.txt' }),
          finishPart('tool-calls')
        )
      }
      checkpoint = runStore.loadWorkerHistory('checkpoint')
      return streamParts(textChunk('Done'), finishPart())
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'session',
      createRunId: () => 'checkpoint',
      parentRegistry: buildRegistry(cwd).registry,
      runStore,
      provider
    })
    await coordinator.spawn({ role: 'explorer', task: 'Inspect example.txt' })
    expect(checkpoint).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          parts: [expect.objectContaining({ toolCallId: 'read-1' })]
        }),
        expect.objectContaining({
          role: 'tool',
          parts: [
            expect.objectContaining({
              toolCallId: 'read-1',
              output: expect.stringContaining('checkpoint evidence')
            })
          ]
        })
      ])
    })
  })

  it('user streams over 600 KiB of subagent output when no stream byte killer exists, then worker succeeds and spills cleanly to CAS', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-600k-')
    const { registry, observations } = buildRegistry(cwd)
    const hugeChunk = 'A'.repeat(64 * 1024)
    const chunkCount = 10 // 640 KiB total (> 512 KiB legacy hard killer!)
    const deltas: string[] = []

    const provider = makeProvider(async () =>
      streamParts(
        ...Array.from({ length: chunkCount }, (_, i) => textChunk(hugeChunk, `t-${i}`)),
        finishPart('stop', { inputTokens: 200, outputTokens: 2_000, totalTokens: 2_200 })
      )
    )

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-600k',
      provider,
      parentRegistry: registry,
      parentObservations: observations,
      eventSink: {
        emit(event) {
          if (event.type === 'output_delta') deltas.push(event.delta)
        }
      }
    })

    const result = await coordinator.spawn({
      role: 'explorer',
      task: 'Produce a comprehensive architectural report.'
    })

    const run = result.runs[0]
    expect(run.state).toBe('completed')
    expect(run.status).toBe('settled')
    expect(deltas.join('').length).toBe(chunkCount * hugeChunk.length)
    expect(run.artifactHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(run.summary).toContain('spilled to CAS')
    const recovered = observations.get(run.artifactHandle!)
    expect(recovered?.length).toBe(chunkCount * hugeChunk.length)
    expect(Buffer.byteLength(recovered ?? '', 'utf8')).toBeGreaterThan(SUBAGENT_SPILL_BYTES)
  })

  it('user hits 80% warning and 100% step limit when exploring, then wrap-up runs tool-free, saves partial_budget, and resumes', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-wrapup-')
    await writeFile(join(cwd, 'a.ts'), 'export const alpha = 1\n')
    const { registry } = buildRegistry(cwd)
    const seenRequests: ChatProviderStreamInput[] = []
    const streamedEvents: SubagentStreamEvent[] = []
    const runStore = new InMemorySubagentRunStore()

    let callNumber = 0
    const provider = makeProvider(async (request) => {
      seenRequests.push(request)
      callNumber += 1
      if (callNumber <= 5) {
        return streamParts(
          toolCallChunk(`tc-${callNumber}`, 'Read', { file_path: 'a.ts' }),
          finishPart('tool-calls', { inputTokens: 300, outputTokens: 40, totalTokens: 340 })
        )
      }
      if (callNumber === 6) {
        // Layer 3 single toolChoice:'none' synthesis turn!
        return streamParts(
          textChunk('Partial synthesis: verified alpha = 1 in a.ts; remaining work pending.'),
          finishPart('stop', { inputTokens: 400, outputTokens: 60, totalTokens: 460 })
        )
      }
      // Step 7: Resumed via SendAgent with full persisted history!
      return streamParts(
        textChunk('Final resumed report: finished all follow-up checks on a.ts.'),
        finishPart('stop', { inputTokens: 500, outputTokens: 50, totalTokens: 550 })
      )
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-wrapup',
      provider,
      parentRegistry: registry,
      runStore,
      eventSink: {
        emit(event) {
          streamedEvents.push(event)
        }
      }
    })

    // maxSteps = 5 -> step 4/5 triggers 80% soft warning before step 5; step 5/5 triggers 100% wrap-up on step 6.
    const spawnRes = await coordinator.spawn({
      role: 'explorer',
      task: 'Inspect a.ts thoroughly.',
      maxSteps: 5
    })

    const first = spawnRes.runs[0]
    expect(first.state).toBe('partial_budget')
    expect(first.summary).toContain('Partial synthesis')
    expect(seenRequests.length).toBe(6)

    // Verify Layer 2 80% tail warning appeared before step 5 without mutating earlier prefix.
    const step5Messages = seenRequests[4].messages
    const step5LastPart = step5Messages.at(-1)?.parts[0]
    expect(step5LastPart?.type === 'text' ? step5LastPart.text : '').toContain('Budget warning')
    expect(seenRequests[4].messages[0]).toEqual(seenRequests[0].messages[0])

    // Verify Layer 3 wrap-up step used toolChoice: 'none' while preserving tools for KV cache.
    expect(seenRequests[5].toolChoice).toBe('none')
    expect(seenRequests[5].tools?.length).toBeGreaterThan(0)
    expect(
      streamedEvents.some((e) => e.type === 'event' && e.event.kind === 'budget_warning')
    ).toBe(true)
    expect(streamedEvents).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          kind: 'state_changed',
          state: 'wrapping_up',
          payload: { reason: 'step_limit' }
        })
      })
    )

    // Verify Layer 4 full history persisted in store.
    const persistedHistory = runStore.loadWorkerHistory(first.runId)
    expect(persistedHistory?.messages.length).toBeGreaterThan(4)

    // Resume via SendAgent -> continues with persisted history and finishes as completed.
    const resumeRes = await coordinator.send({
      runId: first.runId,
      message: 'Finish the remaining verification and conclude.'
    })
    expect(resumeRes.delivery).toBe('resumed')
    expect(resumeRes.state).toBe('completed')
    expect(resumeRes.summary).toContain('Final resumed report')
    const resumedRequestText = JSON.stringify(seenRequests[6].messages)
    expect(resumedRequestText).toContain('Partial synthesis')
  })

  it('user raises worker limits when resuming an edit, then the coder can fix and recheck it', async () => {
    const cwd = await createTemporaryWorkspace('mico-resume-edit-')
    const file = join(cwd, 'sort.rs')
    const checks: string[] = []
    const bash = createBashTool({
      analyzer: defaultShellAnalyzer,
      operations: {
        async exec(command) {
          const content = await readFile(file, 'utf8')
          checks.push(`${command} on ${content}`)
          return { exitCode: content === 'fixed' ? 0 : 1, timedOut: false }
        }
      }
    })
    const parentRegistry = new ToolRegistry(
      cwd,
      [
        registerTool(createReadTool()),
        registerTool(createEditTool()),
        registerTool(createWriteTool()),
        registerTool(bash)
      ],
      { approvalMode: 'auto', requestApproval: async () => true }
    )
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'sort.rs' })]),
        fauxResponse([fauxToolCall('Write', { file_path: 'sort.rs', content: 'draft' })]),
        fauxResponse('Draft saved.'),
        fauxResponse([fauxToolCall('Read', { file_path: 'sort.rs' })]),
        fauxResponse([fauxToolCall('Bash', { command: 'cargo test' })]),
        fauxResponse([
          fauxToolCall('Edit', { file_path: 'sort.rs', old_string: 'draft', new_string: 'fixed' })
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'cargo test' })]),
        fauxResponse('Fixed and tested.')
      ]
    })
    await writeFile(file, 'original')
    const runStore = new InMemorySubagentRunStore()
    const options = {
      sessionId: 'resume-edit',
      provider,
      parentRegistry,
      runStore,
      managedDelegation: true
    }
    const first = new SubagentCoordinator({
      ...options,
      turnLimits: { maxSteps: 2, timeoutMs: 5_000 }
    })
    const [run] = (
      await first.spawn({ role: 'coder', task: 'Fix sort.rs.', ownedPaths: ['sort.rs'] })
    ).runs
    expect(run.state).toBe('partial_budget')
    expect(await readFile(file, 'utf8')).toBe('draft')
    const next = new SubagentCoordinator({
      ...options,
      turnLimits: { maxSteps: 5, timeoutMs: 30_000 }
    })
    const resumed = await next.send({ runId: run.runId, message: 'Finish verification.' })
    expect(resumed).toMatchObject({ state: 'completed', summary: 'Fixed and tested.' })
    expect(checks).toEqual(['cargo test on draft', 'cargo test on fixed'])
    expect(runStore.getRun(run.runId)?.budget).toMatchObject({ maxSteps: 5, timeoutMs: 30_000 })
    expect(run.error).toMatch(/step limit.*\(2\).*last file edit/i)
    const { requests } = provider.getState()
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('1 step')
    expect(requests[2].toolChoice).toBe('none')
    expect(JSON.stringify(requests[3].messages)).toMatch(/inspect the current files/i)
    expect(JSON.stringify(requests[6].messages.at(-1))).toContain('check for your latest edit')
    expect(JSON.stringify(requests[7].messages)).not.toContain('check for your latest edit')
  })

  it('user nears the active time limit when editing, then each request shows only the current allowance', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-worker-clock-')
    const provider = createFauxChatProvider({
      responses: [
        () => {
          vi.advanceTimersByTime(8_000)
          return fauxResponse([fauxToolCall('Write', { file_path: 'sort.rs', content: 'draft' })])
        },
        () => {
          vi.advanceTimersByTime(1_000)
          return fauxResponse([fauxToolCall('Read', { file_path: 'sort.rs' })])
        },
        fauxResponse('Ready for review.')
      ]
    })
    const runStore = new InMemorySubagentRunStore()
    const coordinator = new SubagentCoordinator({
      sessionId: 'worker-clock',
      parentRegistry: new ToolRegistry(
        cwd,
        [registerTool(createReadTool()), registerTool(createWriteTool())],
        {
          approvalMode: 'auto'
        }
      ),
      provider,
      runStore,
      turnLimits: { unlimitedCoderSteps: true, timeoutMs: 10_000 }
    })
    const [run] = (await coordinator.spawn({ role: 'coder', task: 'Update sort.rs.' })).runs
    expect(run.state).toBe('completed')
    const { requests } = provider.getState()
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('2000ms of active time')
    expect(JSON.stringify(requests[2].messages.at(-1))).toContain('1000ms of active time')
    expect(JSON.stringify(requests[2].messages)).not.toContain('2000ms of active time')
    expect(
      runStore.listEvents(run.runId).filter((event) => event.kind === 'budget_warning')
    ).toHaveLength(1)
    expect(JSON.stringify(runStore.loadWorkerHistory(run.runId)?.messages)).not.toContain(
      'Budget warning'
    )
  })

  it('user sends StopAgent wrap_up when worker is active, then worker runs one final tool-free turn and settles as partial_budget', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-stop-wrap-')
    await writeFile(join(cwd, 'data.ts'), 'export const ok = true\n')
    const { registry } = buildRegistry(cwd)
    const step1Started = Promise.withResolvers<void>()
    const releaseStep1 = Promise.withResolvers<void>()
    const requests: ChatProviderStreamInput[] = []

    let turn = 0
    const provider = makeProvider(async (request) => {
      requests.push(request)
      turn += 1
      if (turn === 1) {
        step1Started.resolve()
        await releaseStep1.promise
        return streamParts(
          toolCallChunk('tc-1', 'Read', { file_path: 'data.ts' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(
        textChunk('Wrapped up cleanly after StopAgent wrap_up.'),
        finishPart('stop')
      )
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-stop-wrap',
      provider,
      parentRegistry: registry
    })

    const bg = await coordinator.spawn({
      role: 'explorer',
      task: 'Explore data.ts.',
      background: true
    })
    const runId = bg.runs[0].runId
    await step1Started.promise

    const stopPromise = coordinator.stop({
      runId,
      mode: 'wrap_up',
      reason: 'Enough evidence gathered'
    })
    releaseStep1.resolve()
    const stopResult = await stopPromise

    expect(stopResult.mode).toBe('wrap_up')
    expect(stopResult.state).toBe('partial_budget')
    expect(stopResult.summary).toContain('Wrapped up cleanly')
    expect(requests.length).toBe(2)
    expect(requests[1].toolChoice).toBe('none')
  })

  it('user waits for child approval longer than timeoutMs when approval clock pauses, then child does not time out and finishes after approval', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-orch-approval-pause-')
    await writeFile(join(cwd, 'secret.ts'), 'export const key = 123\n')

    const approvalRequested = Promise.withResolvers<void>()
    const approvalDecision = Promise.withResolvers<boolean>()

    const { registry } = buildRegistry(cwd, {
      approvalMode: 'ask',
      interceptors: {
        beforeToolCall: async () => ({ action: 'ask', reason: 'Confirm reading secret.ts' })
      },
      requestApproval: async () => {
        approvalRequested.resolve()
        return approvalDecision.promise
      }
    })

    let step = 0
    const provider = makeProvider(async () => {
      step += 1
      if (step === 1) {
        return streamParts(
          toolCallChunk('tc-read-1', 'Read', { file_path: 'secret.ts' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Read secret.ts after approval.'), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-pause',
      provider,
      parentRegistry: registry
    })

    const spawnPromise = coordinator.spawn({
      role: 'explorer',
      task: 'Inspect secret.ts.',
      timeoutMs: 2_000
    })

    await approvalRequested.promise
    // Advance fake timers 10x past timeoutMs while waiting for human approval!
    await vi.advanceTimersByTimeAsync(20_000)

    approvalDecision.resolve(true)
    const result = await spawnPromise

    expect(result.runs[0].state).toBe('completed')
    expect(result.runs[0].summary).toContain('Read secret.ts after approval')
  })

  it.each(['explorer', 'coder'] as const)(
    'user delegates to %s when history exceeds 85% of context, then the worker compacts and finishes',
    async (role) => {
      const cwd = await createTemporaryWorkspace('mico-orch-compact-')
      const { registry } = buildRegistry(cwd)
      const compactProfile: SubagentProfile = {
        ...DEFAULT_SUBAGENT_PROFILES[role],
        maxSteps: 8,
        maxInputTokens: 4_500
      }
      const largeChunk = 'x'.repeat(6_500) // ~1,625 tokens per file
      await writeFile(join(cwd, 'big1.txt'), largeChunk)
      await writeFile(join(cwd, 'big2.txt'), largeChunk)
      await writeFile(join(cwd, 'big3.txt'), largeChunk)

      const runStore = new InMemorySubagentRunStore()
      let modelSteps = 0
      let compactionCalls = 0

      const provider = makeProvider(async (request) => {
        const serialized = JSON.stringify(request.messages)
        if (
          serialized.includes('continuation checkpoint') ||
          serialized.includes('<conversation>')
        ) {
          compactionCalls += 1
          return streamParts(
            textChunk('Compact summary: read big1.txt and big2.txt safely.'),
            finishPart('stop')
          )
        }

        modelSteps += 1
        if (modelSteps <= 3) {
          return streamParts(
            toolCallChunk(`tc-${modelSteps}`, 'Read', { file_path: `big${modelSteps}.txt` }),
            finishPart('tool-calls')
          )
        }
        return streamParts(textChunk('Completed after mid-run compaction.'), finishPart('stop'))
      })

      const coordinator = new SubagentCoordinator({
        sessionId: 'sess-compact',
        provider,
        parentRegistry: registry,
        profiles: [compactProfile],
        turnLimits: { unlimitedCoderSteps: true },
        runStore
      })

      const res = await coordinator.spawn({
        role,
        task: 'Read big1.txt, big2.txt, and big3.txt and summarize.'
      })

      expect(res.runs[0].state).toBe('completed')
      expect(runStore.getRun(res.runs[0].runId)?.budget.maxSteps).toBe(role === 'coder' ? 0 : 8)
      expect(compactionCalls).toBeGreaterThanOrEqual(1)
      const events = runStore.listEvents(res.runs[0].runId)
      expect(events.some((evt) => evt.payload?.compacted === true)).toBe(true)
    }
  )

  it('user validates outputSchema and premises when output is malformed, then 1-shot JSON repair succeeds and bad premises fail', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-schema-')
    const { registry } = buildRegistry(cwd)
    const OutputSchema = z.strictObject({
      verdict: z.enum(['pass', 'fail']),
      premiseVerdicts: z.record(z.string(), z.string())
    })

    let calls = 0
    const provider = makeProvider(async () => {
      calls += 1
      if (calls === 1) {
        return streamParts(textChunk('Not valid JSON at all'), finishPart('stop'))
      }
      return streamParts(
        textChunk(
          JSON.stringify({
            verdict: 'pass',
            premiseVerdicts: { 'project/auth': 'confirmed' }
          })
        ),
        finishPart('stop')
      )
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-schema',
      provider,
      parentRegistry: registry,
      outputValidator: createZodOutputValidator(OutputSchema, '{ verdict, premiseVerdicts }')
    })

    // Unlabelled Fact: line fails Premise-Guard fail-closed.
    await expect(
      coordinator.spawn({
        role: 'explorer',
        task: 'Fact: auth uses JWT tokens.\nVerify auth.'
      })
    ).rejects.toThrow(/Premise-Guard rejected/)

    // Valid structured [memory: ...] premise + invalid initial JSON -> triggers 1-shot repair turn and succeeds.
    const repaired = await coordinator.spawn({
      role: 'explorer',
      task: 'Verify [memory: project/auth] claim about token expiry.',
      outputFormat: 'json'
    })
    expect(repaired.runs[0].state).toBe('completed')
    expect(repaired.runs[0].structuredOutput).toEqual({
      verdict: 'pass',
      premiseVerdicts: { 'project/auth': 'confirmed' }
    })
  })

  it.each([
    {
      name: 'unlimitedReaderSteps',
      role: 'explorer' as const,
      options: { turnLimits: { unlimitedReaderSteps: true } }
    },
    {
      name: 'unlimitedCoderSteps',
      role: 'coder' as const,
      options: { turnLimits: { unlimitedCoderSteps: true } }
    },
    {
      name: 'unlimitedWorkerTime',
      role: 'explorer' as const,
      options: { turnLimits: { unlimitedWorkerTime: true } }
    },
    { name: 'managedDelegation', role: 'explorer' as const, options: { managedDelegation: true } }
  ])(
    'user runs a reasoning worker with $name when no output cap is configured, then >32k output tokens do not trigger hidden wrap-up',
    async ({ role, options }) => {
      const cwd = await createTemporaryWorkspace('mico-unbounded-output-')
      await writeFile(join(cwd, 'sample.txt'), 'sample data')
      const requests: ChatProviderStreamInput[] = []
      const coordinator = new SubagentCoordinator({
        sessionId: 'unbounded-output',
        parentRegistry: buildRegistry(cwd).registry,
        ...options,
        provider: makeProvider(async (request) => {
          requests.push(request)
          if (requests.length <= 2) {
            return streamParts(
              toolCallChunk(`read-${requests.length}`, 'Read', { file_path: 'sample.txt' }),
              finishPart('tool-calls', { outputTokens: 25_000, reasoningTokens: 20_000 })
            )
          }
          if (requests.length === 3) {
            return streamParts(
              textChunk('Initial deep report'),
              finishPart('stop', { outputTokens: 15_000 })
            )
          }
          if (requests.length === 4) {
            return streamParts(
              toolCallChunk('read-resume', 'Read', { file_path: 'sample.txt' }),
              finishPart('tool-calls', { outputTokens: 40_000 })
            )
          }
          return streamParts(textChunk('Resumed deep report'), finishPart('stop'))
        })
      })
      const { runs } = await coordinator.spawn({ role, task: 'Investigate deeply.' })
      expect(runs[0]).toMatchObject({ state: 'completed', summary: 'Initial deep report' })
      expect(requests.slice(0, 3).every((req) => req.toolChoice !== 'none')).toBe(true)

      const resumed = await coordinator.send({ runId: runs[0].runId, message: 'Continue.' })
      expect(resumed).toMatchObject({
        delivery: 'resumed',
        state: 'completed',
        summary: 'Resumed deep report'
      })
      expect(requests.every((req) => req.toolChoice !== 'none')).toBe(true)
    }
  )

  it('user hits active time limit mid-step when worker finishes within grace window, then worker synthesizes a partial_budget report', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-graceful-timeout-')
    await writeFile(join(cwd, 'notes.txt'), 'important evidence')
    const events: SubagentStreamEvent[] = []
    const requests: ChatProviderStreamInput[] = []

    const coordinator = new SubagentCoordinator({
      sessionId: 'graceful-timeout',
      parentRegistry: buildRegistry(cwd).registry,
      eventSink: { emit: (event) => events.push(event) },
      provider: makeProvider(async (request) => {
        requests.push(request)
        if (requests.length === 1) {
          // Exceed timeoutMs (2_000ms) slightly, staying inside grace window (+500ms).
          await vi.advanceTimersByTimeAsync(2_100)
          request.signal?.throwIfAborted()
          return streamParts(
            toolCallChunk('read-1', 'Read', { file_path: 'notes.txt' }),
            finishPart('tool-calls')
          )
        }
        // Final tool-free synthesis completes inside remaining grace window.
        await vi.advanceTimersByTimeAsync(100)
        request.signal?.throwIfAborted()
        return streamParts(
          textChunk('Graceful synthesis: read notes.txt before stopping.'),
          finishPart('stop')
        )
      })
    })

    const { runs } = await coordinator.spawn({
      role: 'explorer',
      task: 'Inspect notes.txt.',
      timeoutMs: 2_000,
      maxSteps: 5
    })

    expect(runs[0].state).toBe('partial_budget')
    expect(runs[0].summary).toContain('Graceful synthesis')
    expect(requests).toHaveLength(2)
    expect(requests[1].toolChoice).toBe('none')
    expect(coordinator.activeWorkerCount).toBe(0)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          kind: 'budget_warning',
          message: 'Active time limit reached; wrapping up with a final report.'
        })
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          kind: 'state_changed',
          state: 'wrapping_up',
          payload: { reason: 'time_limit' }
        })
      })
    )
  })

  it('user receives an empty response when a worker ran tool calls, then failure error includes completed steps and tool calls', async () => {
    const cwd = await createTemporaryWorkspace('mico-empty-diag-')
    await writeFile(join(cwd, 'a.txt'), 'hello')
    let calls = 0
    const coordinator = new SubagentCoordinator({
      sessionId: 'empty-diag',
      parentRegistry: buildRegistry(cwd).registry,
      provider: makeProvider(async () => {
        calls += 1
        if (calls === 1) {
          return streamParts(
            toolCallChunk('read-1', 'Read', { file_path: 'a.txt' }),
            finishPart('tool-calls')
          )
        }
        return streamParts(textChunk('   '), finishPart('stop'))
      })
    })
    const { runs } = await coordinator.spawn({ role: 'explorer', task: 'Read a.txt.' })
    expect(runs[0].state).toBe('failed')
    expect(runs[0].error).toBe(
      'The subagent returned an empty response (completed 2 step(s), 1 tool call(s)).'
    )

    // Immediate empty response with zero tools keeps the concise base error.
    const immediateCoordinator = new SubagentCoordinator({
      sessionId: 'empty-immediate',
      parentRegistry: buildRegistry(cwd).registry,
      provider: makeProvider(async () => streamParts(finishPart('stop')))
    })
    const immediate = await immediateCoordinator.spawn({ role: 'explorer', task: 'Quick check.' })
    expect(immediate.runs[0].state).toBe('failed')
    expect(immediate.runs[0].error).toBe('The subagent returned an empty response.')
  })

  it('user requests JSON output when malformed reply hits maxSteps, then repair prompt is injected exactly once', async () => {
    const cwd = await createTemporaryWorkspace('mico-json-repair-maxsteps-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('not valid json'), fauxResponse('{"ok":true}')]
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'json-repair-maxsteps',
      parentRegistry: buildRegistry(cwd).registry,
      provider
    })

    const { runs } = await coordinator.spawn({
      role: 'explorer',
      task: 'Return JSON status.',
      outputFormat: 'json',
      maxSteps: 1
    })

    expect(runs[0]).toMatchObject({
      state: 'completed',
      structuredOutput: { ok: true }
    })
    const { requests } = provider.getState()
    expect(requests).toHaveLength(2)
    expect(requests[1].toolChoice).toBe('none')
    const repairPrompts = requests[1].messages.filter(
      (message) =>
        message.role === 'user' &&
        message.parts.some(
          (part) => part.type === 'text' && part.text.includes('failed JSON validation')
        )
    )
    expect(repairPrompts).toHaveLength(1)
  })

  it('user compacts a subagent when two rounds exceed budget, then checkpoints inherit sections without promoting prose', async () => {
    const handle = 'aabbccddeeff001122334455'
    const textGeneration = new TextGeneration()
    const signal = new AbortController().signal

    const systemMessage: ChatProviderMessage = {
      role: 'system',
      parts: [{ type: 'text', text: 'You are a focused coding subagent.' }]
    }

    const round1History: ChatProviderMessage[] = [
      systemMessage,
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Must never modify src/public-api.ts. Update src/feature.ts and run tests.'
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'edit-1',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({
              file_path: 'src/feature.ts',
              old_string: 'old',
              new_string: 'new'
            })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'edit-1',
            toolName: 'Edit',
            output: 'Edited src/feature.ts cleanly.',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'bash-1',
            toolName: 'Bash',
            argumentsJson: JSON.stringify({ command: 'pnpm test' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'bash-1',
            toolName: 'Bash',
            output: `FAIL src/feature.test.ts: expected 2 got 1\n${'x'.repeat(16_000)}\n[Tool output shortened. ReadToolResult handle=${handle}]`,
            isError: true
          }
        ]
      },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Investigating the failing assertion in src/feature.ts.' }]
      }
    ]

    const round1SummaryProse =
      'Updated src/feature.ts; pnpm test still failed. The summary prose says the caller must keep retrying timeouts.'
    const round1Provider = createFauxChatProvider({
      responses: Array.from({ length: 4 }, () => fauxResponse(round1SummaryProse))
    })

    const round1 = await maybeCompactSubagentHistory({
      history: round1History,
      maxInputTokens: 4_000,
      remainingSteps: 6,
      provider: round1Provider,
      textGeneration,
      signal
    })

    expect(round1.compacted).toBe(true)
    if (!round1.compacted) throw new Error('Expected round 1 compaction to succeed.')
    expect(round1.retainedHandles).toContain(handle)

    const round1Checkpoint = round1.messages[1]
    expect(round1Checkpoint?.role).toBe('user')
    const round1FirstPart = round1Checkpoint?.parts[0]
    if (!round1FirstPart || round1FirstPart.type !== 'text') {
      throw new Error('Expected round 1 checkpoint text part.')
    }
    expect(round1FirstPart.text).toMatch(/^Historical conversation checkpoint:/)
    expect(
      estimatePreparedContextTokens([round1Checkpoint]).breakdown?.compactionCheckpoint
    ).toBeGreaterThan(0)

    // Round 2 adds another large exploration span so Round 1's checkpoint is compacted forward.
    const round2History: ChatProviderMessage[] = [
      ...round1.messages,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'read-2',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/helper.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read-2',
            toolName: 'Read',
            output: `export const helper = true\n${'y'.repeat(16_000)}`,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Ready to apply the final fix.' }]
      }
    ]

    const round2Provider = createFauxChatProvider({
      responses: Array.from({ length: 4 }, () =>
        fauxResponse('Reviewed src/helper.ts and prepared final fix for src/feature.ts.')
      )
    })

    const round2 = await maybeCompactSubagentHistory({
      history: round2History,
      maxInputTokens: 4_000,
      remainingSteps: 5,
      provider: round2Provider,
      textGeneration,
      signal
    })

    expect(round2.compacted).toBe(true)
    if (!round2.compacted) throw new Error('Expected round 2 compaction to succeed.')
    expect(round2.retainedHandles).toContain(handle)

    const round2Checkpoint = round2.messages[1]
    const round2FirstPart = round2Checkpoint?.parts[0]
    if (!round2FirstPart || round2FirstPart.type !== 'text') {
      throw new Error('Expected round 2 checkpoint text part.')
    }
    const decodedRound2Summary = decodeCheckpointPayload(round2FirstPart.text)
    if (decodedRound2Summary === null) {
      throw new Error('Expected valid JSON-encoded round 2 checkpoint payload.')
    }

    expect(decodedRound2Summary).toContain('<pinned-constraints>')
    expect(decodedRound2Summary).toContain('Must never modify src/public-api.ts.')
    expect(decodedRound2Summary).toContain('<modified-files>')
    expect(decodedRound2Summary).toContain('src/feature.ts')
    expect(decodedRound2Summary).toContain('<verified-dead-ends>')
    expect(decodedRound2Summary).toContain('Bash ("pnpm test")')
    expect(decodedRound2Summary).toContain('<eviction-landmarks>')
    expect(decodedRound2Summary).toContain(`[handle=${handle}]`)

    // Round-1 LLM summary prose containing "must keep" must NEVER leak into Round-2 constraints.
    const round2ConstraintParts = round2Checkpoint.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
    expect(decodedRound2Summary).not.toContain('must keep retrying timeouts')
    expect(round2ConstraintParts).not.toContain('must keep retrying timeouts')
  })
})
