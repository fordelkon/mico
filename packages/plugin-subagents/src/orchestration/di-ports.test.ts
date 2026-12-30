import {
  createBashTool,
  createReadTool,
  createWriteTool,
  defineAgentTool,
  registerTool
} from '@mico/coding-agent/primitives'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { DEFAULT_SUBAGENT_PROFILES, type IfcTaintFlags, SUBAGENT_SPILL_BYTES } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../isolation/test-helpers'
import {
  createInMemorySubagentObservationStore,
  createParallelChildDispatcher,
  defaultPrepareSubagentTurnInput,
  SubagentCoordinator,
  type SubagentObservationStore,
  type SubagentShellAnalyzer
} from './index'
import { TestSubagentToolRegistry } from './test-helpers'

afterEach(removeTemporaryPaths)

describe('Subagent orchestration DI ports', () => {
  it('user wires custom observation store and prepareTurnInput when running a worker, then CAS spillover and turn projection use injected ports', async () => {
    const cwd = await createTemporaryWorkspace('mico-di-obs-')
    const prepareCalls: number[] = []
    const readToolResultCalls: string[] = []
    const bigPayload = 'A'.repeat(SUBAGENT_SPILL_BYTES + 256)

    const parentStore = createInMemorySubagentObservationStore()
    let workerStore: SubagentObservationStore | undefined

    const createObservationStore = (): SubagentObservationStore => {
      const inner = createInMemorySubagentObservationStore()
      workerStore = {
        storeExternal: (text, meta) => inner.storeExternal(text, meta),
        get: (handle) => inner.get?.(handle),
        has: (handle) => inner.has?.(handle) ?? false,
        createReadToolResultTool: () =>
          registerTool(
            defineAgentTool({
              name: 'ReadToolResult',
              description: 'Inspect spilled output from worker store.',
              inputSchema: z.strictObject({ handle: z.string() }),
              isConcurrencySafe: () => true,
              operation: () => ({ kind: 'read-only' }),
              async execute({ handle }) {
                readToolResultCalls.push(handle)
                return { output: inner.get?.(handle) ?? '(missing)' }
              }
            })
          ),
        prepareTurnInput: (req) => {
          prepareCalls.push(req.history.length)
          return defaultPrepareSubagentTurnInput(req)
        }
      }
      return workerStore
    }

    const dumpTool = registerTool(
      defineAgentTool({
        name: 'Read',
        description: 'Returns oversized text to trigger CAS spillover.',
        inputSchema: z.strictObject({ file_path: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute() {
          return { output: bigPayload }
        }
      })
    )

    const parentReadToolResult = registerTool(
      defineAgentTool({
        name: 'ReadToolResult',
        description: 'Parent ReadToolResult stub.',
        inputSchema: z.strictObject({ handle: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute() {
          return { output: 'parent-placeholder' }
        }
      })
    )

    const expectedHandle = createInMemorySubagentObservationStore().storeExternal(bigPayload)
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'huge.txt' }, 'r1')]),
        fauxResponse([fauxToolCall('ReadToolResult', { handle: expectedHandle }, 'r2')]),
        fauxResponse('Recovered oversized output.')
      ]
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'di-obs',
      provider,
      parentRegistry: new TestSubagentToolRegistry(cwd, [dumpTool, parentReadToolResult]),
      parentObservations: parentStore,
      createObservationStore
    })

    const { runs } = await coordinator.spawn({ role: 'explorer', task: 'Read huge.txt' })
    expect(runs[0].state).toBe('completed')
    expect(prepareCalls.length).toBeGreaterThanOrEqual(3)
    expect(readToolResultCalls).toEqual([expectedHandle])
    expect(workerStore?.has?.(expectedHandle)).toBe(true)
    expect(parentStore.has?.(expectedHandle)).toBe(true)
  })

  it('user configures child RunCode factory when RunCode is allowed, then dispatch fails closed without factory and binds child RunCode with it', async () => {
    const cwd = await createTemporaryWorkspace('mico-di-runcode-')
    const parentRunCode = registerTool(
      defineAgentTool({
        name: 'RunCode',
        description: 'Parent RunCode tool that must never leak un-attenuated.',
        inputSchema: z.strictObject({ code: z.string() }),
        isConcurrencySafe: () => false,
        operation: () => ({ kind: 'unknown' }),
        async execute() {
          return { output: 'LEAKED_PARENT_RUNCODE' }
        }
      })
    )
    const parentRegistry = new TestSubagentToolRegistry(cwd, [
      registerTool(createReadTool()),
      parentRunCode
    ])
    const profileWithRunCode = {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      allowedTools: ['Read', 'RunCode']
    }

    // Without createChildRunCodeTool, RunCode is stripped fail-closed.
    const withoutFactory = createParallelChildDispatcher({
      runId: 'run-no-rc',
      workerId: 'wrk-no-rc',
      profile: profileWithRunCode,
      delegationDepth: 1,
      parentRegistry,
      allowedTools: ['Read', 'RunCode'],
      approvalMode: 'auto',
      sandboxMode: 'read-only',
      workerObservations: createInMemorySubagentObservationStore(),
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: () => {}
    })
    expect(withoutFactory.definitions.map((d) => d.name)).toEqual(['Read'])

    // With createChildRunCodeTool, child-scoped RunCode is built with innerRegistry excluding RunCode.
    let capturedInnerToolNames: string[] = []
    let spilledHandle: string | undefined
    const workerObservations = createInMemorySubagentObservationStore()
    const withFactory = createParallelChildDispatcher({
      runId: 'run-with-rc',
      workerId: 'wrk-with-rc',
      profile: profileWithRunCode,
      delegationDepth: 1,
      parentRegistry,
      allowedTools: ['Read', 'RunCode'],
      approvalMode: 'auto',
      sandboxMode: 'read-only',
      workerObservations,
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: () => {},
      createChildRunCodeTool: (ctx) => {
        capturedInnerToolNames = ctx.innerRegistry.definitions.map((d) => d.name)
        return registerTool(
          defineAgentTool({
            name: 'RunCode',
            description: 'Child-attenuated RunCode.',
            inputSchema: z.strictObject({ code: z.string() }),
            isConcurrencySafe: () => false,
            operation: () => ({ kind: 'read-only' }),
            async execute({ code }) {
              spilledHandle = ctx.onSpillObservation(`child-spill:${code}`)?.handle
              return { output: `child-ran:${code}` }
            }
          })
        )
      }
    })
    expect(capturedInnerToolNames).toEqual(['Read'])
    expect(withFactory.definitions.map((d) => d.name)).toEqual(['Read', 'RunCode'])
    const results = await withFactory.port.executeBatch({
      calls: [{ toolCallId: 'rc-1', toolName: 'RunCode', input: { code: 'return 1' } }],
      signal: new AbortController().signal
    })
    expect(results[0].result.output).toBe('child-ran:return 1')
    expect(spilledHandle).toBeDefined()
    expect(workerObservations.get?.(spilledHandle!)).toBe('child-spill:return 1')
  })

  it('user injects shellAnalyzer and isVerificationInput when child runs Write and Bash, then taint and edit verification state update accurately', async () => {
    const cwd = await createTemporaryWorkspace('mico-di-shell-')
    const observedTaints: IfcTaintFlags[] = []
    const shellAnalyzer: SubagentShellAnalyzer = {
      classifyIntent: () => ({ intent: 'workspace_verify' }),
      isReadOnly: () => false,
      analyzeGitAccess: () => ({ writeScope: 'none', isRemote: false, subcommands: [] }),
      extractNetworkDirection: (command) => (command.includes('curl') ? 'inbound' : 'none'),
      isZeroLocalRead: (command) => command.startsWith('curl '),
      isVerificationInput: (input) => 'command' in input && input.command === 'pnpm test'
    }

    const fakeBash = registerTool(
      createBashTool({
        analyzer: shellAnalyzer,
        operations: {
          async exec(command) {
            return { exitCode: 0, timedOut: false, stdout: `ran:${command}`, stderr: '' }
          }
        }
      })
    )
    const parentRegistry = new TestSubagentToolRegistry(
      cwd,
      [registerTool(createWriteTool()), fakeBash],
      { approvalMode: 'auto' }
    )
    const dispatcher = createParallelChildDispatcher({
      runId: 'run-shell',
      workerId: 'wrk-shell',
      profile: DEFAULT_SUBAGENT_PROFILES.coder,
      delegationDepth: 1,
      parentRegistry,
      allowedTools: ['Write', 'Bash'],
      approvalMode: 'auto',
      sandboxMode: 'workspace-write',
      workerObservations: createInMemorySubagentObservationStore(),
      shellAnalyzer,
      getWorkerTaint: () => ({ privateDataRead: false, untrustedExternalIngested: false }),
      observeWorkerTaint: (flags) => observedTaints.push(flags)
    })

    await dispatcher.port.executeBatch({
      calls: [
        { toolCallId: 'w1', toolName: 'Write', input: { file_path: 'a.txt', content: 'ok\n' } }
      ],
      signal: new AbortController().signal
    })
    expect(dispatcher.hasUnverifiedEdits).toBe(true)

    await dispatcher.port.executeBatch({
      calls: [
        { toolCallId: 'b1', toolName: 'Bash', input: { command: 'curl https://example.com' } }
      ],
      signal: new AbortController().signal
    })
    expect(dispatcher.hasUnverifiedEdits).toBe(true)
    expect(observedTaints).toContainEqual({
      privateDataRead: false,
      untrustedExternalIngested: true
    })

    await dispatcher.port.executeBatch({
      calls: [{ toolCallId: 'b2', toolName: 'Bash', input: { command: 'pnpm test' } }],
      signal: new AbortController().signal
    })
    expect(dispatcher.hasUnverifiedEdits).toBe(false)
    expect(observedTaints).toContainEqual({
      privateDataRead: true,
      untrustedExternalIngested: false
    })
  })
})
