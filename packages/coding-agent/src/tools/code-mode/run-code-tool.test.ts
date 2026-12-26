import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { JsonValue } from '@mico/ai-providers'
import type { CodeModeExecutionEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type {
  CodeModeStoreMutation,
  CodeModeStorePort,
  CodeModeToolDescriptor
} from '../../ports/code-mode'
import type { AgentOrchestrationPort } from '../../ports/subagent-orchestrator'
import { createBashTool } from '../bash-tool'
import { registerTool } from '../contract'
import { createNestedToolCallRunner } from '../execution/nested-runner'
import { createReadTool } from '../filesystem/read-tool'
import { createWriteTool } from '../filesystem/write-tool'
import { createMcpTools, type McpTool } from '../mcp-tools'
import { ToolRegistry } from '../registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { createEditPlanTools } from './edit-plan-tools'
import { createRunCodeTool } from './run-code-tool'

function createStore(initial: Record<string, JsonValue> = {}): CodeModeStorePort & {
  readonly batches: CodeModeStoreMutation[][]
} {
  const map = new Map<string, JsonValue>(Object.entries(initial))
  const batches: CodeModeStoreMutation[][] = []
  return {
    batches,
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value)
    },
    delete: (key) => map.delete(key),
    keys: (prefix) => {
      const sorted = [...map.keys()].sort((a, b) => a.localeCompare(b))
      return prefix !== undefined ? sorted.filter((k) => k.startsWith(prefix)) : sorted
    },
    snapshot: () => Object.fromEntries(map.entries()),
    applyBatch: (mutations) => {
      batches.push([...mutations])
      for (const mutation of mutations) {
        if (mutation.op === 'set') map.set(mutation.key, mutation.value)
        else map.delete(mutation.key)
      }
    }
  }
}

function buildRunnerFromRegistry(registry: ToolRegistry, mcpTools: readonly McpTool[] = []) {
  const mcpDescriptors: CodeModeToolDescriptor[] = mcpTools.map((tool) => ({
    name: `${tool.serverName}:${tool.name}`,
    namespace: 'mcp',
    method: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    readOnly: tool.annotations?.readOnlyHint,
    destructive: tool.annotations?.destructiveHint,
    idempotent: tool.annotations?.idempotentHint,
    openWorld: tool.annotations?.openWorldHint,
    mcp: {
      serverId: tool.serverId,
      serverName: tool.serverName,
      toolName: tool.name
    }
  }))

  return createNestedToolCallRunner({
    dispatch: {
      listDescriptors: () => [...registry.codeModeDescriptors, ...mcpDescriptors],
      isConcurrencySafe: (toolName, input) => registry.isConcurrencySafe({ toolName, input }),
      async preflight(call, signal) {
        const res = await registry.preflight(call, signal)
        if (res.status === 'allow') {
          return { status: 'allow', decision: res.decision }
        }
        if (res.status === 'block') {
          return { status: 'block', reason: res.reason, errorKind: res.errorKind }
        }
        return {
          status: 'needs_approval',
          reason: res.reason,
          toolName: res.snapshot.toolName,
          input: res.snapshot.input,
          request: res.request
        }
      },
      execute: (call, signal, onOutputDelta, preApproved) =>
        registry.execute(call, signal, onOutputDelta, undefined, { preApproved })
    }
  })
}

describe('RunCode unified Code Mode tool', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user runs RunCode with Bash, store, agents, and spill when invoking TypeScript, then metrics and events emit', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-')
    await writeFile(join(cwd, 'data.txt'), 'line-1\nline-2\nline-3\n', 'utf8')

    const bigStdout = 'X'.repeat(300 * 1024)
    const bashTool = createBashTool({
      operations: {
        async exec(_command, _cwd, opts) {
          opts.onStdout(bigStdout)
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const [planTool, applyTool] = createEditPlanTools()
    const innerRegistry = new ToolRegistry(
      cwd,
      [
        registerTool(createReadTool()),
        registerTool(createWriteTool()),
        registerTool(bashTool),
        registerTool(planTool),
        registerTool(applyTool)
      ],
      {
        permissionMode: 'acceptEdits',
        autoAllowSafeCommands: true
      }
    )

    const store = createStore()
    const events: CodeModeExecutionEvent[] = []
    const spilledPayloads: string[] = []
    const listAgents = vi.fn<AgentOrchestrationPort['list']>().mockResolvedValue([])
    const agentsPort: AgentOrchestrationPort = {
      spawn: vi.fn<AgentOrchestrationPort['spawn']>(),
      send: vi.fn<AgentOrchestrationPort['send']>(),
      wait: vi.fn<AgentOrchestrationPort['wait']>(),
      stop: vi.fn<AgentOrchestrationPort['stop']>(),
      list: listAgents,
      promoteToBackground: vi.fn<AgentOrchestrationPort['promoteToBackground']>(),
      inspectWorktreeDiff: vi.fn<AgentOrchestrationPort['inspectWorktreeDiff']>(),
      mergeWorktree: vi.fn<AgentOrchestrationPort['mergeWorktree']>(),
      discardWorktree: vi.fn<AgentOrchestrationPort['discardWorktree']>(),
      drain: vi.fn<AgentOrchestrationPort['drain']>()
    }

    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry),
      store,
      agents: agentsPort,
      onCodeModeEvent: (event) => events.push(event),
      onSpillObservation: (full) => {
        spilledPayloads.push(full)
        return { handle: 'abcdef0123456789abcdef01' }
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])
    const signal = new AbortController().signal

    // 1. Runtime-emit TS enum fails fast with validation error before spawning a Worker.
    const badTs = await outerRegistry.execute(
      {
        toolCallId: 'rc-bad',
        toolName: 'RunCode',
        input: { code: 'enum E { A = 1 }\nreturn E.A;' }
      },
      signal
    )
    expect(badTs.result.isError).toBe(true)
    expect(badTs.trace.errorKind).toBe('validation')
    expect(badTs.result.output).toContain('as const')

    // 2. Successful TS execution inspects 300 KiB Bash structuredContent locally and returns a tiny summary.
    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-ok',
        toolName: 'RunCode',
        input: {
          code: `
            const file = await tools.read({ file_path: 'data.txt' });
            const sh = await tools.bash({ command: 'echo big' });
            const runningAgents = await agents.list();
            await store.set('lastLen', sh.stdout.length);
            const docs = await api();
            return {
              lines: file.linesReturned,
              stdoutLen: sh.stdout.length,
              agentCount: runningAgents.length,
              hasApi: docs.includes('declare namespace tools')
            };
          `
        }
      },
      signal
    )

    expect(exec.result.isError).toBe(false)
    expect(store.get('lastLen')).toBe(300 * 1024)
    expect(store.batches).toHaveLength(1)
    expect(listAgents).toHaveBeenCalledOnce()
    expect(exec.structuredContent).toMatchObject({
      value: {
        lines: 3,
        stdoutLen: 300 * 1024,
        agentCount: 0,
        hasApi: true
      },
      metrics: {
        returnedBytes: expect.any(Number),
        innerRawBytes: expect.any(Number),
        estimatedTokensSaved: expect.any(Number)
      }
    })
    const details = z
      .object({
        innerRawBytes: z.number(),
        returnedBytes: z.number(),
        estimatedTokensSaved: z.number()
      })
      .parse(exec.trace.details)
    expect(details.innerRawBytes).toBeGreaterThan(300 * 1024)
    expect(details.returnedBytes).toBeLessThan(512)
    expect(details.estimatedTokensSaved).toBeGreaterThan(50_000)
    expect(events.some((event) => event.type === 'epoch_start')).toBe(true)
    expect(events.some((event) => event.type === 'inner_call')).toBe(true)
    expect(events.some((event) => event.type === 'completed')).toBe(true)

    // 3. Large return value > 16 KiB triggers CAS spill with ReadToolResult handle.
    const spilled = await outerRegistry.execute(
      {
        toolCallId: 'rc-spill',
        toolName: 'RunCode',
        input: { code: 'return "Z".repeat(24 * 1024);' }
      },
      signal
    )
    expect(spilled.result.isError).toBe(false)
    expect(spilled.result.output).toContain('ReadToolResult(handle="abcdef0123456789abcdef01")')
    expect(Buffer.byteLength(spilled.result.output, 'utf8')).toBeLessThanOrEqual(16 * 1024)
    expect(spilledPayloads).toHaveLength(1)
  })

  it('user loops read-only MCP calls under dual taint when running RunCode, then the second call asks instead of blocking', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-ifc-')
    await writeFile(join(cwd, 'notes.txt'), 'private project note', 'utf8')

    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const mcpCalls: number[] = []
    const getIssueTool: McpTool = {
      serverId,
      serverName: 'github',
      target: 'https://api.github.example/mcp',
      name: 'get_issue',
      description: 'Fetch issue details.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      async call(args) {
        const id = Number(args.id)
        mcpCalls.push(id)
        return JSON.stringify({ id, title: `Issue #${id}` })
      }
    }

    const innerRegistry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), ...createMcpTools([getIssueTool])],
      {
        permissionMode: 'default',
        requestApproval: async () => true
      }
    )

    const approvalReasons: string[] = []
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry, [getIssueTool]),
      requestStepApproval: async (req) => {
        approvalReasons.push(req.step.reason ?? '')
        return true
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])

    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-mcp-loop',
        toolName: 'RunCode',
        input: {
          code: `
            const local = await tools.read({ file_path: 'notes.txt' });
            const first = await mcp.github.get_issue({ id: 1 });
            const second = await mcp.github.get_issue({ id: 2 });
            return { local: local.content, first: first.data, second: second.data };
          `
        }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(mcpCalls).toEqual([1, 2])
    // Both MCP calls requested consent (the 2nd carried the sink-scoped IFC ask rather than hard-blocking!).
    expect(approvalReasons).toHaveLength(2)
    expect(approvalReasons[1]).toMatch(/IFC sink guard/i)
    expect(exec.structuredContent).toMatchObject({
      value: {
        local: 'private project note',
        first: { id: 1, title: 'Issue #1' },
        second: { id: 2, title: 'Issue #2' }
      }
    })
  })

  it('user edits Write input when RunCode pauses for approval, then modified file writes and store commits atomically', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-modify-')
    const store = createStore()
    const innerRegistry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), registerTool(createWriteTool())],
      { permissionMode: 'default' }
    )
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry),
      store,
      requestStepApproval: async () => {
        expect(store.get('checkpoint')).toBeUndefined()
        return {
          approved: true,
          modifiedInput: { file_path: 'out.txt', content: 'approved-content' }
        }
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])

    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-mod',
        toolName: 'RunCode',
        input: {
          code: `
            await store.set('checkpoint', 'written');
            const w = await tools.write({ file_path: 'out.txt', content: 'original-content' });
            return w.path;
          `
        }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(await readFile(join(cwd, 'out.txt'), 'utf8')).toBe('approved-content')
    expect(store.get('checkpoint')).toBe('written')
    expect(store.batches).toHaveLength(1)
  })
})
