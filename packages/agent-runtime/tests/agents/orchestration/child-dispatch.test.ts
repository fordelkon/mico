import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { DEFAULT_SUBAGENT_PROFILES } from '@mico/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createBashTool, defineAgentTool, registerTool } from '@mico/coding-agent/primitives'
import { TurnObservations } from '@mico/plugin-context'
import { defaultShellAnalyzer, ToolRegistry } from '@mico/plugin-governance'
import { createParallelChildDispatcher, SubagentCoordinator } from '../../../src/assembled-bridges'
import { createWorkspaceTools } from '../../../src/runtime/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'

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
