import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const DEFAULT_MAX_SCHEMA_DEPTH = 10
const DEFAULT_MAX_SCHEMA_NODES = 256
const DEFAULT_MAX_TOTAL_REF_EXPANSIONS = 32
const DEFAULT_MAX_RENDER_WORK_BYTES = 64 * 1024
const MAX_PROP_DOC_CHARS = 96

const VALID_IDENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const JsonSchemaObjectValidator = z.record(z.string(), z.json())
const toolOutputSchemaCache = new WeakMap<z.ZodType, JsonObject>()

type JsonSchemaToTsOptions = {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxTotalRefExpansions?: number
  readonly maxRenderBytes?: number
  readonly rootSchema?: JsonObject
  readonly includePropertyDescriptions?: boolean
}

type ConversionState = {
  readonly rootSchema: JsonObject
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxTotalRefExpansions: number
  readonly includePropertyDescriptions: boolean
  nodes: number
  totalRefExpansions: number
  remainingRenderBytes: number
}

function isString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isBoolean(value: JsonValue | undefined): value is boolean {
  return Object.prototype.toString.call(value) === '[object Boolean]'
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value
}

function deepFreezeJsonValue(value: JsonValue): void {
  if (Array.isArray(value)) {
    if (Object.isFrozen(value)) return
    for (const item of value) {
      deepFreezeJsonValue(item)
    }
    Object.freeze(value)
    return
  }
  if (isJsonObject(value)) {
    if (Object.isFrozen(value)) return
    for (const child of Object.values(value)) {
      deepFreezeJsonValue(child)
    }
    Object.freeze(value)
  }
}

/** Projects a registered output contract onto a deep-frozen, WeakMap-cached JSON Schema. */
function toToolOutputJsonSchema<Output>(schema: z.ZodType<Output>): JsonObject {
  const cached = toolOutputSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const { $schema: _omitted, ...jsonSchema } = z.toJSONSchema(schema, { io: 'output' })
  const parsed = JsonSchemaObjectValidator.parse(jsonSchema)
  deepFreezeJsonValue(parsed)
  toolOutputSchemaCache.set(schema, parsed)
  return parsed
}

function sanitizeDocText(raw: string, maxChars: number): string {
  const collapsed = raw.replaceAll('*/', '*\\/').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function formatPropertyKey(key: string): string {
  return VALID_IDENT_PATTERN.test(key) ? key : JSON.stringify(key)
}

function needsParensForArray(typeExpr: string): boolean {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < typeExpr.length; i += 1) {
    const ch = typeExpr[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(' || ch === '<') {
      depth += 1
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')' || ch === '>') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && (ch === '|' || ch === '&')) {
      return true
    }
  }
  return false
}

function wrapForArray(typeExpr: string): string {
  return needsParensForArray(typeExpr) ? `(${typeExpr})` : typeExpr
}

function deduplicateTypes(types: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of types) {
    if (!seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

function resolveLocalRef(root: JsonObject, ref: string): JsonObject | undefined {
  if (!ref.startsWith('#/')) return undefined
  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
  let cursor: JsonValue = root
  for (const segment of segments) {
    if (!isJsonObject(cursor) || !Object.hasOwn(cursor, segment)) return undefined
    cursor = cursor[segment]
  }
  return isJsonObject(cursor) ? cursor : undefined
}

function chargeRenderWork(state: ConversionState, bytes: number): boolean {
  if (bytes > state.remainingRenderBytes) {
    return false
  }
  state.remainingRenderBytes -= bytes
  return true
}

function degradeToUnknown(state: ConversionState): string {
  state.remainingRenderBytes = Math.max(0, state.remainingRenderBytes - 7)
  return 'unknown'
}

function estimateLiteralUpperBoundBytes(
  value: JsonValue,
  depth: number,
  maxDepth: number,
  budget: number
): number {
  if (value === null) return 4
  if (value === true) return 4
  if (value === false) return 5
  if (isString(value)) return value.length * 6 + 2
  if (Object.prototype.toString.call(value) === '[object Number]') return 24
  if (depth >= maxDepth) return 7
  if (Array.isArray(value)) {
    let total = 2
    for (const item of value) {
      total += 2 + estimateLiteralUpperBoundBytes(item, depth + 1, maxDepth, budget)
      if (total > budget) return total
    }
    return total
  }
  if (isJsonObject(value)) {
    let total = 4
    for (const [key, child] of Object.entries(value)) {
      total +=
        key.length * 6 + 4 + estimateLiteralUpperBoundBytes(child, depth + 1, maxDepth, budget)
      if (total > budget) return total
    }
    return total
  }
  return 7
}

function formatLiteralValue(value: JsonValue, depth: number, state: ConversionState): string {
  const upperBound = estimateLiteralUpperBoundBytes(
    value,
    depth,
    state.maxDepth,
    state.remainingRenderBytes
  )
  if (upperBound > state.remainingRenderBytes) {
    return degradeToUnknown(state)
  }
  if (value === null) {
    return chargeRenderWork(state, 4) ? 'null' : degradeToUnknown(state)
  }
  if (
    isString(value) ||
    isBoolean(value) ||
    Object.prototype.toString.call(value) === '[object Number]'
  ) {
    const rendered = JSON.stringify(value)
    return chargeRenderWork(state, rendered.length) ? rendered : degradeToUnknown(state)
  }
  if (depth >= state.maxDepth) return degradeToUnknown(state)
  if (Array.isArray(value)) {
    const items: string[] = []
    for (const entry of value) {
      if (!chargeRenderWork(state, 2)) return degradeToUnknown(state)
      items.push(formatLiteralValue(entry, depth + 1, state))
    }
    return `[${items.join(', ')}]`
  }
  if (isJsonObject(value)) {
    const entries: string[] = []
    for (const [k, v] of Object.entries(value)) {
      const keyRendered = formatPropertyKey(k)
      if (!chargeRenderWork(state, keyRendered.length + 4)) return degradeToUnknown(state)
      const valRendered = formatLiteralValue(v, depth + 1, state)
      entries.push(`${keyRendered}: ${valRendered}`)
    }
    return entries.length === 0 ? 'Record<string, never>' : `{ ${entries.join('; ')} }`
  }
  return degradeToUnknown(state)
}

function convertObjectSchema(
  schema: JsonObject,
  state: ConversionState,
  depth: number,
  visitingRefs: ReadonlySet<string>
): string {
  const requiredSet = new Set<string>()
  if (Array.isArray(schema.required)) {
    for (const entry of schema.required) {
      if (isString(entry)) requiredSet.add(entry)
    }
  }

  const members: string[] = []
  let truncatedByBudget = false
  if (isJsonObject(schema.properties)) {
    for (const [key, propValue] of Object.entries(schema.properties)) {
      const propKey = formatPropertyKey(key)
      const optionalFlag = requiredSet.has(key) ? '' : '?'
      const framingBytes = propKey.length + optionalFlag.length + 6
      if (state.remainingRenderBytes < framingBytes + 40) {
        truncatedByBudget = true
        break
      }
      state.remainingRenderBytes -= framingBytes
      let propType: string
      let propDoc = ''
      if (isJsonObject(propValue)) {
        propType = convertSchema(propValue, state, depth + 1, visitingRefs)
        if (state.includePropertyDescriptions && isString(propValue.description)) {
          const summary = sanitizeDocText(propValue.description, MAX_PROP_DOC_CHARS)
          if (summary.length > 0) {
            const candidateDoc = `/** ${summary} */ `
            if (chargeRenderWork(state, candidateDoc.length)) {
              propDoc = candidateDoc
            }
          }
        }
      } else if (propValue === false) {
        propType = 'never'
      } else {
        propType = degradeToUnknown(state)
      }
      members.push(`${propDoc}${propKey}${optionalFlag}: ${propType}`)
    }
  }

  if (truncatedByBudget) {
    if (members.length === 0) {
      return 'Record<string, unknown>'
    }
    members.push('[key: string]: unknown')
    return `{ ${members.join('; ')} }`
  }

  const additional = schema.additionalProperties
  if (members.length === 0) {
    if (additional === false) return 'Record<string, never>'
    if (isJsonObject(additional)) {
      const valType = convertSchema(additional, state, depth + 1, visitingRefs)
      return `Record<string, ${valType}>`
    }
    return 'Record<string, unknown>'
  }

  if (isJsonObject(additional)) {
    const valType = convertSchema(additional, state, depth + 1, visitingRefs)
    members.push(`[key: string]: ${valType}`)
  }

  return `{ ${members.join('; ')} }`
}

function convertArraySchema(
  schema: JsonObject,
  state: ConversionState,
  depth: number,
  visitingRefs: ReadonlySet<string>
): string {
  const prefixItems = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined

  if (prefixItems !== undefined) {
    const tupleParts: string[] = []
    for (const item of prefixItems) {
      if (isJsonObject(item)) {
        tupleParts.push(convertSchema(item, state, depth + 1, visitingRefs))
      } else if (item === false) {
        tupleParts.push('never')
      } else {
        tupleParts.push('unknown')
      }
    }
    const restCandidate = Array.isArray(schema.prefixItems) ? schema.items : schema.additionalItems
    if (isJsonObject(restCandidate)) {
      const restType = convertSchema(restCandidate, state, depth + 1, visitingRefs)
      tupleParts.push(`...${wrapForArray(restType)}[]`)
    }
    return `[${tupleParts.join(', ')}]`
  }

  if (isJsonObject(schema.items)) {
    const itemType = convertSchema(schema.items, state, depth + 1, visitingRefs)
    return `${wrapForArray(itemType)}[]`
  }
  if (schema.items === false) {
    return '[]'
  }
  return 'unknown[]'
}

function convertSingleTypeKeyword(
  typeName: string,
  schema: JsonObject,
  state: ConversionState,
  depth: number,
  visitingRefs: ReadonlySet<string>
): string {
  if (typeName === 'string') return 'string'
  if (typeName === 'number' || typeName === 'integer') return 'number'
  if (typeName === 'boolean') return 'boolean'
  if (typeName === 'null') return 'null'
  if (typeName === 'array') return convertArraySchema(schema, state, depth, visitingRefs)
  if (typeName === 'object') return convertObjectSchema(schema, state, depth, visitingRefs)
  return 'unknown'
}

function applyNullable(typeExpr: string, nullable: boolean): string {
  if (!nullable) return typeExpr
  const parts = typeExpr.split(' | ')
  if (parts.includes('null')) return typeExpr
  return `${typeExpr} | null`
}

function convertSchema(
  schema: JsonObject,
  state: ConversionState,
  depth: number,
  visitingRefs: ReadonlySet<string>
): string {
  if (state.remainingRenderBytes < 7) return 'unknown'
  if (depth > state.maxDepth) return degradeToUnknown(state)
  state.nodes += 1
  if (state.nodes > state.maxNodes) return degradeToUnknown(state)

  const nullable = schema.nullable === true

  if (isString(schema.$ref)) {
    const ref = schema.$ref
    if (visitingRefs.has(ref)) return degradeToUnknown(state)
    if (state.totalRefExpansions >= state.maxTotalRefExpansions) return degradeToUnknown(state)
    const target = resolveLocalRef(state.rootSchema, ref)
    if (target === undefined) return degradeToUnknown(state)
    state.totalRefExpansions += 1
    const nextVisiting = new Set(visitingRefs)
    nextVisiting.add(ref)
    const expanded = convertSchema(target, state, depth + 1, nextVisiting)
    return applyNullable(expanded, nullable)
  }

  if (Object.hasOwn(schema, 'const')) {
    const literal = formatLiteralValue(schema.const, depth, state)
    return applyNullable(literal, nullable)
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) return 'never'
    const renderedItems: string[] = []
    for (const entry of schema.enum) {
      if (renderedItems.length > 0 && !chargeRenderWork(state, 3)) {
        renderedItems.push(degradeToUnknown(state))
        break
      }
      if (state.remainingRenderBytes < 12) {
        renderedItems.push(degradeToUnknown(state))
        break
      }
      renderedItems.push(formatLiteralValue(entry, depth, state))
    }
    const literals = deduplicateTypes(renderedItems)
    return applyNullable(literals.join(' | '), nullable)
  }

  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined
  if (unionBranches !== undefined && unionBranches.length > 0) {
    const branchTypes: string[] = []
    for (const branch of unionBranches) {
      if (isJsonObject(branch)) {
        branchTypes.push(convertSchema(branch, state, depth + 1, visitingRefs))
      } else if (branch === false) {
        branchTypes.push('never')
      } else {
        branchTypes.push('unknown')
      }
    }
    const unique = deduplicateTypes(branchTypes)
    return applyNullable(unique.length > 0 ? unique.join(' | ') : 'unknown', nullable)
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const intersectionTypes: string[] = []
    for (const branch of schema.allOf) {
      if (isJsonObject(branch)) {
        intersectionTypes.push(convertSchema(branch, state, depth + 1, visitingRefs))
      }
    }
    const unique = deduplicateTypes(intersectionTypes)
    return applyNullable(unique.length > 0 ? unique.join(' & ') : 'unknown', nullable)
  }

  if (Array.isArray(schema.type)) {
    const resolved: string[] = []
    for (const typeEntry of schema.type) {
      if (isString(typeEntry)) {
        resolved.push(convertSingleTypeKeyword(typeEntry, schema, state, depth, visitingRefs))
      }
    }
    const unique = deduplicateTypes(resolved)
    return applyNullable(unique.length > 0 ? unique.join(' | ') : 'unknown', nullable)
  }

  if (isString(schema.type)) {
    const prim = convertSingleTypeKeyword(schema.type, schema, state, depth, visitingRefs)
    if (schema.type !== 'object' && schema.type !== 'array') {
      if (!chargeRenderWork(state, prim.length)) return 'unknown'
    }
    return applyNullable(prim, nullable)
  }

  if (isJsonObject(schema.properties) || Object.hasOwn(schema, 'additionalProperties')) {
    return applyNullable(convertObjectSchema(schema, state, depth, visitingRefs), nullable)
  }

  if (
    isJsonObject(schema.items) ||
    Array.isArray(schema.items) ||
    Array.isArray(schema.prefixItems)
  ) {
    return applyNullable(convertArraySchema(schema, state, depth, visitingRefs), nullable)
  }

  return applyNullable('unknown', nullable)
}

/**
 * Converts a bounded JSON Schema object into a compact TypeScript type expression.
 * Enforces hard depth (`<= 10`), node (`<= 256`), total local `$ref` fan-out (`<= 32`),
 * and incremental render work byte (`<= 64 KiB`) limits plus local `$ref` cycle guards.
 */
function jsonSchemaToTypeScript(schema: JsonObject, options?: JsonSchemaToTsOptions): string {
  const requestedDepth = options?.maxDepth ?? DEFAULT_MAX_SCHEMA_DEPTH
  const requestedNodes = options?.maxNodes ?? DEFAULT_MAX_SCHEMA_NODES
  const requestedRefExpansions = options?.maxTotalRefExpansions ?? DEFAULT_MAX_TOTAL_REF_EXPANSIONS
  const requestedRenderBytes = options?.maxRenderBytes ?? DEFAULT_MAX_RENDER_WORK_BYTES
  const maxDepth = Math.max(1, Math.min(DEFAULT_MAX_SCHEMA_DEPTH, Math.trunc(requestedDepth)))
  const maxNodes = Math.max(1, Math.min(DEFAULT_MAX_SCHEMA_NODES, Math.trunc(requestedNodes)))
  const maxTotalRefExpansions = Math.max(1, Math.trunc(requestedRefExpansions))
  const maxRenderBytes = Math.max(64, Math.trunc(requestedRenderBytes))

  const state: ConversionState = {
    rootSchema: options?.rootSchema ?? schema,
    maxDepth,
    maxNodes,
    maxTotalRefExpansions,
    includePropertyDescriptions: options?.includePropertyDescriptions === true,
    nodes: 0,
    totalRefExpansions: 0,
    remainingRenderBytes: maxRenderBytes
  }
  const rendered = convertSchema(schema, state, 0, new Set<string>())
  if (rendered.length > maxRenderBytes) {
    return 'unknown'
  }
  return rendered
}

export {
  DEFAULT_MAX_RENDER_WORK_BYTES,
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  DEFAULT_MAX_TOTAL_REF_EXPANSIONS,
  type JsonSchemaToTsOptions,
  jsonSchemaToTypeScript,
  toToolOutputJsonSchema
}
