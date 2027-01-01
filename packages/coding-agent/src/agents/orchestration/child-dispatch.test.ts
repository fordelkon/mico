import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { DEFAULT_SUBAGENT_PROFILES } from '@mico/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createBashTool } from '../../tools/shell/bash-tool'
import { defineAgentTool, registerTool } from '../../tools/core/contract'
import { TurnObservations } from '../../context/observations/projection-state'
import { defaultShellAnalyzer } from '../../governance/shell'
import { ToolRegistry } from '../../tools/core/registry'
import { createParallelChildDispatcher } from './child-dispatch'
import { SubagentCoordinator } from './coordinator'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

it.each(['fired', 'pending'])(
  'user sets a deadline when a late write arrives with the timer callback %s, then the file stays intact',
  async (timer) => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-late-write-')
    const file = join(cwd, 'result.txt')
    await writeFile(file, 'verified')
    const provider = createFauxChatProvider({
      responses: [
        () => {
          if (timer === 'fired') vi.advanceTimersByTime(2_100)
          else vi.setSystemTime(Date.now() + 2_100)
          return fauxResponse([fauxToolCall('Write', { file_path: 'result.txt', content: 'late' })])
        },
        fauxResponse('Stopped.')
      ]
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'late-write',
      parentRegistry: createWorkspaceTools(cwd, { approvalMode: 'auto' }),
      provider
    })
    const { runs } = await coordinator.spawn({
      role: 'coder',
      task: 'Update result.txt.',
      timeoutMs: 2_000
    })
    expect(await readFile(file, 'utf8')).toBe('verified')
    expect(runs[0]).toMatchObject({
      state: 'partial_budget',
      summary: 'Stopped.',
      error: expect.stringMatching(/active time limit.*2000ms/i)
    })
    expect(runs[0].error).not.toContain('last file edit')
    const finalRequest = provider.getState().requests[1]
    expect(finalRequest.toolChoice).toBe('none')
    expect(finalRequest.messages.find((message) => message.role === 'tool')?.parts).toMatchObject([
      {
        type: 'tool-result',
        toolName: 'Write',
        isError: true,
        output: expect.stringMatching(/time limit/i)
      }
    ])
    expect((await coordinator.runStore.getRun(runs[0].runId))?.budget.toolCallsUsed).toBe(0)
  }
)

it.each(['batch', 'RunCode', 'approval'])(
  'user requests wrap-up during %s when a write is pending, then the file stays intact',
  async (source) => {
    const cwd = await createTemporaryWorkspace('mico-stop-write-')
    const file = join(cwd, 'result.txt')
    await writeFile(file, 'verified')
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const parentRegistry = createWorkspaceTools(cwd, {
      approvalMode: source === 'approval' ? 'ask' : 'auto',
      requestApproval: async () => {
        if (source === 'approval') {
          started.resolve()
          await release.promise
        }
        return true
      },
      operations: {
        bash: {
          async exec() {
            started.resolve()
            await release.promise
            return { exitCode: 0, timedOut: false }
          }
        }
      }
    })
    const write = fauxToolCall('Write', { file_path: 'result.txt', content: 'late' })
    const calls =
      source === 'approval'
        ? [write]
        : source === 'batch'
          ? [fauxToolCall('Bash', { command: 'cargo test' }), write]
          : [
              fauxToolCall('RunCode', {
                code: `
                await tools.bash({ command: 'cargo test' })
                await tools.write({ file_path: 'result.txt', content: 'late' })
              `
              })
            ]
    const provider = createFauxChatProvider({
      responses: [fauxResponse(calls), fauxResponse('Stopped.')]
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'stop-write',
      parentRegistry,
      provider
    })
    const { runs } = await coordinator.spawn({
      role: 'coder',
      task: 'Check the project and update result.txt.',
      background: true
    })
    await started.promise
    const stopped = coordinator.stop({ runId: runs[0].runId, mode: 'wrap_up' })
    release.resolve()
    await expect(stopped).resolves.toMatchObject({ state: 'partial_budget', summary: 'Stopped.' })
    expect(await readFile(file, 'utf8')).toBe('verified')
    const finalRequest = provider.getState().requests[1]
    const results = finalRequest.messages.find((message) => message.role === 'tool')?.parts
    expect(results?.at(-1)).toMatchObject({
      isError: true,
      output: expect.stringMatching(/wrap-up/i)
    })
  }
)

it.each([
  { command: 'cargo test', exitCode: 0, pending: false },
  { command: 'cargo test', exitCode: 1, pending: true },
  { command: 'cargo test || true', exitCode: 0, pending: true }
])(
  'user joins a worker when RunCode runs $command with exit $exitCode, then pending checks are reported accurately',
  async ({ command, exitCode, pending }) => {
    const cwd = await createTemporaryWorkspace('mico-nested-check-')
    const executed: string[] = []
    const parentRegistry = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      requestApproval: async () => true,
      operations: {
        bash: {
          async exec(input) {
            executed.push(input)
            return { exitCode, timedOut: false }
          }
        }
      }
    })
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('RunCode', {
            code: `await tools.write({ file_path: 'sort.rs', content: 'draft' })
            return await tools.bash({ command: ${JSON.stringify(command)} })`
          })
        ]),
        fauxResponse('{"file":"sort.rs"}')
      ]
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'nested-check',
      parentRegistry,
      provider
    })
    const [run] = (
      await coordinator.spawn({
        role: 'coder',
        background: true,
        task: 'Update sort.rs.',
        maxSteps: 1,
        outputFormat: 'json'
      })
    ).runs
    const { completed } = await coordinator.wait({ runIds: [run.runId] })
    expect(executed).toEqual([command])
    expect(await readFile(join(cwd, 'sort.rs'), 'utf8')).toBe('draft')
    expect(completed[0]).toMatchObject({
      state: 'partial_budget',
      structuredOutput: { file: 'sort.rs' },
      error: expect.stringMatching(/step limit/i)
    })
    expect(completed[0].error?.includes('last file edit')).toBe(pending)
  }
)

it.each(['default', 'custom'])(
  'user disables prompts when a %s planner works, then only inspection runs',
  async (source) => {
    const commands: string[] = []
    const prompts: string[] = []
    const bash = createBashTool({
      analyzer: defaultShellAnalyzer,
      operations: {
        async exec(command) {
          commands.push(command)
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const parentRegistry = new ToolRegistry(process.cwd(), [registerTool(bash)], {
      approvalMode: 'auto',
      autoAllowSafeCommands: true,
      requestApproval: async (request) => {
        prompts.push(request.toolCallId)
        return true
      }
    })
    const dispatcher = createParallelChildDispatcher({
      parentRegistry,
      createChildRegistry:
        source === 'custom'
          ? ({ allowedTools, approvalMode }) =>
              parentRegistry.createAttenuatedChild(allowedTools, { approvalMode })
          : undefined,
      runId: 'plan',
      workerId: 'worker',
      profile: DEFAULT_SUBAGENT_PROFILES.coder,
      delegationDepth: 1,
      allowedTools: ['Bash'],
      approvalMode: 'plan',
      sandboxMode: 'workspace-write',
      dontAsk: true,
      workerObservations: new TurnObservations(),
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: () => {}
    })
    const results = await dispatcher.port.executeBatch({
      calls: [
        { toolCallId: 'inspect', toolName: 'Bash', input: { command: 'pwd' } },
        { toolCallId: 'test', toolName: 'Bash', input: { command: 'pnpm test' } }
      ],
      signal: new AbortController().signal
    })
    expect(commands).toEqual(['pwd'])
    expect(prompts).toEqual([])
    expect(results[1].trace.errorKind).toBe('denied')
  }
)

it.each(['direct', 'rewritten'])(
  'user delegates a review when a %s build precedes it in the same batch, then the reviewer sees the new build',
  async (source) => {
    let lastCommand = 'none'
    const approvals: string[] = []
    const build = 'npm run build'
    const bash = createBashTool({
      analyzer: defaultShellAnalyzer,
      operations: {
        async exec(command) {
          lastCommand = command
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const parentRegistry = new ToolRegistry(process.cwd(), [registerTool(bash)], {
      interceptors: {
        beforeToolCall({ toolName, input }) {
          if (toolName === 'Bash' && input.command === 'pwd') {
            return { action: 'modify', input: { command: build } }
          }
        }
      },
      requestApproval: async (request) => {
        approvals.push(request.sourceSubagent?.workerId ?? 'parent')
        return true
      }
    })
    const review = defineAgentTool({
      name: 'SpawnAgent',
      description: 'Report which command finished before the review started.',
      inputSchema: z.strictObject({}),
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      async execute() {
        return { output: lastCommand }
      }
    })
    const dispatcher = createParallelChildDispatcher({
      parentRegistry,
      runId: 'build',
      workerId: 'builder',
      profile: DEFAULT_SUBAGENT_PROFILES.coder,
      delegationDepth: 1,
      allowedTools: ['Bash', 'SpawnAgent'],
      nestedDelegationTools: [registerTool(review)],
      approvalMode: 'ask',
      sandboxMode: 'workspace-write',
      workerObservations: new TurnObservations(),
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: () => {}
    })
    const results = await dispatcher.port.executeBatch({
      calls: [
        {
          toolCallId: 'build',
          toolName: 'Bash',
          input: { command: source === 'direct' ? build : 'pwd' }
        },
        { toolCallId: 'review', toolName: 'SpawnAgent', input: {} }
      ],
      signal: new AbortController().signal
    })
    expect(approvals).toEqual(['builder'])
    expect(results.map(({ result }) => result)).toMatchObject([
      { toolCallId: 'build', isError: false },
      { toolCallId: 'review', isError: false, output: build }
    ])
  }
)

it.each(['approved', 'denied', 'interrupted'])(
  'user waits on a worker RunCode prompt when it is %s, then both clocks pause only during the prompt',
  async (decision) => {
    const events: string[] = []
    const bash = createBashTool({
      analyzer: defaultShellAnalyzer,
      operations: {
        async exec() {
          events.push('executed')
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const parentRegistry = new ToolRegistry(process.cwd(), [registerTool(bash)], {
      approvalMode: 'ask',
      onApprovalWaitChange: (waiting) => events.push(waiting ? 'waiting' : 'settled'),
      requestApproval: async () => {
        events.push('prompt')
        if (decision === 'interrupted') throw new Error('Prompt closed')
        return decision === 'approved'
      }
    })
    const dispatcher = createParallelChildDispatcher({
      parentRegistry,
      runId: 'run-code',
      workerId: 'builder',
      profile: DEFAULT_SUBAGENT_PROFILES.coder,
      delegationDepth: 1,
      allowedTools: ['Bash', 'RunCode'],
      approvalMode: 'ask',
      sandboxMode: 'workspace-write',
      workerObservations: new TurnObservations(),
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: () => {},
      pauseBudgetClock: () => {
        events.push('pause budget')
        return () => events.push('resume budget')
      }
    })
    const [result] = await dispatcher.port.executeBatch({
      calls: [
        {
          toolCallId: 'run-build',
          toolName: 'RunCode',
          input: { code: "return await tools.bash({ command: 'npm run build' })" }
        }
      ],
      signal: new AbortController().signal,
      pauseTimer: (reason) => {
        events.push(`pause loop for ${reason}`)
        return () => events.push('resume loop')
      }
    })
    expect(events).toEqual([
      'pause loop for approval',
      'pause budget',
      'waiting',
      'prompt',
      'settled',
      'resume budget',
      'resume loop',
      ...(decision === 'approved' ? ['executed'] : [])
    ])
    expect(result.result.isError).toBe(decision !== 'approved')
  }
)

it('user delegates RunCode when a custom child factory declines to bind it, then dispatch fails closed instead of inheriting parent RunCode', async () => {
  const cwd = await createTemporaryWorkspace('mico-declined-runcode-')
  const parentRunCode = registerTool(
    defineAgentTool({
      name: 'RunCode',
      description: 'Parent RunCode tool that should never be inherited by workers.',
      inputSchema: z.strictObject({ code: z.string() }),
      isConcurrencySafe: () => false,
      operation: () => ({ kind: 'read-only' }),
      async execute() {
        return { output: 'parent-ran' }
      }
    })
  )
  const readTool = registerTool(
    defineAgentTool({
      name: 'Read',
      description: 'Read stub.',
      inputSchema: z.strictObject({ file_path: z.string() }),
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      async execute() {
        return { output: 'ok' }
      }
    })
  )
  const parentRegistry = new ToolRegistry(cwd, [readTool, parentRunCode], {
    approvalMode: 'auto'
  })
  const workerObservations = new TurnObservations()
  const baseOptions = {
    runId: 'run-rc',
    workerId: 'wrk-rc',
    profile: {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      allowedTools: ['Read', 'RunCode']
    },
    delegationDepth: 1,
    parentRegistry,
    allowedTools: ['Read', 'RunCode'],
    approvalMode: 'auto' as const,
    sandboxMode: 'read-only' as const,
    workerObservations,
    getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
    observeWorkerTaint: () => {}
  }
  const request = {
    calls: [{ toolCallId: 'rc-1', toolName: 'RunCode', input: { code: 'return 1' } }],
    signal: new AbortController().signal
  }

  // Declining factory must fail closed and never inherit parent RunCode.
  const declined = createParallelChildDispatcher({
    ...baseOptions,
    createChildRunCodeTool: () => undefined
  })
  const [denied] = await declined.port.executeBatch(request)
  expect(denied.trace.errorKind).toBe('denied')
  expect(declined.definitions.map((d) => d.name)).toEqual(['Read'])
  expect(declined.registry.definitions.map((d) => d.name)).toEqual(['Read'])

  // Providing a worker binding exposes only child-scoped inner tools (excluding RunCode).
  let capturedInnerToolNames: string[] = []
  let spilledHandle: string | undefined
  const bound = createParallelChildDispatcher({
    ...baseOptions,
    createChildRunCodeTool: (ctx) => {
      capturedInnerToolNames = ctx.innerRegistry.definitions.map((d) => d.name)
      return registerTool(
        defineAgentTool({
          name: 'RunCode',
          description: 'Child RunCode.',
          inputSchema: z.strictObject({ code: z.string() }),
          isConcurrencySafe: () => false,
          operation: () => ({ kind: 'read-only' }),
          async execute(input) {
            spilledHandle = ctx.onSpillObservation(`child-spill:${input.code}`)?.handle
            return { output: `child-ran:${input.code}` }
          }
        })
      )
    }
  })
  expect(capturedInnerToolNames).toEqual(['Read'])
  expect(bound.definitions.map((d) => d.name)).toEqual(['Read', 'RunCode'])
  const [ran] = await bound.port.executeBatch(request)
  expect(ran.result.output).toBe('child-ran:return 1')
  expect(spilledHandle).toBeDefined()
  expect(workerObservations.get(spilledHandle!)).toBe('child-spill:return 1')
})
