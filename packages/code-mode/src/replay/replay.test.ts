import { createHash } from 'node:crypto'
import type { JsonValue } from '@mico/ai-providers'
import { canonicalizeJson } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CodeModeApprovalPauseError } from '../contracts/errors'
import {
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  isJsonString
} from '../contracts/limits'
import type { CodeModeSdkBindingManifest } from '../contracts/manifest'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'
import {
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES
} from '../ports/store'
import { InProcessQuickJsExecutor } from '../runtime/in-process-executor'
import {
  type CodeModePendingApprovalStep,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  normalizeRequestAsJson,
  recoverCodeModeReplayLog
} from './log'
import { type CodeModeReplayBridge, executeWithApprovalReplay } from './runner'
import { createWorkingStoreOverlay, executeTransactionalStoreOp } from './store-transaction'

const TEST_MANIFEST: CodeModeSdkBindingManifest = {
  version: 1,
  tools: [
    {
      namespace: 'tools',
      method: 'read',
      toolName: 'Read',
      description: 'Read a file from the workspace.',
      inputTs: '{ file_path: string }',
      outputTs: 'unknown',
      requiredArgs: true,
      readOnly: true
    },
    {
      namespace: 'tools',
      method: 'write',
      toolName: 'Write',
      description: 'Write a file in the workspace.',
      inputTs: '{ file_path: string; content: string }',
      outputTs: 'unknown',
      requiredArgs: true
    },
    {
      namespace: 'tools',
      method: 'bash',
      toolName: 'Bash',
      description: 'Run a shell command.',
      inputTs: '{ command: string }',
      outputTs: 'unknown',
      requiredArgs: true
    }
  ],
  mcpServers: [
    {
      serverSlug: 'github',
      serverId: 'srv-1',
      serverName: 'GitHub',
      methods: [
        {
          namespace: 'mcp',
          serverSlug: 'github',
          serverId: 'srv-1',
          serverName: 'GitHub',
          method: 'listIssues',
          toolName: 'list_issues',
          callToolName: 'CallMcpTool',
          description: 'List GitHub issues.',
          inputTs: '{ id?: number }',
          outputTs: 'unknown',
          requiredArgs: false,
          readOnly: true,
          openWorld: true
        },
        {
          namespace: 'mcp',
          serverSlug: 'github',
          serverId: 'srv-1',
          serverName: 'GitHub',
          method: 'postComment',
          toolName: 'post_comment',
          callToolName: 'CallMcpTool',
          description: 'Post a GitHub comment.',
          inputTs: '{ id: number; body: string }',
          outputTs: 'unknown',
          requiredArgs: true,
          readOnly: false,
          openWorld: true
        }
      ]
    }
  ],
  agents: [],
  store: ['get', 'set', 'delete', 'keys'],
  discovery: []
}

function readArgText(value: JsonValue | undefined): string {
  if (isJsonString(value)) return value
  return JSON.stringify(value ?? '')
}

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

function createReadLog(runtimeKind: string, deliveryOrder: readonly (number | undefined)[]) {
  const log = createCodeModeReplayLog({ runtimeKind })
  for (const [index, deliverySeq] of deliveryOrder.entries()) {
    const path = `file-${index + 1}`
    const request: CodeModeUnifiedRpcRequest = {
      kind: 'tool',
      toolName: 'Read',
      namespace: 'tools',
      method: 'read',
      args: { file_path: path }
    }
    log.entries.push({
      seq: index + 1,
      deliverySeq,
      requestDigest: computeRpcRequestDigest(request),
      request,
      value: path,
      isError: false
    })
  }
  return log
}

describe('cm_log Pause-Teardown-Replay engine', () => {
  const executor = new InProcessQuickJsExecutor({ manifest: TEST_MANIFEST })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('user denies a gated RPC when executing with approval replay, then VM tears down and side effect never runs', async () => {
    const executedFiles: string[] = []
    const requestedSteps: CodeModePendingApprovalStep[] = []

    const bridge: CodeModeReplayBridge = {
      needsApproval(request) {
        if (
          request.kind === 'tool' &&
          request.toolName === 'Read' &&
          request.args.file_path === '.env'
        ) {
          return { needsApproval: true, reason: 'Sensitive credential file read' }
        }
        return false
      },
      async invoke(request): Promise<JsonValue> {
        if (request.kind === 'tool' && request.toolName === 'Read') {
          const path = readArgText(request.args.file_path)
          executedFiles.push(path)
          return `content:${path}`
        }
        return 'ok'
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const pub = await tools.read({ file_path: 'README.md' });
      let leaked = 'none';
      try {
        leaked = await tools.read({ file_path: '.env' });
      } catch {
        // User try/catch must not swallow an approval pause or continue running.
        await tools.read({ file_path: 'after-pause.txt' });
      }
      return { pub, leaked };
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async (step) => {
          requestedSteps.push(step)
          return false
        }
      }
    )

    expect(result.ok).toBe(false)
    expect(result.phase).toBe('denied')
    expect(result.errorKind).toBe('denied')
    // NoSideEffectBeforeApproval: neither `.env` nor `after-pause.txt` executed.
    expect(executedFiles).toEqual(['README.md'])
    expect(requestedSteps).toHaveLength(1)
    expect(requestedSteps[0].seq).toBe(2)
    expect(requestedSteps[0].reason).toBe('Sensitive credential file read')
    expect(result.log.pendingStep).toBeUndefined()
    expect(result.log.deniedSteps.has(2)).toBe(true)
    expect(result.log.entries).toHaveLength(1)
    expect(result.log.taint).toEqual({ privateRead: true, untrustedIngested: false })
  })

  it('user approves multiple gated RPCs across epochs when deterministic replay runs, then every RPC applies at most once', async () => {
    const hostCalls: string[] = []
    const approvedSeqs: number[] = []

    const bridge: CodeModeReplayBridge = {
      needsApproval(request) {
        if (
          request.kind === 'tool' &&
          request.toolName === 'Read' &&
          (request.args.file_path === 'gated-1.txt' || request.args.file_path === 'gated-2.txt')
        ) {
          return true
        }
        return false
      },
      async invoke(request): Promise<JsonValue> {
        if (request.kind === 'tool' && request.toolName === 'Read') {
          const path = readArgText(request.args.file_path)
          hostCalls.push(path)
          if (path === 'missing.txt') {
            throw new Error('ENOENT: missing.txt')
          }
          return `body:${path}:${readArgText(request.args.nonce)}`
        }
        return 'ok'
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const nonce = Math.floor(Math.random() * 1e9) + '@' + Date.now();
      const first = await tools.read({ file_path: 'public.txt', nonce });
      let missingErr = null;
      try {
        await tools.read({ file_path: 'missing.txt', nonce });
      } catch (err) {
        missingErr = err.message;
      }
      const g1 = await tools.read({ file_path: 'gated-1.txt', nonce, at: Date.now() });
      const mid = await tools.read({ file_path: 'mid.txt', nonce, at: Date.now() });
      const g2 = await tools.read({ file_path: 'gated-2.txt', nonce, at: Date.now() });
      return { first, missingErr, g1, mid, g2 };
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        deterministic: { seed: 98765, baseEpochMs: 1_720_000_000_000 },
        requestStepApproval: async (step) => {
          approvedSeqs.push(step.seq)
          return true
        }
      }
    )

    expect(result.ok).toBe(true)
    expect(result.phase).toBe('completed')
    expect(result.epochsRun).toBe(3)
    expect(approvedSeqs).toEqual([3, 5])
    // AtMostOnceReplayApply & LogMatchesApplied: every step executed on the host exactly ONCE!
    expect(hostCalls).toEqual([
      'public.txt',
      'missing.txt',
      'gated-1.txt',
      'mid.txt',
      'gated-2.txt'
    ])
    expect(result.liveRpcCalls).toBe(5)
    // Epoch 2 replayed steps 1..2 (2 replays); Epoch 3 replayed steps 1..4 (4 replays) => 6 total replays.
    expect(result.replayedRpcCalls).toBe(6)
    expect(result.log.entries).toHaveLength(5)
    expect(result.log.entries[1].isError).toBe(true)
    expect(result.log.pendingStep).toBeUndefined()
    expect(result.value).toMatchObject({
      missingErr: 'ENOENT: missing.txt'
    })
  })

  it('user chains a fast result when racing concurrent reads, then replay preserves the winner and its virtual time', async () => {
    const slow = Promise.withResolvers<string>()
    const result = await executeWithApprovalReplay(
      `
      const slow = tools.read({ file_path: 'slow' });
      const fast = tools.read({ file_path: 'fast' }).then(value => value + '-done');
      const winner = await Promise.race([slow, fast]);
      return tools.read({ file_path: 'gated', winner, at: Date.now() });
      `,
      executor,
      {
        needsApproval(request) {
          if (request.kind !== 'tool' || request.args.file_path !== 'gated') return false
          slow.resolve('slow')
          return true
        },
        async invoke(request) {
          if (request.kind !== 'tool') throw new Error('Unexpected RPC')
          if (request.args.file_path === 'gated') return request.args
          return request.args.file_path === 'slow' ? slow.promise : 'fast'
        }
      },
      {
        signal: new AbortController().signal,
        deterministic: { seed: 42, baseEpochMs: 1000 },
        requestStepApproval: async () => true
      }
    )
    expect(result.value).toEqual({ file_path: 'gated', winner: 'fast-done', at: 1001 })
  })

  it('user catches a preflight rejection when a later RPC needs approval, then replay preserves the error and subsequent results', async () => {
    const checks: string[] = []
    const effects: string[] = []
    const result = await executeWithApprovalReplay(
      `
      const reason = await tools.read({ file_path: 'blocked' }).catch(error => error.message);
      const value = await tools.read({ file_path: 'ordinary' });
      return tools.read({ file_path: 'gated', reason, value });
      `,
      executor,
      {
        needsApproval(request) {
          if (request.kind !== 'tool') return false
          const path = readArgText(request.args.file_path)
          checks.push(path)
          if (path === 'blocked') throw new Error('Unavailable')
          return path === 'gated'
        },
        async invoke(request) {
          if (request.kind !== 'tool') throw new Error('Unexpected RPC')
          effects.push(readArgText(request.args.file_path))
          return request.args
        }
      },
      { signal: new AbortController().signal, requestStepApproval: async () => true }
    )

    expect(result.value).toEqual({
      file_path: 'gated',
      reason: 'Unavailable',
      value: { file_path: 'ordinary' }
    })
    expect(checks).toEqual(['blocked', 'ordinary', 'gated'])
    expect(effects).toEqual(['ordinary', 'gated'])
    expect(result.log.entries.map((entry) => entry.isError)).toEqual([true, false, false])
  })

  it('user reaches the replay epoch limit when another call needs consent, then no unusable approval is requested', async () => {
    const prompts: number[] = []
    const pauses: number[] = []
    const result = await executeWithApprovalReplay(
      "await tools.read({ file_path: 'a' }); await tools.read({ file_path: 'b' });",
      executor,
      { needsApproval: () => true, invoke: async () => 'ok' },
      {
        maxEpochs: 2,
        signal: new AbortController().signal,
        hooks: { onApprovalPaused: (step) => pauses.push(step.seq) },
        requestStepApproval: async (step) => {
          prompts.push(step.seq)
          return true
        }
      }
    )

    expect(result).toMatchObject({ phase: 'failed', liveRpcCalls: 1, epochsRun: 2 })
    expect(result.error).toMatch(/Maximum replay epochs/)
    expect(result.log.pendingStep).toBeUndefined()
    expect(prompts).toEqual([1])
    expect(pauses).toEqual([1])
  })

  it('user waits on a deferred host approval when a later effect settled, then a gap in the log prevents replay', async () => {
    const second = Promise.withResolvers<void>()
    const effects: string[] = []
    const result = await executeWithApprovalReplay(
      "await Promise.all([tools.read({ file_path: 'gate' }), tools.read({ file_path: 'other' })]);",
      executor,
      {
        async invoke(request, _signal, context) {
          if (context?.seq === 1) {
            await second.promise
            throw new CodeModeApprovalPauseError(request)
          }
          effects.push('other')
          second.resolve()
          return 'ok'
        }
      },
      {
        signal: new AbortController().signal,
        requestStepApproval: async () => {
          effects.push('prompt')
          return true
        }
      }
    )
    expect(result).toMatchObject({ phase: 'failed', errorKind: 'divergence' })
    expect(effects).toEqual(['other'])
  })

  it('user issues concurrent calls when replaying a reverse-order prefix, then a new result follows every recorded result', async () => {
    const order = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    const result = await executeWithApprovalReplay(
      `
      const seen = [];
      const requests = Array.from({ length: 11 }, (_, index) =>
        tools.read({ file_path: 'file-' + (index + 1) }).then(value => seen.push(value))
      );
      await Promise.all(requests);
      return seen;
      `,
      executor,
      { invoke: async () => 'live' },
      {
        signal: new AbortController().signal,
        replayLog: createReadLog(executor.runtimeKind, order)
      }
    )
    expect(result).toMatchObject({
      ok: true,
      liveRpcCalls: 1,
      replayedRpcCalls: order.length,
      value: [...order.map((n) => `file-${n}`), 'live']
    })
  })

  it('user extends an older log when every delivery number is absent, then the prefix keeps request order', async () => {
    const result = await executeWithApprovalReplay(
      "return Promise.all(['file-1', 'file-2', 'file-3'].map(file_path => tools.read({ file_path })));",
      executor,
      { invoke: async () => 'live' },
      {
        signal: new AbortController().signal,
        replayLog: createReadLog(executor.runtimeKind, [undefined, undefined])
      }
    )
    expect(result.value).toEqual(['file-1', 'file-2', 'live'])
    expect(result.log.entries.map((entry) => entry.deliverySeq)).toEqual([1, 2, 3])
  })

  it('user resumes a log when delivery numbers repeat or skip a result, then replay fails before starting the VM', async () => {
    for (const order of [
      [2, 2],
      [1, 3],
      [undefined, 2],
      [1, undefined]
    ]) {
      const result = await executeWithApprovalReplay(
        'return 0;',
        executor,
        { invoke: async () => 'unexpected' },
        {
          signal: new AbortController().signal,
          replayLog: createReadLog(executor.runtimeKind, order)
        }
      )
      expect(result).toMatchObject({ phase: 'failed', errorKind: 'divergence', epochsRun: 0 })
    }
  })

  it('user edits a concurrent script when resuming, then a missing earlier delivery fails even with the RPC clock paused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const firstCall = Promise.withResolvers<void>()
    const result = executeWithApprovalReplay(
      "return await tools.read({ file_path: 'file-1' });",
      executor,
      { invoke: async () => 'unexpected' },
      {
        signal: new AbortController().signal,
        limits: { timeoutMs: 120, pauseTimeoutDuringRpc: true },
        replayLog: createReadLog(executor.runtimeKind, [2, 1]),
        hooks: { onRpcReplayed: () => firstCall.resolve() }
      }
    )
    await firstCall.promise
    await vi.advanceTimersByTimeAsync(120)
    expect(await result).toMatchObject({
      phase: 'failed',
      errorKind: 'divergence',
      liveRpcCalls: 0
    })
  })

  it('user catches a replay hook failure when a delivery is missing, then no new effect can overtake it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const interrupted = Promise.withResolvers<void>()
    const result = executeWithApprovalReplay(
      `
      await tools.read({ file_path: 'file-1' }).catch(() => null);
      return await tools.read({ file_path: 'new' });
      `,
      executor,
      { invoke: async () => 'unexpected' },
      {
        signal: new AbortController().signal,
        limits: { timeoutMs: 120 },
        replayLog: createReadLog(executor.runtimeKind, [1]),
        hooks: {
          onRpcReplayed() {
            interrupted.resolve()
            throw new Error('Replay hook failed')
          }
        }
      }
    )
    await interrupted.promise
    await vi.advanceTimersByTimeAsync(120)
    expect(await result).toMatchObject({
      phase: 'failed',
      errorKind: 'divergence',
      liveRpcCalls: 0
    })
  })

  it('user cancels replay when a result awaits its predecessor, then pending waits end immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const caller = new AbortController()
    const firstCall = Promise.withResolvers<void>()
    const result = executeWithApprovalReplay(
      "return await tools.read({ file_path: 'file-1' });",
      executor,
      { invoke: async () => 'unexpected' },
      {
        signal: caller.signal,
        replayLog: createReadLog(executor.runtimeKind, [2, 1]),
        hooks: { onRpcReplayed: () => firstCall.resolve() }
      }
    )
    await firstCall.promise
    await vi.advanceTimersByTimeAsync(0)
    caller.abort()
    expect(await result).toMatchObject({
      phase: 'interrupted',
      errorKind: 'aborted',
      liveRpcCalls: 0
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user throws CodeModeApprovalPauseError inside host invoke when step needs consent, then replay resumes cleanly', async () => {
    let consented = false
    let realApplies = 0
    const bridge: CodeModeReplayBridge = {
      async invoke(request): Promise<JsonValue> {
        if (
          request.kind === 'tool' &&
          request.toolName === 'Read' &&
          request.args.file_path === 'secret.env' &&
          !consented
        ) {
          throw new CodeModeApprovalPauseError(request, 'Deferred host approval')
        }
        realApplies += 1
        return `read:${request.kind === 'tool' ? readArgText(request.args.file_path) : 'other'}`
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const a = await tools.read({ file_path: 'a.txt' });
      const b = await tools.read({ file_path: 'secret.env' });
      return { a, b };
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async () => {
          consented = true
          return true
        }
      }
    )

    expect(result.ok).toBe(true)
    expect(result.epochsRun).toBe(2)
    expect(realApplies).toBe(2)
    expect(result.value).toEqual({ a: 'read:a.txt', b: 'read:secret.env' })
  })

  it('user diverges on RPC arguments, approval target, or fingerprint when replaying, then engine fails closed immediately', async () => {
    // 1. Non-deterministic executor that issues a different RPC on epoch 2 fails closed with divergence.
    let epochCount = 0
    let hostInvocations = 0
    const divergingExecutor: CodeModeSandboxExecutor = {
      runtimeKind: 'test-diverging',
      async execute(
        _code: string,
        hostBridge: CodeModeHostBridge,
        _limits: CodeModeExecutionLimits,
        signal: AbortSignal
      ) {
        epochCount += 1
        try {
          if (epochCount === 1) {
            await hostBridge.invoke(
              {
                kind: 'tool',
                toolName: 'Read',
                namespace: 'tools',
                method: 'read',
                args: { file_path: 'a.txt' }
              },
              signal
            )
            await hostBridge.invoke(
              {
                kind: 'tool',
                toolName: 'Read',
                namespace: 'tools',
                method: 'read',
                args: { file_path: 'gated.txt' }
              },
              signal
            )
          } else {
            await hostBridge.invoke(
              {
                kind: 'tool',
                toolName: 'Read',
                namespace: 'tools',
                method: 'read',
                args: { file_path: 'DIFFERENT.txt' }
              },
              signal
            )
          }
          return {
            ok: true,
            value: 'done',
            consoleOutput: '',
            consoleTruncated: false,
            rpcCalls: 1,
            durationMs: 1
          }
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'failed',
            errorKind: 'runtime',
            consoleOutput: '',
            consoleTruncated: false,
            rpcCalls: 1,
            durationMs: 1
          }
        }
      }
    }

    const bridge: CodeModeReplayBridge = {
      needsApproval: (req) => req.kind === 'tool' && req.args.file_path === 'gated.txt',
      async invoke(req): Promise<JsonValue> {
        hostInvocations += 1
        return req.kind === 'tool' ? readArgText(req.args.file_path) : 'ok'
      }
    }

    const diverged = await executeWithApprovalReplay('unused', divergingExecutor, bridge, {
      signal: new AbortController().signal,
      requestStepApproval: async () => true
    })

    expect(diverged.ok).toBe(false)
    expect(diverged.phase).toBe('failed')
    expect(diverged.errorKind).toBe('divergence')
    expect(diverged.error).toMatch(/Replay divergence at RPC #1/i)
    expect(hostInvocations).toBe(1)

    // 2. Diverging at the approved step itself (swapping target after consent) fails closed.
    let swapEpoch = 0
    let swapApplies = 0
    const targetSwapExecutor: CodeModeSandboxExecutor = {
      runtimeKind: 'test-target-swap',
      async execute(_code, hostBridge, _limits, signal) {
        swapEpoch += 1
        try {
          await hostBridge.invoke(
            {
              kind: 'tool',
              toolName: 'Read',
              namespace: 'tools',
              method: 'read',
              args: { file_path: 'a.txt' }
            },
            signal
          )
          await hostBridge.invoke(
            {
              kind: 'tool',
              toolName: 'Read',
              namespace: 'tools',
              method: 'read',
              args: { file_path: swapEpoch === 1 ? 'gated.txt' : 'swapped-secret.txt' }
            },
            signal
          )
          return {
            ok: true,
            value: 'done',
            consoleOutput: '',
            consoleTruncated: false,
            rpcCalls: 2,
            durationMs: 1
          }
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'failed',
            errorKind: 'runtime',
            consoleOutput: '',
            consoleTruncated: false,
            rpcCalls: 2,
            durationMs: 1
          }
        }
      }
    }
    const swapResult = await executeWithApprovalReplay(
      'unused',
      targetSwapExecutor,
      {
        needsApproval: (req) => req.kind === 'tool' && req.args.file_path === 'gated.txt',
        async invoke(req): Promise<JsonValue> {
          swapApplies += 1
          return req.kind === 'tool' ? readArgText(req.args.file_path) : 'ok'
        }
      },
      {
        signal: new AbortController().signal,
        requestStepApproval: async () => true
      }
    )
    expect(swapResult.ok).toBe(false)
    expect(swapResult.phase).toBe('failed')
    expect(swapResult.errorKind).toBe('divergence')
    expect(swapResult.error).toMatch(/approval divergence at RPC #2/i)
    expect(swapApplies).toBe(1)

    // 3. Runtime fingerprint mismatch fails closed before executing anything.
    const foreignLog = createCodeModeReplayLog({
      runtimeKind: executor.runtimeKind,
      deterministic: { seed: 1, baseEpochMs: 1000 }
    })
    const tamperedFingerprintLog = { ...foreignLog, fingerprint: 'fnv1a64:0000000000000000' }
    const mismatch = await executeWithApprovalReplay('return 1;', executor, bridge, {
      signal: new AbortController().signal,
      replayLog: tamperedFingerprintLog
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.phase).toBe('failed')
    expect(mismatch.errorKind).toBe('divergence')
    expect(mismatch.error).toMatch(/fingerprint mismatch/i)
  })

  it('user recovers a crashed replay log when taint was latched, then taint never downgrades and committed steps do not re-run', async () => {
    const appliedRequests: string[] = []
    const replayLog = createCodeModeReplayLog({
      runtimeKind: executor.runtimeKind,
      deterministic: { seed: 777, baseEpochMs: 1_730_000_000_000 }
    })

    const crashController = new AbortController()
    const bridge: CodeModeReplayBridge = {
      needsApproval: (req) =>
        req.kind === 'tool' && req.toolName === 'Read' && req.args.file_path === 'gated-final.txt',
      classifyTaint(req) {
        if (req.kind === 'tool' && req.toolName === 'Read') return { privateRead: true }
        if (req.kind === 'tool' && req.toolName === 'CallMcpTool')
          return { untrustedIngested: true }
        return undefined
      },
      async invoke(req): Promise<JsonValue> {
        if (req.kind === 'tool' && req.toolName === 'Read') {
          const path = readArgText(req.args.file_path)
          appliedRequests.push(`tool:${path}`)
          return `file:${path}`
        }
        if (req.kind === 'tool' && req.toolName === 'CallMcpTool') {
          const mcpTool = readArgText(req.args.tool)
          appliedRequests.push(`mcp:${mcpTool}`)
          return { issue: 'untrusted-text' }
        }
        return 'ok'
      }
    }

    const script = `
      const local = await tools.read({ file_path: 'local.txt' });
      const ext = await mcp.github.listIssues({ id: 1 });
      const fin = await tools.read({ file_path: 'gated-final.txt' });
      return { local, ext, fin };
    `

    const interrupted = await executeWithApprovalReplay(script, executor, bridge, {
      signal: crashController.signal,
      replayLog,
      requestStepApproval: async () => {
        crashController.abort()
        return false
      }
    })

    expect(interrupted.ok).toBe(false)
    expect(interrupted.phase).toBe('interrupted')
    expect(replayLog.pendingStep).toBeUndefined()
    expect(replayLog.taint).toEqual({ privateRead: true, untrustedIngested: true })
    expect(replayLog.entries).toHaveLength(2)

    recoverCodeModeReplayLog(replayLog)
    expect(replayLog.phase).toBe('interrupted')
    expect(replayLog.pendingStep).toBeUndefined()

    const resumed = await executeWithApprovalReplay(script, executor, bridge, {
      signal: new AbortController().signal,
      replayLog,
      initialTaint: { privateRead: false, untrustedIngested: false },
      requestStepApproval: async () => true
    })

    expect(resumed.ok).toBe(true)
    expect(resumed.phase).toBe('completed')
    expect(resumed.log.taint).toEqual({ privateRead: true, untrustedIngested: true })
    expect(appliedRequests).toEqual(['tool:local.txt', 'mcp:list_issues', 'tool:gated-final.txt'])
    expect(resumed.replayedRpcCalls).toBeGreaterThanOrEqual(4)
  })

  it('user waits past timeoutMs during human approval when VM is torn down, then approval wait never times out the sandbox', async () => {
    // Warm QuickJS WASM module before installing fake timers.
    await executor.execute(
      'return 1;',
      { invoke: async () => 'ok' },
      {},
      new AbortController().signal
    )

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    let resolveApproval!: (approved: boolean) => void
    let approvalPromptedResolve!: () => void
    const approvalPrompted = new Promise<void>((resolve) => {
      approvalPromptedResolve = resolve
    })

    const bridge: CodeModeReplayBridge = {
      needsApproval: (req) => req.kind === 'tool' && req.args.file_path === 'consent.txt',
      async invoke(req): Promise<JsonValue> {
        return req.kind === 'tool' ? `ok:${readArgText(req.args.file_path)}` : 'ok'
      }
    }

    const runPromise = executeWithApprovalReplay(
      `
      const pre = await tools.read({ file_path: 'pre.txt' });
      const gated = await tools.read({ file_path: 'consent.txt' });
      return { pre, gated };
      `,
      executor,
      bridge,
      {
        limits: { timeoutMs: 120 },
        signal: new AbortController().signal,
        requestStepApproval: () =>
          new Promise<boolean>((resolve) => {
            resolveApproval = resolve
            approvalPromptedResolve()
          })
      }
    )

    await approvalPrompted
    await vi.advanceTimersByTimeAsync(60_000)
    resolveApproval(true)

    const result = await runPromise
    expect(result.ok).toBe(true)
    expect(result.phase).toBe('completed')
    expect(result.value).toEqual({ pre: 'ok:pre.txt', gated: 'ok:consent.txt' })
  })

  it('user approves a tool call with modified input when replay resumes, then the modified arguments execute once without digest divergence', async () => {
    const executedCommands: string[] = []
    const preApprovedInputs: (JsonValue | undefined)[] = []

    const bridge: CodeModeReplayBridge = {
      needsApproval: (req) => req.kind === 'tool' && req.toolName === 'Bash',
      async invoke(req, _signal, context): Promise<JsonValue> {
        if (req.kind === 'tool' && req.toolName === 'Read') {
          return `read:${readArgText(req.args.file_path)}`
        }
        if (req.kind === 'tool' && req.toolName === 'Bash') {
          const command = readArgText(req.args.command)
          executedCommands.push(command)
          preApprovedInputs.push(context?.preApproved?.modifiedInput)
          return { ran: command }
        }
        return null
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const readme = await tools.read({ file_path: 'README.md' });
      const output = await tools.bash({ command: 'echo unsafe' });
      return { readme, output };
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async () => ({
          approved: true,
          modifiedInput: { command: 'echo safe-modified' }
        })
      }
    )

    expect(result.ok).toBe(true)
    expect(result.phase).toBe('completed')
    expect(result.epochsRun).toBe(2)
    expect(result.liveRpcCalls).toBe(2)
    expect(result.replayedRpcCalls).toBe(1)
    expect(executedCommands).toEqual(['echo safe-modified'])
    expect(preApprovedInputs).toEqual([{ command: 'echo safe-modified' }])
    expect(result.value).toEqual({
      readme: 'read:README.md',
      output: { ran: 'echo safe-modified' }
    })
  })

  it('user triggers dual taint across local read and MCP read when invoking a subsequent external read, then replay pauses for prior approval', async () => {
    const pausedSeqs: number[] = []
    const appliedSteps: string[] = []

    const bridge: CodeModeReplayBridge = {
      needsApproval(request, context) {
        if (
          request.kind === 'tool' &&
          request.toolName === 'CallMcpTool' &&
          context.taint.privateRead &&
          context.taint.untrustedIngested
        ) {
          return { needsApproval: true, reason: 'Dual taint requires prior approval' }
        }
        return false
      },
      async invoke(request): Promise<JsonValue> {
        if (request.kind === 'tool' && request.toolName === 'Read') {
          const path = readArgText(request.args.file_path)
          appliedSteps.push(`read:${path}`)
          return `secret:${path}`
        }
        if (request.kind === 'tool' && request.toolName === 'CallMcpTool') {
          const args = readArgText(request.args.arguments)
          appliedSteps.push(`mcp:${args}`)
          return { ok: true, args }
        }
        return null
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const secret = await tools.read({ file_path: 'notes.txt' });
      const firstIssue = await mcp.github.listIssues({ id: 1 });
      const secondIssue = await mcp.github.listIssues({ id: 2 });
      return { secret, firstIssue, secondIssue };
      `,
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async (step) => {
          pausedSeqs.push(step.seq)
          return true
        }
      }
    )

    expect(result.ok).toBe(true)
    expect(result.phase).toBe('completed')
    expect(result.epochsRun).toBe(2)
    expect(pausedSeqs).toEqual([3])
    expect(appliedSteps).toEqual(['read:notes.txt', 'mcp:{"id":1}', 'mcp:{"id":2}'])
    expect(result.liveRpcCalls).toBe(3)
    expect(result.replayedRpcCalls).toBe(2)
    expect(result.log.taint).toEqual({ privateRead: true, untrustedIngested: true })
  })

  it('user buffers store mutations during approval replay when running scripts, then denial drops writes and completion commits', async () => {
    // Case 1: Denial drops buffered store mutations (NoDirtyStoreOnPauseOrDeny).
    const deniedStore = createInMemoryCodeModeStore({ existing: 'keep' })
    const deniedRun = await executeWithApprovalReplay(
      `
      await store.set('draft', { step: 1 });
      const seen = await store.get('draft');
      await tools.bash({ command: 'rm -rf tmp' });
      return seen;
      `,
      executor,
      {
        needsApproval: (request) => request.kind === 'tool' && request.toolName === 'Bash',
        invoke: async () => 'should-not-run'
      },
      {
        signal: new AbortController().signal,
        store: deniedStore,
        requestStepApproval: async () => ({ approved: false, feedback: 'Too risky' })
      }
    )

    expect(deniedRun.ok).toBe(false)
    expect(deniedRun.phase).toBe('denied')
    expect(deniedRun.log.storeBuffer).toEqual([])
    expect(deniedRun.log.storeCommitted).toBe(false)
    expect(deniedStore.appliedBatches).toHaveLength(0)
    expect(deniedStore.get('draft')).toBeUndefined()
    expect(deniedStore.get('existing')).toBe('keep')

    // Case 2: Pause keeps backing store clean, and clean completion commits atomically via applyBatch.
    const approvedStore = createInMemoryCodeModeStore({ obsolete: 'remove-me' })
    let batchesDuringPrompt = -1
    let phaseDuringPrompt: JsonValue | undefined = 'uninitialized'
    const approvedRun = await executeWithApprovalReplay(
      `
      await store.set('phase', 'before-bash');
      const mid = await store.get('phase');
      const bashRes = await tools.bash({ command: 'echo ok' });
      await store.set('phase', 'after-bash');
      const deleted = await store.delete('obsolete');
      const keys = await store.keys();
      return { mid, bashRes, deleted, keys };
      `,
      executor,
      {
        needsApproval: (request) => request.kind === 'tool' && request.toolName === 'Bash',
        invoke: async (request) =>
          request.kind === 'tool' ? { ran: readArgText(request.args.command) } : null
      },
      {
        signal: new AbortController().signal,
        store: approvedStore,
        requestStepApproval: async () => {
          batchesDuringPrompt = approvedStore.appliedBatches.length
          phaseDuringPrompt = await approvedStore.get('phase')
          return true
        }
      }
    )

    expect(batchesDuringPrompt).toBe(0)
    expect(phaseDuringPrompt).toBeUndefined()
    expect(approvedRun.ok).toBe(true)
    expect(approvedRun.phase).toBe('completed')
    expect(approvedRun.epochsRun).toBe(2)
    expect(approvedRun.log.storeCommitted).toBe(true)
    expect(approvedRun.log.storeBuffer).toEqual([])
    expect(approvedStore.appliedBatches).toHaveLength(1)
    expect(approvedStore.get('phase')).toBe('after-bash')
    expect(approvedStore.get('obsolete')).toBeUndefined()
    expect(approvedRun.value).toEqual({
      mid: 'before-bash',
      bashRes: { ran: 'echo ok' },
      deleted: true,
      keys: ['phase']
    })
  })

  it('user exceeds branch store quotas when staging writes in an overlay, then quota limits fail closed and deletes reclaim capacity', async () => {
    const backing = createInMemoryCodeModeStore({ seed: 'ok' })
    const overlay = await createWorkingStoreOverlay(backing)

    expect(executeTransactionalStoreOp(overlay, { kind: 'store', op: 'get', key: 'seed' })).toBe(
      'ok'
    )
    expect(executeTransactionalStoreOp(overlay, { kind: 'store', op: 'get', key: 'missing' })).toBe(
      null
    )

    // Key length bounds (1..256).
    expect(() =>
      executeTransactionalStoreOp(overlay, { kind: 'store', op: 'set', key: '', value: 1 })
    ).toThrow('store.set key must be a non-empty string up to 256 characters.')
    expect(() =>
      executeTransactionalStoreOp(overlay, {
        kind: 'store',
        op: 'set',
        key: 'k'.repeat(257),
        value: 1
      })
    ).toThrow('store.set key must be a non-empty string up to 256 characters.')

    // Per-key 64 KiB value limit.
    const oversizedValue = 'a'.repeat(MAX_CODE_MODE_STORE_KEY_BYTES)
    expect(() =>
      executeTransactionalStoreOp(overlay, {
        kind: 'store',
        op: 'set',
        key: 'too-big',
        value: oversizedValue
      })
    ).toThrow(
      `store.set value for "too-big" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
    )
    expect(overlay.mutations).toHaveLength(0)

    // Branch key count limit (64 keys including existing 'seed').
    for (let i = 1; i < MAX_CODE_MODE_STORE_KEYS; i += 1) {
      executeTransactionalStoreOp(overlay, {
        kind: 'store',
        op: 'set',
        key: `k-${i}`,
        value: i
      })
    }
    expect(() =>
      executeTransactionalStoreOp(overlay, {
        kind: 'store',
        op: 'set',
        key: 'k-overflow',
        value: 0
      })
    ).toThrow(`store.set exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`)

    // Deleting a key frees a key slot.
    expect(executeTransactionalStoreOp(overlay, { kind: 'store', op: 'delete', key: 'k-1' })).toBe(
      true
    )
    expect(executeTransactionalStoreOp(overlay, { kind: 'store', op: 'delete', key: 'k-1' })).toBe(
      false
    )
    expect(
      executeTransactionalStoreOp(overlay, {
        kind: 'store',
        op: 'set',
        key: 'k-reclaimed',
        value: 1
      })
    ).toBe(null)

    // Branch total byte limit (512 KiB) and capacity reclamation on delete.
    const byteOverlay = await createWorkingStoreOverlay()
    const chunk = 'x'.repeat(MAX_CODE_MODE_STORE_KEY_BYTES - 2)
    const slots = Math.floor(MAX_CODE_MODE_STORE_TOTAL_BYTES / MAX_CODE_MODE_STORE_KEY_BYTES)
    for (let i = 0; i < slots - 1; i += 1) {
      executeTransactionalStoreOp(byteOverlay, {
        kind: 'store',
        op: 'set',
        key: `b${i}`,
        value: chunk
      })
    }
    expect(() =>
      executeTransactionalStoreOp(byteOverlay, {
        kind: 'store',
        op: 'set',
        key: 'b-overflow',
        value: chunk
      })
    ).toThrow(
      `store.set exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
    )
    executeTransactionalStoreOp(byteOverlay, { kind: 'store', op: 'delete', key: 'b0' })
    expect(
      executeTransactionalStoreOp(byteOverlay, {
        kind: 'store',
        op: 'set',
        key: 'b-reclaimed',
        value: chunk
      })
    ).toBe(null)
  })

  it('user reorders RPC argument keys when computing request digests, then canonicalization produces identical SHA-256 digests', () => {
    const first: CodeModeUnifiedRpcRequest = {
      kind: 'tool',
      toolName: 'Read',
      namespace: 'tools',
      method: 'read',
      args: { a: 1, nested: { z: true, a: [2, 1] } }
    }
    const reordered: CodeModeUnifiedRpcRequest = {
      kind: 'tool',
      toolName: 'Read',
      namespace: 'tools',
      method: 'read',
      args: { nested: { a: [2, 1], z: true }, a: 1 }
    }
    const different: CodeModeUnifiedRpcRequest = {
      kind: 'tool',
      toolName: 'Read',
      namespace: 'tools',
      method: 'read',
      args: { nested: { a: [1, 2], z: true }, a: 1 }
    }

    const expectedSha256 = createHash('sha256')
      .update(canonicalizeJson(normalizeRequestAsJson(first)))
      .digest('hex')

    expect(computeRpcRequestDigest(first)).toBe(expectedSha256)
    expect(computeRpcRequestDigest(reordered)).toBe(expectedSha256)
    expect(computeRpcRequestDigest(different)).not.toBe(expectedSha256)

    // Verify store, agent, and discover normalization produces deterministic digests.
    expect(
      computeRpcRequestDigest({ kind: 'store', op: 'set', key: 'k', value: { b: 2, a: 1 } })
    ).toBe(computeRpcRequestDigest({ kind: 'store', op: 'set', key: 'k', value: { a: 1, b: 2 } }))
    expect(computeRpcRequestDigest({ kind: 'agent', op: 'list', args: { b: 2, a: 1 } })).toBe(
      computeRpcRequestDigest({ kind: 'agent', op: 'list', args: { a: 1, b: 2 } })
    )
    expect(computeRpcRequestDigest({ kind: 'discover', op: 'api', args: { b: 2, a: 1 } })).toBe(
      computeRpcRequestDigest({ kind: 'discover', op: 'api', args: { a: 1, b: 2 } })
    )
  })
})
