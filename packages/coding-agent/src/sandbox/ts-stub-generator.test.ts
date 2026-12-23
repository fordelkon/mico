import { describe, expect, it } from 'vitest'
import type { JsonObject } from '@mico/ai-providers'

import {
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  generateMcpToolStubs,
  jsonSchemaToTypeScript,
  type McpStubToolDescriptor
} from './ts-stub-generator'

describe('TypeScript stub generator', () => {
  it('user converts object, enum, const, nullable, union, and tuple schemas when generating types, then compact TS expressions match', () => {
    const schema: JsonObject = {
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

    const rendered = jsonSchemaToTypeScript(schema)
    expect(rendered).toBe(
      '{ owner: string; state?: "open" | "closed" | "all"; version: 2; cursor?: string | null; legacyFlag?: boolean | null; tags?: (string | number)[]; coords?: [number, number, ...string[]]; "x-header"?: number; meta?: Record<string, string>; strictEmpty?: Record<string, never> }'
    )
  })

  it('user resolves local $defs and definitions refs when schemas contain cycles, then valid refs expand and cycles terminate safely', () => {
    const schema: JsonObject = {
      type: 'object',
      $defs: {
        Tag: { type: 'string', enum: ['bug', 'feat'] },
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            next: { $ref: '#/$defs/Node' }
          },
          required: ['id']
        }
      },
      definitions: {
        'a/b~c': { type: 'integer' }
      },
      properties: {
        tag: { $ref: '#/$defs/Tag' },
        root: { $ref: '#/$defs/Node' },
        escaped: { $ref: '#/definitions/a~1b~0c' },
        external: { $ref: 'https://example.org/schema.json' }
      },
      required: ['tag', 'root']
    }

    const rendered = jsonSchemaToTypeScript(schema)
    expect(rendered).toBe(
      '{ tag: "bug" | "feat"; root: { id: string; next?: unknown }; escaped?: number; external?: unknown }'
    )
  })

  it('user passes deeply nested or huge schemas when converting types, then depth and node guards cap expansion safely', () => {
    let deep: JsonObject = { type: 'string' }
    for (let i = 0; i < DEFAULT_MAX_SCHEMA_DEPTH + 6; i += 1) {
      deep = { type: 'object', properties: { child: deep }, required: ['child'] }
    }
    const deepRendered = jsonSchemaToTypeScript(deep)
    expect(deepRendered).toContain('child: unknown')

    const wideProps: JsonObject = {}
    for (let i = 0; i < DEFAULT_MAX_SCHEMA_NODES + 40; i += 1) {
      wideProps[`field_${i}`] = { type: 'string' }
    }
    const wideRendered = jsonSchemaToTypeScript({ type: 'object', properties: wideProps })
    expect(wideRendered).toContain('field_0?: string')
    expect(wideRendered).toContain(`field_${DEFAULT_MAX_SCHEMA_NODES + 10}?: unknown`)
  })

  it('user generates MCP namespace stubs when tools share names or have annotations, then valid .d.ts output renders safely', () => {
    expect(generateMcpToolStubs([])).toBe('declare namespace mcp {}\n')

    const tools: McpStubToolDescriptor[] = [
      {
        serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
        serverName: 'github',
        name: 'get-issue',
        description: 'Fetch issue details */ safely.',
        inputSchema: {
          type: 'object',
          properties: {
            issueId: { type: 'integer' },
            includeComments: { type: 'boolean' }
          },
          required: ['issueId']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        }
      },
      {
        serverId: '99999999-1966-47ad-9c03-7971e2c26817',
        serverName: 'jira',
        name: 'get-issue',
        description: 'Fetch Jira ticket.',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key']
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      {
        serverId: 'aaaaaaaa-1966-47ad-9c03-7971e2c26817',
        serverName: 'ops',
        name: 'delete',
        description: 'Delete a resource.',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id']
        }
      }
    ]

    const stubs = generateMcpToolStubs(tools)
    expect(stubs).toContain('declare namespace mcp {')
    expect(stubs).toContain('Fetch issue details *\\/ safely.')
    expect(stubs).toContain('@server github (34710ed7-1966-47ad-9c03-7971e2c26817)')
    expect(stubs).toContain('@tool get-issue')
    expect(stubs).toContain('@readOnly @idempotent @openWorld')
    expect(stubs).toContain(
      'function get_issue(args: { issueId: number; includeComments?: boolean }): Promise<string>;'
    )
    expect(stubs).toContain('function jira_get_issue(args: { key: string }): Promise<string>;')
    expect(stubs).toContain('function delete_(args: { id: string }): Promise<string>;')
    expect(stubs).toContain('@openWorld @destructive')
  })
})
