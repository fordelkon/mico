import type { JsonValue } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  QuickJsWasmCodeExecutor
} from './code-mode-executor'
import {
  CodeModeApprovalPauseError,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  createCodeModeReplayLog,
  executeWithApprovalReplay,
  recoverCodeModeReplayLog
} from './code-mode-replay'

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function readArgText(value: JsonValue | undefined): string {
  if (isJsonString(value)) return value
  return JSON.stringify(value ?? '')
}

describe('cm_log Pause-Teardown-Replay engine', () => {
  const executor = new QuickJsWasmCodeExecutor()

  afterEach(() => {
    vi.useRealTimers()
  })

  it('user denies a gated RPC when executing with approval replay, then VM tears down and side effect never runs', async () => {
    const executedFiles: string[] = []
    const requestedSteps: CodeModePendingApprovalStep[] = []

    const bridge: CodeModeReplayBridge = {
      needsApproval(request) {
        if (request.namespace === 'ws' && request.args.file_path === '.env') {
          return { needsApproval: true, reason: 'Sensitive credential file read' }
        }
        return false
      },
      async invoke(request): Promise<JsonValue> {
        if (request.namespace === 'ws') {
          const path = readArgText(request.args.file_path)
          executedFiles.push(path)
          return `content:${path}`
        }
        return 'ok'
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const pub = await ws.read({ file_path: 'README.md' });
      let leaked = 'none';
      try {
        leaked = await ws.read({ file_path: '.env' });
      } catch {
        // User try/catch must not swallow an approval pause or continue running.
        await ws.read({ file_path: 'after-pause.txt' });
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
          request.namespace === 'ws' &&
          (request.args.file_path === 'gated-1.txt' || request.args.file_path === 'gated-2.txt')
        ) {
          return true
        }
        return false
      },
      async invoke(request): Promise<JsonValue> {
        if (request.namespace === 'ws') {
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
      const first = await ws.read({ file_path: 'public.txt', nonce });
      let missingErr = null;
      try {
        await ws.read({ file_path: 'missing.txt', nonce });
      } catch (err) {
        missingErr = err.message;
      }
      const g1 = await ws.read({ file_path: 'gated-1.txt', nonce, at: Date.now() });
      const mid = await ws.read({ file_path: 'mid.txt', nonce, at: Date.now() });
      const g2 = await ws.read({ file_path: 'gated-2.txt', nonce, at: Date.now() });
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

  it('user throws CodeModeApprovalPauseError inside host invoke when step needs consent, then replay resumes cleanly', async () => {
    let consented = false
    let realApplies = 0
    const bridge: CodeModeReplayBridge = {
      async invoke(request): Promise<JsonValue> {
        if (request.namespace === 'ws' && request.args.file_path === 'secret.env' && !consented) {
          throw new CodeModeApprovalPauseError(request, 'Deferred host approval')
        }
        realApplies += 1
        return `read:${request.namespace === 'ws' ? readArgText(request.args.file_path) : 'other'}`
      }
    }

    const result = await executeWithApprovalReplay(
      `
      const a = await ws.read({ file_path: 'a.txt' });
      const b = await ws.read({ file_path: 'secret.env' });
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
              { namespace: 'ws', method: 'read', args: { file_path: 'a.txt' } },
              signal
            )
            await hostBridge.invoke(
              { namespace: 'ws', method: 'read', args: { file_path: 'gated.txt' } },
              signal
            )
          } else {
            await hostBridge.invoke(
              { namespace: 'ws', method: 'read', args: { file_path: 'DIFFERENT.txt' } },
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
      needsApproval: (req) => req.namespace === 'ws' && req.args.file_path === 'gated.txt',
      async invoke(req): Promise<JsonValue> {
        hostInvocations += 1
        return req.namespace === 'ws' ? readArgText(req.args.file_path) : 'ok'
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
            { namespace: 'ws', method: 'read', args: { file_path: 'a.txt' } },
            signal
          )
          await hostBridge.invoke(
            {
              namespace: 'ws',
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
        needsApproval: (req) => req.namespace === 'ws' && req.args.file_path === 'gated.txt',
        async invoke(req): Promise<JsonValue> {
          swapApplies += 1
          return req.namespace === 'ws' ? readArgText(req.args.file_path) : 'ok'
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
      runtimeKind: 'quickjs-wasm',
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
      needsApproval: (req) => req.namespace === 'ws' && req.args.file_path === 'gated-final.txt',
      classifyTaint(req) {
        if (req.namespace === 'ws') return { privateRead: true }
        if (req.namespace === 'mcp' && req.method === 'call') return { untrustedIngested: true }
        return undefined
      },
      async invoke(req): Promise<JsonValue> {
        if (req.namespace === 'ws') {
          const path = readArgText(req.args.file_path)
          appliedRequests.push(`ws:${path}`)
          return `file:${path}`
        }
        if (req.namespace === 'mcp' && req.method === 'call') {
          appliedRequests.push(`mcp:${req.tool}`)
          return { issue: 'untrusted-text' }
        }
        return 'ok'
      }
    }

    const script = `
      const local = await ws.read({ file_path: 'local.txt' });
      const ext = await mcp.call('srv-1', 'get_issue', { id: 1 });
      const fin = await ws.read({ file_path: 'gated-final.txt' });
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
    expect(appliedRequests).toEqual(['ws:local.txt', 'mcp:get_issue', 'ws:gated-final.txt'])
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
      needsApproval: (req) => req.namespace === 'ws' && req.args.file_path === 'consent.txt',
      async invoke(req: CodeModeRpcRequest): Promise<JsonValue> {
        return req.namespace === 'ws' ? `ok:${readArgText(req.args.file_path)}` : 'ok'
      }
    }

    const runPromise = executeWithApprovalReplay(
      `
      const pre = await ws.read({ file_path: 'pre.txt' });
      const gated = await ws.read({ file_path: 'consent.txt' });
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
})
