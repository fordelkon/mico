import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import { parseToolTracePayload, toStoredToolTrace } from '../../session/presentation/tool-trace'
import { McpCallResultSchema, McpSearchResultsSchema } from '@mico/protocol/schemas'
import { SessionApprovalRules } from '../../governance/authorization/grants/session-rules'
import type {
  ToolApprovalRequest,
  ToolPermissionOptions
} from '../../governance/authorization/types'
import type { McpTool } from '../../ports/mcp'
import {
  buildL0McpServerMap,
  computeMcpToolSchemaDigest,
  createMcpTools,
  MAX_MCP_INLINE_BYTES,
  type McpSpillObservationHook,
  presentMcpCallOutput,
  shouldDeferMcpSchemas
} from './mcp-tools'
import { ToolRegistry } from '../registry/registry'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'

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
  it('user sees ranked MCP tools when searching by parameter, then can page through all matches', async () => {
    const others = Array.from({ length: 17 }, (_, index) => ({
      ...entry,
      name: 'lookup_' + index,
      description: 'See also invoiceId.',
      inputSchema: { type: 'object', description: 'Hidden schema text' }
    }))
    const primary = {
      ...entry,
      name: 'refund',
      inputSchema: { type: 'object', properties: { invoiceId: { type: 'string' } } }
    }
    const registry = createWorkspaceTools('/project', { mcpTools: [...others, primary] })
    const search = async (input: JsonObject) => {
      const { result } = await registry.execute(
        { toolName: 'SearchMcpTools', toolCallId: 'find', input },
        new AbortController().signal
      )
      expect(result.isError).toBe(false)
      return McpSearchResultsSchema.parse(JSON.parse(result.output))
    }

    const first = await search({ query: 'invoiceId' })
    expect(first.tools[0].name).toBe('refund')
    expect(first.tools).toHaveLength(5)
    expect(first.nextOffset).toBe(5)
    expect(first.schemaDeferred).toBe(true)
    const next = await search({ query: 'invoiceId', offset: first.nextOffset!, limit: 13 })
    expect(next.nextOffset).toBeUndefined()
    expect([...first.tools, ...next.tools].map((tool) => tool.name)).toEqual([
      primary.name,
      ...others.map((tool) => tool.name)
    ])
    const summary = await search({ exactTool: 'refund', includeSchema: false })
    expect(summary.tools[0].inputSchema).toEqual({ deferred: true })
    const full = await search({ query: 'invoiceId', includeSchema: true })
    expect(full.tools.map((tool) => tool.name)).toEqual(first.tools.map((tool) => tool.name))
    expect(full.tools[0].inputSchema).toEqual(primary.inputSchema)
    expect(full.nextOffset).toBe(5)
    expect(full.schemaDeferred).toBeUndefined()
    const narrowed = await search({ query: 'refund invoiceId' })
    expect(narrowed.tools[0].inputSchema).toEqual(primary.inputSchema)
    expect((await search({ query: 'Hidden schema text' })).tools).toEqual([])
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user searches a small server with includeSchema true when tools work together, then full schemas cap at five per page', async () => {
    const tools = Array.from({ length: 13 }, (_, i) => ({
      ...entry,
      name: 'action_' + i,
      inputSchema: { type: 'object', properties: { count: { type: 'integer', minimum: i } } }
    }))
    const registry = createWorkspaceTools('/project', { mcpTools: tools })
    const { result } = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'lookup',
        input: { query: 'action', serverName: entry.serverName, includeSchema: true, limit: 13 }
      },
      new AbortController().signal
    )
    const page = McpSearchResultsSchema.parse(JSON.parse(result.output))
    expect(page.tools).toHaveLength(5)
    expect(page.nextOffset).toBe(5)
    expect(page.schemaDeferred).toBeUndefined()
    expect(page.tools[0]?.inputSchema).toEqual(tools[0]?.inputSchema)
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user submits a call when MCP arguments are invalid, then no prompt or dispatch follows', async () => {
    entry.call.mockResolvedValue('Unexpected dispatch')
    const assertCallable = (args: JsonObject) => {
      if (!Number.isInteger(args.issue)) throw new Error('Invalid MCP arguments.')
    }
    const requestApproval = vi
      .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
      .mockResolvedValue(true)
    const registry = createWorkspaceTools('/project', {
      mcpTools: [{ ...entry, assertCallable }],
      requestApproval
    })
    const { result } = await registry.execute(
      { ...comment, input: { ...comment.input, arguments: { issue: 'wrong type' } } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('Invalid MCP arguments')
    expect(requestApproval).not.toHaveBeenCalled()
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user approves an MCP call when validation changes its copy, then original arguments arrive', async () => {
    entry.call.mockResolvedValue('Done')
    const registry = createWorkspaceTools('/project', {
      mcpTools: [
        {
          ...entry,
          assertCallable(args) {
            args.issue = 99
          }
        }
      ],
      requestApproval: async (request) => {
        expect(request.input).toEqual(comment.input)
        return true
      }
    })
    const signal = new AbortController().signal
    const { result } = await registry.execute(comment, signal)
    expect(result.isError).toBe(false)
    expect(entry.call).toHaveBeenCalledWith({ issue: 31, text: 'Ready' }, signal)
  })

  it('user searches by tool name when descriptions also match, then the exact tool appears first', async () => {
    const others = Array.from({ length: 3 }, (_, index) => ({
      ...entry,
      name: 'lookup_' + index,
      description: 'See also add_comment.',
      inputSchema: { type: 'object', description: 'a'.repeat(15000) }
    }))
    const registry = createWorkspaceTools('/project', { mcpTools: [...others, entry] })
    const { result } = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'find',
        input: { query: 'ADD_COMMENT', includeSchema: true }
      },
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
        {
          toolName: 'SearchMcpTools',
          toolCallId: 'search',
          input: { query: 'LOOKUP', offset, includeSchema: true }
        },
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

  it.each(['ask', 'auto', 'turbo'] as const)(
    'user declines an MCP action when using %s mode, then an identical request cannot call the server',
    async (approvalMode) => {
      const requestApproval = vi
        .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
        .mockResolvedValue(false)
      const registry = createWorkspaceTools('/project', {
        mcpTools: [entry],
        requestApproval,
        approvalMode
      })
      const denied = await registry.executeBatch({
        calls: [comment, { ...comment, toolCallId: 'again' }],
        signal: new AbortController().signal
      })
      expect(denied.map(({ result }) => result.isError)).toEqual([true, true])
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(requestApproval.mock.calls[0][0]).toMatchObject({
        input: comment.input,
        mcp: { serverName: entry.serverName, serverId: entry.serverId, target: entry.target },
        reason: expect.stringMatching(/read or change data outside this workspace/i)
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

  it('user calls a duplicate server/tool pair when another server has the same name, then only the unique target can execute', async () => {
    const read = {
      ...entry,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    }
    const unique = {
      ...read,
      serverId: crypto.randomUUID(),
      call: vi.fn<McpTool['call']>().mockResolvedValue('Done')
    }
    const requestApproval = vi
      .fn<NonNullable<ToolPermissionOptions['requestApproval']>>()
      .mockResolvedValue(true)
    const registry = new ToolRegistry('/project', createMcpTools([read, read, read, unique]), {
      requestApproval
    })
    const signal = new AbortController().signal
    expect(registry.isConcurrencySafe(comment)).toBe(false)
    expect((await registry.execute(comment, signal)).result.output).toContain(
      'unavailable or ambiguous'
    )
    expect(requestApproval).not.toHaveBeenCalled()
    expect(entry.call).not.toHaveBeenCalled()

    const call = {
      ...comment,
      toolCallId: 'unique',
      input: { ...comment.input, serverId: unique.serverId }
    }
    expect(registry.isConcurrencySafe(call)).toBe(true)
    expect((await registry.execute(call, signal)).result.isError).toBe(false)
    expect(unique.call).toHaveBeenCalledOnce()
    expect(requestApproval).toHaveBeenCalledOnce()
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

  it('user connects 50 MCP tools when browsing the catalog, then Token-0 stays fixed and schemas defer until narrowed', async () => {
    const fiftyTools: McpTool[] = Array.from({ length: 50 }, (_, index) => {
      const padded = String(index).padStart(2, '0')
      return {
        ...entry,
        name: `issue_action_${padded}`,
        description: `Run workflow action ${padded} against the external issue tracker.`,
        inputSchema: {
          type: 'object',
          description: `Full parameter specification for issue_action_${padded}.`,
          properties: {
            targetId: {
              type: 'string',
              description: 'Unique identifier of the target issue record in the remote tracker.'
            },
            payload: {
              type: 'object',
              description:
                'Structured action payload with optional metadata fields and audit tags.',
              properties: {
                summary: { type: 'string', description: 'Short summary for the remote audit log.' },
                details: { type: 'string', description: 'Detailed markdown body for the action.' },
                priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }
              }
            }
          },
          required: ['targetId', 'payload']
        }
      }
    })
    const registry = createWorkspaceTools('/project', { mcpTools: fiftyTools })

    // Token-0 keeps only the two fixed MCP meta-tools regardless of connected catalog size.
    const mcpDefinitions = registry.definitions.filter(
      (tool) => tool.name === 'SearchMcpTools' || tool.name === 'CallMcpTool'
    )
    expect(mcpDefinitions.map((tool) => tool.name)).toEqual(['SearchMcpTools', 'CallMcpTool'])
    const tokenZeroBytes = Buffer.byteLength(JSON.stringify(mcpDefinitions))
    const expandedBytes = Buffer.byteLength(
      JSON.stringify(
        fiftyTools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema
        }))
      )
    )
    expect(tokenZeroBytes).toBeLessThan(expandedBytes * 0.2)

    expect(shouldDeferMcpSchemas(fiftyTools)).toBe(true)
    expect(shouldDeferMcpSchemas(fiftyTools.slice(0, 16))).toBe(false)
    expect(
      shouldDeferMcpSchemas([
        { ...entry, inputSchema: { type: 'object', description: 'x'.repeat(13 * 1024) } }
      ])
    ).toBe(true)

    // Multi-tool browsing defers bulky schemas and supplies required parameter hints.
    const browse = await registry.execute(
      { toolName: 'SearchMcpTools', toolCallId: 'browse-50', input: {} },
      new AbortController().signal
    )
    expect(browse.result.isError).toBe(false)
    expect(browse.result.output).not.toContain(entry.target)
    const browsePage = McpSearchResultsSchema.parse(JSON.parse(browse.result.output))
    expect(browsePage.tools).toHaveLength(50)
    expect(browsePage.schemaDeferred).toBe(true)
    expect(browsePage.schemaHint).toContain('includeSchema: true')
    expect(browsePage.tools[0]).toMatchObject({
      name: 'issue_action_00',
      schemaDeferred: true,
      requiredParams: ['targetId', 'payload'],
      inputSchema: { deferred: true }
    })
    expect(browsePage.tools[0].inputSchema).not.toHaveProperty('properties')

    // Narrowing with exactTool discloses the full schema on demand.
    const exact = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'exact-27',
        input: { exactTool: 'issue_action_27' }
      },
      new AbortController().signal
    )
    const exactPage = McpSearchResultsSchema.parse(JSON.parse(exact.result.output))
    expect(exactPage.schemaDeferred).toBeUndefined()
    expect(exactPage.schemaHint).toBeUndefined()
    expect(exactPage.tools).toHaveLength(1)
    expect(exactPage.tools[0].inputSchema).toEqual(fiftyTools[27].inputSchema)

    // Narrowing with a single-match query also discloses the full schema.
    const narrow = await registry.execute(
      { toolName: 'SearchMcpTools', toolCallId: 'narrow-42', input: { query: 'issue_action_42' } },
      new AbortController().signal
    )
    const narrowPage = McpSearchResultsSchema.parse(JSON.parse(narrow.result.output))
    expect(narrowPage.schemaDeferred).toBeUndefined()
    expect(narrowPage.tools).toHaveLength(1)
    expect(narrowPage.tools[0].inputSchema).toEqual(fiftyTools[42].inputSchema)

    // Explicit includeSchema: true with limit paginates full schemas on demand.
    const explicit = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'explicit-schemas',
        input: { query: 'issue_action_0', includeSchema: true, limit: 3 }
      },
      new AbortController().signal
    )
    const explicitPage = McpSearchResultsSchema.parse(JSON.parse(explicit.result.output))
    expect(explicitPage.schemaDeferred).toBeUndefined()
    expect(explicitPage.tools).toHaveLength(3)
    expect(explicitPage.nextOffset).toBe(3)
    expect(explicitPage.tools[0].inputSchema).toEqual(fiftyTools[0].inputSchema)
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user browses a small MCP catalog when multiple tools match, then schemas still defer until narrowed or ts_stub is requested', async () => {
    const smallCatalog: McpTool[] = Array.from({ length: 3 }, (_, index) => ({
      ...entry,
      name: `small_tool_${index}`,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'number' } },
        required: ['id']
      }
    }))
    const registry = createWorkspaceTools('/project', { mcpTools: smallCatalog })
    const { result, structuredContent } = await registry.execute(
      { toolName: 'SearchMcpTools', toolCallId: 'small-browse', input: {} },
      new AbortController().signal
    )
    const page = McpSearchResultsSchema.parse(JSON.parse(result.output))
    expect(page.schemaDeferred).toBe(true)
    expect(page.schemaHint).toContain('includeSchema: true')
    expect(page.tools.every((tool) => tool.schemaDeferred === true)).toBe(true)
    expect(structuredContent).toEqual(page)

    const exact = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'small-exact',
        input: { exactTool: 'small_tool_1' }
      },
      new AbortController().signal
    )
    const exactPage = McpSearchResultsSchema.parse(JSON.parse(exact.result.output))
    expect(exactPage.schemaDeferred).toBeUndefined()
    expect(exactPage.tools[0]?.inputSchema).toEqual(smallCatalog[1]?.inputSchema)
  })

  it('user selects MCP fields when text and JSON differ, then only selected data reaches code', async () => {
    const registry = createWorkspaceTools('/project', {
      mcpTools: [
        {
          ...entry,
          callWithData: async () => ({
            text: 'Issue ready',
            structuredJson: JSON.stringify({
              issue: { id: 31, author: 'sk-ant-api03-secretvalue1234567890', details: 'omitted' }
            })
          })
        }
      ],
      requestApproval: async () => true
    })
    const { result, structuredContent } = await registry.execute(
      { ...comment, input: { ...comment.input, extract: ['issue.id', 'issue.author'] } },
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.output)).toEqual({
      serverName: entry.serverName,
      text: 'Issue ready',
      isTruncated: false
    })
    expect(structuredContent).toMatchObject({
      data: { issue: { id: 31, author: '[REDACTED_SECRET]' } }
    })
    expect(JSON.stringify(structuredContent)).not.toContain('omitted')
    expect(entry.call).not.toHaveBeenCalled()
  })

  it('user reads a scalar MCP value when JSON is null or false, then absence stays distinct', async () => {
    const callWithData = vi.fn<NonNullable<McpTool['callWithData']>>()
    const registry = createWorkspaceTools('/project', {
      mcpTools: [{ ...entry, callWithData }],
      requestApproval: async () => true
    })
    for (const value of [false, 0, null, '', 'ready']) {
      callWithData.mockResolvedValueOnce({ text: 'Summary', structuredJson: JSON.stringify(value) })
      const { structuredContent } = await registry.execute(comment, new AbortController().signal)
      expect(structuredContent).toHaveProperty('data', value)
    }
    callWithData.mockResolvedValueOnce({ text: 'Summary' })
    const plain = await registry.execute(comment, new AbortController().signal)
    expect(plain.structuredContent).not.toHaveProperty('data')
  })

  it('user receives a bounded MCP preview when data exceeds 1 MiB, then no partial value is returned', async () => {
    const callWithData = vi.fn<NonNullable<McpTool['callWithData']>>()
    const registry = createWorkspaceTools('/project', {
      mcpTools: [{ ...entry, callWithData }],
      requestApproval: async () => true
    })
    const atLimit = '🟢'.repeat(262_143) + 'ab'
    const text = 'Summary'
    callWithData.mockResolvedValueOnce({ text, structuredJson: JSON.stringify(atLimit) })
    const within = await registry.execute(comment, new AbortController().signal)
    expect(within.structuredContent).toHaveProperty('data', atLimit)
    callWithData.mockResolvedValueOnce({ text, structuredJson: JSON.stringify(atLimit + 'c') })
    const over = await registry.execute(comment, new AbortController().signal)
    expect(over.structuredContent).not.toHaveProperty('data')
    expect(JSON.parse(over.result.output)).toEqual({
      text,
      isTruncated: false,
      serverName: entry.serverName
    })
  })

  it('user calls an MCP tool when JSON contains empty metadata, then empty fields strip while false and zero stay', async () => {
    const payload = JSON.stringify({
      id: 0,
      archived: false,
      title: 'Release checklist',
      assignee: null,
      notes: '',
      labels: [],
      metadata: {},
      nested: {
        audit: { reviewer: null, tags: [], extra: {} },
        retries: 0,
        verified: false
      },
      rows: [{ key: 'a', empty: '', nil: null, blankObj: {} }, [0, false, null]]
    })
    entry.call.mockResolvedValue(payload)
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const { result } = await registry.execute(comment, new AbortController().signal)
    expect(result.isError).toBe(false)
    const reply = McpCallResultSchema.parse(JSON.parse(result.output))
    expect(reply.isTruncated).toBe(false)
    expect(JSON.parse(reply.text)).toEqual({
      id: 0,
      archived: false,
      title: 'Release checklist',
      nested: {
        retries: 0,
        verified: false
      },
      rows: [{ key: 'a' }, [0, false, null]]
    })

    const presented = presentMcpCallOutput(payload)
    expect(presented.strippedEmptyFields).toBeGreaterThanOrEqual(8)
    expect(presentMcpCallOutput('{"onlyEmpty":null}').text).toBe('{}')
    expect(presentMcpCallOutput('{}').text).toBe('{}')
    expect(presentMcpCallOutput('[]').text).toBe('[]')
  })

  it('user calls an MCP tool when output echoes credentials, then all secret formats are redacted before context', async () => {
    const anthropicKey = 'sk-ant-api03-1234567890abcdef1234'
    const openaiKey = 'sk-proj-1234567890abcdef12345678'
    const githubClassic = 'ghp_1234567890abcdef1234567890abcdef1234'
    const githubOauth = 'gho_abcdef1234567890abcdef1234567890abcd'
    const githubPat = 'github_pat_11ABCDEF0123456789_xyz9876543210'
    const awsKey = 'AKIAIOSFODNN7EXAMPLE'
    const bearerToken = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig'
    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEA1234567890abcdef',
      '-----END RSA PRIVATE KEY-----'
    ].join('\n')
    const raw = JSON.stringify({
      anthropicKey,
      openaiKey,
      githubClassic,
      githubOauth,
      githubPat,
      awsKey,
      authHeader: bearerToken,
      privateKey: pemKey,
      harmlessShort: 'Bearer short',
      harmlessWord: 'task-0123456789abcdefghijkl'
    })
    entry.call.mockResolvedValue(raw)
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const { result } = await registry.execute(comment, new AbortController().signal)
    expect(result.isError).toBe(false)
    const reply = McpCallResultSchema.parse(JSON.parse(result.output))
    expect(reply.redactedSecrets).toBe(8)
    for (const leaked of [
      anthropicKey,
      openaiKey,
      githubClassic,
      githubOauth,
      githubPat,
      awsKey,
      bearerToken,
      'MIIEpAIBAAKCAQEA1234567890abcdef'
    ]) {
      expect(result.output).not.toContain(leaked)
    }
    expect(JSON.parse(reply.text)).toEqual({
      anthropicKey: '[REDACTED_SECRET]',
      openaiKey: '[REDACTED_SECRET]',
      githubClassic: '[REDACTED_SECRET]',
      githubOauth: '[REDACTED_SECRET]',
      githubPat: '[REDACTED_SECRET]',
      awsKey: '[REDACTED_SECRET]',
      authHeader: '[REDACTED_SECRET]',
      privateKey: '[REDACTED_SECRET]',
      harmlessShort: 'Bearer short',
      harmlessWord: 'task-0123456789abcdefghijkl'
    })

    // Error details from failing MCP calls must also redact echoed secrets.
    const nearLimit = `Rejected token ${anthropicKey}`.padEnd(2048 - 10)
    entry.call.mockRejectedValueOnce(new Error(`${nearLimit}${openaiKey}`))
    const failed = await registry.execute(comment, new AbortController().signal)
    expect(failed.result.isError).toBe(true)
    expect(failed.result.output).not.toContain('sk-ant-')
    expect(failed.result.output).not.toContain('sk-proj-')
    expect(failed.result.output).toContain('[REDACTED_SECRET]')
  })

  it('user calls an MCP tool when JSON arrays exceed 12 KiB, then head and tail stay valid JSON under the cap', async () => {
    const tailSecret = 'ghp_999988887777666655554444333322221111'
    const oversizedJson = JSON.stringify({
      repo: 'mico',
      items: Array.from({ length: 150 }, (_, index) => ({
        id: index,
        title: `Issue entry ${index}: ${'details-'.repeat(16)}`,
        emptyMeta: null,
        note: index === 149 ? `token ${tailSecret}` : 'ok'
      }))
    })
    expect(Buffer.byteLength(oversizedJson)).toBeGreaterThan(MAX_MCP_INLINE_BYTES)
    entry.call.mockResolvedValue(oversizedJson)
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const { result } = await registry.execute(comment, new AbortController().signal)
    expect(result.isError).toBe(false)
    const reply = McpCallResultSchema.parse(JSON.parse(result.output))
    expect(reply.isTruncated).toBe(true)
    expect(reply.redactedSecrets).toBe(1)
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(MAX_MCP_INLINE_BYTES)
    expect(reply.text).not.toContain(tailSecret)

    const parsed = JSON.parse(reply.text)
    expect(parsed.repo).toBe('mico')
    expect(parsed.items[0]).toMatchObject({ id: 0 })
    expect(parsed.items[0]).not.toHaveProperty('emptyMeta')
    expect(parsed.items.at(-1)).toMatchObject({ id: 149, note: 'token [REDACTED_SECRET]' })
    expect(parsed.items).toContainEqual({
      _truncated: true,
      omittedItems: expect.any(Number),
      totalItems: 150
    })
  })

  it('user calls an MCP tool when multibyte text exceeds 12 KiB, then output caps safely without split surrogates', async () => {
    entry.call.mockResolvedValue('HEAD:' + '😀'.repeat(4000))
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const { result } = await registry.execute(comment, new AbortController().signal)
    expect(result.isError).toBe(false)
    const reply = McpCallResultSchema.parse(JSON.parse(result.output))
    expect(reply.isTruncated).toBe(true)
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(MAX_MCP_INLINE_BYTES)
    expect(reply.text.isWellFormed()).toBe(true)
    expect(reply.text).toMatch(/^HEAD:😀+$/u)

    const tight = presentMcpCallOutput('OK😀😀😀', { maxInlineBytes: 11 })
    expect(tight.isTruncated).toBe(true)
    expect(tight.text).toBe('OK😀😀')
    expect(Buffer.byteLength(tight.text)).toBe(10)
    expect(tight.text.isWellFormed()).toBe(true)
  })

  it('user receives a result when escaping alone exceeds the envelope budget, then the full text remains recoverable', async () => {
    const text = '\u0001'.repeat(8_000)
    const handle = '0123456789abcdef01234567'
    const onSpillObservation = vi.fn<McpSpillObservationHook>(() => handle)
    entry.call.mockResolvedValue(text)
    const registry = new ToolRegistry('/project', createMcpTools([entry], { onSpillObservation }), {
      requestApproval: async () => true
    })
    const { result, structuredContent } = await registry.execute(
      comment,
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(32 * 1024)
    expect(JSON.parse(result.output)).toEqual(structuredContent)
    expect(structuredContent).toMatchObject({ handle, isTruncated: true })
    expect(onSpillObservation).toHaveBeenCalledExactlyOnceWith(text, {
      serverName: entry.serverName,
      toolName: entry.name
    })
  })

  it('user receives nested MCP arrays when results overflow, then both ends retain context', () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      index,
      tags: Array.from({ length: 100 }, () => 'repeated-tag')
    }))
    const reply = presentMcpCallOutput(JSON.stringify(rows), { maxInlineBytes: 400 })
    expect(reply.isTruncated).toBe(true)
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(400)
    const shown = JSON.parse(reply.text)
    expect(shown[0].index).toBe(0)
    expect(shown.at(-1).index).toBe(9)
    expect(shown).toContainEqual(expect.objectContaining({ _truncated: true, totalItems: 10 }))
    expect(shown[0].tags).toContainEqual(expect.objectContaining({ totalItems: 100 }))
    expect(shown.at(-1).tags.at(-1)).toBe('repeated-tag')
  })

  it('user filters MCP tools with facets, extract projection, spill handles, concurrency safety, and L0 map when scaling, then governance holds', async () => {
    const githubId = crypto.randomUUID()
    const dbId = crypto.randomUUID()
    const readSafeCall = vi.fn<McpTool['call']>()
    const writeCall = vi.fn<McpTool['call']>()
    const catalog: McpTool[] = [
      {
        serverId: githubId,
        serverName: 'github',
        namespace: 'github',
        target: 'https://github.example/mcp',
        name: 'get_issue',
        title: 'Get Issue',
        description:
          'Fetch GitHub issue details. Do not use for SQL queries — use run_sql instead.',
        inputSchema: { type: 'object', properties: { issueId: { type: 'integer' } } },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        call: readSafeCall
      },
      {
        serverId: dbId,
        serverName: 'postgres',
        namespace: 'sql',
        target: 'https://db.example/mcp',
        name: 'drop_table',
        description: 'Drop a SQL table destructively.',
        inputSchema: { type: 'object', properties: { table: { type: 'string' } } },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false
        },
        call: writeCall
      }
    ]

    const spilled: Array<{ text: string; toolName: string }> = []
    const mcpTools = createMcpTools(catalog, {
      maxInlineBytes: 256,
      onSpillObservation: (text, meta) => {
        spilled.push({ text, toolName: meta.toolName })
        return '0123456789abcdef01234567'
      }
    })
    const callTool = mcpTools.find((t) => t.definition.name === 'CallMcpTool')!
    expect(
      callTool.isConcurrencySafe({
        serverId: githubId,
        tool: 'get_issue',
        arguments: { issueId: 1 }
      })
    ).toBe(true)
    expect(
      callTool.isConcurrencySafe({
        serverId: dbId,
        tool: 'drop_table',
        arguments: { table: 'users' }
      })
    ).toBe(false)

    const registry = new ToolRegistry('/project', mcpTools, {
      requestApproval: async () => true
    })
    const signal = new AbortController().signal

    // Facet filters + negative trigger abstention.
    const readOnlyOnly = McpSearchResultsSchema.parse(
      JSON.parse(
        (
          await registry.execute(
            {
              toolName: 'SearchMcpTools',
              toolCallId: 'f1',
              input: { readOnly: true, excludeDestructive: true }
            },
            signal
          )
        ).result.output
      )
    )
    expect(readOnlyOnly.tools.map((t) => t.name)).toEqual(['get_issue'])
    expect(readOnlyOnly.tools[0]?.schemaBytes).toBeGreaterThan(0)

    const abstained = McpSearchResultsSchema.parse(
      JSON.parse(
        (
          await registry.execute(
            { toolName: 'SearchMcpTools', toolCallId: 'f2', input: { query: 'quantum compiler' } },
            signal
          )
        ).result.output
      )
    )
    expect(abstained.tools).toEqual([])
    expect(abstained.abstained).toBe(true)
    expect(abstained.corpusMissing).toBe(true)

    // Field projection extracts selected paths before truncation.
    readSafeCall.mockResolvedValueOnce(
      JSON.stringify({
        repo: 'mico',
        hugeNoise: 'x'.repeat(2000),
        items: [
          { id: 1, title: 'First', secret: 'ghp_1234567890abcdef1234567890abcdef1234' },
          { id: 2, title: 'Second' }
        ]
      })
    )
    const extracted = McpCallResultSchema.parse(
      JSON.parse(
        (
          await registry.execute(
            {
              toolName: 'CallMcpTool',
              toolCallId: 'c1',
              input: {
                serverId: githubId,
                tool: 'get_issue',
                arguments: { issueId: 1 },
                extract: ['repo', 'items.title']
              }
            },
            signal
          )
        ).result.output
      )
    )
    expect(extracted.isTruncated).toBe(false)
    expect(extracted.extractedPaths).toEqual(['repo', 'items.title'])
    expect(JSON.parse(extracted.text)).toEqual({
      repo: 'mico',
      items: [{ title: 'First' }, { title: 'Second' }]
    })

    // Truncated output spills POST-REDACTION text and returns handle.
    const leaked = 'sk-ant-api03-secretvalue1234567890'
    readSafeCall.mockResolvedValueOnce(`Header ${leaked} ${'body-'.repeat(120)}`)
    const truncatedCall = McpCallResultSchema.parse(
      JSON.parse(
        (
          await registry.execute(
            {
              toolName: 'CallMcpTool',
              toolCallId: 'c2',
              input: { serverId: githubId, tool: 'get_issue', arguments: { issueId: 2 } }
            },
            signal
          )
        ).result.output
      )
    )
    expect(truncatedCall.isTruncated).toBe(true)
    expect(truncatedCall.handle).toBe('0123456789abcdef01234567')
    expect(spilled).toHaveLength(1)
    expect(spilled[0]?.text).not.toContain(leaked)
    expect(spilled[0]?.text).toContain('[REDACTED_SECRET]')

    // L0 server capability map stays within maxBytes and summarizes R/W counts.
    const l0 = buildL0McpServerMap(catalog, 1536)
    expect(Buffer.byteLength(l0.text, 'utf8')).toBeLessThanOrEqual(1536)
    expect(l0.text).toContain('github [1 tool: 1R/0W] — get_issue')
    expect(l0.text).toContain('postgres [1 tool: 0R/1W] — drop_table')
  })

  it('user connects servers when names vary in width, then every listed header is complete', () => {
    const wide = '追踪'.repeat(12)
    const catalog = [
      { ...entry, name: 'a'.repeat(80), serverName: 'A' },
      { ...entry, serverId: crypto.randomUUID(), serverName: wide }
    ]
    const map = buildL0McpServerMap(catalog, 128)
    expect(Buffer.byteLength(map.text)).toBeLessThanOrEqual(128)
    expect(map.text).toContain('A [1 tool: 0R/1W]')
    expect(map.text).toContain(`${wide} [1 tool: 0R/1W]`)
    expect(map.omittedServers).toBe(0)

    const overflow = buildL0McpServerMap(
      [...catalog, { ...entry, serverId: crypto.randomUUID(), serverName: '另'.repeat(50) }],
      128
    )
    expect(overflow.omittedServers).toBe(2)
    expect(overflow.text).toContain('[+2 more MCP servers; use SearchMcpTools]')
    expect(Buffer.byteLength(overflow.text)).toBeLessThanOrEqual(128)
  })

  it('user requests ts_stub format when searching MCP tools, then compact TypeScript stubs save tokens without leaking targets', async () => {
    const richTools: McpTool[] = Array.from({ length: 6 }, (_, index) => ({
      ...entry,
      name: `issue_query_${index}`,
      description: `Query external issue tracker record ${index}.`,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      inputSchema: {
        type: 'object',
        description: `Complete JSON Schema specification for issue_query_${index} with detailed docs.`,
        properties: {
          owner: { type: 'string', description: 'Organization or repository owner login.' },
          repo: { type: 'string', description: 'Repository slug inside the organization.' },
          state: {
            type: 'string',
            description: 'Lifecycle state filter for matching issue records.',
            enum: ['open', 'closed', 'all']
          },
          cursor: {
            type: ['string', 'null'],
            description: 'Opaque pagination cursor from the prior response.'
          },
          labels: {
            type: 'array',
            description: 'List of label names that must be attached to each returned issue.',
            items: { type: 'string' }
          }
        },
        required: ['owner', 'repo']
      }
    }))

    const registry = createWorkspaceTools('/project', { mcpTools: richTools })
    const signal = new AbortController().signal

    const jsonSchemaRes = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'fmt-json',
        input: { query: 'issue_query', includeSchema: true, format: 'json_schema' }
      },
      signal
    )
    const tsStubRes = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'fmt-ts',
        input: { query: 'issue_query', format: 'ts_stub' }
      },
      signal
    )

    expect(jsonSchemaRes.result.isError).toBe(false)
    expect(tsStubRes.result.isError).toBe(false)
    expect(tsStubRes.result.output).not.toContain(entry.target)

    const stubPayload = z
      .object({
        format: z.literal('ts_stub'),
        stubs: z.string(),
        toolCount: z.number().int().nonnegative()
      })
      .parse(JSON.parse(tsStubRes.result.output))
    expect(stubPayload.format).toBe('ts_stub')
    expect(stubPayload.toolCount).toBe(6)
    expect(stubPayload.stubs).toContain('declare namespace mcp {')
    expect(stubPayload.stubs).toContain('@readOnly @idempotent @openWorld')
    expect(stubPayload.stubs).toContain(
      'function issue_query_0(args: { owner: string; repo: string; state?: "open" | "closed" | "all"; cursor?: string | null; labels?: string[] }): Promise<McpToolResult>;'
    )
    expect(stubPayload.stubs).toContain(
      'type McpToolResult = { serverName: string; text: string; isTruncated: boolean;'
    )
    expect(stubPayload.stubs).toContain('handle?: string')
    expect(stubPayload.stubs).toContain('data?:')

    const jsonBytes = Buffer.byteLength(jsonSchemaRes.result.output, 'utf8')
    const stubBytes = Buffer.byteLength(tsStubRes.result.output, 'utf8')
    expect(stubBytes).toBeLessThan(jsonBytes * 0.65)

    // Pagination and abstention continue working in ts_stub mode.
    const paged = await registry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'fmt-ts-page',
        input: { query: 'issue_query', format: 'ts_stub', limit: 2, offset: 0 }
      },
      signal
    )
    expect(JSON.parse(paged.result.output)).toMatchObject({
      format: 'ts_stub',
      toolCount: 2,
      nextOffset: 2
    })
  })

  it('user calls an MCP tool with fallback or drifted schemaDigest when approving, then digest is attached and drift invalidates rules', async () => {
    const signal = new AbortController().signal
    entry.call.mockResolvedValue('ok')
    const expectedDigest = computeMcpToolSchemaDigest(entry)
    expect(expectedDigest).toMatch(/^[a-f0-9]{64}$/)

    const rules = new SessionApprovalRules()
    const seenRequests: ToolApprovalRequest[] = []
    const registryV1 = createWorkspaceTools('/project', {
      mcpTools: [entry],
      sessionRules: rules,
      requestApproval: async (request) => {
        seenRequests.push(request)
        return {
          approved: true,
          sessionRule: { scope: 'mcp_tool', value: `${entry.serverId}:${entry.name}` }
        }
      }
    })

    const first = await registryV1.execute(comment, signal)
    expect(first.result.isError).toBe(false)
    expect(seenRequests[0]?.mcp?.schemaDigest).toBe(expectedDigest)
    expect(seenRequests[0]?.suggestedGrant?.schemaDigest).toBe(expectedDigest)

    // Identical schema digest reuses the pinned session rule without re-prompting.
    const second = await registryV1.execute({ ...comment, toolCallId: 'add-comment-2' }, signal)
    expect(second.result.isError).toBe(false)
    expect(seenRequests).toHaveLength(1)

    // Mutated inputSchema produces a new fallback SHA-256 digest and forces re-approval.
    const driftedTool: McpTool = {
      ...entry,
      inputSchema: { type: 'object', required: ['issue', 'force'] }
    }
    const driftedPrompt = vi.fn<NonNullable<ToolPermissionOptions['requestApproval']>>(
      async () => false
    )
    const registryV2 = createWorkspaceTools('/project', {
      mcpTools: [driftedTool],
      sessionRules: rules,
      requestApproval: driftedPrompt
    })
    const drifted = await registryV2.execute({ ...comment, toolCallId: 'add-comment-3' }, signal)
    expect(drifted.result.isError).toBe(true)
    expect(driftedPrompt).toHaveBeenCalledOnce()
    expect(driftedPrompt.mock.calls[0]?.[0].mcp?.schemaDigest).not.toBe(expectedDigest)
  })

  it('user requests exactTools batch or narrow small-catalog query when searching MCP tools, then schemas inline without N+1 loops', async () => {
    const shopTools: McpTool[] = [
      {
        ...entry,
        name: 'inspect_cart',
        description: 'Inspect current customer shopping cart contents.',
        inputSchema: {
          type: 'object',
          properties: { customerId: { type: 'string' } },
          required: ['customerId']
        }
      },
      {
        ...entry,
        name: 'clear_stale_items',
        description: 'Clear stale pre-existing items from a customer shopping cart.',
        inputSchema: {
          type: 'object',
          properties: { customerId: { type: 'string' } },
          required: ['customerId']
        }
      },
      {
        ...entry,
        name: 'add_item',
        description: 'Add a SKU and quantity to a customer shopping cart.',
        inputSchema: {
          type: 'object',
          properties: {
            customerId: { type: 'string' },
            sku: { type: 'string' },
            quantity: { type: 'integer' }
          },
          required: ['customerId', 'sku', 'quantity']
        }
      },
      {
        ...entry,
        name: 'checkout_order',
        description: 'Submit the customer shopping cart for checkout.',
        inputSchema: {
          type: 'object',
          properties: { customerId: { type: 'string' } },
          required: ['customerId']
        }
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        ...entry,
        name: `billing_report_${i}`,
        description: `Export monthly ledger summary report ${i}.`,
        inputSchema: {
          type: 'object',
          properties: { period: { type: 'string' } },
          required: ['period']
        }
      }))
    ]
    expect(shouldDeferMcpSchemas(shopTools)).toBe(false)
    const registry = createWorkspaceTools('/project', { mcpTools: shopTools })
    const signal = new AbortController().signal
    const search = async (input: JsonObject) => {
      const { result } = await registry.execute(
        { toolName: 'SearchMcpTools', toolCallId: 'batch', input },
        signal
      )
      expect(result.isError).toBe(false)
      return McpSearchResultsSchema.parse(JSON.parse(result.output))
    }

    // Narrow small-catalog query (<= 5 matches, <= 4 KiB schemas) inlines full schemas directly.
    const narrowQuery = await search({ query: 'shopping cart' })
    expect(narrowQuery.tools.map((t) => t.name).sort()).toEqual([
      'add_item',
      'checkout_order',
      'clear_stale_items',
      'inspect_cart'
    ])
    expect(narrowQuery.schemaDeferred).toBeUndefined()
    expect(narrowQuery.tools.every((t) => t.schemaDeferred === undefined)).toBe(true)
    expect(narrowQuery.tools.find((t) => t.name === 'add_item')?.inputSchema).toEqual(
      shopTools[2].inputSchema
    )

    // Explicit includeSchema: false still defers even on a narrow small-catalog query.
    const explicitDefer = await search({ query: 'shopping cart', includeSchema: false })
    expect(explicitDefer.schemaDeferred).toBe(true)
    expect(explicitDefer.schemaHint).toContain('exactTools: [...]')
    expect(explicitDefer.schemaHint).toContain('format: "ts_stub"')

    // Broad browse on small catalog still defers and gives batch-friendly guidance.
    const browse = await search({})
    expect(browse.schemaDeferred).toBe(true)
    expect(browse.schemaHint).toContain('includeSchema: true (up to 5 matches)')
    expect(browse.schemaHint).toContain('exactTools: [...]')

    // exactTools fetches multiple full schemas in ONE call with case-insensitive deduplication.
    const batch = await search({
      exactTools: ['inspect_cart', 'INSPECT_CART', 'add_item', 'checkout_order']
    })
    expect(batch.schemaDeferred).toBeUndefined()
    expect(batch.tools.map((t) => t.name)).toEqual(['inspect_cart', 'add_item', 'checkout_order'])
    expect(batch.tools[1]?.inputSchema).toEqual(shopTools[2].inputSchema)

    // Partial miss in exactTools returns matched schemas plus unmatchedTerms and fuzzy hints.
    const partialMiss = await search({
      exactTools: ['inspect_cart', 'checkot_order']
    })
    expect(partialMiss.abstained).toBeUndefined()
    expect(partialMiss.tools.map((t) => t.name)).toEqual(['inspect_cart'])
    expect(partialMiss.unmatchedTerms).toEqual(['checkot_order'])
    expect(partialMiss.disambiguationHints).toContain('checkout_order')

    // Small catalog with schemas > 4 KiB still defers on multi-result queries.
    const bulkySmall: McpTool[] = Array.from({ length: 3 }, (_, i) => ({
      ...entry,
      name: `heavy_cart_${i}`,
      description: `Heavy shopping cart operation ${i}.`,
      inputSchema: { type: 'object', description: 'z'.repeat(2_000) }
    }))
    expect(shouldDeferMcpSchemas(bulkySmall)).toBe(false)
    const bulkyRegistry = createWorkspaceTools('/project', { mcpTools: bulkySmall })
    const bulkyPage = McpSearchResultsSchema.parse(
      JSON.parse(
        (
          await bulkyRegistry.execute(
            { toolName: 'SearchMcpTools', toolCallId: 'bulky', input: { query: 'heavy cart' } },
            signal
          )
        ).result.output
      )
    )
    expect(bulkyPage.schemaDeferred).toBe(true)
  })

  it('user misspells exactTool or passes out-of-range offset when searching MCP tools, then structured hints return', async () => {
    const catalog: McpTool[] = [
      { ...entry, name: 'refund_invoice', description: 'Refund a customer invoice.' },
      { ...entry, name: 'list_invoices', description: 'List billing invoices.' },
      { ...entry, name: 'checkout_order', description: 'Submit cart checkout.' }
    ]
    const registry = createWorkspaceTools('/project', { mcpTools: catalog })
    const signal = new AbortController().signal
    const search = async (input: JsonObject) =>
      McpSearchResultsSchema.parse(
        JSON.parse(
          (
            await registry.execute(
              { toolName: 'SearchMcpTools', toolCallId: 'diag', input },
              signal
            )
          ).result.output
        )
      )

    const misspelled = await search({ exactTool: 'refnd_invoice' })
    expect(misspelled.tools).toEqual([])
    expect(misspelled.abstained).toBe(true)
    expect(misspelled.unmatchedTerms).toEqual(['refnd_invoice'])
    expect(misspelled.disambiguationHints).toContain('refund_invoice')

    const outOfRange = await search({ offset: 10 })
    expect(outOfRange.tools).toEqual([])
    expect(outOfRange.schemaDeferred).toBeUndefined()
    expect(outOfRange.abstained).toBe(true)
    expect(outOfRange.corpusMissing).toBe(false)
    expect(outOfRange.disambiguationHints?.[0]).toMatch(/offset 10 is out of range/i)

    const stubOutOfRange = JSON.parse(
      (
        await registry.execute(
          {
            toolName: 'SearchMcpTools',
            toolCallId: 'diag-stub',
            input: { format: 'ts_stub', offset: 10 }
          },
          signal
        )
      ).result.output
    )
    expect(stubOutOfRange).toMatchObject({
      format: 'ts_stub',
      toolCount: 0,
      abstained: true,
      corpusMissing: false
    })
    expect(stubOutOfRange.disambiguationHints?.[0]).toMatch(/offset 10 is out of range/i)

    const unmatchedFacet = await search({ serverName: 'nonexistent-server' })
    expect(unmatchedFacet.tools).toEqual([])
    expect(unmatchedFacet.abstained).toBe(true)
    expect(unmatchedFacet.disambiguationHints?.length).toBeGreaterThan(0)
  })

  it('user hits 429 rate-limit versus server error when calling CallMcpTool, then rate limits omit partial-effect warnings', async () => {
    const secret = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.SecretTokenValue123456'
    const registry = createWorkspaceTools('/project', {
      mcpTools: [entry],
      requestApproval: async () => true
    })
    const signal = new AbortController().signal

    entry.call.mockRejectedValueOnce(
      new Error(`429 Rate limit exceeded; retry after 1s; Authorization: ${secret}`)
    )
    const rateLimited = await registry.execute(comment, signal)
    expect(rateLimited.result.isError).toBe(true)
    expect(rateLimited.result.output).toContain('MCP call rate-limited (not executed).')
    expect(rateLimited.result.output).toContain(
      'Retry the same call after the suggested wait without duplicating prior steps.'
    )
    expect(rateLimited.result.output).not.toContain('Check for partial effects before retrying.')
    expect(rateLimited.result.output).not.toContain('SecretTokenValue123456')
    expect(rateLimited.result.output).toContain('[REDACTED_SECRET]')

    entry.call.mockRejectedValueOnce(new Error('503 upstream gateway timeout'))
    const serverErr = await registry.execute(comment, signal)
    expect(serverErr.result.isError).toBe(true)
    expect(serverErr.result.output).toContain('MCP call failed.')
    expect(serverErr.result.output).toContain('Check for partial effects before retrying.')
  })
})
