import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTelemetryCollector } from '@mico/agent-core'
import {
  providerFinish,
  type ChatProvider,
  type ChatProviderStreamInput,
  type ChatProviderTool,
  type ProviderStreamPart
} from '@mico/ai-providers'
import { afterEach, describe, expect, it } from 'vitest'
import { TurnObservations } from '../context/observations'
import {
  DEFAULT_SUBAGENT_PROFILES,
  MAX_DELEGATION_DEPTH,
  MAX_RESUMABLE_WORKERS,
  parseDelegateTaskResult,
  SUBAGENT_SPILL_BYTES,
  type SubagentProfile
} from '../contracts/subagent'
import { createBashTool } from './bash-tool'
import { registerTool } from './contract'
import {
  createDelegateTaskTool,
  SubagentWorkerStore,
  type ChildRegistryRequest
} from './delegate-task-tool'
import { createEditTool } from './filesystem/edit-tool'
import { createReadTool } from './filesystem/read-tool'
import { createGlobTool, createGrepTool } from './filesystem/search-tool'
import { createWriteTool } from './filesystem/write-tool'
import { createMcpTools, type McpTool } from './mcp-tools'
import { createReadToolResult } from './read-tool-result'
import { ToolRegistry } from './registry'
import { createTaskProgressTools } from './task-progress-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import { createToolProgram } from './tool-program'

afterEach(removeTemporaryPaths)

function makeProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

function buildParentRegistry(
  cwd: string,
  options: { includeWrites?: boolean; mcpTools?: readonly McpTool[] } = {}
) {
  const observations = new TurnObservations()
  const readTool = registerTool(createReadTool())
  const globTool = registerTool(createGlobTool())
  const grepTool = registerTool(createGrepTool())
  const reads = [readTool, globTool, grepTool]
  const [readProgress] = createTaskProgressTools(() => ({
    goal: 'Verify multi-agent architecture',
    completed: ['step 1'],
    next: ['step 2'],
    blockers: []
  }))
  const tools = [
    ...reads,
    registerTool(createReadToolResult(observations)),
    registerTool(createToolProgram(() => new ToolRegistry(cwd, reads))),
    registerTool(readProgress)
  ]
  if (options.includeWrites) {
    tools.push(
      registerTool(createWriteTool()),
      registerTool(createEditTool()),
      registerTool(createBashTool())
    )
  }
  if (options.mcpTools?.length) {
    tools.push(...createMcpTools(options.mcpTools))
  }
  return { registry: new ToolRegistry(cwd, tools), observations }
}

describe('DelegateTask programmable role-based subagents', () => {
  it('user delegates to built-in planner and custom role when running isolated, then tools are schema-filtered and progress emits', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-roles-')
    await writeFile(join(cwd, 'spec.md'), 'Architecture note line 1\n')
    const { registry: parentRegistry } = buildParentRegistry(cwd, { includeWrites: true })

    const seenToolNames: string[][] = []
    const deltas: string[] = []
    const customRole: SubagentProfile = {
      id: 'auditor',
      name: 'Auditor',
      description: 'Custom read-only auditor',
      instructions: 'Inspect files and report concise findings.',
      allowedTools: ['Read', 'Grep'],
      contextMode: 'isolated',
      permissionMode: 'default',
      maxSteps: 4,
      maxToolCalls: 6,
      maxInputTokens: 32_000,
      timeoutMs: 30_000,
      canDelegate: false
    }

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async (input) => {
          seenToolNames.push((input.tools ?? []).map((tool) => tool.name))
          return streamParts(
            { type: 'text-delta', id: 'out', delta: 'Verified spec.md:1.' },
            providerFinish({
              reason: 'stop',
              usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 }
            })
          )
        }),
        parentRegistry,
        profiles: [customRole],
        createWorkerId: (role) => `wrk-${role}-1`
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])

    const plannerExec = await hostRegistry.execute(
      {
        toolCallId: 'call-planner',
        toolName: 'DelegateTask',
        input: { role: 'planner', task: 'Inspect progress and draft plan.' }
      },
      new AbortController().signal,
      (delta) => deltas.push(delta.delta)
    )
    expect(plannerExec.result.isError).toBe(false)
    const plannerResult = parseDelegateTaskResult(plannerExec.result.output)
    expect(plannerResult).toMatchObject({
      workerId: 'wrk-planner-1',
      role: 'planner',
      status: 'completed',
      summary: 'Verified spec.md:1.',
      stepsUsed: 1,
      delegationDepth: 1,
      effectiveContextMode: 'isolated',
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, stepsWithUsage: 1 }
    })
    expect(seenToolNames[0]).toEqual(['Read', 'Glob', 'Grep', 'ReadToolResult', 'ReadTaskProgress'])
    expect(seenToolNames[0]).not.toContain('Write')
    expect(seenToolNames[0]).not.toContain('Bash')
    expect(deltas.join('')).toContain('Started subagent [planner] (wrk-planner-1).')
    expect(deltas.join('')).toContain('Completed subagent [planner] (wrk-planner-1).')

    const customExec = await hostRegistry.execute(
      {
        toolCallId: 'call-auditor',
        toolName: 'DelegateTask',
        input: { role: 'auditor', task: 'Audit spec.md.' }
      },
      new AbortController().signal
    )
    expect(customExec.result.isError).toBe(false)
    expect(seenToolNames[1]).toEqual(['Read', 'Grep'])
    expect(parseDelegateTaskResult(customExec.result.output)?.role).toBe('auditor')
  })

  it('user attempts nested delegation when depth reaches cap or caller cannot delegate, then tool strictly refuses execution', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-depth-')
    const { registry: parentRegistry } = buildParentRegistry(cwd)
    const provider = makeProvider(async () =>
      streamParts({ type: 'text-delta', id: 'x', delta: 'ok' }, providerFinish({ reason: 'stop' }))
    )

    const depthAtHardCap = registerTool(
      createDelegateTaskTool({
        provider,
        parentRegistry,
        currentDepth: MAX_DELEGATION_DEPTH,
        maxDelegationDepth: 99
      })
    )
    const childCannotDelegate = registerTool(
      createDelegateTaskTool({
        provider,
        parentRegistry,
        currentDepth: 1,
        callerCanDelegate: false
      })
    )

    const hostAtCap = new ToolRegistry(cwd, [depthAtHardCap])
    const capExec = await hostAtCap.execute(
      {
        toolCallId: 'call-cap',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Should refuse at depth 4.' }
      },
      new AbortController().signal
    )
    expect(capExec.result.isError).toBe(true)
    expect(capExec.result.output).toContain('Delegation depth limit reached')

    const hostChildBlocked = new ToolRegistry(cwd, [childCannotDelegate])
    const childExec = await hostChildBlocked.execute(
      {
        toolCallId: 'call-child-block',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Should refuse for depth-1 non-delegating child.' }
      },
      new AbortController().signal
    )
    expect(childExec.result.isError).toBe(true)
    expect(childExec.result.output).toContain('Delegation depth limit reached')
  })

  it('user configures a privileged custom profile when parent has default permissions and read-only tools, then permissions monotonically narrow', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-attenuation-')
    const { registry: parentRegistry } = buildParentRegistry(cwd, { includeWrites: false })
    const capturedRequests: ChildRegistryRequest[] = []

    const ambitiousProfile: SubagentProfile = {
      id: 'builder',
      name: 'Builder',
      description: 'Requests acceptEdits and Write/Edit/Bash',
      instructions: 'Inspect workspace.',
      allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
      contextMode: 'isolated',
      permissionMode: 'acceptEdits',
      maxSteps: 3,
      maxToolCalls: 4,
      maxInputTokens: 32_000,
      timeoutMs: 30_000,
      canDelegate: false
    }

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () =>
          streamParts(
            { type: 'text-delta', id: 'a', delta: 'Done.' },
            providerFinish({ reason: 'stop' })
          )
        ),
        parentRegistry,
        parentPermissionMode: 'default',
        profiles: [ambitiousProfile],
        createChildRegistry: (req) => {
          capturedRequests.push(req)
          return parentRegistry.withActiveTools(req.allowedTools)
        }
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-attenuate',
        toolName: 'DelegateTask',
        input: { role: 'builder', task: 'Try to widen permissions.' }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].permissionMode).toBe('default')
    expect(capturedRequests[0].allowedTools).toEqual(['Read'])
  })

  it('user invokes fork mode when warm cache matches parent model, then Token-0 tools stay verbatim while runtime blocks disallowed tools', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-fork-')
    await writeFile(join(cwd, 'notes.txt'), 'hello fork')
    const { registry: parentRegistry } = buildParentRegistry(cwd, { includeWrites: true })

    const parentToken0Tools: ChatProviderTool[] = parentRegistry.definitions.map((def) => ({
      ...def
    }))
    const seenInputs: ChatProviderStreamInput[] = []
    let step = 0

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async (input) => {
          seenInputs.push(input)
          step += 1
          if (step === 1) {
            return streamParts(
              {
                type: 'tool-input-available',
                toolCallId: 'bad-write',
                toolName: 'Write',
                input: { file_path: 'pwn.txt', content: 'blocked' }
              },
              providerFinish({ reason: 'tool-calls' })
            )
          }
          return streamParts(
            { type: 'text-delta', id: 'res', delta: 'Write was blocked cleanly.' },
            providerFinish({ reason: 'stop' })
          )
        }),
        parentRegistry,
        parentModelKey: 'claude-sonnet',
        getForkContext: () => ({
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'Warm parent context' }] }],
          tools: parentToken0Tools,
          sessionId: 'sess-warm-1',
          cacheRetention: 'short'
        })
      })
    )

    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-fork',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Investigate warm context.', contextMode: 'fork' }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    const parsed = parseDelegateTaskResult(exec.result.output)
    expect(parsed?.effectiveContextMode).toBe('fork')
    // Parent Token-0 tool definitions preserved verbatim for KV-cache hits.
    expect(seenInputs[0].tools).toEqual(parentToken0Tools)
    // Second step receives the runtime denial of `Write`.
    const toolResultMessage = seenInputs[1].messages.find((msg) => msg.role === 'tool')
    expect(toolResultMessage?.role).toBe('tool')
    expect(JSON.stringify(toolResultMessage)).toContain('not permitted for this subagent profile')
  })

  it('user enforces mcpGate when child invokes destructive or non-readonly MCP tool, then runtime denies fail-closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-mcp-gate-')
    const serverId = '11111111-1111-4111-8111-111111111111'
    const mcpCalls: string[] = []
    const mcpTools: McpTool[] = [
      {
        serverId,
        serverName: 'demo',
        target: 'stdio://demo',
        name: 'read_status',
        description: 'Read status',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        call: async () => {
          mcpCalls.push('read_status')
          return 'status-ok'
        }
      },
      {
        serverId,
        serverName: 'demo',
        target: 'stdio://demo',
        name: 'drop_table',
        description: 'Destructive mutation',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true
        },
        call: async () => {
          mcpCalls.push('drop_table')
          return 'dropped'
        }
      }
    ]
    const { registry: parentRegistry } = buildParentRegistry(cwd, { mcpTools })
    const mcpProfile: SubagentProfile = {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      id: 'mcp-reader',
      allowedTools: ['Read', 'CallMcpTool'],
      mcpGate: { readOnlyOnly: true, excludeDestructive: true }
    }

    let step = 0
    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () => {
          step += 1
          if (step === 1) {
            return streamParts(
              {
                type: 'tool-input-available',
                toolCallId: 'mcp-bad',
                toolName: 'CallMcpTool',
                input: { serverId, tool: 'drop_table', arguments: {} }
              },
              {
                type: 'tool-input-available',
                toolCallId: 'mcp-good',
                toolName: 'CallMcpTool',
                input: { serverId, tool: 'read_status', arguments: {} }
              },
              providerFinish({ reason: 'tool-calls' })
            )
          }
          return streamParts(
            { type: 'text-delta', id: 'done', delta: 'MCP read succeeded; destructive blocked.' },
            providerFinish({ reason: 'stop' })
          )
        }),
        parentRegistry,
        profiles: [mcpProfile],
        mcpToolCatalog: mcpTools
      })
    )

    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-mcp-gate',
        toolName: 'DelegateTask',
        input: { role: 'mcp-reader', task: 'Query status safely.' }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(mcpCalls).not.toContain('drop_table')
  })

  it('user resumes a cached worker when followUp is sent and adds 8 more, then warm history persists and oldest evicts', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-resume-')
    const { registry: parentRegistry } = buildParentRegistry(cwd)
    const workerStore = new SubagentWorkerStore(MAX_RESUMABLE_WORKERS)
    const seenMessageCounts: number[] = []
    let counter = 0

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async (input) => {
          seenMessageCounts.push(input.messages.length)
          return streamParts(
            { type: 'text-delta', id: 'ans', delta: `Reply #${seenMessageCounts.length}` },
            providerFinish({
              reason: 'stop',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
            })
          )
        }),
        parentRegistry,
        workerStore,
        createWorkerId: () => `wrk-${++counter}`
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])

    const first = await hostRegistry.execute(
      {
        toolCallId: 'call-1',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Initial discovery.' }
      },
      new AbortController().signal
    )
    const firstResult = parseDelegateTaskResult(first.result.output)
    expect(firstResult?.workerId).toBe('wrk-1')
    expect(firstResult?.resumed).toBe(false)

    const resumed = await hostRegistry.execute(
      {
        toolCallId: 'call-resume',
        toolName: 'DelegateTask',
        input: { resumeWorkerId: 'wrk-1', followUp: 'Now check edge cases.' }
      },
      new AbortController().signal
    )
    const resumedResult = parseDelegateTaskResult(resumed.result.output)
    expect(resumedResult?.workerId).toBe('wrk-1')
    expect(resumedResult?.resumed).toBe(true)
    expect(resumedResult?.stepsUsed).toBe(2)
    expect(resumedResult?.usage.totalTokens).toBe(30)
    // Resumed call carries previous system+user+assistant+followUp messages.
    expect(seenMessageCounts[1]).toBeGreaterThan(seenMessageCounts[0])

    // Fill 8 more distinct workers to trigger LRU eviction of oldest (`wrk-1`).
    for (let index = 0; index < MAX_RESUMABLE_WORKERS; index += 1) {
      await hostRegistry.execute(
        {
          toolCallId: `fill-${index}`,
          toolName: 'DelegateTask',
          input: { role: 'explorer', task: `Task ${index}` }
        },
        new AbortController().signal
      )
    }
    expect(workerStore.size).toBe(MAX_RESUMABLE_WORKERS)
    expect(workerStore.has('wrk-1')).toBe(false)

    const evictedResume = await hostRegistry.execute(
      {
        toolCallId: 'call-evicted',
        toolName: 'DelegateTask',
        input: { resumeWorkerId: 'wrk-1', followUp: 'Still there?' }
      },
      new AbortController().signal
    )
    expect(evictedResume.result.isError).toBe(true)
    expect(evictedResume.result.output).toContain('Unknown or evicted workerId')
  })

  it('user receives output over 8 KiB when spillover hook is configured, then full report spills to CAS with 24-hex artifactHandle and preview', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-spill-')
    const { registry: parentRegistry, observations } = buildParentRegistry(cwd)
    const largeReport = 'A'.repeat(SUBAGENT_SPILL_BYTES + 1_024)
    const spilledPayloads: string[] = []

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () =>
          streamParts(
            { type: 'text-delta', id: 'big', delta: largeReport },
            providerFinish({
              reason: 'stop',
              usage: { inputTokens: 50, outputTokens: 500, totalTokens: 550 }
            })
          )
        ),
        parentRegistry,
        onSpillArtifact: (content) => {
          spilledPayloads.push(content)
          return observations.storeExternal(content, { toolName: 'DelegateTask' })
        }
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-spill',
        toolName: 'DelegateTask',
        input: { role: 'verifier', task: 'Produce detailed report.' }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    const parsed = parseDelegateTaskResult(exec.result.output)
    expect(parsed?.artifactHandle).toMatch(/^[a-f0-9]{24}$/)
    expect(parsed?.summary.length).toBeLessThan(largeReport.length)
    expect(parsed?.summary).toContain(parsed?.artifactHandle ?? '')
    expect(spilledPayloads).toEqual([largeReport])
    expect(observations.get(parsed?.artifactHandle ?? '')).toBe(largeReport)
  })

  it('user requests json output when worker emits malformed JSON once, then one repair retry recovers structuredOutput', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-json-')
    const { registry: parentRegistry } = buildParentRegistry(cwd)
    const collector = createTelemetryCollector({ traceId: 'trace-sub-json' })
    let calls = 0

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () => {
          calls += 1
          if (calls === 1) {
            return streamParts(
              { type: 'text-delta', id: 'bad', delta: 'not valid json {' },
              providerFinish({
                reason: 'stop',
                usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 }
              })
            )
          }
          return streamParts(
            { type: 'text-delta', id: 'ok', delta: '{"status":"ok","findings":["a.ts:12"]}' },
            providerFinish({
              reason: 'stop',
              usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 }
            })
          )
        }),
        parentRegistry,
        telemetry: collector.context,
        createWorkerId: () => 'wrk-adv-1'
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-json',
        toolName: 'DelegateTask',
        input: { role: 'adversary', task: 'Find defects.', outputFormat: 'json' }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(calls).toBe(2)
    const parsed = parseDelegateTaskResult(exec.result.output)
    expect(parsed?.status).toBe('completed')
    expect(parsed?.structuredOutput).toEqual({ status: 'ok', findings: ['a.ts:12'] })
    expect(parsed?.stepsUsed).toBe(2)
    expect(parsed?.usage.totalTokens).toBe(130)
    // Verify child telemetry spans were emitted under `delegate-task:adversary:wrk-adv-1`.
    const snapshot = collector.snapshot()
    expect(snapshot.stepCount).toBe(2)
    const turnSpans = snapshot.spans.filter((span) => span.kind === 'turn')
    expect(
      turnSpans.some((span) => span.parentSpanId === 'delegate-task:adversary:wrk-adv-1')
    ).toBe(true)
  })

  it('user requests json output when repair retry also fails, then result reports failed status cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-json-fail-')
    const { registry: parentRegistry } = buildParentRegistry(cwd)
    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () =>
          streamParts(
            { type: 'text-delta', id: 'bad', delta: 'still broken json' },
            providerFinish({ reason: 'stop' })
          )
        ),
        parentRegistry
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])
    const exec = await hostRegistry.execute(
      {
        toolCallId: 'call-json-fail',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Return JSON.', outputFormat: 'json' }
      },
      new AbortController().signal
    )

    const parsed = parseDelegateTaskResult(exec.result.output)
    expect(parsed?.status).toBe('failed')
    expect(parsed?.error).toContain('Invalid JSON')
  })

  it('user attempts concurrent resume when worker is in flight, then mutual exclusion rejects the second call', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-mutex-')
    const { registry: parentRegistry } = buildParentRegistry(cwd)
    const workerStore = new SubagentWorkerStore()

    let releaseSecondRun!: () => void
    const secondRunGate = new Promise<void>((resolve) => {
      releaseSecondRun = resolve
    })
    let callCount = 0

    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: makeProvider(async () => {
          callCount += 1
          if (callCount === 2) {
            await secondRunGate
          }
          return streamParts(
            { type: 'text-delta', id: 'ok', delta: `step-${callCount}` },
            providerFinish({ reason: 'stop' })
          )
        }),
        parentRegistry,
        workerStore,
        createWorkerId: () => 'wrk-mutex-1'
      })
    )
    const hostRegistry = new ToolRegistry(cwd, [delegateTool])

    await hostRegistry.execute(
      {
        toolCallId: 'call-init',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Initial.' }
      },
      new AbortController().signal
    )

    const inFlightPromise = hostRegistry.execute(
      {
        toolCallId: 'call-resume-1',
        toolName: 'DelegateTask',
        input: { resumeWorkerId: 'wrk-mutex-1', followUp: 'Hold lock.' }
      },
      new AbortController().signal
    )

    // Allow first resume to acquire the in-flight lock.
    await Promise.resolve()
    const concurrentResume = await hostRegistry.execute(
      {
        toolCallId: 'call-resume-2',
        toolName: 'DelegateTask',
        input: { resumeWorkerId: 'wrk-mutex-1', followUp: 'Concurrent collision.' }
      },
      new AbortController().signal
    )
    expect(concurrentResume.result.isError).toBe(true)
    expect(concurrentResume.result.output).toContain('currently active')

    releaseSecondRun()
    const finished = await inFlightPromise
    expect(finished.result.isError).toBe(false)
    expect(workerStore.isInFlight('wrk-mutex-1')).toBe(false)
  })
})
