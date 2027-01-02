import { randomUUID } from 'node:crypto'
import { serialize } from 'node:v8'
import type { JsonValue } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import {
  type CodeModeSandboxExecutor,
  makeExecutionErrorResult,
  resolveNormalizedLimits,
  WORKER_RUNTIME_KIND
} from '../contracts/limits'
import {
  type CodeModeSdkBindingManifest,
  type CodeModeWorkerManifest,
  EMPTY_SDK_MANIFEST,
  projectValidatedWorkerManifest
} from '../contracts/manifest'
import { computeCodeModeRuntimeFingerprint } from '../contracts/preludes'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'
import type { CodeModeToolDescriptor } from '../ports/descriptor'
import type { CodeModeStoreMutation, CodeModeStorePort } from '../ports/store'
import { type CodeModeReplayBridge, executeWithApprovalReplay } from '../replay/runner'
import { generateCodeModeSdk } from '../sdk/render'
import { stripCodeModeTypeScript } from '../sdk/ts-stripper'

import {
  type CodeModeWorkerConsoleEvent,
  DEFAULT_TERMINATE_GRACE_MS,
  executeWorkerLease,
  spawnCodeModeWorker,
  terminateWorkerQuietly
} from './host'
import {
  LeaseStartPayloadSchema,
  type WorkerToHostMessage,
  WorkerToHostMessageSchema
} from './protocol'

type SingleRunWorkerExecutorOptions = {
  readonly manifest?: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly terminateGraceMs?: number
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
}

function createSingleRunWorkerExecutor(
  options: SingleRunWorkerExecutorOptions = {}
): CodeModeSandboxExecutor {
  const defaultManifest = options.manifest ?? EMPTY_SDK_MANIFEST
  const terminateGraceMs = Math.max(
    25,
    Math.trunc(options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS)
  )
  let nextWorkerId = 1

  return {
    runtimeKind: WORKER_RUNTIME_KIND,
    async execute(code, hostBridge, limits, signal) {
      const startedAt = Date.now()
      const normalized = resolveNormalizedLimits(limits)
      const fingerprint = computeCodeModeRuntimeFingerprint(limits, WORKER_RUNTIME_KIND)
      if (signal.aborted) {
        return makeExecutionErrorResult({
          error: 'Code execution aborted.',
          errorKind: 'aborted',
          durationMs: Date.now() - startedAt,
          fingerprint
        })
      }

      const validatedManifest = projectValidatedWorkerManifest(
        limits.sdkManifest ?? defaultManifest
      )
      if (validatedManifest === null) {
        return makeExecutionErrorResult({
          error: 'Invalid Code Mode worker binding manifest.',
          errorKind: 'runtime',
          durationMs: Date.now() - startedAt,
          fingerprint
        })
      }

      const worker = spawnCodeModeWorker(nextWorkerId)
      nextWorkerId += 1
      let workerExited = false

      try {
        await new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            worker.off('message', onMessage)
            worker.off('error', onError)
            worker.off('exit', onExit)
            signal.removeEventListener('abort', onAbort)
          }
          const onMessage = (raw: WorkerToHostMessage): void => {
            const parsed = WorkerToHostMessageSchema.safeParse(raw)
            if (parsed.success && parsed.data.type === 'ready') {
              cleanup()
              resolve()
            }
          }
          const onError = (error: Error): void => {
            cleanup()
            reject(error)
          }
          const onExit = (exitCode: number): void => {
            workerExited = true
            cleanup()
            reject(new Error(`QuickJS worker exited during startup (code ${exitCode}).`))
          }
          const onAbort = (): void => {
            cleanup()
            reject(new Error('Code execution aborted.'))
          }
          worker.on('message', onMessage)
          worker.on('error', onError)
          worker.on('exit', onExit)
          signal.addEventListener('abort', onAbort, { once: true })
        })

        const outcome = await executeWorkerLease({
          leaseId: randomUUID(),
          worker,
          code,
          hostBridge,
          manifest: validatedManifest,
          normalized,
          fingerprint,
          startedAt,
          terminateGraceMs,
          signal,
          onConsole: options.onConsole,
          onHardTerminateFallback: () => {
            if (!workerExited) {
              void terminateWorkerQuietly(worker)
            }
          },
          registerWorkerFaultHooks: ({ onError, onExit }) => {
            const handleError = (err: Error): void => {
              onError(err instanceof Error ? err : new Error('QuickJS worker failed unexpectedly.'))
            }
            const handleExit = (exitCode: number): void => {
              workerExited = true
              onExit(exitCode)
            }
            worker.on('error', handleError)
            worker.on('exit', handleExit)
            return () => {
              worker.off('error', handleError)
              worker.off('exit', handleExit)
            }
          }
        })
        return outcome.result
      } catch (error) {
        if (signal.aborted) {
          return makeExecutionErrorResult({
            error: 'Code execution aborted.',
            errorKind: 'aborted',
            durationMs: Date.now() - startedAt,
            fingerprint
          })
        }
        return makeExecutionErrorResult({
          error: error instanceof Error ? error.message : 'QuickJS worker failed unexpectedly.',
          errorKind: 'runtime',
          durationMs: Date.now() - startedAt,
          fingerprint
        })
      } finally {
        if (!workerExited) {
          await terminateWorkerQuietly(worker)
        }
      }
    }
  }
}

const TEST_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a file from the workspace with optional line offset and limit.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to read.' },
        offset: { type: 'integer', description: 'Starting 1-based line number.' },
        limit: { type: 'integer', description: 'Maximum lines to return.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'Bash',
    namespace: 'tools',
    method: 'bash',
    description: 'Run a shell command in the workspace directory with bounded output capture.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string to execute.' },
        timeout: { type: 'integer', description: 'Timeout in milliseconds.' }
      },
      required: ['command']
    }
  },
  {
    name: 'github:get_issue',
    namespace: 'mcp',
    method: 'get_issue',
    description: 'Fetch detailed metadata and comments for a GitHub repository issue.',
    readOnly: true,
    idempotent: true,
    openWorld: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Numeric issue identifier.' },
        includeComments: { type: 'boolean', description: 'Whether to include comments.' }
      },
      required: ['id']
    },
    mcp: {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'GitHub',
      toolName: 'get_issue'
    }
  }
]

const EXTENDED_CATALOG_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  ...TEST_DESCRIPTORS.filter((tool) => !tool.mcp),
  {
    name: 'Glob',
    namespace: 'tools',
    method: 'glob',
    description: 'Find workspace files matching a glob pattern sorted by modification time.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match.' },
        path: { type: 'string', description: 'Optional directory root.' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'Grep',
    namespace: 'tools',
    method: 'grep',
    description: 'Search workspace file contents with regular expressions and optional filters.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern.' },
        glob: { type: 'string', description: 'Optional file filter glob.' },
        head_limit: { type: 'integer', description: 'Maximum matches to return.' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'Write',
    namespace: 'tools',
    method: 'write',
    description: 'Create or overwrite a workspace file with full UTF-8 content.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Full file content.' }
      },
      required: ['file_path', 'content']
    }
  },
  {
    name: 'Edit',
    namespace: 'tools',
    method: 'edit',
    description: 'Apply an exact string replacement inside an existing workspace file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' }
      },
      required: ['file_path', 'old_string', 'new_string']
    }
  }
]

function createInMemoryCodeModeStore(initial: Record<string, JsonValue> = {}): CodeModeStorePort & {
  readonly appliedBatches: CodeModeStoreMutation[][]
} {
  const data = new Map<string, JsonValue>(Object.entries(initial))
  const appliedBatches: CodeModeStoreMutation[][] = []
  return {
    appliedBatches,
    get(key) {
      return data.get(key)
    },
    set(key, value) {
      data.set(key, value)
    },
    delete(key) {
      return data.delete(key)
    },
    keys(prefix) {
      const all = [...data.keys()].sort((left, right) => left.localeCompare(right))
      return prefix !== undefined ? all.filter((key) => key.startsWith(prefix)) : all
    },
    snapshot() {
      const copy: Record<string, JsonValue> = {}
      for (const [key, value] of data.entries()) {
        copy[key] = value
      }
      return copy
    },
    applyBatch(mutations) {
      appliedBatches.push([...mutations])
      for (const mutation of mutations) {
        if (mutation.op === 'set') {
          data.set(mutation.key, mutation.value)
        } else {
          data.delete(mutation.key)
        }
      }
    }
  }
}

describe('Code Mode worker host lease execution', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('user runs a short script when a full catalog is available, then documentation stays on the host', async () => {
    const schemaReads: string[] = []
    const catalog = EXTENDED_CATALOG_DESCRIPTORS.map((tool) => ({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        get properties() {
          schemaReads.push(tool.name)
          return tool.inputSchema.properties ?? {}
        }
      }
    }))
    const sdk = generateCodeModeSdk([...catalog, ...TEST_DESCRIPTORS.filter((tool) => tool.mcp)])
    const code = 'return [typeof tools.read, typeof mcp.github.get_issue];'
    const executor = createSingleRunWorkerExecutor({ manifest: sdk.manifest })
    const result = await executor.execute(
      code,
      { invoke: async () => null },
      {},
      new AbortController().signal
    )
    expect(result.value).toEqual(['function', 'function'])
    expect(schemaReads).toEqual([])

    const message = LeaseStartPayloadSchema.parse({
      type: 'lease_start',
      leaseId: 'workspace',
      code,
      manifest: sdk.manifest,
      limits: resolveNormalizedLimits({}),
      fingerprint: 'workspace'
    })
    const sentBytes = serialize(message.manifest).byteLength
    const hostBytes = serialize(sdk.manifest).byteLength
    expect(sentBytes).toBeLessThan(hostBytes / 2)
    expect(message.manifest.tools[0]).not.toHaveProperty('inputTs')
    expect(message.manifest.mcpServers[0].methods[0]).not.toHaveProperty('description')
    expect(sdk.manifest.tools.find((tool) => tool.method === 'read')?.inputTs).toContain(
      'file_path: string'
    )
    expect(sdk.dts).toContain('function get_issue(')
  })

  it('user runs TypeScript with 1:1 SDK bindings and Promise.all when executing in Worker, then every declared global works concurrently', async () => {
    const sdk = generateCodeModeSdk(TEST_DESCRIPTORS, {
      includeAgents: true,
      includeStore: true,
      includeDiscovery: true
    })
    const consoleLines: string[] = []
    const executor = createSingleRunWorkerExecutor({
      manifest: sdk.manifest,
      onConsole: (event) => consoleLines.push(`${event.stream}:${event.line}`)
    })

    const stripped = stripCodeModeTypeScript(`
      const [a, b, issue, listed, found] = await Promise.all([
        tools.read({ file_path: 'a.ts' }),
        tools.read({ file_path: 'b.ts' }),
        mcp.github.get_issue({ id: 42 }),
        agents.list(),
        searchTools('read')
      ]);
      const docs: string = await api();
      console.log('ready', a, b);
      console.warn('note');
      return {
        a,
        b,
        issue,
        listed,
        found,
        hasApi: docs.includes('declare namespace tools'),
        globals: {
          hasRead: typeof tools.read === 'function',
          hasBash: typeof tools.bash === 'function',
          hasMcp: typeof mcp.github.get_issue === 'function',
          hasAgents: typeof agents.spawn === 'function' && typeof agents.stop === 'function',
          hasStore: typeof store.get === 'function' && typeof store.set === 'function',
          hasDiscover: typeof api === 'function' && typeof searchTools === 'function' && typeof describe === 'function'
        }
      };
    `)
    expect(stripped.ok).toBe(true)
    if (!stripped.ok) return

    const seenRequests: CodeModeUnifiedRpcRequest[] = []
    const result = await executor.execute(
      stripped.jsCode,
      {
        async invoke(request) {
          seenRequests.push(request)
          if (request.kind === 'tool' && request.toolName === 'Read') {
            return `content:${z.string().parse(request.args.file_path)}`
          }
          if (request.kind === 'tool' && request.toolName === 'CallMcpTool') {
            return { issueId: request.args.arguments }
          }
          if (request.kind === 'agent' && request.op === 'list') {
            return []
          }
          if (request.kind === 'discover' && request.op === 'api') {
            return sdk.dts
          }
          if (request.kind === 'discover' && request.op === 'searchTools') {
            return [{ name: 'Read' }]
          }
          return null
        }
      },
      { timeoutMs: 5_000 },
      new AbortController().signal
    )

    expect(result.ok).toBe(true)
    expect(result.rpcCalls).toBe(6)
    expect(seenRequests.some((req) => req.kind === 'tool' && req.toolName === 'CallMcpTool')).toBe(
      true
    )
    expect(consoleLines).toEqual(['stdout:ready content:a.ts content:b.ts', 'stderr:note'])
    expect(result.value).toMatchObject({
      a: 'content:a.ts',
      b: 'content:b.ts',
      hasApi: true,
      globals: {
        hasRead: true,
        hasBash: true,
        hasMcp: true,
        hasAgents: true,
        hasStore: true,
        hasDiscover: true
      }
    })
  })

  it('user races reads when a later call needs approval, then replay delivers the same winner and never repeats settled effects', async () => {
    // Approval must wake the worker without advancing the hard termination timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const sdk = generateCodeModeSdk(TEST_DESCRIPTORS)
    const executor = createSingleRunWorkerExecutor({ manifest: sdk.manifest })
    const slow = Promise.withResolvers<string>()
    const effects: string[] = []
    const approvals: number[] = []
    const bridge: CodeModeReplayBridge = {
      needsApproval(request) {
        if (request.kind !== 'tool' || request.toolName !== 'Bash') return false
        // Keep the first call in flight until the winner and its dependent read reach the gate.
        slow.resolve('slow')
        return true
      },
      async invoke(request) {
        if (request.kind !== 'tool') throw new Error('Unexpected RPC')
        const name = z.string().parse(request.args.file_path ?? request.args.command)
        effects.push(name)
        if (name === 'slow') return slow.promise
        if (name === 'fast') throw new Error('fast')
        return name
      }
    }
    const result = await executeWithApprovalReplay(
      `
      const slow = tools.read({ file_path: 'slow' });
      const fast = tools.read({ file_path: 'fast' });
      const winner = await Promise.race([slow, fast]).catch(error => error.message);
      const next = await tools.read({ file_path: winner + '-next' });
      const command = await tools.bash({ command: 'echo ' + next });
      return [command, await slow];
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async (step) => {
          approvals.push(step.seq)
          return true
        }
      }
    )

    expect(result).toMatchObject({
      ok: true,
      value: ['echo fast-next', 'slow'],
      epochsRun: 2,
      liveRpcCalls: 4,
      replayedRpcCalls: 3
    })
    expect(approvals).toEqual([4])
    expect(effects).toEqual(['slow', 'fast', 'fast-next', 'echo fast-next'])
    expect(result.log.entries.map(({ seq, deliverySeq }) => [seq, deliverySeq])).toEqual([
      [1, 3],
      [2, 1],
      [3, 2],
      [4, 4]
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user interrupts a worker when a tool is pending, then it exits without a grace timer and ignores the late result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const sdk = generateCodeModeSdk(TEST_DESCRIPTORS)
    const lines: string[] = []
    const executor = createSingleRunWorkerExecutor({
      manifest: sdk.manifest,
      onConsole: (event) => lines.push(event.line)
    })
    const caller = new AbortController()
    const pending = Promise.withResolvers<string>()
    const started = Promise.withResolvers<AbortSignal>()
    const execution = executor.execute(
      "const value = await tools.read({ file_path: 'input' }); console.log(value); return value;",
      {
        invoke(_request, signal) {
          started.resolve(signal)
          return pending.promise
        }
      },
      {},
      caller.signal
    )

    const rpcSignal = await started.promise
    await vi.advanceTimersByTimeAsync(0)
    caller.abort()
    expect(await execution).toMatchObject({ ok: false, errorKind: 'aborted', rpcCalls: 1 })
    expect(rpcSignal.aborted).toBe(true)
    pending.resolve('late')
    await vi.advanceTimersByTimeAsync(0)
    expect(lines).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user runs a synchronous infinite loop in Worker when timeoutMs expires, then main thread stays responsive and Worker terminates cleanly', async () => {
    const executor = createSingleRunWorkerExecutor({ terminateGraceMs: 250 })
    let mainThreadTicks = 0
    const heartbeat = setInterval(() => {
      mainThreadTicks += 1
    }, 20)

    try {
      const result = await executor.execute(
        'while (true) {}',
        { invoke: async () => null },
        { timeoutMs: 120 },
        new AbortController().signal
      )

      expect(result.ok).toBe(false)
      expect(result.errorKind).toBe('timeout')
      expect(result.error).toMatch(/timed out/i)
      // Main-thread event loop kept ticking freely while QuickJS spun in the Worker thread.
      expect(mainThreadTicks).toBeGreaterThanOrEqual(2)
    } finally {
      clearInterval(heartbeat)
    }
  })

  it('user buffers store writes before a gated step when replaying in Worker, then denial drops writes and approval commits', async () => {
    const sdk = generateCodeModeSdk(TEST_DESCRIPTORS, { includeStore: true })
    const executor = createSingleRunWorkerExecutor({ manifest: sdk.manifest })

    // Case 1: Denial discards store buffer (NoDirtyStoreOnPauseOrDeny).
    const deniedStore = createInMemoryCodeModeStore({ existing: 'keep' })
    const deniedBridge: CodeModeReplayBridge = {
      needsApproval: (request) => request.kind === 'tool' && request.toolName === 'Bash',
      invoke: async () => 'should-not-run'
    }
    const deniedRun = await executeWithApprovalReplay(
      `
      await store.set('draft', { step: 1 });
      const seen = await store.get('draft');
      await tools.bash({ command: 'rm -rf tmp' });
      return seen;
      `,
      executor,
      deniedBridge,
      {
        signal: new AbortController().signal,
        store: deniedStore,
        requestStepApproval: async () => ({ approved: false, feedback: 'Too risky' })
      }
    )

    expect(deniedRun.ok).toBe(false)
    expect(deniedRun.phase).toBe('denied')
    expect(deniedStore.appliedBatches).toHaveLength(0)
    expect(deniedStore.get('draft')).toBeUndefined()
    expect(deniedStore.get('existing')).toBe('keep')

    // Case 2: ApproveWithModification runs modified command, replays cleanly, and commits store atomically on completion.
    const approvedStore = createInMemoryCodeModeStore()
    const executedCommands: string[] = []
    const approvedBridge: CodeModeReplayBridge = {
      needsApproval: (request) => request.kind === 'tool' && request.toolName === 'Bash',
      async invoke(request) {
        if (request.kind === 'tool' && request.toolName === 'Bash') {
          const cmd = z.string().parse(request.args.command)
          executedCommands.push(cmd)
          return { ran: cmd }
        }
        return null
      }
    }

    const approvedRun = await executeWithApprovalReplay(
      `
      await store.set('phase', 'before-bash');
      const mid = await store.get('phase');
      const bashRes = await tools.bash({ command: 'echo unsafe' });
      await store.set('phase', 'after-bash');
      const keys = await store.keys();
      return { mid, bashRes, keys };
      `,
      executor,
      approvedBridge,
      {
        signal: new AbortController().signal,
        store: approvedStore,
        requestStepApproval: async () => {
          // Backing store MUST still be clean while paused for human approval!
          expect(approvedStore.appliedBatches).toHaveLength(0)
          expect(approvedStore.get('phase')).toBeUndefined()
          return {
            approved: true,
            modifiedInput: { command: 'echo safe-modified' }
          }
        }
      }
    )

    expect(approvedRun.ok).toBe(true)
    expect(approvedRun.phase).toBe('completed')
    expect(approvedRun.epochsRun).toBe(2)
    expect(executedCommands).toEqual(['echo safe-modified'])
    expect(approvedStore.appliedBatches).toHaveLength(1)
    expect(approvedStore.get('phase')).toBe('after-bash')
    expect(approvedRun.value).toEqual({
      mid: 'before-bash',
      bashRes: { ran: 'echo safe-modified' },
      keys: ['phase']
    })
  })

  it('user calls aliased or unknown namespaces when running QuickJS, then Proxy guard normalizes or throws TypeError', async () => {
    const descriptors = [
      ...TEST_DESCRIPTORS,
      {
        name: 'PlanEdits',
        namespace: 'tools' as const,
        method: 'planEdits',
        description: 'Dry-run edits.',
        inputSchema: { type: 'object', properties: {} }
      }
    ]
    const sdk = generateCodeModeSdk(descriptors, {
      includeAgents: true,
      includeStore: true,
      includeDiscovery: true
    })
    const executor = createSingleRunWorkerExecutor({ manifest: sdk.manifest })
    const observedRpcs: CodeModeUnifiedRpcRequest[] = []

    const result = await executor.execute(
      `
      // 1. Unambiguous case/punctuation aliases emit canonical RPC requests.
      await tools.PlanEdits({});
      await tools.plan_edits({});
      await mcp.github.getIssue({ id: 7 });
      await mcp.GitHub.getIssue({ id: 8 });
      await store.Set('k', 1);

      // 2. Unknown properties throw actionable TypeError with closest matches + api() hint.
      const errors = {};
      for (const [label, fn] of [
        ['unknownTool', () => tools.plan_edts({})],
        ['unknownMcpServer', () => mcp.jira],
        ['unknownMcpMethod', () => mcp.github.create_pr({})],
        ['unknownStore', () => store.clear()],
        ['unknownAgent', () => agents.pause()],
        ['callTools', () => tools()],
        ['callMcp', () => mcp()],
        ['callMcpServer', () => mcp.github()],
        ['callStore', () => store()],
        ['callAgents', () => agents()],
        ['mutateTools', () => { tools.read = null; }]
      ]) {
        try {
          fn();
          errors[label] = 'NO_ERROR';
        } catch (err) {
          errors[label] = { isTypeError: err instanceof TypeError, message: String(err.message) };
        }
      }

      // 3. Discovery variadic api, object-first searchTools, and array describe.
      await api('store', 'planEdits', { query: 'read', limit: 2 });
      await searchTools({ query: 'store', page: true });
      await describe(['tools.planEdits', 'store']);

      return {
        errors,
        hasAliasInTools: 'plan_edits' in tools,
        hasMissingInTools: 'nonexistent' in tools,
        toolKeys: Object.keys(tools).sort()
      };
      `,
      {
        async invoke(request) {
          observedRpcs.push(request)
          return { ok: true }
        }
      },
      { timeoutMs: 4000 },
      new AbortController().signal
    )

    expect(result.ok).toBe(true)
    // Verify aliased calls emitted 100% canonical RPC payloads.
    expect(observedRpcs[0]).toEqual({
      kind: 'tool',
      toolName: 'PlanEdits',
      namespace: 'tools',
      method: 'planEdits',
      args: {}
    })
    expect(observedRpcs[1]).toEqual(observedRpcs[0])
    expect(observedRpcs[2]).toEqual({
      kind: 'tool',
      toolName: 'CallMcpTool',
      namespace: 'mcp',
      method: 'github.get_issue',
      args: {
        serverId: '11111111-1111-4111-8111-111111111111',
        tool: 'get_issue',
        arguments: { id: 7 }
      }
    })
    expect(observedRpcs[3]).toEqual({
      kind: 'tool',
      toolName: 'CallMcpTool',
      namespace: 'mcp',
      method: 'github.get_issue',
      args: {
        serverId: '11111111-1111-4111-8111-111111111111',
        tool: 'get_issue',
        arguments: { id: 8 }
      }
    })
    expect(observedRpcs[4]).toEqual({ kind: 'store', op: 'set', key: 'k', value: 1 })
    expect(observedRpcs[5]).toEqual({
      kind: 'discover',
      op: 'api',
      args: { targets: ['store', 'planEdits', { query: 'read', limit: 2 }] }
    })
    expect(observedRpcs[6]).toEqual({
      kind: 'discover',
      op: 'searchTools',
      args: { query: 'store', page: true }
    })
    expect(observedRpcs[7]).toEqual({
      kind: 'discover',
      op: 'describe',
      args: { names: ['tools.planEdits', 'store'] }
    })

    const value = z
      .object({
        errors: z.record(z.string(), z.object({ isTypeError: z.boolean(), message: z.string() })),
        hasAliasInTools: z.boolean(),
        hasMissingInTools: z.boolean(),
        toolKeys: z.array(z.string())
      })
      .parse(result.value)

    for (const key of Object.keys(value.errors)) {
      expect(value.errors[key].isTypeError).toBe(true)
    }
    expect(value.errors.unknownTool.message).toContain('tools.planEdits')
    expect(value.errors.unknownTool.message).toContain('api("plan_edts")')
    expect(value.errors.unknownMcpServer.message).toContain('mcp.github')
    expect(value.errors.unknownMcpMethod.message).toContain('mcp.github.get_issue')
    expect(value.errors.unknownStore.message).toContain('api("store")')
    expect(value.errors.unknownAgent.message).toContain('api("agents")')
    expect(value.errors.callTools.message).toContain('namespace, not a callable function')
    expect(value.errors.callMcp.message).toContain('namespace, not a callable function')
    expect(value.errors.callMcpServer.message).toContain('namespace, not a callable function')
    expect(value.errors.callStore.message).toContain('namespace, not a callable function')
    expect(value.errors.callAgents.message).toContain('namespace, not a callable function')
    expect(value.hasAliasInTools).toBe(true)
    expect(value.hasMissingInTools).toBe(false)
    expect(value.toolKeys).toEqual(['bash', 'planEdits', 'read'])
  })
})
