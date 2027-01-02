import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import type { CodeModeExecutionEvent } from '@mico/protocol'
import { defineAgentTool, registerTool } from '../../tools/contract/contract'
import {
  computeContentHash,
  FileContentTracker,
  shortContentHash
} from '../../tools/filesystem/file-content-tracker'
import { TurnObservations } from '../../context/observations/projection-state'
import type { FoldContextOutcome, FoldContextRequest } from '../../tools/context/fold-context-tool'
import type { IfcTaintFlags } from '../../governance/information-flow/taint-policy'
import type {
  PermissionClassifier,
  ToolApprovalRequest
} from '../../governance/authorization/types'
import { resolveSandboxPosture } from '../../tools/operations/bash'
import type { McpTool } from '../../ports/mcp'
import { createInMemoryTaskGraphStore } from '../../tools/tasks/task-graph-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createInMemoryCodeModeStore } from '../session/code-mode-state'
import { createSessionRuntimeState } from '../session/runtime'
import { createMockTurnHandle } from '../__tests__/test-helpers'
import { captureTurnContext } from '../turn/capture'
import {
  createWorkspaceTools,
  type CodeModePromptSummary,
  type SubagentPromptCapabilities
} from './workspace-tools'

describe('createWorkspaceTools', () => {
  afterEach(() => removeTemporaryPaths())

  it('user restricts tools to Read when starting a session, then only a later full turn allocates worker and code stores', async () => {
    const cwd = await createTemporaryWorkspace('mico-lazy-workspace-')
    const sessionState = createSessionRuntimeState()
    const provider = createFauxChatProvider({ responses: [] })
    const capture = async (includeTools?: string[]) => {
      const handle = createMockTurnHandle(cwd)
      const captured = await captureTurnContext(
        { role: 'user', parts: [{ type: 'text', text: 'Inspect this workspace' }] },
        handle,
        { sessionState, subagents: { provider }, includeTools },
        new AbortController().signal
      )
      return captured.accept(handle)
    }
    const limited = await capture(['Read'])
    expect(limited.registry?.definitions.map((tool) => tool.name)).toEqual(['Read'])
    expect(sessionState.subagentRunStore).toBeUndefined()
    expect(sessionState.subagentTreeState).toBeUndefined()
    expect(sessionState.codeModeStoreByBranch.size).toBe(0)

    const full = await capture()
    try {
      expect(sessionState.subagentRunStore).toBeDefined()
      expect(sessionState.subagentTreeState).toBeDefined()
      expect(sessionState.codeModeStoreByBranch.size).toBe(1)
    } finally {
      full.closeParentTurn?.()
      await sessionState.subagentCoordinator?.drain('Test completed.')
    }
  })

  it('user requires a missing sandbox when running Bash, then no approval is requested', async () => {
    const cwd = await createTemporaryWorkspace('mico-sandbox-required-')
    const signal = new AbortController().signal
    const unsupported = process.platform === 'darwin' ? 'bwrap' : 'seatbelt'
    const backends =
      resolveSandboxPosture({ sandbox: 'auto' }).engine === 'none'
        ? ([unsupported, 'auto'] as const)
        : ([unsupported] as const)
    for (const sandbox of backends) {
      const sandboxPosture = resolveSandboxPosture({
        sandbox,
        sandboxMode: 'read-only',
        networkPolicy: 'deny',
        failClosed: true
      })
      const requestApproval = vi.fn<() => Promise<boolean>>(async () => true)
      const decisions: string[] = []
      const registry = createWorkspaceTools(cwd, {
        sandboxPosture,
        autoAllowSafeCommands: true,
        requestApproval,
        onAuthorizationDecision: (record) => {
          if (record.toolCallId === 'direct') decisions.push(record.decision)
        }
      })
      const command = 'echo sandbox-check > blocked.txt'
      const call = { toolName: 'Bash', toolCallId: 'direct', input: { command } }
      const direct = await registry.execute(call, signal)
      const nested = await registry.execute(
        {
          toolName: 'RunCode',
          toolCallId: 'nested',
          input: { code: `return await tools.bash(${JSON.stringify(call.input)});` }
        },
        signal
      )
      expect([direct.result.isError, nested.result.isError]).toEqual([true, true])
      expect(requestApproval).not.toHaveBeenCalled()
      expect(decisions).toEqual(['policy_blocked'])
      const safeCommand = { toolName: 'Bash', toolCallId: 'safe', input: { command: 'pwd' } }
      expect(await registry.preflight(safeCommand, signal)).toMatchObject({ status: 'block' })
      for (const { result } of [direct, nested]) {
        expect(result.output).toContain(`OS sandbox "${sandbox}" was requested with failClosed`)
      }
      expect(registry.definitions.find((tool) => tool.name === 'RunCode')?.description).toContain(
        'Shell commands are blocked'
      )
    }
  })

  it('user explicitly disables OS containment when failClosed is set, then local Bash remains available', async () => {
    const cwd = await createTemporaryWorkspace('mico-sandbox-explicit-')
    const postures = [
      resolveSandboxPosture({ sandbox: 'none', failClosed: true }),
      resolveSandboxPosture({ sandbox: 'auto', sandboxMode: 'full-access', failClosed: true })
    ]
    for (const sandboxPosture of postures) {
      const registry = createWorkspaceTools(cwd, {
        sandboxPosture,
        requestApproval: async () => true
      })
      const { result } = await registry.execute(
        { toolName: 'Bash', toolCallId: 'explicit', input: { command: 'echo sandbox-check' } },
        new AbortController().signal
      )
      expect(result.isError).toBe(false)
      expect(result.output).toContain('sandbox-check')
      expect(
        registry.definitions.find((tool) => tool.name === 'RunCode')?.description
      ).not.toContain('Shell commands are blocked')
    }
  })

  it('user selects a named tool profile when creating workspace tools, then the exact tool subset is registered', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'minimal' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Write', 'Edit', 'Bash'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'read-only' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Glob', 'Grep'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'standard' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'full' })
        .definitions.map((tool) => tool.name)
        .sort()
    ).toEqual(
      createWorkspaceTools(cwd)
        .definitions.map((tool) => tool.name)
        .sort()
    )
  })

  it('user filters and extends tools when configuring a profile, then include, exclude, and custom tools apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')
    const customEcho = registerTool(
      defineAgentTool({
        name: 'Echo',
        description: 'Echo a message.',
        promptSnippet: 'Echo back input text.',
        inputSchema: z.strictObject({ text: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute({ text }) {
          return { output: text, details: { echoed: text } }
        }
      })
    )

    const narrowed = createWorkspaceTools(cwd, {
      toolProfile: 'standard',
      includeTools: ['Read', 'Write', 'Bash'],
      excludeTools: ['Bash'],
      customTools: [customEcho]
    })

    expect(narrowed.definitions.map((tool) => tool.name)).toEqual(['Read', 'Write', 'Echo'])

    const execution = await narrowed.execute(
      { toolCallId: 'echo-1', toolName: 'Echo', input: { text: 'hello' } },
      new AbortController().signal
    )
    expect(execution.result).toMatchObject({ isError: false, output: 'hello' })
    expect(execution.trace.details).toEqual({ echoed: 'hello' })

    const noWorkspace = createWorkspaceTools(null, {
      toolProfile: 'minimal',
      customTools: [customEcho]
    })
    expect(noWorkspace.definitions.map((tool) => tool.name)).toEqual(['Echo'])
  })

  it('user supplies custom operations and interceptors when creating workspace tools, then calls route through them', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')
    await writeFile(join(cwd, 'note.txt'), 'disk-content')
    const intercepted: string[] = []

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'read-only',
      operations: {
        read: {
          async readWindow() {
            return { text: 'virtual-content', linesReturned: 1, hasMore: false }
          }
        }
      },
      interceptors: {
        async beforeToolCall(context) {
          intercepted.push(`before:${context.toolName}`)
          return { action: 'allow' }
        },
        async afterToolCall(context) {
          intercepted.push(`after:${context.toolName}`)
          return { output: `${context.output}:tagged` }
        }
      }
    })

    expect(registry.definitions.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
    const execution = await registry.execute(
      { toolCallId: 'read-1', toolName: 'Read', input: { file_path: 'note.txt' } },
      new AbortController().signal
    )
    expect(execution.result).toMatchObject({ isError: false, output: 'virtual-content:tagged' })
    expect(intercepted).toEqual(['before:Read', 'after:Read'])
  })

  it('user configures foldContext and onSpillObservation when creating full workspace tools, then FoldContext registers and MCP spills persist', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-fold-')
    const observations = new TurnObservations()
    const onFold = vi.fn<(req: FoldContextRequest) => FoldContextOutcome>(() => ({
      foldedCalls: 2,
      estimatedTokensSaved: 900
    }))
    const bigMcpPayload = 'payload-'.repeat(3_000)
    const mcpTool: McpTool = {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'docs',
      target: 'stdio:docs',
      name: 'fetch_doc',
      description: 'Fetch a document.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => bigMcpPayload
    }

    const full = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      observations,
      foldContext: {
        onFold,
        listFoldableSpans: () => [
          { spanKey: 'docs-pass', toolCallIds: ['read-docs-1'], estimatedTokens: 240 }
        ]
      },
      mcpTools: [mcpTool],
      onSpillObservation: (text, meta) =>
        observations.storeExternal(text, { toolName: meta.toolName, kind: 'mcp_output' }),
      requestApproval: async () => true
    })

    expect(full.definitions.map((tool) => tool.name)).toContain('FoldContext')
    // Non-full profiles remain backward-compatible and do not register FoldContext.
    expect(
      createWorkspaceTools(cwd, {
        toolProfile: 'standard',
        foldContext: { onFold }
      }).definitions.map((tool) => tool.name)
    ).not.toContain('FoldContext')

    const foldExec = await full.execute(
      {
        toolName: 'FoldContext',
        toolCallId: 'f1',
        input: { spanKey: 'docs-pass', gist: 'Summarized docs lookup.' }
      },
      new AbortController().signal
    )
    expect(foldExec.result.isError).toBe(false)
    expect(onFold).toHaveBeenCalledTimes(1)

    const mcpExec = await full.execute(
      {
        toolName: 'CallMcpTool',
        toolCallId: 'm1',
        input: {
          serverId: mcpTool.serverId,
          tool: mcpTool.name,
          arguments: {}
        }
      },
      new AbortController().signal
    )
    expect(mcpExec.result.isError).toBe(false)
    const parsedMcp = JSON.parse(mcpExec.result.output)
    expect(parsedMcp.isTruncated).toBe(true)
    expect(parsedMcp.handle).toMatch(/^[a-f0-9]{24}$/)
    expect(observations.get(parsedMcp.handle)).toBe(bigMcpPayload)
  })

  it('user pages a filtered catalog when many tools match, then can follow every path and still request an array', async () => {
    const cwd = await createTemporaryWorkspace('mico-mcp-pages-')
    const mcpTools = Array.from(
      { length: 63 },
      (_, i): McpTool => ({
        serverId:
          i === 0 ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
        serverName: i === 0 ? 'Other' : 'Tracker',
        target: 'https://tracker.example/mcp',
        name: `ticket_${i}`,
        description: 'Fetch a ticket.',
        inputSchema: { type: 'object' },
        annotations: {
          readOnlyHint: i !== 1,
          destructiveHint: i === 1,
          idempotentHint: true,
          openWorldHint: true
        },
        call: async () => 'ticket'
      })
    )
    const registry = createWorkspaceTools(cwd, { mcpTools })
    const execution = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'mcp-pages',
        input: {
          code: `
            const filter = { namespace: 'mcp', serverName: 'tracker', readOnly: true };
            const all = await searchTools('ticket', filter);
            const page = (offset, limit) => searchTools('ticket', { ...filter, page: true, offset, limit });
            const first = await page(0);
            const second = await page(first.nextOffset, 500);
            const last = await page(second.nextOffset, 10);
            const hits = [...first.results, ...second.results, ...last.results];
            return {
              total: first.total, counts: [first.results.length, second.results.length, last.results.length],
              noMore: last.nextOffset === undefined,
              paths: hits.map(hit => hit.path),
              legacyCount: all.length,
              legacyLimit: (await searchTools('ticket', { ...filter, limit: 2 })).length
            };
          `
        }
      },
      new AbortController().signal
    )
    expect(execution.result.isError).toBe(false)
    const { value } = z
      .object({ value: z.object({ paths: z.array(z.string()) }) })
      .parse(execution.structuredContent)
    expect(execution.structuredContent).toMatchObject({
      value: { total: 61, counts: [5, 50, 6], noMore: true, legacyCount: 61, legacyLimit: 2 }
    })
    expect(value.paths.toSorted()).toEqual(
      mcpTools
        .slice(2)
        .map((tool) => `mcp.tracker.${tool.name}`)
        .sort()
    )
  })

  it('user filters read-only tools when searching, then finds file readers and excludes input-dependent tools', async () => {
    const cwd = await createTemporaryWorkspace('mico-sdk-read-only-')
    const registry = createWorkspaceTools(cwd)
    const execution = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'sdk-read-only',
        input: {
          code: `
          const filter = { namespace: 'tools', readOnly: true };
          const hits = await searchTools('Read', filter);
          const readers = await searchTools('', filter);
          return { first: hits[0]?.path, paths: readers.map(hit => hit.path) };
        `
        }
      },
      new AbortController().signal
    )
    expect(execution.structuredContent).toMatchObject({
      value: {
        first: 'tools.read',
        paths: expect.arrayContaining(['tools.read', 'tools.glob', 'tools.grep'])
      }
    })
    const { value } = z
      .object({ value: z.object({ paths: z.array(z.string()) }) })
      .parse(execution.structuredContent)
    expect(value.paths).not.toContain('tools.bash')
    expect(value.paths).not.toContain('tools.write')
  })

  it('user discovers colliding MCP names when paging, then each SDK path calls the advertised tool', async () => {
    const cwd = await createTemporaryWorkspace('mico-mcp-bindings-')
    const tracker: McpTool = {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'Tracker',
      target: 'https://tracker.example/mcp',
      name: 'find-ticket',
      description: 'Fetch an issue.',
      inputSchema: { type: 'object' },
      call: async () => 'plain text'
    }
    const registry = createWorkspaceTools(cwd, {
      mcpTools: [
        tracker,
        { ...tracker, name: 'find_ticket', call: async () => '{"id":2}' },
        {
          ...tracker,
          serverId: '22222222-2222-4222-8222-222222222222',
          call: async () => '{"id":3}'
        }
      ],
      requestApproval: async () => true
    })
    const execution = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'mcp-bindings',
        input: {
          code: `
            const hits = await searchTools('', { namespace: 'mcp' });
            const original = await describe('mcp.tracker.find_ticket');
            const info = await describe('mcp.tracker.find_ticket_2');
            const other = await describe('mcp.tracker_2.find_ticket');
            const page = await tools.searchMcpTools({ format: 'ts_stub', offset: 1, limit: 1 });
            const filtered = await tools.searchMcpTools({
              format: 'ts_stub', serverId: '22222222-2222-4222-8222-222222222222'
            });
            const sdk = await api();
            const first = await mcp.tracker.find_ticket();
            const second = await mcp.tracker.find_ticket_2();
            const third = await mcp.tracker_2.find_ticket();
            return {
              paths: hits.map(hit => hit.path), original: original?.name, info, other,
              page: page.stubs, filtered: filtered.stubs,
              api: sdk.slice(sdk.indexOf('declare namespace mcp {')),
              values: [first.text, second.data.id, third.data.id]
            };
          `
        }
      },
      new AbortController().signal
    )
    expect(execution.result.isError).toBe(false)
    expect(execution.structuredContent).toMatchObject({
      value: {
        paths: [
          'mcp.tracker.find_ticket',
          'mcp.tracker.find_ticket_2',
          'mcp.tracker_2.find_ticket'
        ],
        original: 'Tracker:find-ticket',
        info: {
          name: 'Tracker:find_ticket',
          method: 'find_ticket_2',
          path: 'mcp.tracker.find_ticket_2',
          dts: expect.stringMatching(
            /type McpToolResult = .*data\?:[\s\S]*function find_ticket_2\(.*Promise<McpToolResult>/
          ),
          outputSchema: { required: ['serverName', 'text', 'isTruncated'] }
        },
        other: { dts: expect.stringContaining('namespace tracker_2 {') },
        page: expect.stringContaining('function find_ticket_2('),
        filtered: expect.stringContaining('namespace tracker_2 {'),
        api: expect.stringMatching(/function find_ticket_2\(.*Promise<McpToolResult>/),
        values: ['plain text', 2, 3]
      }
    })
  })

  it('user enables RunCode hybrid and code-only loadouts, subagent tools, and TaskGraph when creating tools, then all wire end-to-end', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tier23-')
    await writeFile(join(cwd, 'alpha.txt'), 'alpha-secret-token\n', 'utf8')
    const observations = new TurnObservations()
    const taskGraphStore = createInMemoryTaskGraphStore()
    const observedTaints: IfcTaintFlags[] = []
    const codeModeEvents: CodeModeExecutionEvent[] = []
    const readOnlyMcp: McpTool = {
      serverId: '22222222-2222-4222-8222-222222222222',
      serverName: 'ext-docs',
      target: 'https://docs.example/mcp',
      name: 'get_spec',
      description: 'Read external spec document.',
      inputSchema: { type: 'object', properties: { topic: { type: 'string' } } },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      call: async () => JSON.stringify({ spec: 'v2-contract' })
    }
    const subagentProvider = createFauxChatProvider({
      responses: [
        fauxResponse('Explorer verified alpha.txt.'),
        fauxResponse('Code Mode spawned explorer cleanly.')
      ]
    })

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      observations,
      mcpTools: [readOnlyMcp],
      taskGraphStore,
      codeMode: {
        loadout: 'hybrid',
        onCodeModeEvent: (event) => codeModeEvents.push(event)
      },
      subagents: {
        provider: subagentProvider
      },
      onTaintObserved: (summary) => observedTaints.push(summary),
      requestApproval: async () => true
    })

    const toolNames = registry.definitions.map((tool) => tool.name)
    expect(toolNames).toContain('RunCode')
    expect(toolNames).toContain('PlanEdits')
    expect(toolNames).toContain('ApplyEditPlan')
    expect(toolNames).toContain('ReadTaskGraph')
    expect(toolNames).toContain('UpdateTaskGraph')
    expect(toolNames).toContain('SpawnAgent')
    expect(toolNames).toContain('SendAgent')
    expect(toolNames).toContain('WaitAgents')
    expect(toolNames).toContain('StopAgent')
    expect(toolNames).not.toContain('RunToolProgram')
    expect(toolNames).not.toContain('RunCodeProgram')
    expect(toolNames).not.toContain('DelegateResearch')
    expect(toolNames).not.toContain('DelegateTask')

    const signal = new AbortController().signal

    // 1. RunCode executes in QuickJS Worker calling tools.read, mcp.ext_docs.get_spec, store.set, and agents.list.
    const codeExec = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'code-1',
        input: {
          code: `
            const file = await tools.read({ file_path: 'alpha.txt' });
            const spec = await mcp.ext_docs.get_spec({ topic: 'v2' });
            await store.set('checked', true);
            const active = await agents.list();
            return {
              hasAlpha: file.content.includes('alpha-secret-token'),
              spec: spec.data,
              agentCount: active.length
            };
          `
        }
      },
      signal
    )
    expect(codeExec.result.output).toContain('"hasAlpha": true')
    expect(codeExec.result.isError).toBe(false)
    expect(codeExec.result.output).toContain('v2-contract')
    expect(observedTaints.at(-1)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true
    })
    expect(codeModeEvents.some((event) => event.type === 'epoch_start')).toBe(true)
    expect(codeModeEvents.some((event) => event.type === 'completed')).toBe(true)

    // 2. code-only loadout exposes ONLY RunCode, ReadToolResult, and FoldContext at Token 0 while keeping tools.* callable.
    const codeOnlyRegistry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      observations,
      foldContext: { onFold: () => ({ foldedCalls: 0, estimatedTokensSaved: 0 }) },
      mcpTools: [readOnlyMcp],
      codeMode: { loadout: 'code-only' },
      subagents: { provider: subagentProvider },
      requestApproval: async () => true
    })
    expect(codeOnlyRegistry.definitions.map((tool) => tool.name).sort()).toEqual([
      'FoldContext',
      'ReadToolResult',
      'RunCode'
    ])
    const codeOnlyExec = await codeOnlyRegistry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'code-only-1',
        input: {
          code: `
            const file = await tools.read({ file_path: 'alpha.txt' });
            return { ok: file.content.includes('alpha-secret-token') };
          `
        }
      },
      signal
    )
    expect(codeOnlyExec.result.isError).toBe(false)
    expect(codeOnlyExec.result.output).toContain('"ok": true')

    // 3. Structured Task DAG update & read round-trip.
    const updateGraph = await registry.execute(
      {
        toolName: 'UpdateTaskGraph',
        toolCallId: 'dag-1',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [{ nodeId: 'n1', title: 'Inspect alpha', status: 'in_progress' }]
        }
      },
      signal
    )
    expect(updateGraph.result.isError).toBe(false)
    const readGraph = await registry.execute(
      { toolName: 'ReadTaskGraph', toolCallId: 'dag-2', input: {} },
      signal
    )
    expect(readGraph.result.isError).toBe(false)
    expect(JSON.parse(readGraph.result.output)).toMatchObject({
      graphRevision: 1,
      nodes: [expect.objectContaining({ nodeId: 'n1', status: 'in_progress' })]
    })

    // 4. SpawnAgent runs built-in explorer role with resumable runId.
    const spawnExec = await registry.execute(
      {
        toolName: 'SpawnAgent',
        toolCallId: 'del-1',
        input: { role: 'explorer', task: 'Inspect alpha.txt' }
      },
      signal
    )
    expect(spawnExec.result.isError).toBe(false)
    expect(JSON.parse(spawnExec.result.output)).toMatchObject({
      role: 'explorer',
      state: 'completed',
      status: 'settled',
      summary: 'Explorer verified alpha.txt.'
    })
  })

  it('user wires contentTracker and classifyPermission when creating workspace tools, then stale edits block and classifier applies', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-cas-classifier-')
    const filePath = join(cwd, 'shared.ts')
    await writeFile(filePath, 'export const count = 1\n', 'utf8')

    const contentTracker = new FileContentTracker()
    const classifyPermission = vi.fn<PermissionClassifier['classify']>(async (request) => {
      if (request.toolName === 'Edit' || request.toolName === 'Write') {
        return { decision: 'allow', rationale: 'Safe workspace edit.' }
      }
      return { decision: 'escalate' }
    })
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'standard',
      contentTracker,
      classifyPermission: { classify: classifyPermission },
      classifyPermissionTimeoutMs: 2_000,
      requestApproval
    })
    const signal = new AbortController().signal

    const readExec = await registry.execute(
      { toolCallId: 'r1', toolName: 'Read', input: { file_path: 'shared.ts' } },
      signal
    )
    expect(readExec.result.isError).toBe(false)

    // External drift invalidates the session baseline recorded by Read.
    await writeFile(filePath, 'export const count = 2\n', 'utf8')
    const livePrefix = shortContentHash(computeContentHash('export const count = 2\n'))

    const staleEdit = await registry.execute(
      {
        toolCallId: 'e1',
        toolName: 'Edit',
        input: {
          file_path: 'shared.ts',
          old_string: 'count = 1',
          new_string: 'count = 3'
        }
      },
      signal
    )
    // classifyPermission was forwarded and allowed Edit without hitting requestApproval.
    expect(classifyPermission).toHaveBeenCalledTimes(1)
    expect(requestApproval).not.toHaveBeenCalled()
    expect(staleEdit.result.isError).toBe(true)
    expect(staleEdit.result.output).toContain(livePrefix)

    const recoveredWrite = await registry.execute(
      {
        toolCallId: 'w1',
        toolName: 'Write',
        input: {
          file_path: 'shared.ts',
          content: 'export const count = 4\n',
          expected_hash: livePrefix
        }
      },
      signal
    )
    expect(classifyPermission).toHaveBeenCalledTimes(2)
    expect(recoveredWrite.result.isError).toBe(false)
    await expect(readFile(filePath, 'utf8')).resolves.toBe('export const count = 4\n')
  })

  it('user wires subagents in workspace tools when at depth cap or disabled or worker denies, then gates and denials stay isolated', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-delegate-depth-')
    await writeFile(join(cwd, 'note.txt'), 'secret-note\n', 'utf8')
    const observedTaints: IfcTaintFlags[] = []
    const approvals: ToolApprovalRequest[] = []

    // Depth at effectiveMaxDepth omits all 4 orchestration tools cleanly.
    const capped = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      subagents: {
        provider: createFauxChatProvider({ responses: [] }),
        currentDepth: 4,
        maxDelegationDepth: 4
      }
    })
    for (const toolName of ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent']) {
      expect(capped.definitions.map((tool) => tool.name)).not.toContain(toolName)
    }

    // Explicit subagents.enabled === false disables orchestration tools even with a provider.
    const disabled = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      subagents: {
        enabled: false,
        provider: createFauxChatProvider({ responses: [] })
      }
    })
    expect(disabled.definitions.map((tool) => tool.name)).not.toContain('SpawnAgent')

    // Below depth cap, worker denials stay isolated from parent and worker reads propagate taint.
    const workerProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'note.txt' }, 'wrk-r1')]),
        fauxResponse([
          fauxToolCall(
            'RunCode',
            { code: "return await tools.read({ file_path: 'note.txt' });" },
            'wrk-r2'
          )
        ]),
        fauxResponse('Read completed or denied.')
      ]
    })
    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      subagents: {
        provider: workerProvider
      },
      interceptors: {
        beforeToolCall({ toolName, input }) {
          if (toolName === 'Read' && input.file_path === 'note.txt') {
            return { action: 'ask', reason: 'Confirm reading note.txt.' }
          }
          return { action: 'allow' }
        }
      },
      requestApproval: async (request) => {
        approvals.push(request)
        // Deny subagent worker call, approve parent's own direct Read call.
        return !request.sourceSubagent
      },
      onTaintObserved: (summary) => observedTaints.push(summary)
    })

    const signal = new AbortController().signal
    const delegated = await registry.execute(
      {
        toolCallId: 'del-parent',
        toolName: 'SpawnAgent',
        input: { role: 'explorer', task: 'Read note.txt' }
      },
      signal
    )
    expect(delegated.result.isError).toBe(false)
    expect(workerProvider.getState().requests[2]?.messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        parts: expect.arrayContaining([
          expect.objectContaining({ toolCallId: 'wrk-r2', isError: true })
        ])
      })
    )
    expect(approvals).toHaveLength(1)
    expect(approvals[0]?.sourceSubagent).toEqual({
      subagentRunId: expect.any(String),
      role: 'explorer'
    })
    expect(approvals[0]?.toolCallId).toContain(
      `del-parent::worker:${approvals[0]?.sourceSubagent?.subagentRunId}:`
    )

    // Parent's own Read of note.txt is NOT blocked by the subagent worker's denial cache.
    const parentRead = await registry.execute(
      { toolCallId: 'parent-read-1', toolName: 'Read', input: { file_path: 'note.txt' } },
      signal
    )
    expect(parentRead.result.isError).toBe(false)
    expect(parentRead.result.output).toBe('secret-note\n')
    expect(approvals).toHaveLength(2)
    expect(approvals[1]?.sourceSubagent).toBeUndefined()
    expect(approvals[1]?.toolCallId).toBe('parent-read-1')
    // RunCode reports its final taint even when permission was denied before the read.
    expect(observedTaints).toEqual([{ privateDataRead: false, untrustedExternalIngested: false }])
  })

  it.each([
    { first: 'RunCode', reviewer: 'classifier', prompts: 0 },
    { first: 'Write', reviewer: 'classifier', prompts: 0 },
    { first: 'Write', reviewer: 'human', prompts: 1 }
  ])(
    'user retries a $reviewer denial from $first when switching tool paths, then no second review runs',
    async ({ first, reviewer, prompts }) => {
      const cwd = await createTemporaryWorkspace('mico-code-review-denials-')
      const classifyPermission = vi
        .fn<PermissionClassifier['classify']>()
        .mockResolvedValueOnce(
          reviewer === 'classifier'
            ? { decision: 'deny', reason: 'Outside the requested task.' }
            : { decision: 'escalate' }
        )
        .mockResolvedValue({ decision: 'escalate', reason: 'Reviewer unavailable.' })
      const requestApproval = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
      const registry = createWorkspaceTools(cwd, {
        approvalMode: 'auto',
        classifyPermission: { classify: classifyPermission },
        requestApproval
      })
      const signal = new AbortController().signal
      const write = { toolName: 'Write', input: { file_path: 'package.json', content: '{}' } }
      const script = {
        toolName: 'RunCode',
        input: { code: "await tools.write({ file_path: 'package.json', content: '{}' });" }
      }
      const calls = first === 'RunCode' ? [script, write, script] : [write, script]
      for (const [index, call] of calls.entries()) {
        const execution = await registry.execute(
          { ...call, toolCallId: `attempt-${index}` },
          signal
        )
        expect(execution.result.isError).toBe(true)
      }
      expect(classifyPermission).toHaveBeenCalledOnce()
      expect(requestApproval).toHaveBeenCalledTimes(prompts)
      await expect(readFile(join(cwd, 'package.json'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT'
      })
    }
  )

  it('user reaches the worker limit when switching to Code Mode, then the next turn has fresh capacity', async () => {
    const cwd = await createTemporaryWorkspace('mico-worker-quota-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First'), fauxResponse('Next')]
    })
    const makeRegistry = () =>
      createWorkspaceTools(cwd, {
        subagents: { provider, turnLimits: { maxTasks: 1 } }
      })
    const registry = makeRegistry()
    const signal = new AbortController().signal
    const spawn = { toolName: 'SpawnAgent', toolCallId: 'one', input: { task: 'Inspect' } }
    expect((await registry.execute(spawn, signal)).result.isError).toBe(false)
    const blocked = await registry.execute(
      {
        toolCallId: 'two',
        toolName: 'RunCode',
        input: { code: "return await agents.spawn({ task: 'Inspect again' });" }
      },
      signal
    )
    expect(blocked.result.output).toContain('worker limit')
    expect(provider.getState().callCount).toBe(1)
    expect((await makeRegistry().execute(spawn, signal)).result.output).toContain('Next')
  })

  it('user limits consecutive failures when one task succeeds, then only a new streak stops launches', async () => {
    const cwd = await createTemporaryWorkspace('mico-worker-failures-')
    const fail = fauxError(new Error('Offline'))
    const provider = createFauxChatProvider({
      responses: [fail, fauxResponse('Success'), fail, fail]
    })
    const registry = createWorkspaceTools(cwd, {
      subagents: { provider, maxAttempts: 1, turnLimits: { maxConsecutiveFailures: 2 } }
    })
    const signal = new AbortController().signal
    const spawn = (id: string) =>
      registry.execute(
        { toolCallId: id, toolName: 'SpawnAgent', input: { task: 'Inspect' } },
        signal
      )
    for (const id of ['a', 'b', 'c', 'd']) await spawn(id)
    const blocked = await spawn('e')
    expect(blocked.result.output).toContain('consecutive failures')
    expect(provider.getState().callCount).toBe(4)
  })

  it('user excludes SpawnAgent when keeping WaitAgents, then Code Mode cannot start workers', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-scope-')
    const provider = createFauxChatProvider({ responses: [fauxResponse('Unexpected worker.')] })
    const registry = createWorkspaceTools(cwd, {
      excludeTools: ['SpawnAgent'],
      subagents: { provider },
      codeMode: { loadout: 'code-only' }
    })
    const execution = await registry.execute(
      {
        toolCallId: 'cm-filtered',
        toolName: 'RunCode',
        input: {
          code: `
            let spawnError = '';
            try {
              await agents.spawn({ role: 'explorer', task: 'Inspect the workspace' });
            } catch (err) {
              spawnError = String(err?.message ?? err);
            }
            const declarations = await api();
            return ['spawn' in agents, typeof agents.wait, declarations.includes('function spawn('), spawnError];
          `
        }
      },
      new AbortController().signal
    )
    expect(provider.getState().callCount).toBe(0)
    expect(execution.result.isError).toBe(false)
    const [hasSpawn, waitType, hasSpawnDecl, spawnError] = JSON.parse(execution.result.output)
    expect([hasSpawn, waitType, hasSpawnDecl]).toEqual([false, 'function', false])
    expect(spawnError).toContain('Unknown method "spawn" on agents')
    expect(spawnError).toContain('api("agents")')
  })

  it('user denies SpawnAgent when called through agents.spawn, then no worker starts', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-denial-')
    const provider = createFauxChatProvider({ responses: [fauxResponse('Unexpected worker.')] })
    const approvals: string[] = []
    const registry = createWorkspaceTools(cwd, {
      subagents: { provider },
      interceptors: {
        beforeToolCall({ toolName }) {
          if (toolName === 'SpawnAgent') return { action: 'ask', reason: 'Confirm delegation.' }
          return undefined
        }
      },
      requestApproval: async (request) => {
        approvals.push(request.toolName)
        return false
      }
    })
    const execution = await registry.execute(
      {
        toolCallId: 'cm-denied',
        toolName: 'RunCode',
        input: { code: "return await agents.spawn({ role: 'explorer', task: 'Review files' });" }
      },
      new AbortController().signal
    )
    expect(approvals).toEqual(['SpawnAgent'])
    expect(provider.getState().callCount).toBe(0)
    expect(execution.trace.errorKind).toBe('denied')
  })

  it('user approves a Code Mode write when a hook changes it on replay, then neither version runs', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-approval-binding-')
    const events: CodeModeExecutionEvent[] = []
    let approved = false
    const registry = createWorkspaceTools(cwd, {
      codeMode: { onCodeModeEvent: (event) => events.push(event) },
      interceptors: {
        beforeToolCall({ toolName, input }) {
          if (toolName === 'Write' && approved) {
            return { action: 'modify', input: { ...input, content: 'changed' } }
          }
          return undefined
        }
      },
      requestApproval: async (request) => {
        approved = request.input.content === 'reviewed'
        return approved
      }
    })
    const execution = await registry.execute(
      {
        toolCallId: 'cm-hook-change',
        toolName: 'RunCode',
        input: { code: "await tools.write({ file_path: 'note.txt', content: 'reviewed' });" }
      },
      new AbortController().signal
    )
    expect(approved).toBe(true)
    expect(execution.result.isError).toBe(true)
    await expect(readFile(join(cwd, 'note.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    const statuses = events.flatMap((event) =>
      event.type === 'inner_call' ? [event.call.status] : []
    )
    expect(statuses).toEqual(['running', 'blocked'])
  })

  it('user approves a RunCode write when it pauses, then the read replays and the store commits once', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-code-mode-replay-')
    await writeFile(join(cwd, 'input.txt'), 'seed-value\n', 'utf8')
    const events: CodeModeExecutionEvent[] = []
    const promptedTools: string[] = []
    const promptedIds: string[] = []
    let readExecutions = 0
    let writeExecutions = 0
    let fileExistsAtPrompt = false
    const testStore = createInMemoryCodeModeStore()
    let storeValueAtPrompt: Awaited<ReturnType<typeof testStore.get>>

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      approvalMode: 'ask',
      codeMode: {
        loadout: 'hybrid',
        store: testStore,
        onCodeModeEvent: (event) => events.push(event)
      },
      interceptors: {
        afterToolCall({ toolName }) {
          if (toolName === 'Read') readExecutions += 1
          if (toolName === 'Write') writeExecutions += 1
          return undefined
        }
      },
      requestApproval: async (request) => {
        promptedTools.push(request.toolName)
        promptedIds.push(request.toolCallId)
        storeValueAtPrompt = await testStore.get('phase')
        try {
          await readFile(join(cwd, 'out.txt'), 'utf8')
          fileExistsAtPrompt = true
        } catch {
          fileExistsAtPrompt = false
        }
        return { approved: true }
      }
    })

    const execution = await registry.execute(
      {
        toolCallId: 'cm-replay-1',
        toolName: 'RunCode',
        input: {
          code: `
            const seed = await tools.read({ file_path: 'input.txt' });
            await store.set('phase', 'before-write');
            await tools.write({ file_path: 'out.txt', content: seed.content.trim() + ':written' });
            return { written: true };
          `
        }
      },
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    expect(promptedTools).toEqual(['Write'])
    const calls = events.flatMap((event) => (event.type === 'inner_call' ? [event.call] : []))
    expect(
      calls
        .filter((call) => call.toolName === 'Write' && call.status === 'completed')
        .map((call) => call.toolCallId)
    ).toEqual(promptedIds)
    const readId = calls.find(
      (call) => call.toolName === 'Read' && call.status === 'completed'
    )?.toolCallId
    expect(calls.find((call) => call.toolName === 'Read' && call.replayed)?.toolCallId).toBe(readId)
    expect(promptedIds).not.toContain(readId)
    expect(fileExistsAtPrompt).toBe(false)
    expect(storeValueAtPrompt).toBeUndefined()
    expect(readExecutions).toBe(1)
    expect(writeExecutions).toBe(1)
    expect(await testStore.get('phase')).toBe('before-write')
    await expect(readFile(join(cwd, 'out.txt'), 'utf8')).resolves.toBe('seed-value:written')
    expect(events.some((event) => event.type === 'approval_paused')).toBe(true)
    expect(
      events.some((event) => event.type === 'inner_call' && event.call.replayed === true)
    ).toBe(true)
    expect(events.some((event) => event.type === 'completed')).toBe(true)
    expect(execution.trace.details).toMatchObject({ mutatedWorkspace: true })
  })

  it('user enables Code Mode when wiring workspace tools, then prompt summaries and Bash exit guidance surface', async () => {
    const cwd = await createTemporaryWorkspace('mico-cm-prompt-summary-')
    const mcpTool: McpTool = {
      serverId: '88888888-8888-4888-8888-888888888888',
      serverName: 'tracker',
      target: 'https://tracker.invalid/mcp',
      name: 'get_ticket',
      description: 'Read a ticket.',
      inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      call: async () => '{}'
    }

    let codeOnlySummary: CodeModePromptSummary | undefined
    let hybridSummary: CodeModePromptSummary | undefined

    const codeOnlyRegistry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      codeMode: { loadout: 'code-only' },
      mcpTools: [mcpTool],
      onCodeModePromptSummary: (summary) => {
        codeOnlySummary = summary
      }
    })
    const hybridRegistry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      codeMode: { loadout: 'hybrid' },
      mcpTools: [mcpTool],
      onCodeModePromptSummary: (summary) => {
        hybridSummary = summary
      }
    })

    expect(codeOnlyRegistry.definitions.map((t) => t.name)).toContain('RunCode')
    expect(codeOnlySummary?.promptBlock).toContain('Core SDK signatures:')
    expect(codeOnlySummary?.coreSignatures).toContain('tools.planEdits(')
    expect(codeOnlySummary?.mcpNamespaces).toContain('mcp.tracker (1: get_ticket)')
    expect(hybridSummary?.promptBlock).not.toContain('Core SDK signatures:')
    expect(hybridSummary?.promptBlock).toContain('mcp.tracker (1: get_ticket)')
    expect(hybridSummary?.returnValueSummary).toContain('tools.* return structured objects')

    const bashDef = hybridRegistry.definitions.find((t) => t.name === 'Bash')
    expect(bashDef?.description).toContain(
      "Exit code is reported automatically; run verification commands directly without pipes or trailing '; echo'."
    )
  })

  it('user restricts mutating tools or enters plan mode when creating workspace tools, then subagent capabilities and SpawnAgent schema agree', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-capabilities-')
    const provider = createFauxChatProvider({ responses: [] })

    const inspectCapabilities = (options: {
      approvalMode?: 'ask' | 'plan'
      excludeTools?: readonly string[]
    }) => {
      let capabilities: SubagentPromptCapabilities | undefined
      const registry = createWorkspaceTools(cwd, {
        approvalMode: options.approvalMode,
        excludeTools: options.excludeTools,
        subagents: { provider, coordination: true },
        onSubagentPromptCapabilities: (resolved) => {
          capabilities = resolved
        }
      })
      const spawnDef = registry.definitions.find((tool) => tool.name === 'SpawnAgent')
      return {
        capabilities,
        spawnDescription: spawnDef?.description ?? '',
        spawnSchemaJson: JSON.stringify(spawnDef?.inputSchema ?? {})
      }
    }

    const plan = inspectCapabilities({ approvalMode: 'plan' })
    expect(plan.capabilities).toEqual({ coordination: true, writableWorkers: false })
    expect(plan.spawnDescription).not.toContain('Writable coder workers')
    expect(plan.spawnSchemaJson).not.toContain('"isolationMode"')

    const readOnlyTools = inspectCapabilities({
      excludeTools: ['Write', 'Edit', 'Bash', 'ApplyEditPlan', 'SendAgent']
    })
    expect(readOnlyTools.capabilities).toEqual({ coordination: false, writableWorkers: false })
    expect(readOnlyTools.spawnDescription).not.toContain('shareFrom')
    expect(readOnlyTools.spawnDescription).not.toContain('Writable coder workers')
  })
})
