import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@mico/ai-providers'

import {
  QuickJsWasmCodeExecutor,
  type CodeModeHostBridge,
  type CodeModeRpcRequest
} from './code-mode-executor'

function createBridge(
  handler: (request: CodeModeRpcRequest, signal: AbortSignal) => Promise<JsonValue>
): CodeModeHostBridge {
  return { invoke: handler }
}

describe('QuickJS-WASM code-mode executor', () => {
  const executor = new QuickJsWasmCodeExecutor()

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
    const seen: CodeModeRpcRequest[] = []
    const bridge = createBridge(async (request): Promise<JsonValue> => {
      seen.push(request)
      if (request.namespace === 'ws') return `${request.method}:${JSON.stringify(request.args)}`
      if (request.namespace === 'obs') {
        if (request.method === 'search')
          return { hits: [{ handle: 'h1', query: request.query, limit: request.limit ?? null }] }
        if (request.method === 'readLines') return { text: `lines ${request.start}-${request.end}` }
        return { matches: [{ line: 2, text: request.pattern }] }
      }
      if (request.namespace === 'mem') return { records: ['m1'] }
      if (request.namespace === 'skills') return { skills: ['s1'] }
      if (request.method === 'search') return { tools: ['t1'] }
      return { called: `${request.serverId}:${request.tool}`, args: request.args }
    })

    const result = await executor.execute(
      `
      const [r, g, p] = await Promise.all([
        ws.read({ file_path: 'a.txt' }),
        ws.glob({ pattern: '*.ts' }),
        ws.grep({ pattern: 'export' })
      ]);
      const o1 = await obs.search('err', 3);
      const o2 = await obs.readLines('0123456789abcdef01234567', 1, 5);
      const o3 = await obs.regex('0123456789abcdef01234567', 'FAIL');
      const m = await mem.search({ query: 'arch' });
      const s = await skills.search({ query: 'test' });
      const ms = await mcp.search({ query: 'issue' });
      const mc = await mcp.call('srv-1', 'get_issue', { id: 7 });
      console.log('rpc-done', 10);
      return { r, g, p, o1, o2, o3, m, s, ms, mc };
      `,
      bridge,
      {},
      new AbortController().signal
    )

    expect(result.ok).toBe(true)
    expect(result.rpcCalls).toBe(10)
    expect(result.consoleOutput).toBe('rpc-done 10')
    expect(result.consoleTruncated).toBe(false)
    expect(seen).toHaveLength(10)
    expect(result.value).toMatchObject({
      r: 'read:{"file_path":"a.txt"}',
      o1: { hits: [{ handle: 'h1', query: 'err', limit: 3 }] },
      o2: { text: 'lines 1-5' },
      o3: { matches: [{ line: 2, text: 'FAIL' }] },
      mc: { called: 'srv-1:get_issue', args: { id: 7 } }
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
      await ws.read({ file_path: 'x.txt' });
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
      `return await ws.read({ file_path: 'slow.txt' });`,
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
        await ws.read({ file_path: 'f' + i });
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

  it('user returns an unresolved promise or mutates global JSON when executing code, then host handles both safely', async () => {
    const bridge = createBridge(async () => ({ ok: true }))

    const hung = await executor.execute(
      `await new Promise(() => {});`,
      bridge,
      { timeoutMs: 5_000 },
      new AbortController().signal
    )
    expect(hung.ok).toBe(false)
    expect(hung.errorKind).toBe('runtime')
    expect(hung.error).toMatch(/unresolved Promise/i)

    const tampered = await executor.execute(
      `
      JSON.parse = () => 'hacked';
      JSON.stringify = () => '"hacked"';
      const data = await mem.search({ query: 'x' });
      return { preserved: data.ok === true };
      `,
      bridge,
      {},
      new AbortController().signal
    )
    expect(tampered.ok).toBe(true)
    expect(tampered.value).toEqual({ preserved: true })
  })
})
