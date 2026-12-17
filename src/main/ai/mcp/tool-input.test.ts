import { describe, expect, it } from 'vitest'
import type { JsonObject } from '@mico/ai-providers'
import { isMcpInputSchemaDeclarable, McpInputSchema, validArguments } from './tool-input'

describe('MCP input schema firewall and validation', () => {
  it.each([
    [
      'valid identifier keys with dots, underscores, and hyphens',
      {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          'api.version-2': { type: 'integer' },
          nested: {
            type: 'object',
            properties: {
              items_list: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { entry_name: { type: 'string' } }
                }
              }
            }
          }
        }
      },
      true
    ],
    [
      'literal data keywords containing non-identifier object keys',
      {
        type: 'object',
        properties: {
          config: {
            type: 'object',
            default: { 'space key': 1, 'bad/key': true },
            const: { 'another bad key': 'ok' },
            enum: [{ 'enum bad key': 1 }],
            examples: [{ 'example bad key': 2 }],
            properties: { valid_key: { type: 'string' } }
          }
        }
      },
      true
    ],
    [
      'property name containing spaces',
      {
        type: 'object',
        properties: { 'bad key': { type: 'string' } }
      },
      false
    ],
    [
      'empty property name',
      {
        type: 'object',
        properties: { '': { type: 'string' } }
      },
      false
    ],
    [
      'property name exceeding 64 characters',
      {
        type: 'object',
        properties: { ['a'.repeat(65)]: { type: 'string' } }
      },
      false
    ],
    [
      'nested property inside array items with invalid characters',
      {
        type: 'object',
        properties: {
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: { bad$field: { type: 'string' } }
            }
          }
        }
      },
      false
    ]
  ])(
    'user inspects an MCP schema with %s when checking declarability, then result matches provider rules',
    (_label, schema, expected) => {
      expect(isMcpInputSchemaDeclarable(schema)).toBe(expected)
    }
  )

  it('user validates arguments repeatedly when schemas are cloned across turns, then draft-7 and draft-2020 validators reuse cache cleanly', () => {
    const draft7Schema: JsonObject = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { key: { type: 'string', minLength: 2 } },
      required: ['key'],
      additionalProperties: false
    }
    const draft2020Schema: JsonObject = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { count: { type: 'integer', minimum: 1 } },
      required: ['count'],
      additionalProperties: false
    }

    expect(McpInputSchema.safeParse(draft7Schema).success).toBe(true)
    expect(McpInputSchema.safeParse(draft2020Schema).success).toBe(true)

    expect(validArguments(draft7Schema, { key: 'ok' })).toBe(true)
    expect(validArguments(structuredClone(draft7Schema), { key: 'x' })).toBe(false)
    expect(validArguments(draft2020Schema, { count: 3 })).toBe(true)
    expect(validArguments(structuredClone(draft2020Schema), { count: 0 })).toBe(false)
  })
})
