import Ajv, { type Options, type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const draft7 = 'http://json-schema.org/draft-07/schema#'
const draft2020 = 'https://json-schema.org/draft/2020-12/schema'
const DECLARABLE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const SCHEMA_DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples'])
const MAX_VALIDATOR_CACHE_ENTRIES = 256
const MAX_MCP_SCHEMA_NODES = 256
const MAX_MCP_SCHEMA_DEPTH = 10
const MAX_MCP_SCHEMA_BYTES = 16 * 1024

const ajvOptions: Options = { strict: false, ownProperties: true, logger: false }
const ajvDraft7 = new Ajv(ajvOptions)
const ajvDraft2020 = new Ajv2020(ajvOptions)
const validatorByRef = new WeakMap<JsonObject, ValidateFunction>()
const validatorByKey = new Map<string, ValidateFunction>()

const primitive = z.union([z.string(), z.boolean(), z.number(), z.null()])
const count = z.number().int().nonnegative().optional()
const nonNullScalarType = z.enum(['object', 'array', 'string', 'boolean', 'number', 'integer'])
const scalarType = z.enum(['object', 'array', 'string', 'boolean', 'number', 'integer', 'null'])
const nullableType = z.tuple([nonNullScalarType, z.literal('null')])
const stringSchema = z.string()

// Compile only bounded, tree-shaped schemas after local $defs/$ref resolution and
// nullable union folding. Remote references, regular expressions (`pattern`),
// arbitrary combinators, and custom validation code are rejected fail-closed.
const field = z.strictObject({
  $schema: z.enum([draft7, draft2020]).optional(),
  type: z.union([scalarType, nullableType]),
  title: z.string().optional(),
  description: z.string().optional(),
  format: z.string().trim().min(1).max(64).optional(),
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

function decodeJsonPointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~')
}

function resolveLocalDefinition(root: JsonObject, ref: string): JsonObject | null {
  if (!ref.startsWith('#/$defs/') && !ref.startsWith('#/definitions/')) return null
  const segments = ref.slice(2).split('/').map(decodeJsonPointerSegment)
  if (segments.length < 2) return null
  let current: JsonValue = root
  for (const segment of segments) {
    if (!isJsonObject(current) || !Object.hasOwn(current, segment)) return null
    current = current[segment]
  }
  return isJsonObject(current) ? current : null
}

function isPureNullBranch(node: JsonValue): boolean {
  if (!isJsonObject(node)) return false
  if (node.type !== 'null') return false
  for (const key of Object.keys(node)) {
    if (key !== 'type' && key !== 'title' && key !== 'description') return false
  }
  return true
}

function normalizeTypeArray(rawType: JsonValue): JsonValue | null {
  if (!Array.isArray(rawType)) return rawType
  if (rawType.length !== 2) return null
  const [first, second] = rawType
  if (first === 'null' && nonNullScalarType.safeParse(second).success) {
    return [second, 'null']
  }
  if (second === 'null' && nonNullScalarType.safeParse(first).success) {
    return [first, 'null']
  }
  return null
}

function makeNullableType(baseType: JsonValue): JsonValue | null {
  if (nonNullScalarType.safeParse(baseType).success) return [baseType, 'null']
  if (nullableType.safeParse(baseType).success) return baseType
  return null
}

/**
 * Bounded JSON Schema Normalizer for MCP tools:
 * - Resolves local `#/$defs/...` and `#/definitions/...` references with cycle detection.
 * - Folds nullable unions (`anyOf`/`oneOf: [{ type: T }, { type: 'null' }]` and `type: [T, 'null']`).
 * - Preserves `format` as descriptive metadata.
 * - Rejects remote `$ref`, cyclic `$ref`, `pattern` regexes, arbitrary combinators,
 *   expanded graphs > 256 nodes, depth > 10, and serialized payloads > 16 KiB.
 */
function normalizeMcpInputSchema(raw: JsonValue): JsonObject | null {
  if (!isJsonObject(raw)) return null
  const rootObject: JsonObject = raw
  let expandedNodes = 0

  function normalizeNode(
    value: JsonValue,
    depth: number,
    activeRefs: Set<string>
  ): JsonObject | null {
    if (++expandedNodes > MAX_MCP_SCHEMA_NODES || depth > MAX_MCP_SCHEMA_DEPTH) return null
    if (!isJsonObject(value)) return null

    // Step 1: resolve local $ref (with cycle detection & sibling merge).
    let working: JsonObject = value
    if (Object.hasOwn(working, '$ref')) {
      const refParsed = stringSchema.safeParse(working.$ref)
      if (!refParsed.success) return null
      const ref = refParsed.data
      if (activeRefs.has(ref)) return null
      const target = resolveLocalDefinition(rootObject, ref)
      if (!target) return null
      const nextRefs = new Set(activeRefs)
      nextRefs.add(ref)
      const resolvedTarget = normalizeNode(target, depth + 1, nextRefs)
      if (!resolvedTarget) return null

      // Merge any descriptive/override sibling keywords onto the resolved node.
      const merged: JsonObject = { ...resolvedTarget }
      for (const [key, sibling] of Object.entries(working)) {
        if (key === '$ref' || key === '$defs' || key === 'definitions') continue
        merged[key] = sibling
      }
      working = merged
    }

    // Step 2: fold nullable anyOf / oneOf unions into `type: [T, 'null']`.
    const unionKey = Object.hasOwn(working, 'anyOf')
      ? 'anyOf'
      : Object.hasOwn(working, 'oneOf')
        ? 'oneOf'
        : undefined
    if (unionKey !== undefined) {
      // Reject schemas that combine both anyOf and oneOf simultaneously.
      if (Object.hasOwn(working, 'anyOf') && Object.hasOwn(working, 'oneOf')) return null
      const branches = working[unionKey]
      if (!Array.isArray(branches) || branches.length !== 2) return null
      const [left, right] = branches
      const leftIsNull = isPureNullBranch(left)
      const rightIsNull = isPureNullBranch(right)
      if (leftIsNull === rightIsNull) return null
      const nonNullBranch = leftIsNull ? right : left
      const resolvedBranch = normalizeNode(nonNullBranch, depth + 1, activeRefs)
      if (!resolvedBranch) return null
      const foldedType = makeNullableType(resolvedBranch.type)
      if (!foldedType) return null

      const merged: JsonObject = { ...resolvedBranch, type: foldedType }
      for (const [key, sibling] of Object.entries(working)) {
        if (key === unionKey || key === '$defs' || key === 'definitions') continue
        merged[key] = sibling
      }
      working = merged
    }

    // Strip local definition containers at root (reject nested definition blocks via strict schema).
    const candidate: JsonObject = {}
    for (const [key, entryValue] of Object.entries(working)) {
      if (depth === 0 && (key === '$defs' || key === 'definitions')) continue
      candidate[key] = entryValue
    }

    if (Object.hasOwn(candidate, 'type')) {
      const normalizedType = normalizeTypeArray(candidate.type)
      if (normalizedType === null) return null
      candidate.type = normalizedType
    }

    // Normalize nested `items` and `properties`.
    if (Object.hasOwn(candidate, 'items') && candidate.items !== undefined) {
      const normalizedItems = normalizeNode(candidate.items, depth + 1, activeRefs)
      if (!normalizedItems) return null
      candidate.items = normalizedItems
    }

    if (Object.hasOwn(candidate, 'properties') && candidate.properties !== undefined) {
      if (!isJsonObject(candidate.properties)) return null
      const normalizedProps: JsonObject = {}
      for (const [propName, propSchema] of Object.entries(candidate.properties)) {
        if (!DECLARABLE_PROPERTY_NAME.test(propName)) return null
        const normalizedProp = normalizeNode(propSchema, depth + 1, activeRefs)
        if (!normalizedProp) return null
        normalizedProps[propName] = normalizedProp
      }
      candidate.properties = normalizedProps
    }

    const parsed = field.safeParse(candidate)
    if (!parsed.success) return null
    if (depth > 0 && parsed.data.$schema) return null
    return candidate
  }

  const normalized = normalizeNode(raw, 0, new Set(['#']))
  if (!normalized || normalized.type !== 'object') return null
  if (!isMcpInputSchemaDeclarable(normalized)) return null
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_MCP_SCHEMA_BYTES) return null
  return normalized
}

const McpInputSchema = z.record(z.string(), z.json()).transform((raw, ctx) => {
  const normalized = normalizeMcpInputSchema(raw)
  if (!normalized) {
    ctx.addIssue({
      code: 'custom',
      message: 'Unsupported or unsafe MCP input schema.'
    })
    return z.NEVER
  }
  return normalized
})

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

export {
  MAX_MCP_SCHEMA_BYTES,
  MAX_MCP_SCHEMA_DEPTH,
  MAX_MCP_SCHEMA_NODES,
  isMcpInputSchemaDeclarable,
  McpInputSchema,
  normalizeMcpInputSchema,
  validArguments
}
