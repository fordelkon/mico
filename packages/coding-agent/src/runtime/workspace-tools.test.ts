import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { TurnObservations } from '../context/observations'
import { defineAgentTool, registerTool } from '../tools/contract'
import {
  FileContentTracker,
  computeContentHash,
  shortContentHash
} from '../tools/filesystem/file-content-tracker'
import type { FoldContextOutcome, FoldContextRequest } from '../tools/fold-context-tool'
import type { McpTool } from '../tools/mcp-tools'
import type { ClassifyPermissionFn } from '../governance/policy'
import { createInMemoryTaskGraphStore } from '../tools/task-graph-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import type { ProgramTaintSummary } from '../tools/code-mode/tool-program'
import { createWorkspaceTools } from './workspace-tools'

describe('createWorkspaceTools', () => {
  afterEach(() => removeTemporaryPaths())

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

  it('user enables RunToolProgram ecosystem, RunCodeProgram, DelegateTask, and TaskGraph when creating tools, then all wire end-to-end', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tier23-')
    await writeFile(join(cwd, 'alpha.txt'), 'alpha-secret-token\n', 'utf8')
    const observations = new TurnObservations()
    const taskGraphStore = createInMemoryTaskGraphStore()
    const observedTaints: ProgramTaintSummary[] = []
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
      responses: [fauxResponse('Explorer verified alpha.txt.')]
    })

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      observations,
      mcpTools: [readOnlyMcp],
      taskGraphStore,
      codeMode: { enabled: true },
      delegateTask: {
        enabled: true,
        provider: subagentProvider
      },
      onProgramTaintObserved: (summary) => observedTaints.push(summary),
      requestApproval: async () => true
    })

    const toolNames = registry.definitions.map((tool) => tool.name)
    expect(toolNames).toContain('RunToolProgram')
    expect(toolNames).toContain('RunCodeProgram')
    expect(toolNames).toContain('ReadTaskGraph')
    expect(toolNames).toContain('UpdateTaskGraph')
    expect(toolNames).toContain('DelegateTask')

    const signal = new AbortController().signal

    // 1. RunToolProgram read-only ecosystem: Read + read-only idempotent CallMcpTool + taint sync.
    const progExec = await registry.execute(
      {
        toolName: 'RunToolProgram',
        toolCallId: 'prog-1',
        input: {
          steps: [
            { tool: 'Read', input: { file_path: 'alpha.txt' } },
            {
              tool: 'CallMcpTool',
              input: {
                serverId: readOnlyMcp.serverId,
                tool: readOnlyMcp.name,
                arguments: { topic: 'v2' }
              }
            }
          ]
        }
      },
      signal
    )
    expect(progExec.result.isError).toBe(false)
    expect(progExec.result.output).toContain('v2-contract')
    expect(observedTaints.at(-1)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true
    })

    // 2. RunCodeProgram executes inside QuickJS-WASM and calls ws.read through ToolRegistry.
    const codeExec = await registry.execute(
      {
        toolName: 'RunCodeProgram',
        toolCallId: 'code-1',
        input: {
          code: `
            const text = await ws.read({ file_path: 'alpha.txt' });
            return { hasAlpha: text.includes('alpha-secret-token') };
          `
        }
      },
      signal
    )
    expect(codeExec.result.isError).toBe(false)
    expect(codeExec.result.output).toContain('"hasAlpha": true')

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

    // 4. DelegateTask runs built-in explorer role with resumable workerId.
    const delegateExec = await registry.execute(
      {
        toolName: 'DelegateTask',
        toolCallId: 'del-1',
        input: { role: 'explorer', task: 'Inspect alpha.txt' }
      },
      signal
    )
    expect(delegateExec.result.isError).toBe(false)
    expect(JSON.parse(delegateExec.result.output)).toMatchObject({
      role: 'explorer',
      status: 'completed',
      summary: 'Explorer verified alpha.txt.'
    })
  })

  it('user wires contentTracker and classifyPermission when creating workspace tools, then stale edits block and classifier applies', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-cas-classifier-')
    const filePath = join(cwd, 'shared.ts')
    await writeFile(filePath, 'export const count = 1\n', 'utf8')

    const contentTracker = new FileContentTracker()
    const classifyPermission = vi.fn<ClassifyPermissionFn>(async (request) => {
      if (request.toolName === 'Edit' || request.toolName === 'Write') {
        return { decision: 'allow', rationale: 'Safe workspace edit.' }
      }
      return { decision: 'escalate' }
    })
    const requestApproval = vi.fn<() => Promise<boolean>>(async () => false)

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'standard',
      contentTracker,
      classifyPermission,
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

  it('user wires DelegateTask in workspace tools when at depth cap or worker denies, then depth gates and denials stay isolated', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-delegate-depth-')
    await writeFile(join(cwd, 'note.txt'), 'secret-note\n', 'utf8')
    const observedTaints: ProgramTaintSummary[] = []
    const approvalCallIds: string[] = []

    // Depth at effectiveMaxDepth omits DelegateTask cleanly.
    const capped = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      delegateTask: {
        enabled: true,
        provider: createFauxChatProvider({ responses: [] }),
        currentDepth: 4,
        maxDelegationDepth: 4
      }
    })
    expect(capped.definitions.map((tool) => tool.name)).not.toContain('DelegateTask')

    // Below depth cap, worker denials stay isolated from parent and worker reads propagate taint.
    const workerProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'note.txt' }, 'wrk-r1')]),
        fauxResponse('Read completed or denied.')
      ]
    })
    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'full',
      delegateTask: {
        enabled: true,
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
        approvalCallIds.push(request.toolCallId)
        // Deny subagent worker call, approve parent's own direct Read call.
        return !request.toolCallId.includes('::worker:')
      },
      onProgramTaintObserved: (summary) => observedTaints.push(summary)
    })

    const signal = new AbortController().signal
    const delegated = await registry.execute(
      {
        toolCallId: 'del-parent',
        toolName: 'DelegateTask',
        input: { role: 'explorer', task: 'Read note.txt' }
      },
      signal
    )
    expect(delegated.result.isError).toBe(false)
    expect(approvalCallIds[0]).toMatch(/^del-parent::worker:/)

    // Parent's own Read of note.txt is NOT blocked by the subagent worker's denial cache.
    const parentRead = await registry.execute(
      { toolCallId: 'parent-read-1', toolName: 'Read', input: { file_path: 'note.txt' } },
      signal
    )
    expect(parentRead.result.isError).toBe(false)
    expect(parentRead.result.output).toBe('secret-note\n')
    expect(approvalCallIds).toHaveLength(2)
    expect(approvalCallIds[1]).toBe('parent-read-1')
    expect(observedTaints).toEqual([])
  })
})
