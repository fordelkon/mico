import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonObject } from '@mico/ai-providers'
import { parseToolTracePayload, toStoredToolTrace } from '../presentation/tool-trace-presentation'
import { McpCallResultSchema, McpSearchResultsSchema } from '../contracts/mcp'
import type { McpTool } from './mcp-tools'
import type { ToolPermissionOptions } from './permissions'
import { createWorkspaceTools } from './workspace-tools'

const entry = {
  serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
  serverName: 'Issue tracker',
  target: 'https://example.org/mcp',
  name: 'add_comment',
  description: 'Write a comment on an issue.',
  inputSchema: { type: 'object', required: ['issue'] },
  call: vi.fn<McpTool['call']>()
} satisfies McpTool

const comment = {
  toolName: 'CallMcpTool',
  toolCallId: 'add-comment',
  input: { serverId: entry.serverId, tool: entry.name, arguments: { issue: 31, text: 'Ready' } }
}

afterEach(() => {
  entry.call.mockReset()
})

describe('MCP tools', () => {
  it('user searches by tool name when descriptions also match, then the exact tool appears first', async () => {
    const others = Array.from({ length: 3 }, (_, index) => ({
      ...entry,
      name: 'lookup_' + index,
      description: 'See also add_comment.',
      inputSchema: { type: 'object', description: 'a'.repeat(15000) }
    }))
    const registry = createWorkspaceTools('/project', { mcpTools: [...others, entry] })
    const { result } = await registry.execute(
      { toolName: 'SearchMcpTools', toolCallId: 'find', input: { query: 'ADD_COMMENT' } },
      new AbortController().signal
    )
    const page = McpSearchResultsSchema.parse(JSON.parse(result.output))
    expect(page.tools[0].name).toBe('add_comment')
    expect(page.nextOffset).toBeDefined()
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user searches a large catalog when names match, then pages preserve schemas without calling a server', async () => {
    const tools = Array.from({ length: 4 }, (_, index) => ({
      ...entry,
      name: 'lookup_' + index,
      inputSchema: { type: 'object', description: 'a'.repeat(15000) }
    }))
    const registry = createWorkspaceTools('/project', { mcpTools: [...tools, entry] })
    const search = async (offset: number) => {
      const { result } = await registry.execute(
        { toolName: 'SearchMcpTools', toolCallId: 'search', input: { query: 'LOOKUP', offset } },
        new AbortController().signal
      )
      expect(result.isError).toBe(false)
      expect(result.output).not.toContain(entry.target)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024)
      return McpSearchResultsSchema.parse(JSON.parse(result.output))
    }
    const page = await search(0)
    expect(page.nextOffset).toBe(2)
    const last = await search(page.nextOffset!)
    expect(last.nextOffset).toBeUndefined()
    expect(
      [...page.tools, ...last.tools].map(({ name, inputSchema }) => ({ name, inputSchema }))
    ).toEqual(tools.map(({ name, inputSchema }) => ({ name, inputSchema })))
    expect(entry.call).not.toHaveBeenCalled()
  })

  it.each(['default', 'acceptEdits'] as const)(
    'user declines an MCP action when using %s mode, then an identical request cannot call the server',
    async (permissionMode) => {
      const requestApproval = vi
        .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
        .mockResolvedValue(false)
      const registry = createWorkspaceTools('/project', {
        mcpTools: [entry],
        requestApproval,
        permissionMode
      })
      const denied = await registry.executeBatch(
        [comment, { ...comment, toolCallId: 'again' }],
        new AbortController().signal
      )
      expect(denied.map(({ result }) => result.isError)).toEqual([true, true])
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(requestApproval.mock.calls[0][0]).toMatchObject({
        input: comment.input,
        mcp: { serverName: entry.serverName, serverId: entry.serverId, target: entry.target },
        reason: expect.stringMatching(/external/i)
      })
      expect(entry.call).not.toHaveBeenCalled()
    }
  )

  it('user receives no prompt when an MCP target is unavailable or malformed, then no call leaves the workspace', async () => {
    const requestApproval = vi
      .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
      .mockResolvedValue(true)
    const registry = createWorkspaceTools('/project', { mcpTools: [entry], requestApproval })
    const invalid: JsonObject[] = [
      { tool: 'not_enabled' },
      { serverId: crypto.randomUUID() },
      { target: 'https://unlisted.example/mcp' },
      { arguments: { issue: '界'.repeat(8192) } }
    ]
    for (const patch of invalid) {
      const { result } = await registry.execute(
        { ...comment, input: { ...comment.input, ...patch } },
        new AbortController().signal
      )
      expect(result.isError).toBe(true)
    }
    const noProject = createWorkspaceTools(null, { mcpTools: [entry], requestApproval })
    expect((await noProject.execute(comment, new AbortController().signal)).result.isError).toBe(
      true
    )
    expect(requestApproval).not.toHaveBeenCalled()
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user stops an approved call when a late response arrives, then the result remains unsettled', async () => {
    const controller = new AbortController()
    const settled = vi.fn<() => void>()
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    entry.call.mockImplementation(async () => {
      controller.abort(new Error('Stopped'))
      return 'Late response'
    })
    await expect(
      registry.execute(comment, controller.signal, undefined, { onExecutionSettled: settled })
    ).rejects.toThrow('Stopped')
    expect(settled).not.toHaveBeenCalled()
  })

  it('user approves a call when the result is large, then replay preserves arguments and a bounded result', async () => {
    const signal = new AbortController().signal
    entry.call.mockResolvedValue('OK' + '🟢'.repeat(16000))
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const { trace, result } = await registry.execute(comment, signal)
    expect(result.isError).toBe(false)
    expect(entry.call).toHaveBeenCalledWith(comment.input.arguments, signal)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024)
    const { trace: saved } = parseToolTracePayload(
      JSON.stringify({ trace: toStoredToolTrace(trace) })
    )
    expect(saved.input).toEqual(comment.input)
    const preview = saved.presentation
    if (preview?.type !== 'read') throw new Error('Missing MCP result.')
    const reply = McpCallResultSchema.parse(JSON.parse(preview.content))
    expect(reply.serverName).toBe(entry.serverName)
    expect(reply.isTruncated).toBe(true)
    expect(reply.text).toMatch(/^OK🟢+$/u)
  })
})
