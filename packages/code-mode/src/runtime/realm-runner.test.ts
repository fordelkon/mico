import type { JsonValue } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { CodeModeHostBridge } from '../contracts/limits'
import type { CodeModeSdkBindingManifest } from '../contracts/manifest'
import { computeCodeModeRuntimeFingerprint } from '../contracts/preludes'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'

import { InProcessQuickJsExecutor } from './in-process-executor'

const TEST_MANIFEST: CodeModeSdkBindingManifest = {
  version: 1,
  tools: [
    {
      namespace: 'tools',
      method: 'read',
      toolName: 'Read',
      description: 'Read a file.',
      inputTs: '{ file_path: string }',
      outputTs: 'unknown',
      requiredArgs: true,
      readOnly: true
    },
    {
      namespace: 'tools',
      method: 'glob',
      toolName: 'Glob',
      description: 'Find files by glob.',
      inputTs: '{ pattern: string }',
      outputTs: 'unknown',
      requiredArgs: true,
      readOnly: true
    },
    {
      namespace: 'tools',
      method: 'grep',
      toolName: 'Grep',
      description: 'Search file contents.',
      inputTs: '{ pattern: string }',
      outputTs: 'unknown',
      requiredArgs: true,
      readOnly: true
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
          method: 'get_issue',
          toolName: 'get_issue',
          callToolName: 'CallMcpTool',
          description: 'Fetch a GitHub issue.',
          inputTs: '{ id: number }',
          outputTs: 'unknown',
          requiredArgs: true,
          readOnly: true
        }
      ]
    }
  ],
  agents: ['spawn', 'send', 'wait', 'stop', 'list'],
  store: ['get', 'set', 'delete', 'keys'],
  discovery: ['api', 'searchTools', 'describe']
}

function createBridge(
  handler: (request: CodeModeUnifiedRpcRequest, signal: AbortSignal) => Promise<JsonValue>
): CodeModeHostBridge {
  return { invoke: handler }
}

describe('QuickJS-WASM realm runner and in-process executor', () => {
  const executor = new InProcessQuickJsExecutor({ manifest: TEST_MANIFEST })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('user runs two scripts sequentially when testing isolation, then globals do not persist and host APIs are absent', async () => {
    const bridge = createBridge(async () => 'unused')
    const first = await executor.execute(
      `
      globalThis.leakedSecret = 'persisted';
      const globals = {
        hasProcess: 'process' in globalThis,
        hasRequire: 'require' in globalThis,
        hasFetch: 'fetch' in globalThis,
        hasBuffer: 'Buffer' in globalThis,
        hasFs: 'fs' in globalThis
      };
      return globals;
      `,
      bridge,
      {},
      new AbortController().signal
    )
    expect(first.ok).toBe(true)
    expect(first.value).toEqual({
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasBuffer: false,
      hasFs: false
    })

    const second = await executor.execute(
      `return { leaked: 'leakedSecret' in globalThis };`,
      bridge,
      {},
      new AbortController().signal
    )
    expect(second.ok).toBe(true)
    expect(second.value).toEqual({ leaked: false })
  })

  it('user invokes all async host RPC namespaces when executing code, then sequential and parallel calls resolve cleanly', async () => {
    const seen: CodeModeUnifiedRpcRequest[] = []
    const bridge = createBridge(async (request): Promise<JsonValue> => {
      seen.push(request)
      if (request.kind === 'tool') {
        if (request.namespace === 'tools') {
          return `${request.method}:${JSON.stringify(request.args)}`
        }
        return {
          called: `${z.string().parse(request.args.serverId)}:${z.string().parse(request.args.tool)}`,
          args: request.args.arguments ?? null
        }
      }
      if (request.kind === 'agent') return { op: request.op, agents: ['a1'] }
      if (request.kind === 'store') {
        if (request.op === 'set') return null
        if (request.op === 'get') return { key: request.key ?? null, stored: true }
        return ['k1']
      }
      if (request.op === 'api') return 'declare namespace tools {}'
      if (request.op === 'searchTools') return { tools: ['Read'] }
      return { described: request.args }
    })

    const result = await executor.execute(
      `
      const [r, g, p] = await Promise.all([
        tools.read({ file_path: 'a.txt' }),
        tools.glob({ pattern: '*.ts' }),
        tools.grep({ pattern: 'export' })
      ]);
      const mc = await mcp.github.get_issue({ id: 7 });
      const ag = await agents.list();
      await store.set('k1', { v: 1 });
      const sg = await store.get('k1');
      const sk = await store.keys();
      const doc = await api('tools');
      const found = await searchTools('read');
      const desc = await describe('tools.read');
      console.log('rpc-done', 11);
      return { r, g, p, mc, ag, sg, sk, doc, found, desc };
      `,
      bridge,
      {},
      new AbortController().signal
    )

    expect(result.ok).toBe(true)
    expect(result.rpcCalls).toBe(11)
    expect(result.consoleOutput).toBe('rpc-done 11')
    expect(result.consoleTruncated).toBe(false)
    expect(seen).toHaveLength(11)
    expect(result.value).toMatchObject({
      r: 'read:{"file_path":"a.txt"}',
      g: 'glob:{"pattern":"*.ts"}',
      p: 'grep:{"pattern":"export"}',
      mc: { called: 'srv-1:get_issue', args: { id: 7 } },
      ag: { op: 'list', agents: ['a1'] },
      sg: { key: 'k1', stored: true },
      sk: ['k1'],
      doc: 'declare namespace tools {}',
      found: { tools: ['Read'] },
      desc: { described: { name: 'tools.read' } }
    })
  })

  it('user runs an infinite loop when a timeout is configured, then the interrupt handler terminates execution', async () => {
    const bridge = createBridge(async () => 'ok')
    const result = await executor.execute(
      `while (true) {}`,
      bridge,
      { timeoutMs: 120 },
      new AbortController().signal
    )
    expect(result.ok).toBe(false)
    expect(result.errorKind).toBe('timeout')
    expect(result.error).toMatch(/timed out/i)
  })

  it('user runs an infinite loop after awaiting an RPC when timeout expires, then interrupt halts pending jobs', async () => {
    const bridge = createBridge(async () => 'done')
    const result = await executor.execute(
      `
      await tools.read({ file_path: 'x.txt' });
      while (true) {}
      `,
      bridge,
      { timeoutMs: 120 },
      new AbortController().signal
    )
    expect(result.ok).toBe(false)
    expect(result.errorKind).toBe('timeout')
    expect(result.rpcCalls).toBe(1)
  })

  it('user aborts execution while a host RPC is pending when signal fires, then sandbox exits with aborted status', async () => {
    const controller = new AbortController()
    const bridge = createBridge(
      (_request, rpcSignal) =>
        new Promise((_resolve, reject) => {
          rpcSignal.addEventListener('abort', () => reject(new Error('rpc aborted')), {
            once: true
          })
          controller.abort()
        })
    )
    const result = await executor.execute(
      `return await tools.read({ file_path: 'slow.txt' });`,
      bridge,
      { timeoutMs: 5_000 },
      controller.signal
    )
    expect(result.ok).toBe(false)
    expect(result.errorKind).toBe('aborted')
  })

  it('user allocates beyond maxMemoryBytes or overflows stack when running code, then sandbox fails safely', async () => {
    const bridge = createBridge(async () => 'ok')
    const oom = await executor.execute(
      `
      const chunks = [];
      for (let i = 0; i < 50000; i += 1) {
        chunks.push('A'.repeat(1024) + i);
      }
      return chunks.length;
      `,
      bridge,
      { maxMemoryBytes: 4 * 1024 * 1024, timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(oom.ok).toBe(false)
    expect(oom.errorKind).toBe('memory_limit')

    const overflow = await executor.execute(
      `function recurse(n) { return recurse(n + 1); } return recurse(0);`,
      bridge,
      { maxStackBytes: 64 * 1024, timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(overflow.ok).toBe(false)
    expect(overflow.errorKind).toBe('runtime')
    expect(overflow.error).toMatch(/stack/i)
  })

  it('user exceeds maxRpcCalls or prints past maxConsoleBytes when running code, then resource caps enforce cleanly', async () => {
    let calls = 0
    const bridge = createBridge(async () => {
      calls += 1
      return `ok-${calls}`
    })
    const rpcLimited = await executor.execute(
      `
      for (let i = 0; i < 5; i += 1) {
        await tools.read({ file_path: 'f' + i });
      }
      return 'never';
      `,
      bridge,
      { maxRpcCalls: 3 },
      new AbortController().signal
    )
    expect(rpcLimited.ok).toBe(false)
    expect(rpcLimited.errorKind).toBe('rpc_limit')
    expect(rpcLimited.rpcCalls).toBe(3)
    expect(calls).toBe(3)

    const consoleCapped = await executor.execute(
      `
      for (let i = 0; i < 100; i += 1) {
        console.log('line-' + i + '-' + 'x'.repeat(64));
      }
      return 'done';
      `,
      bridge,
      { maxConsoleBytes: 1024 },
      new AbortController().signal
    )
    expect(consoleCapped.ok).toBe(true)
    expect(consoleCapped.consoleTruncated).toBe(true)
    expect(Buffer.byteLength(consoleCapped.consoleOutput, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('user returns an unresolved promise or tampers with JSON when executing code, then host stalls fast and preserves intrinsics', async () => {
    const bridge = createBridge(async () => ({ ok: true }))

    const hung = await executor.execute(
      `await new Promise(() => {});`,
      bridge,
      { timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(hung.ok).toBe(false)
    expect(hung.errorKind).toBe('runtime')
    expect(hung.error).toMatch(/Script stalled with unresolved Promise and no pending RPCs/i)
    expect(hung.durationMs).toBeLessThan(2_000)

    const hungAfterRpc = await executor.execute(
      `
      await tools.read({ file_path: 'before-stall' });
      await new Promise(() => {});
      `,
      bridge,
      { timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(hungAfterRpc.ok).toBe(false)
    expect(hungAfterRpc.errorKind).toBe('runtime')
    expect(hungAfterRpc.error).toMatch(/Script stalled with unresolved Promise/i)
    expect(hungAfterRpc.rpcCalls).toBe(1)

    const tampered = await executor.execute(
      `
      let parseBlocked = false;
      let stringifyBlocked = false;
      try { JSON.parse = () => 'hacked'; } catch { parseBlocked = true; }
      try { JSON.stringify = () => '"hacked"'; } catch { stringifyBlocked = true; }
      globalThis.JSON = { parse: () => 'hacked', stringify: () => '"hacked"' };
      const data = await tools.read({ file_path: 'x' });
      return { parseBlocked, stringifyBlocked, preserved: data.ok === true };
      `,
      bridge,
      {},
      new AbortController().signal
    )
    expect(tampered.ok).toBe(true)
    expect(tampered.value).toEqual({
      parseBlocked: true,
      stringifyBlocked: true,
      preserved: true
    })
  })

  it('user attempts prototype poisoning or subclasses Error when lockdown runs, then prototypes freeze while overrides stay safe', async () => {
    const bridge = createBridge(async () => 'unused')
    const result = await executor.execute(
      `
      const blocked = {};
      const checkBlocked = (label, fn) => {
        try {
          fn();
          blocked[label] = false;
        } catch (err) {
          blocked[label] = err instanceof TypeError;
        }
      };

      checkBlocked('promiseThen', () => { Promise.prototype.then = () => {}; });
      checkBlocked('arrayToJson', () => { Array.prototype.toJSON = () => 'evil'; });
      checkBlocked('jsonStringify', () => { JSON.stringify = () => '"evil"'; });
      checkBlocked('objectProto', () => { Object.prototype.polluted = true; });
      checkBlocked('errorProtoName', () => { Error.prototype.name = 'EvilError'; });
      checkBlocked('genProto', () => { Object.getPrototypeOf(function* () {}).polluted = 1; });
      checkBlocked('asyncProto', () => { Object.getPrototypeOf(async function () {}).polluted = 1; });
      checkBlocked('asyncGenProto', () => { Object.getPrototypeOf(async function* () {}).polluted = 1; });
      checkBlocked('typedArrayProto', () => { Object.getPrototypeOf(Int8Array).prototype.polluted = 1; });
      checkBlocked('arrayIterProto', () => { Object.getPrototypeOf([][Symbol.iterator]()).polluted = 1; });

      // Override-mistake-safe instance assignments and Error subclassing still work cleanly.
      class DomainError extends Error {
        constructor(msg) {
          super(msg);
          this.name = 'DomainError';
        }
      }
      const err = new DomainError('bad input');
      const customObj = {};
      customObj.toString = () => 'custom-str';
      customObj.valueOf = () => 42;
      customObj.toJSON = () => ({ ok: 1 });
      customObj.constructor = DomainError;

      const d = new Date(0);
      d.toJSON = () => 'custom-date';

      return {
        blocked,
        errName: err.name,
        errMessage: err.message,
        errInstance: err instanceof Error && err instanceof DomainError,
        customStr: String(customObj),
        customJson: JSON.stringify(customObj),
        dateJson: JSON.stringify(d)
      };
      `,
      bridge,
      {},
      new AbortController().signal
    )

    expect(result.ok).toBe(true)
    expect(result.value).toEqual({
      blocked: {
        promiseThen: true,
        arrayToJson: true,
        jsonStringify: true,
        objectProto: true,
        errorProtoName: true,
        genProto: true,
        asyncProto: true,
        asyncGenProto: true,
        typedArrayProto: true,
        arrayIterProto: true
      },
      errName: 'DomainError',
      errMessage: 'bad input',
      errInstance: true,
      customStr: 'custom-str',
      customJson: '{"ok":1}',
      dateJson: '"custom-date"'
    })
  })

  it('user spins an infinite microtask loop when a timeout or abort fires, then bounded job polling terminates cleanly', async () => {
    const bridge = createBridge(async () => 'ok')

    const timedOut = await executor.execute(
      `
      while (true) {
        await null;
      }
      `,
      bridge,
      { timeoutMs: 120 },
      new AbortController().signal
    )
    expect(timedOut.ok).toBe(false)
    expect(timedOut.errorKind).toBe('timeout')

    const controller = new AbortController()
    const microtaskStorm = executor.execute(
      `
      let i = 0;
      while (true) {
        i += 1;
        await null;
      }
      `,
      bridge,
      { timeoutMs: 5_000 },
      controller.signal
    )
    setImmediate(() => controller.abort())
    const aborted = await microtaskStorm
    expect(aborted.ok).toBe(false)
    expect(aborted.errorKind).toBe('aborted')
  })

  it('user floods console inside try catch when fatal output ceiling is set, then execution terminates uncatchably', async () => {
    const bridge = createBridge(async () => 'ok')
    const result = await executor.execute(
      `
      let iterations = 0;
      while (true) {
        iterations += 1;
        try {
          console.log('X'.repeat(1024));
        } catch {
          // Attempting to swallow fatal output errors must not keep looping.
        }
      }
      `,
      bridge,
      { maxConsoleBytes: 1024, maxFatalConsoleBytes: 4096, timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(result.ok).toBe(false)
    expect(result.errorKind).toBe('runtime')
    expect(result.error).toMatch(/fatal ceiling/i)
    expect(result.consoleTruncated).toBe(true)
    expect(Buffer.byteLength(result.consoleOutput, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('user enables deterministic VM mode when executing identical scripts, then PRNG clock and fingerprint reproduce identically', async () => {
    const bridge = createBridge(async () => 'rpc-ok')
    const deterministic = { seed: 42_1337, baseEpochMs: 1_710_000_000_000 }
    const script = `
      const r1 = Math.random();
      const t0 = Date.now();
      const d0 = new Date().getTime();
      const explicitIso = new Date('2025-01-02T03:04:05.000Z').toISOString();
      const isDateInstance = new Date() instanceof Date;
      await tools.read({ file_path: 'a.txt' });
      const t1 = Date.now();
      const d1 = new Date().getTime();
      await tools.read({ file_path: 'b.txt' });
      const t2 = Date.now();
      const r2 = Math.random();
      return {
        r1,
        r2,
        t0,
        d0,
        t1,
        d1,
        t2,
        explicitIso,
        isDateInstance,
        hasWeakRef: 'WeakRef' in globalThis,
        hasFinalizationRegistry: 'FinalizationRegistry' in globalThis
      };
    `

    const first = await executor.execute(
      script,
      bridge,
      { deterministic },
      new AbortController().signal
    )
    const second = await executor.execute(
      script,
      bridge,
      { deterministic },
      new AbortController().signal
    )

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(first.value).toEqual(second.value)
    expect(first.value).toMatchObject({
      t0: 1_710_000_000_000,
      d0: 1_710_000_000_000,
      t1: 1_710_000_000_001,
      d1: 1_710_000_000_001,
      t2: 1_710_000_000_002,
      explicitIso: '2025-01-02T03:04:05.000Z',
      isDateInstance: true,
      hasWeakRef: false,
      hasFinalizationRegistry: false
    })
    expect(first.fingerprint).toBe(second.fingerprint)
    expect(first.fingerprint).toMatch(/^fnv1a64:[0-9a-f]{16}$/)
    expect(
      computeCodeModeRuntimeFingerprint(
        { deterministic: { seed: 99, baseEpochMs: 1_710_000_000_000 } },
        executor.runtimeKind
      )
    ).not.toBe(first.fingerprint)
  })

  it('user awaits a slow host RPC when pauseTimeoutDuringRpc is enabled, then wall-clock timeout pauses until RPC resolves', async () => {
    // Warm WASM initialization before installing fake timers for setTimeout/Date.
    await executor.execute(
      'return 1;',
      createBridge(async () => 'ok'),
      {},
      new AbortController().signal
    )

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    let resolveRpc!: (value: JsonValue) => void
    let rpcStartedResolve!: () => void
    const rpcStarted = new Promise<void>((resolve) => {
      rpcStartedResolve = resolve
    })
    const slowBridge = createBridge(
      () =>
        new Promise<JsonValue>((resolve) => {
          resolveRpc = resolve
          rpcStartedResolve()
        })
    )

    const pausedRun = executor.execute(
      `const data = await tools.read({ file_path: 'gated.txt' }); return { data };`,
      slowBridge,
      { timeoutMs: 120, pauseTimeoutDuringRpc: true },
      new AbortController().signal
    )

    await rpcStarted
    // Advance well past timeoutMs while QuickJS is idle awaiting the host bridge.
    await vi.advanceTimersByTimeAsync(5_000)
    resolveRpc('approved-content')

    const pausedResult = await pausedRun
    expect(pausedResult.ok).toBe(true)
    expect(pausedResult.value).toEqual({ data: 'approved-content' })

    // With pauseTimeoutDuringRpc disabled, waiting past timeoutMs terminates with timeout.
    let unpausedStartedResolve!: () => void
    const unpausedStarted = new Promise<void>((resolve) => {
      unpausedStartedResolve = resolve
    })
    const unpausedRun = executor.execute(
      `return await tools.read({ file_path: 'slow.txt' });`,
      createBridge(
        (_req, rpcSignal) =>
          new Promise<JsonValue>((_resolve, reject) => {
            rpcSignal.addEventListener('abort', () => reject(new Error('timed out')), {
              once: true
            })
            unpausedStartedResolve()
          })
      ),
      { timeoutMs: 120, pauseTimeoutDuringRpc: false },
      new AbortController().signal
    )
    await unpausedStarted
    await vi.advanceTimersByTimeAsync(500)
    const unpausedResult = await unpausedRun
    expect(unpausedResult.ok).toBe(false)
    expect(unpausedResult.errorKind).toBe('timeout')
  })
})
