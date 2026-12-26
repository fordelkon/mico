import type { JsonValue } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import type {
  CodeModeStoreMutation,
  CodeModeStorePort,
  CodeModeToolDescriptor
} from '../../../ports/code-mode'
import { executeWithApprovalReplay, type CodeModeReplayBridge } from './replay-runner'
import { generateCodeModeSdk } from './sdk-generator'
import { stripCodeModeTypeScript } from './ts-stripper'
import type { CodeModeUnifiedRpcRequest } from './types'
import { WorkerQuickJsCodeExecutor } from './worker-host'

const TEST_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a file.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path']
    }
  },
  {
    name: 'Bash',
    namespace: 'tools',
    method: 'bash',
    description: 'Run a shell command.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command']
    }
  },
  {
    name: 'github:get_issue',
    namespace: 'mcp',
    method: 'get_issue',
    description: 'Fetch an issue.',
    readOnly: true,
    idempotent: true,
    openWorld: true,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id']
    },
    mcp: {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'GitHub',
      toolName: 'get_issue'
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

describe('WorkerQuickJsCodeExecutor', () => {
  it('user runs TypeScript with 1:1 SDK bindings and Promise.all when executing in Worker, then every declared global works concurrently', async () => {
    const sdk = generateCodeModeSdk(TEST_DESCRIPTORS, {
      includeAgents: true,
      includeStore: true,
      includeDiscovery: true
    })
    const consoleLines: string[] = []
    const executor = new WorkerQuickJsCodeExecutor({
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

  it('user runs a synchronous infinite loop in Worker when timeoutMs expires, then main thread stays responsive and Worker terminates cleanly', async () => {
    const executor = new WorkerQuickJsCodeExecutor({ terminateGraceMs: 250 })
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
    const executor = new WorkerQuickJsCodeExecutor({ manifest: sdk.manifest })

    // Case 1: Denial discards store buffer (NoDirtyStoreOnPauseOrDeny).
    const deniedStore = createInMemoryCodeModeStore({ existing: 'keep' })
    const deniedBridge: CodeModeReplayBridge<CodeModeUnifiedRpcRequest> = {
      needsApproval: (request) => request.kind === 'tool' && request.toolName === 'Bash',
      invoke: async () => 'should-not-run'
    }
    const deniedRun = await executeWithApprovalReplay<CodeModeUnifiedRpcRequest>(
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
    const approvedBridge: CodeModeReplayBridge<CodeModeUnifiedRpcRequest> = {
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

    const approvedRun = await executeWithApprovalReplay<CodeModeUnifiedRpcRequest>(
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
})
