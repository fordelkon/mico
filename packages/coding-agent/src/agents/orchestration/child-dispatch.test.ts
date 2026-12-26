import { DEFAULT_SUBAGENT_PROFILES } from '@mico/protocol'
import { expect, it } from 'vitest'
import * as z from 'zod'
import { TurnObservations } from '../../context/observations'
import { createBashTool } from '../../tools/bash-tool'
import { defineAgentTool, registerTool } from '../../tools/contract'
import { ToolRegistry } from '../../tools/registry'
import { createParallelChildDispatcher } from './child-dispatch'

it.each(['default', 'custom'])(
  'user disables prompts when a %s planner works, then only inspection runs',
  async (source) => {
    const commands: string[] = []
    const prompts: string[] = []
    const bash = createBashTool({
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
