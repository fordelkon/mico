import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import {
  applyJsonFieldProjection,
  buildMcpGateNotice,
  createKnowledgePlugin,
  createSkillSnapshot,
  type McpTool,
  type MemoryContext,
  renderMcpStubDeclarations
} from './index'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

const StubSearchOutputSchema = z.object({
  format: z.literal('ts_stub'),
  stubs: z.string(),
  toolCount: z.number().int().nonnegative(),
  nextOffset: z.number().int().optional()
})

describe('@mico/plugin-knowledge', () => {
  it('user enables KnowledgePlugin with an MCP annotation gate when calling a destructive tool, then the gate blocks it', async () => {
    const mcpTools: McpTool[] = [
      {
        serverId: 'srv-1',
        serverName: 'docs',
        target: 'https://docs.example.test/mcp',
        name: 'delete_index',
        description: 'Deletes index',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          destructiveHint: true,
          readOnlyHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        call: async () => 'deleted'
      }
    ]
    const harness = await createKernelTestHarness({
      responses: [
        fauxResponse([
          fauxToolCall(
            'CallMcpTool',
            { serverId: 'srv-1', tool: 'delete_index', arguments: {} },
            'mcp-1'
          )
        ]),
        fauxResponse('Destructive MCP tool was blocked.')
      ],
      plugins: [
        createKnowledgePlugin({
          mcp: mcpTools,
          mcpAnnotationGate: { excludeDestructive: true }
        })
      ]
    })
    try {
      expect(harness.session.tools.list()).toContain('SearchMcpTools')
      expect(harness.session.tools.list()).toContain('CallMcpTool')
      const result = await harness.prompt('Clear docs index')
      expect(result.toolTraces[0]?.isError).toBe(true)
      expect(result.toolTraces[0]?.errorKind).toBe('blocked')
    } finally {
      await harness.cleanup()
    }
  })

  it('user searches MCP tools in ts_stub format when servers and methods collide, then self-contained stubs disambiguate cleanly across pages', async () => {
    const server1 = '11111111-1111-4111-8111-111111111111'
    const server2 = '22222222-2222-4222-8222-222222222222'
    const mcpTools: McpTool[] = [
      {
        serverId: server1,
        serverName: 'Tracker',
        target: 'https://tracker.example/mcp',
        name: 'find-ticket',
        description: 'Fetch an issue by key.',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        },
        call: async () => 'ok'
      },
      {
        serverId: server1,
        serverName: 'Tracker',
        target: 'https://tracker.example/mcp',
        name: 'find_ticket',
        description: 'Fetch a duplicate ticket record.',
        inputSchema: { type: 'object', properties: {} },
        call: async () => 'ok'
      },
      {
        serverId: server2,
        serverName: 'Tracker',
        target: 'https://tracker-2.example/mcp',
        name: 'find-ticket',
        description: 'Fetch from secondary tracker.',
        inputSchema: { type: 'object', properties: {} },
        call: async () => 'ok'
      }
    ]

    const directStubs = renderMcpStubDeclarations(mcpTools)
    expect(directStubs).toContain('type McpToolResult =')
    expect(directStubs).toContain('namespace tracker {')
    expect(directStubs).toContain('namespace tracker_2 {')
    expect(directStubs).toContain(
      'function find_ticket(args: { key: string }): Promise<McpToolResult>;'
    )
    expect(directStubs).toContain(
      'function find_ticket_2(args?: Record<string, unknown>): Promise<McpToolResult>;'
    )
    expect(directStubs).toContain('@readOnly @idempotent @openWorld')
    expect(directStubs).toContain('@openWorld @destructive')

    const harness = await createKernelTestHarness({
      responses: [
        fauxResponse([
          fauxToolCall('SearchMcpTools', { format: 'ts_stub', offset: 1, limit: 1 }, 'stub-page'),
          fauxToolCall('SearchMcpTools', { format: 'ts_stub', serverId: server2 }, 'stub-server2')
        ]),
        fauxResponse('Inspected MCP stubs.')
      ],
      plugins: [createKnowledgePlugin({ mcp: mcpTools })]
    })
    try {
      const result = await harness.prompt('Inspect tracker MCP stubs')
      const pageTrace = result.toolTraces.find((trace) => trace.toolCallId === 'stub-page')
      const server2Trace = result.toolTraces.find((trace) => trace.toolCallId === 'stub-server2')
      const pageOutput = StubSearchOutputSchema.parse(JSON.parse(pageTrace?.output ?? '{}'))
      expect(pageOutput.toolCount).toBe(1)
      expect(pageOutput.nextOffset).toBe(2)
      expect(pageOutput.stubs).toContain('function find_ticket_2(')
      expect(pageOutput.stubs).not.toContain('https://tracker.example/mcp')

      const server2Output = StubSearchOutputSchema.parse(JSON.parse(server2Trace?.output ?? '{}'))
      expect(server2Output.toolCount).toBe(1)
      expect(server2Output.stubs).toContain('namespace tracker_2 {')
    } finally {
      await harness.cleanup()
    }
  })

  it('user enables KnowledgePlugin with skills and memory when running a session, then skill and memory tools register and execute', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-knowledge-plugin-'))
    temporaryDirectories.push(root)
    const cwd = join(root, 'project')
    const home = join(root, 'home')
    const skillDir = join(cwd, '.agents/skills/db-audit')
    await Promise.all([mkdir(skillDir, { recursive: true }), mkdir(home, { recursive: true })])
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: db-audit\ndescription: Use when auditing SQL migrations. Do not use for UI.\n---\nCheck migration checksums.'
    )
    const snapshot = await createSkillSnapshot(cwd, home)
    const memory: MemoryContext = {
      preferences: async () => '',
      search: async () => ({ records: [], truncated: false, abstained: true }),
      remember: async (input) => ({
        scope: input.scope,
        key: input.key,
        revision: 1,
        deleted: false
      }),
      forget: async (input) => ({
        scope: input.scope,
        key: input.key,
        revision: input.expectedRevision + 1,
        deleted: true
      })
    }

    const harness = await createKernelTestHarness({
      responses: [
        fauxResponse([
          fauxToolCall('LoadSkill', { skill_id: 'db-audit' }, 'skill-1'),
          fauxToolCall('SearchMemory', { query: 'migrations' }, 'mem-1')
        ]),
        fauxResponse('Loaded db-audit skill and checked memory.')
      ],
      plugins: [createKnowledgePlugin({ skills: snapshot, memory })]
    })
    try {
      const toolNames = harness.session.tools.list()
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'SearchSkills',
          'LoadSkill',
          'ReadSkillResource',
          'SearchMemory',
          'RememberMemory',
          'ForgetMemory'
        ])
      )
      const result = await harness.prompt('Audit migrations')
      const skillTrace = result.toolTraces.find((trace) => trace.toolCallId === 'skill-1')
      const memTrace = result.toolTraces.find((trace) => trace.toolCallId === 'mem-1')
      expect(skillTrace?.isError).toBe(false)
      expect(skillTrace?.output).toContain('Check migration checksums.')
      expect(memTrace?.isError).toBe(false)
      expect(memTrace?.output).toContain('"abstained":true')
    } finally {
      await harness.cleanup()
    }
  })

  it('user projects JSON fields and formats gate notices when shaping MCP responses, then helpers return deterministic outputs', () => {
    const projected = applyJsonFieldProjection(
      JSON.stringify({
        items: [
          { id: 1, secret: 'ignore' },
          { id: 2, secret: 'ignore' }
        ],
        ok: true
      }),
      ['items[].id', 'ok']
    )
    expect(projected.extractedPaths).toEqual(['items[].id', 'ok'])
    expect(JSON.parse(projected.text)).toEqual({ items: [{ id: 1 }, { id: 2 }], ok: true })
    expect(buildMcpGateNotice({ readOnlyOnly: true, phase: 'plan' })).toContain(
      '(plan phase): only read-only MCP tools are permitted.'
    )
    expect(buildMcpGateNotice(null)).toContain('MCP tool gate cleared')
  })
})
