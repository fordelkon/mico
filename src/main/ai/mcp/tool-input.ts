import Ajv, { type Options, type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const draft7 = 'http://json-schema.org/draft-07/schema#'
const draft2020 = 'https://json-schema.org/draft/2020-12/schema'
const DECLARABLE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const SCHEMA_DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples'])
const MAX_VALIDATOR_CACHE_ENTRIES = 256

const ajvOptions: Options = { strict: false, ownProperties: true, logger: false }
const ajvDraft7 = new Ajv(ajvOptions)
const ajvDraft2020 = new Ajv2020(ajvOptions)
const validatorByRef = new WeakMap<JsonObject, ValidateFunction>()
const validatorByKey = new Map<string, ValidateFunction>()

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

function isJsonObject(value: JsonValue): value is JsonObject {
  return value instanceof Object && !Array.isArray(value)
}

/**
 * Recursively verifies that every `properties` key matches `/^[a-zA-Z0-9_.-]{1,64}$/`
 * while skipping literal data keywords (`const`, `enum`, `default`, `examples`), so
 * strict providers such as Anthropic never reject declared tool schemas.
 */
function isMcpInputSchemaDeclarable(schema: JsonValue): boolean {
  if (!isJsonObject(schema)) return false
  const stack: JsonValue[] = [schema]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item)
      continue
    }
    if (!isJsonObject(current)) continue
    for (const [key, child] of Object.entries(current)) {
      if (SCHEMA_DATA_KEYWORDS.has(key)) continue
      if (key === 'properties') {
        if (!isJsonObject(child)) return false
        for (const [propertyName, propertySchema] of Object.entries(child)) {
          if (!DECLARABLE_PROPERTY_NAME.test(propertyName)) return false
          stack.push(propertySchema)
        }
        continue
      }
      stack.push(child)
    }
  }
  return true
}

function supported(schema: JsonObject): boolean {
  if (schema.type !== 'object' || Buffer.byteLength(JSON.stringify(schema)) > 16 * 1024)
    return false
  if (!isMcpInputSchemaDeclarable(schema)) return false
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

function getValidator(schema: JsonObject): ValidateFunction {
  const cachedByRef = validatorByRef.get(schema)
  if (cachedByRef) return cachedByRef

  const cacheKey = JSON.stringify(schema)
  const cachedByKey = validatorByKey.get(cacheKey)
  if (cachedByKey) {
    validatorByKey.delete(cacheKey)
    validatorByKey.set(cacheKey, cachedByKey)
    validatorByRef.set(schema, cachedByKey)
    return cachedByKey
  }

  const compiler =
    Object.hasOwn(schema, '$id') || Object.hasOwn(schema, 'id')
      ? schema.$schema === draft7
        ? new Ajv(ajvOptions)
        : new Ajv2020(ajvOptions)
      : schema.$schema === draft7
        ? ajvDraft7
        : ajvDraft2020
  const compiled = compiler.compile(schema)
  validatorByRef.set(schema, compiled)
  if (validatorByKey.size >= MAX_VALIDATOR_CACHE_ENTRIES) {
    const oldest = validatorByKey.keys().next().value
    if (oldest !== undefined) validatorByKey.delete(oldest)
  }
  validatorByKey.set(cacheKey, compiled)
  return compiled
}

function validArguments(schema: JsonObject, args: JsonObject): boolean {
  return getValidator(schema)(args) === true
}

export { isMcpInputSchemaDeclarable, McpInputSchema, validArguments }
