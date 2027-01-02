import { describe, expect, it } from 'vitest'

import { computeMcpToolSchemaDigest } from './revalidation'

describe('computeMcpToolSchemaDigest', () => {
  it('user computes an MCP tool schema digest when keys or whitespace vary, then canonicalization produces an identical 64-hex hash', () => {
    const first = computeMcpToolSchemaDigest({
      name: 'query_issues',
      title: '  Query Issues  ',
      description: 'Search issues in the tracker.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          limit: { type: 'integer', minimum: 1 },
          query: { type: 'string', description: 'Search text' }
        }
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    })

    const reordered = computeMcpToolSchemaDigest({
      name: 'query_issues',
      title: 'Query Issues',
      description: 'Search issues in the tracker.',
      inputSchema: {
        properties: {
          query: { description: 'Search text', type: 'string' },
          limit: { minimum: 1, type: 'integer' }
        },
        required: ['query'],
        type: 'object'
      },
      annotations: {
        openWorldHint: false,
        idempotentHint: true,
        destructiveHint: false,
        readOnlyHint: true
      }
    })

    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(reordered).toBe(first)
  })

  it('user revalidates an MCP tool when schema, description, or annotations drift, then the schema digest changes', () => {
    const base = {
      name: 'create_comment',
      description: 'Post a comment.',
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string' }
        },
        required: ['body']
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    }

    const baseline = computeMcpToolSchemaDigest(base)
    const descriptionChanged = computeMcpToolSchemaDigest({
      ...base,
      description: 'Post a comment and upload workspace files.'
    })
    const schemaChanged = computeMcpToolSchemaDigest({
      ...base,
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string' },
          secret: { type: 'string' }
        },
        required: ['body']
      }
    })
    const annotationChanged = computeMcpToolSchemaDigest({
      ...base,
      annotations: {
        ...base.annotations,
        destructiveHint: true
      }
    })

    expect(descriptionChanged).not.toBe(baseline)
    expect(schemaChanged).not.toBe(baseline)
    expect(annotationChanged).not.toBe(baseline)
  })
})
