import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

import type { CodeModeToolDescriptor } from '../../../ports/code-mode'
import { executeWithApprovalReplay, type CodeModeReplayBridge } from './replay-runner'
import { resolvePreparedCodeModeCatalog } from './sdk-catalog-cache'
import type { CodeModeUnifiedRpcRequest } from './types'
import { QuickJsWarmWorkerPool } from './worker-pool'

const POOL_TEST_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a workspace file.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path']
    }
  },
  {
    name: 'Write',
    namespace: 'tools',
    method: 'write',
    description: 'Write a workspace file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['file_path', 'content']
    }
  }
]

describe('QuickJsWarmWorkerPool', () => {
  const poolsToClean: QuickJsWarmWorkerPool[] = []

  function createTrackedPool(
    options: ConstructorParameters<typeof QuickJsWarmWorkerPool>[0] = {}
  ): QuickJsWarmWorkerPool {
    const pool = new QuickJsWarmWorkerPool(options)
    poolsToClean.push(pool)
    return pool
  }

  afterEach(async () => {
    while (poolsToClean.length > 0) {
      const pool = poolsToClean.pop()
      if (pool !== undefined) {
        await pool.dispose()
      }
    }
  })

  it('user runs sequential scripts when sharing a warm pool, then worker reuse prevents state leakage', async () => {
    const prepared = resolvePreparedCodeModeCatalog(POOL_TEST_DESCRIPTORS, {
      includeStore: true,
      includeDiscovery: true
    })
    const pool = createTrackedPool({
      maxWorkers: 2,
      minIdleWorkers: 1,
      manifest: prepared.workerManifest
    })
    const signal = new AbortController().signal

    const first = await pool.execute(
      [
        'globalThis.__leakedToken = "secret-from-run-1";',
        'const file = await tools.read({ file_path: "README.md" });',
        'return { file, leaked: "__leakedToken" in globalThis, frozenProto: Object.isFrozen(Object.prototype) };'
      ].join('\n'),
      {
        invoke: async () => 'readme-contents'
      },
      {},
      signal
    )
    expect(first.ok).toBe(true)
    expect(first.value).toEqual({ file: 'readme-contents', leaked: true, frozenProto: true })

    const second = await pool.execute(
      [
        'return {',
        '  hasGlobalLeak: "__leakedToken" in globalThis,',
        '  frozenProto: Object.isFrozen(Object.prototype)',
        '};'
      ].join('\n'),
      {
        invoke: async () => null
      },
      {},
      signal
    )
    expect(second.ok).toBe(true)
    expect(second.value).toEqual({ hasGlobalLeak: false, frozenProto: true })
    expect(pool.stats().coldSpawns).toBe(1)
    expect(pool.stats().warmHits).toBeGreaterThanOrEqual(1)
    expect(pool.stats().hardTerminations).toBe(0)
  })

  it('user replays 3 approval epochs when using a warm pool, then pause interrupts recycle the same worker', async () => {
    const prepared = resolvePreparedCodeModeCatalog(POOL_TEST_DESCRIPTORS, {
      includeStore: true,
      includeDiscovery: true
    })
    const pool = createTrackedPool({
      maxWorkers: 1,
      minIdleWorkers: 1
    })
    const executor = pool.withRunContext({ manifest: prepared.workerManifest })

    const liveWriteCalls: string[] = []
    const bridge: CodeModeReplayBridge<CodeModeUnifiedRpcRequest> = {
      async needsApproval(request) {
        if (request.kind === 'tool' && request.toolName === 'Write') {
          const path = z.string().parse(request.args.file_path)
          return { needsApproval: true, reason: `Approve write to ${path}` }
        }
        return false
      },
      async invoke(request) {
        if (request.kind === 'tool' && request.toolName === 'Read') {
          return 'seed'
        }
        if (request.kind === 'tool' && request.toolName === 'Write') {
          const target = z.string().parse(request.args.file_path)
          liveWriteCalls.push(target)
          return { written: target }
        }
        return null
      }
    }

    const replay = await executeWithApprovalReplay(
      [
        'const seed = await tools.read({ file_path: "seed.txt" });',
        'const first = await tools.write({ file_path: "a.txt", content: String(seed) });',
        'const second = await tools.write({ file_path: "b.txt", content: String(seed) });',
        'return [first, second];'
      ].join('\n'),
      executor,
      bridge,
      {
        signal: new AbortController().signal,
        requestStepApproval: async () => true
      }
    )

    expect(replay.ok).toBe(true)
    expect(replay.epochsRun).toBe(3)
    expect(liveWriteCalls).toEqual(['a.txt', 'b.txt'])
    expect(pool.stats().coldSpawns).toBe(1)
    expect(pool.stats().warmHits).toBe(2)
    expect(pool.stats().hardTerminations).toBe(0)
  })

  it('user hits timeout or memory limits when leasing a worker, then the pool terminates and replenishes it', async () => {
    const prepared = resolvePreparedCodeModeCatalog(POOL_TEST_DESCRIPTORS)
    const pool = createTrackedPool({
      maxWorkers: 1,
      minIdleWorkers: 1,
      manifest: prepared.workerManifest
    })
    const signal = new AbortController().signal

    const timedOut = await pool.execute(
      'while (true) {}',
      { invoke: async () => null },
      { timeoutMs: 80 },
      signal
    )
    expect(timedOut.ok).toBe(false)
    expect(timedOut.errorKind).toBe('timeout')
    expect(pool.stats().hardTerminations).toBe(1)

    const outOfMemory = await pool.execute(
      'const slabs = []; for (let i = 0; i < 50000; i += 1) { slabs.push("A".repeat(1024) + i); } return slabs.length;',
      { invoke: async () => null },
      { maxMemoryBytes: 4 * 1024 * 1024, timeoutMs: 5_000 },
      signal
    )
    expect(outOfMemory.ok).toBe(false)
    expect(outOfMemory.errorKind).toBe('memory_limit')
    expect(pool.stats().hardTerminations).toBe(2)

    const recovered = await pool.execute('return 6 * 7;', { invoke: async () => null }, {}, signal)
    expect(recovered.ok).toBe(true)
    expect(recovered.value).toBe(42)
  })

  it('user logs past 64 KiB when rotating pooled workers, then console batches flush before RPC and cap IPC', async () => {
    const prepared = resolvePreparedCodeModeCatalog(POOL_TEST_DESCRIPTORS)
    const events: string[] = []
    const pool = createTrackedPool({
      maxWorkers: 1,
      minIdleWorkers: 0,
      maxRunsPerWorker: 2,
      manifest: prepared.workerManifest
    })
    const signal = new AbortController().signal

    const executor = pool.withRunContext({
      manifest: prepared.workerManifest,
      onConsole: (entry) => {
        events.push(`console:${entry.line.slice(0, 12)}`)
      }
    })

    const orderingRun = await executor.execute(
      [
        'console.log("before-rpc-1");',
        'console.log("before-rpc-2");',
        'const v = await tools.read({ file_path: "check.txt" });',
        'console.log("after-rpc-1");',
        'return v;'
      ].join('\n'),
      {
        invoke: async () => {
          events.push('rpc:read')
          return 'ok'
        }
      },
      {},
      signal
    )
    expect(orderingRun.ok).toBe(true)
    expect(events).toEqual([
      'console:before-rpc-1',
      'console:before-rpc-2',
      'rpc:read',
      'console:after-rpc-1'
    ])

    let streamedConsoleBytes = 0
    const deadZoneExecutor = pool.withRunContext({
      manifest: prepared.workerManifest,
      onConsole: (entry) => {
        streamedConsoleBytes += Buffer.byteLength(entry.line, 'utf8') + 1
      }
    })

    // 80 lines * 1024 B = ~80 KiB (> 64 KiB custom capture cap, < 256 KiB fatal ceiling).
    const heavyConsoleRun = await deadZoneExecutor.execute(
      'for (let i = 0; i < 80; i += 1) { console.log("L".repeat(1024)); } return "done";',
      { invoke: async () => null },
      { maxConsoleBytes: 64 * 1024, maxFatalConsoleBytes: 256 * 1024 },
      signal
    )
    expect(heavyConsoleRun.ok).toBe(true)
    expect(heavyConsoleRun.consoleTruncated).toBe(true)
    expect(streamedConsoleBytes).toBeLessThanOrEqual(68 * 1024)

    // Third run must trigger clean worker rotation because maxRunsPerWorker === 2.
    const postRotation = await executor.execute(
      'return "rotated";',
      { invoke: async () => null },
      {},
      signal
    )
    expect(postRotation.ok).toBe(true)
    expect(postRotation.value).toBe('rotated')
    expect(pool.stats().coldSpawns).toBe(2)
    expect(pool.stats().hardTerminations).toBe(0)
  })

  it('user drains a warm worker pool when shutting down, then idle workers settle to zero', async () => {
    const prepared = resolvePreparedCodeModeCatalog(POOL_TEST_DESCRIPTORS)
    const pool = createTrackedPool({
      maxWorkers: 2,
      minIdleWorkers: 1,
      manifest: prepared.workerManifest
    })
    const signal = new AbortController().signal

    const warm = await pool.execute('return 1 + 1;', { invoke: async () => null }, {}, signal)
    expect(warm.ok).toBe(true)
    expect(pool.stats().totalWorkers).toBeGreaterThanOrEqual(1)

    await pool.drain(1_000)
    expect(pool.stats().totalWorkers).toBe(0)
    expect(pool.stats().idleWorkers).toBe(0)
    expect(pool.stats().activeLeases).toBe(0)

    const afterDrain = await pool.execute('return 1;', { invoke: async () => null }, {}, signal)
    expect(afterDrain.ok).toBe(false)
    expect(afterDrain.errorKind).toBe('aborted')
  })
})
