import type { JsonObject } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import type { CodeModeToolDescriptor } from '../ports/descriptor'
import {
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  jsonSchemaToTypeScript
} from '../schema/schema-to-ts'
import { buildSyntheticSdkDescriptors, toZodJsonSchema } from './builtins'
import { buildMcpCodeModeDescriptors, codeModeToolPath, mcpToolDescriptor } from './descriptors'
import {
  generateCodeModeSdk,
  renderCodeModePromptSummary,
  renderCompactToolSignature,
  renderFilteredSdkDeclarations,
  renderMcpCatalogPage,
  renderSingleToolDeclaration
} from './render'

const SAMPLE_DESCRIPTORS: readonly CodeModeToolDescriptor[] = [
  {
    name: 'Read',
    namespace: 'tools',
    method: 'read',
    description: 'Read a workspace file.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'integer' }
      },
      required: ['file_path']
    },
    outputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        hasMore: { type: 'boolean' }
      },
      required: ['path', 'content', 'hasMore']
    }
  },
  {
    name: 'ReadTaskGraph',
    namespace: 'tools',
    method: 'readTaskGraph',
    description: 'Inspect the current task DAG.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { graphRevision: { type: 'integer' } },
      required: ['graphRevision']
    }
  },
  {
    name: 'RunCode',
    namespace: 'tools',
    method: 'runCode',
    description: 'Hidden recursive tool.',
    hidden: true,
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
  },
  {
    name: 'github:get-issue',
    namespace: 'mcp',
    method: 'get_issue',
    description: 'Fetch a GitHub issue.',
    readOnly: true,
    idempotent: true,
    openWorld: true,
    inputSchema: {
      type: 'object',
      properties: { issueId: { type: 'integer' } },
      required: ['issueId']
    },
    outputSchema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title']
    },
    mcp: {
      serverId: '11111111-1111-4111-8111-111111111111',
      serverName: 'GitHub Cloud',
      toolName: 'get-issue'
    }
  }
]

describe('1:1 Code Mode SDK generator', () => {
  it('user generates SDK declarations from tool descriptors when agents and store are enabled, then .d.ts matches manifest 1:1', () => {
    const sdk = generateCodeModeSdk(SAMPLE_DESCRIPTORS, {
      includeAgents: true,
      includeStore: true,
      includeDiscovery: true
    })

    // Hidden tools are omitted from both declarations and runtime manifest.
    expect(sdk.manifest.tools.map((tool) => tool.method)).toEqual(['read', 'readTaskGraph'])
    expect(sdk.dts).not.toContain('runCode')

    // Built-in tools carry both input and output TypeScript types.
    expect(sdk.dts).toContain(
      'function read(args: { file_path: string; offset?: number }): Promise<{ path: string; content: string; hasMore: boolean }>;'
    )
    expect(sdk.dts).toContain(
      'function readTaskGraph(args?: Record<string, unknown>): Promise<{ graphRevision: number }>;'
    )

    // MCP tools nest under mcp.<serverSlug>.<toolIdent> cleanly.
    expect(sdk.manifest.mcpServers).toHaveLength(1)
    expect(sdk.manifest.mcpServers[0]).toMatchObject({
      serverSlug: 'github_cloud',
      serverId: '11111111-1111-4111-8111-111111111111'
    })
    expect(sdk.manifest.mcpServers[0]?.methods[0]).toMatchObject({
      method: 'get_issue',
      toolName: 'get-issue',
      callToolName: 'CallMcpTool'
    })
    expect(sdk.dts).toContain('namespace github_cloud {')
    expect(sdk.dts).toContain(
      'function get_issue(args: { issueId: number }): Promise<{ title: string }>;'
    )

    // Agents, store, and discovery APIs match manifest lists 1:1.
    expect(sdk.manifest.agents).toEqual(['spawn', 'send', 'wait', 'stop', 'list'])
    expect(sdk.manifest.store).toEqual(['get', 'set', 'delete', 'keys'])
    expect(sdk.manifest.discovery).toEqual(['api', 'searchTools', 'describe'])
    expect(sdk.dts).toContain('declare namespace agents {')
    expect(sdk.dts).toContain('declare namespace store {')
    expect(sdk.dts).toContain('declare function api(): Promise<string>;')
    expect(sdk.dts).toContain('declare function searchTools(')
    expect(sdk.dts).toContain('declare function describe(')
  })

  it('user builds MCP descriptors when filtering a snapshot, then slugs and digests stay stable', () => {
    const descriptors = buildMcpCodeModeDescriptors(
      [
        {
          serverId: '11111111-1111-4111-8111-111111111111',
          serverName: 'Docs',
          name: 'search',
          description: 'Primary docs search.',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
        },
        {
          serverId: '22222222-2222-4222-8222-222222222222',
          serverName: 'Docs',
          name: 'search',
          description: 'Secondary docs search.',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true
          }
        }
      ],
      (serverId) => serverId === '22222222-2222-4222-8222-222222222222'
    )

    expect(descriptors).toHaveLength(1)
    expect(descriptors[0]?.mcp?.serverSlug).toBe('docs_2')
    expect(descriptors[0]?.mcp?.schemaDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(descriptors[0]?.readOnly).toBe(true)
  })

  it('user renders MCP discovery stubs when multiple servers share names, then slugs disambiguate cleanly', () => {
    const stubs = renderMcpCatalogPage(
      [
        {
          serverId: '11111111-1111-4111-8111-111111111111',
          serverName: 'Docs',
          name: 'search',
          description: 'Search primary docs.',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true
          }
        },
        {
          serverId: '22222222-2222-4222-8222-222222222222',
          serverName: 'Docs',
          name: 'search',
          description: 'Search secondary docs.',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
        }
      ].map(mcpToolDescriptor)
    )

    expect(stubs).toContain('type McpToolResult =')
    expect(stubs).toContain('namespace docs {')
    expect(stubs).toContain('namespace docs_2 {')
    expect(stubs).toContain('@readOnly @idempotent @openWorld')
    expect(stubs).toContain('@openWorld @destructive')
  })

  it('user converts object enum const nullable union tuple refs and deep schemas when generating types, then bounded TS types render safely', () => {
    const complexSchema: JsonObject = {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        version: { const: 2 },
        cursor: { type: ['string', 'null'] },
        legacyFlag: { type: 'boolean', nullable: true },
        tags: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        coords: {
          type: 'array',
          prefixItems: [{ type: 'number' }, { type: 'number' }],
          items: { type: 'string' }
        },
        'x-header': { type: 'integer' },
        meta: { type: 'object', additionalProperties: { type: 'string' } },
        strictEmpty: { type: 'object', additionalProperties: false }
      },
      required: ['owner', 'version']
    }
    expect(jsonSchemaToTypeScript(complexSchema)).toBe(
      '{ owner: string; state?: "open" | "closed" | "all"; version: 2; cursor?: string | null; legacyFlag?: boolean | null; tags?: (string | number)[]; coords?: [number, number, ...string[]]; "x-header"?: number; meta?: Record<string, string>; strictEmpty?: Record<string, never> }'
    )

    const cyclicSchema: JsonObject = {
      type: 'object',
      $defs: {
        Tag: { type: 'string', enum: ['bug', 'feat'] },
        Node: {
          type: 'object',
          properties: { id: { type: 'string' }, next: { $ref: '#/$defs/Node' } },
          required: ['id']
        }
      },
      definitions: { 'a/b~c': { type: 'integer' } },
      properties: {
        tag: { $ref: '#/$defs/Tag' },
        root: { $ref: '#/$defs/Node' },
        escaped: { $ref: '#/definitions/a~1b~0c' },
        external: { $ref: 'https://example.org/schema.json' }
      },
      required: ['tag', 'root']
    }
    expect(jsonSchemaToTypeScript(cyclicSchema)).toBe(
      '{ tag: "bug" | "feat"; root: { id: string; next?: unknown }; escaped?: number; external?: unknown }'
    )

    let deep: JsonObject = { type: 'string' }
    for (let i = 0; i < DEFAULT_MAX_SCHEMA_DEPTH + 6; i += 1) {
      deep = { type: 'object', properties: { child: deep }, required: ['child'] }
    }
    expect(jsonSchemaToTypeScript(deep)).toContain('child: unknown')

    const wideProps: JsonObject = {}
    for (let i = 0; i < DEFAULT_MAX_SCHEMA_NODES + 40; i += 1) {
      wideProps[`field_${i}`] = { type: 'string' }
    }
    const wideRendered = jsonSchemaToTypeScript({ type: 'object', properties: wideProps })
    expect(wideRendered).toContain('field_0?: string')
    expect(wideRendered).toContain(`field_${DEFAULT_MAX_SCHEMA_NODES + 10}?: unknown`)
  })

  it('user converts a Zod schema when calling toZodJsonSchema, then cached frozen schema identity is reused per IO mode', () => {
    const zodContract = z.object({
      ok: z.boolean().default(true),
      items: z.array(z.string())
    })

    const outputFirst = toZodJsonSchema(zodContract, 'output')
    const outputSecond = toZodJsonSchema(zodContract, 'output')
    expect(outputFirst).toBeDefined()
    expect(outputSecond).toBe(outputFirst)
    expect(Object.isFrozen(outputFirst)).toBe(true)
    expect(Object.isFrozen(outputFirst.properties)).toBe(true)

    const inputFirst = toZodJsonSchema(zodContract, 'input')
    const inputSecond = toZodJsonSchema(zodContract, 'input')
    expect(inputSecond).toBe(inputFirst)
    expect(inputFirst).not.toBe(outputFirst)
    expect(Object.isFrozen(inputFirst)).toBe(true)
    expect(Object.isFrozen(inputFirst.properties)).toBe(true)
    expect(outputFirst.required).toEqual(['ok', 'items'])
    expect(inputFirst.required).toEqual(['items'])
  })

  it('user generates store and agent descriptors when rendering summaries, then signatures and prompt blocks match', () => {
    const synthetic = buildSyntheticSdkDescriptors({
      includeStore: true,
      includeAgents: ['spawn', 'list']
    })
    expect(synthetic.map((item) => codeModeToolPath(item))).toEqual([
      'store.get',
      'store.set',
      'store.delete',
      'store.keys',
      'agents.spawn',
      'agents.list'
    ])

    const storeSet = synthetic.find((item) => item.name === 'store.set')!
    expect(renderCompactToolSignature(storeSet)).toBe(
      'store.set(key: string, value: JsonValue): Promise<void>'
    )
    expect(renderSingleToolDeclaration(storeSet)).toContain(
      'function set(key: string, value: JsonValue): Promise<void>;'
    )

    const agentsList = synthetic.find((item) => item.name === 'agents.list')!
    expect(renderCompactToolSignature(agentsList)).toContain('agents.list(filter?:')
    expect(renderSingleToolDeclaration(agentsList)).toContain('declare namespace agents {')
    expect(agentsList.outputSchema).toMatchObject({
      items: { required: ['runId', 'role', 'state'] }
    })

    const filtered = renderFilteredSdkDeclarations([SAMPLE_DESCRIPTORS[0], storeSet, agentsList])
    expect(filtered).toContain('declare namespace tools {')
    expect(filtered).toContain('declare namespace store {')
    expect(filtered).toContain('declare namespace agents {')
    expect(filtered).not.toContain('declare namespace mcp {')

    const codeOnlySummary = renderCodeModePromptSummary(SAMPLE_DESCRIPTORS, {
      loadout: 'code-only',
      includeStore: true,
      includeAgents: ['spawn', 'list']
    })
    expect(codeOnlySummary.coreSignatures).toContain('tools.read(')
    expect(codeOnlySummary.coreSignatures).toContain('store: get(key)')
    expect(codeOnlySummary.coreSignatures).toContain('agents: spawn, list')
    expect(codeOnlySummary.mcpNamespaces).toContain('mcp.github_cloud (1: get_issue)')
    expect(codeOnlySummary.promptBlock).toContain('Core SDK signatures:')
    expect(codeOnlySummary.promptBlock).toContain('Return values:')

    const hybridSummary = renderCodeModePromptSummary(SAMPLE_DESCRIPTORS, {
      loadout: 'hybrid',
      includeStore: true
    })
    expect(hybridSummary.promptBlock).not.toContain('Core SDK signatures:')
    expect(hybridSummary.promptBlock).toContain('mcp.github_cloud')
    expect(hybridSummary.promptBlock).toContain('Return values:')

    const managedDescriptors = buildSyntheticSdkDescriptors({
      includeAgents: ['spawn', 'wait'],
      managedDelegation: true
    })
    const managedSpawn = managedDescriptors.find((item) => item.name === 'agents.spawn')!
    const managedWait = managedDescriptors.find((item) => item.name === 'agents.wait')!
    expect(renderSingleToolDeclaration(managedWait, { coordination: false })).toContain(
      'kind: "note" | "blocked"'
    )
    expect(renderSingleToolDeclaration(managedWait, { coordination: true })).toContain(
      '"question" | "blocked"'
    )
    expect(renderCompactToolSignature(managedSpawn, { managedDelegation: true })).toContain(
      'background?: boolean'
    )
    expect(renderCompactToolSignature(managedWait, { managedDelegation: true })).not.toContain(
      'timeoutMs'
    )
    expect(renderCompactToolSignature(managedWait, { managedDelegation: false })).toContain(
      'timeoutMs?: number'
    )
  })
})
