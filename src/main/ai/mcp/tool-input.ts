import Ajv from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const draft7 = 'http://json-schema.org/draft-07/schema#'
const draft2020 = 'https://json-schema.org/draft/2020-12/schema'
const primitive = z.union([z.string(), z.boolean(), z.number(), z.null()])
const count = z.number().int().nonnegative().optional()
// Compile only bounded, tree-shaped schemas. Remote references, regular
// expressions, combinators and custom validation code are not executable here.
const field = z.strictObject({
  $schema: z.enum([draft7, draft2020]).optional(),
  type: z.enum(['object', 'array', 'string', 'boolean', 'number', 'integer', 'null']),
  title: z.string().optional(),
  description: z.string().optional(),
  properties: z.record(z.string(), z.json()).optional(),
  required: z.array(z.string()).max(128).optional(),
  additionalProperties: z.boolean().optional(),
  items: z.json().optional(),
  enum: z.array(primitive).min(1).max(64).optional(),
  const: primitive.optional(),
  default: z.json().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  minLength: count,
  maxLength: count,
  minItems: count,
  maxItems: count,
  minProperties: count,
  maxProperties: count,
  'x-mcp-header': z.string().optional()
})

function supported(schema: JsonObject): boolean {
  if (schema.type !== 'object' || Buffer.byteLength(JSON.stringify(schema)) > 16 * 1024)
    return false
  let nodes = 0
  function visit(value: JsonValue, depth: number): boolean {
    if (++nodes > 128 || depth > 8) return false
    const item = field.safeParse(value).data
    if (!item || (depth > 0 && item.$schema)) return false
    if (item.items !== undefined && !visit(item.items, depth + 1)) return false
    return Object.values(item.properties ?? {}).every((child) => visit(child, depth + 1))
  }
  return visit(schema, 0)
}

const McpInputSchema = z.record(z.string(), z.json()).refine(supported)

function validArguments(schema: JsonObject, args: JsonObject): boolean {
  const options = { strict: false, ownProperties: true, logger: false as const }
  const validator = schema.$schema === draft7 ? new Ajv(options) : new Ajv2020(options)
  return validator.compile(schema)(args) === true
}

export { McpInputSchema, validArguments }
