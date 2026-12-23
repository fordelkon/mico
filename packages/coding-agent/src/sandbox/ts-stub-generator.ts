import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { McpToolAnnotations } from '../contracts/mcp'

const DEFAULT_MAX_SCHEMA_DEPTH = 10
const DEFAULT_MAX_SCHEMA_NODES = 256
const MAX_DOC_SUMMARY_CHARS = 200
const MAX_PROP_DOC_CHARS = 96

const VALID_IDENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const RESERVED_TS_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'let',
  'static',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
  'await'
])

type JsonSchemaToTsOptions = {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly rootSchema?: JsonObject
  readonly includePropertyDescriptions?: boolean
}

type McpStubToolDescriptor = {
  readonly serverId: string
  readonly serverName: string
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly annotations?: McpToolAnnotations
}

type GenerateMcpStubsOptions = {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly includePropertyDescriptions?: boolean
}

type ConversionState = {
  readonly rootSchema: JsonObject
  readonly maxDepth: number
  readonly maxNodes: number
  readonly includePropertyDescriptions: boolean
  nodes: number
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

function sanitizeDocText(raw: string, maxChars: number): string {
  const collapsed = raw.replaceAll('*/', '*\\/').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function formatPropertyKey(key: string): string {
  return VALID_IDENT_PATTERN.test(key) ? key : JSON.stringify(key)
}

function sanitizeFunctionIdentifier(name: string): string {
  let candidate = name.replace(/[^A-Za-z0-9_$]/g, '_')
  if (candidate.length === 0 || /^[0-9]/.test(candidate)) {
    candidate = `_${candidate}`
  }
  if (RESERVED_TS_KEYWORDS.has(candidate)) {
    candidate = `${candidate}_`
  }
  return candidate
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

function formatLiteralValue(value: JsonValue, depth: number, maxDepth: number): string {
  if (value === null) return 'null'
  if (
    isString(value) ||
    isBoolean(value) ||
    Object.prototype.toString.call(value) === '[object Number]'
  ) {
    return JSON.stringify(value)
  }
  if (depth >= maxDepth) return 'unknown'
  if (Array.isArray(value)) {
    const items = value.map((entry) => formatLiteralValue(entry, depth + 1, maxDepth))
    return `[${items.join(', ')}]`
  }
  if (isJsonObject(value)) {
    const entries = Object.entries(value).map(
      ([k, v]) => `${formatPropertyKey(k)}: ${formatLiteralValue(v, depth + 1, maxDepth)}`
    )
    return entries.length === 0 ? 'Record<string, never>' : `{ ${entries.join('; ')} }`
  }
  return 'unknown'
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
  if (isJsonObject(schema.properties)) {
    for (const [key, propValue] of Object.entries(schema.properties)) {
      const propKey = formatPropertyKey(key)
      const optionalFlag = requiredSet.has(key) ? '' : '?'
      let propType: string
      let propDoc = ''
      if (isJsonObject(propValue)) {
        propType = convertSchema(propValue, state, depth + 1, visitingRefs)
        if (state.includePropertyDescriptions && isString(propValue.description)) {
          const summary = sanitizeDocText(propValue.description, MAX_PROP_DOC_CHARS)
          if (summary.length > 0) propDoc = `/** ${summary} */ `
        }
      } else if (propValue === false) {
        propType = 'never'
      } else {
        propType = 'unknown'
      }
      members.push(`${propDoc}${propKey}${optionalFlag}: ${propType}`)
    }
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
  if (depth > state.maxDepth) return 'unknown'
  state.nodes += 1
  if (state.nodes > state.maxNodes) return 'unknown'

  const nullable = schema.nullable === true

  if (isString(schema.$ref)) {
    const ref = schema.$ref
    if (visitingRefs.has(ref)) return 'unknown'
    const target = resolveLocalRef(state.rootSchema, ref)
    if (target === undefined) return 'unknown'
    const nextVisiting = new Set(visitingRefs)
    nextVisiting.add(ref)
    return applyNullable(convertSchema(target, state, depth + 1, nextVisiting), nullable)
  }

  if (Object.hasOwn(schema, 'const')) {
    return applyNullable(formatLiteralValue(schema.const, depth, state.maxDepth), nullable)
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) return 'never'
    const literals = deduplicateTypes(
      schema.enum.map((entry) => formatLiteralValue(entry, depth, state.maxDepth))
    )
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
    return applyNullable(
      convertSingleTypeKeyword(schema.type, schema, state, depth, visitingRefs),
      nullable
    )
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
 * Enforces hard depth (`<= 10`) and node (`<= 256`) limits plus local `$ref` cycle guards.
 */
function jsonSchemaToTypeScript(schema: JsonObject, options?: JsonSchemaToTsOptions): string {
  const requestedDepth = options?.maxDepth ?? DEFAULT_MAX_SCHEMA_DEPTH
  const requestedNodes = options?.maxNodes ?? DEFAULT_MAX_SCHEMA_NODES
  const maxDepth = Math.max(1, Math.min(DEFAULT_MAX_SCHEMA_DEPTH, Math.trunc(requestedDepth)))
  const maxNodes = Math.max(1, Math.min(DEFAULT_MAX_SCHEMA_NODES, Math.trunc(requestedNodes)))

  const state: ConversionState = {
    rootSchema: options?.rootSchema ?? schema,
    maxDepth,
    maxNodes,
    includePropertyDescriptions: options?.includePropertyDescriptions === true,
    nodes: 0
  }
  return convertSchema(schema, state, 0, new Set<string>())
}

function formatAnnotationTags(annotations?: McpToolAnnotations): string {
  const tags: string[] = []
  if (annotations === undefined) {
    tags.push('@openWorld', '@destructive')
  } else {
    if (annotations.readOnlyHint) tags.push('@readOnly')
    if (annotations.idempotentHint) tags.push('@idempotent')
    if (annotations.destructiveHint) tags.push('@destructive')
    if (annotations.openWorldHint) tags.push('@openWorld')
  }
  return tags.join(' ')
}

/**
 * Renders concise `declare namespace mcp { ... }` `.d.ts` interface declarations
 * for on-demand MCP tool discovery with JSDoc summaries and annotation comments.
 */
function generateMcpToolStubs(
  tools: readonly McpStubToolDescriptor[],
  options?: GenerateMcpStubsOptions
): string {
  if (tools.length === 0) return 'declare namespace mcp {}\n'

  const usedIdentifiers = new Set<string>()
  const declarations: string[] = []

  for (const tool of tools) {
    const baseIdent = sanitizeFunctionIdentifier(tool.name)
    let ident = baseIdent
    if (usedIdentifiers.has(ident)) {
      const serverPrefix = sanitizeFunctionIdentifier(tool.serverName)
      ident = `${serverPrefix}_${baseIdent}`
    }
    let suffix = 2
    while (usedIdentifiers.has(ident)) {
      ident = `${baseIdent}_${suffix}`
      suffix += 1
    }
    usedIdentifiers.add(ident)

    const summary = sanitizeDocText(
      tool.description || tool.title || tool.name,
      MAX_DOC_SUMMARY_CHARS
    )
    const serverLabel = sanitizeDocText(tool.serverName, 64)
    const annotationLine = formatAnnotationTags(tool.annotations)
    const argsType = jsonSchemaToTypeScript(tool.inputSchema, options)

    const docLines = ['  /**', `   * ${summary}`, `   * @server ${serverLabel} (${tool.serverId})`]
    if (ident !== tool.name) {
      docLines.push(`   * @tool ${sanitizeDocText(tool.name, 128)}`)
    }
    if (annotationLine.length > 0) {
      docLines.push(`   * ${annotationLine}`)
    }
    docLines.push('   */')
    docLines.push(`  function ${ident}(args: ${argsType}): Promise<string>;`)
    declarations.push(docLines.join('\n'))
  }

  return `declare namespace mcp {\n${declarations.join('\n\n')}\n}\n`
}

export {
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  generateMcpToolStubs,
  jsonSchemaToTypeScript,
  type GenerateMcpStubsOptions,
  type JsonSchemaToTsOptions,
  type McpStubToolDescriptor
}
