import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { TurnObservations } from '../context/observations'
import { defineAgentTool, registerTool } from './contract'
import type { FoldContextOutcome, FoldContextRequest } from './fold-context-tool'
import type { McpTool } from './mcp-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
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
})
