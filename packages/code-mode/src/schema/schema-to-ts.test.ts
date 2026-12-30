import type { JsonObject } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import {
  DEFAULT_MAX_TOTAL_REF_EXPANSIONS,
  jsonSchemaToTypeScript,
  toToolOutputJsonSchema
} from './schema-to-ts'

describe('jsonSchemaToTypeScript bounded rendering and output schema memoization', () => {
  it('user converts a DAG schema when $ref expansions exceed budget, then excess branches degrade to unknown', () => {
    // Build a 4-level 3-ary DAG where L0 -> { a, b, c: L1 }, ..., L3 -> { leaf: string } (1 + 3 + 9 + 27 = 40 > 32 expansions, depth = 8 <= 10).
    const defs: JsonObject = {}
    defs.L3 = {
      type: 'object',
      properties: { leaf: { type: 'string' } },
      required: ['leaf']
    }
    for (let level = 2; level >= 0; level -= 1) {
      const nextRef = `#/$defs/L${level + 1}`
      defs[`L${level}`] = {
        type: 'object',
        properties: {
          a: { $ref: nextRef },
          b: { $ref: nextRef },
          c: { $ref: nextRef }
        },
        required: ['a', 'b', 'c']
      }
    }
    const dagSchema: JsonObject = {
      $defs: defs,
      $ref: '#/$defs/L0'
    }

    const rendered = jsonSchemaToTypeScript(dagSchema)
    expect(DEFAULT_MAX_TOTAL_REF_EXPANSIONS).toBe(32)
    expect(rendered).toContain('leaf: string')
    expect(rendered).toContain('unknown')
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThan(16 * 1024)
  })

  it('user converts oversized literals when render byte budget is tight, then excess fields degrade to unknown', () => {
    const hugeConstSchema: JsonObject = {
      type: 'object',
      properties: {
        safeField: { type: 'number' },
        hugeConst: { const: 'X'.repeat(80 * 1024) }
      },
      required: ['safeField', 'hugeConst']
    }

    const renderedHugeConst = jsonSchemaToTypeScript(hugeConstSchema)
    expect(renderedHugeConst).toBe('{ safeField: number; hugeConst: unknown }')

    const manyProps: JsonObject = {}
    for (let i = 0; i < 120; i += 1) {
      manyProps[`property_with_long_identifier_${i}`] = {
        type: 'string',
        enum: ['alpha_option', 'beta_option', 'gamma_option']
      }
    }
    const tightBudgetRendered = jsonSchemaToTypeScript(
      { type: 'object', properties: manyProps },
      { maxRenderBytes: 512 }
    )
    expect(tightBudgetRendered).toContain('property_with_long_identifier_0?: "alpha_option"')
    expect(tightBudgetRendered).toContain('unknown')
  })

  it('user converts a Zod output schema when calling toToolOutputJsonSchema, then cached frozen schema identity is reused', () => {
    const zodOutput = z.object({
      ok: z.boolean(),
      items: z.array(z.string())
    })

    const first = toToolOutputJsonSchema(zodOutput)
    const second = toToolOutputJsonSchema(zodOutput)
    expect(first).toBeDefined()
    expect(second).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.properties)).toBe(true)
  })
})
