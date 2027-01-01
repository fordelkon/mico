import {
  type JsonSchemaToTsOptions,
  jsonSchemaToTypeScript,
  type McpStubToolDescriptor
} from '@mico/code-mode'
import type { JsonObject } from '@mico/ai-providers'
import { CallMcpToolOutputSchema } from '@mico/protocol/schemas'
import { toToolOutputJsonSchema } from '../core/contract'

const MAX_DOC_SUMMARY_CHARS = 200

const MCP_OUTPUT_SCHEMA = toToolOutputJsonSchema(CallMcpToolOutputSchema)
const MCP_RESULT_DECLARATION = `type McpToolResult = ${jsonSchemaToTypeScript(MCP_OUTPUT_SCHEMA)};`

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

interface BoundMcpStubDescriptor {
  readonly serverId: string
  readonly serverName: string
  readonly serverSlug: string
  readonly toolName: string
  readonly method: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
  readonly schemaDigest?: string
}

function sanitizeDocText(raw: string, maxChars: number): string {
  const collapsed = raw.replaceAll('*/', '*\\/').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function sanitizeIdentifier(raw: string, fallback = 'fn'): string {
  let candidate = raw.trim().replace(/[^A-Za-z0-9_$]+/g, '_')
  candidate = candidate.replace(/^_+|_+$/g, '') || fallback
  if (/^[0-9]/.test(candidate)) {
    candidate = `_${candidate}`
  }
  if (RESERVED_TS_KEYWORDS.has(candidate)) {
    candidate = `${candidate}_`
  }
  return candidate
}

function toServerSlug(serverName: string): string {
  const lowered = serverName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return sanitizeIdentifier(lowered || 'server', 'server')
}

function uniqueIdentifier(base: string, used: Set<string>): string {
  let name = base
  for (let suffix = 2; used.has(name); suffix += 1) name = `${base}_${suffix}`
  used.add(name)
  return name
}

function hasRequiredInputProperties(schema: JsonObject): boolean {
  return Array.isArray(schema.required) && schema.required.length > 0
}

function formatAnnotationTags(annotations: {
  readonly readOnly?: boolean
  readonly idempotent?: boolean
  readonly destructive?: boolean
  readonly openWorld?: boolean
}): string {
  const tags: string[] = []
  if (annotations.readOnly === true) tags.push('@readOnly')
  if (annotations.idempotent === true) tags.push('@idempotent')
  if (annotations.openWorld === true) tags.push('@openWorld')
  if (annotations.destructive === true) tags.push('@destructive')
  return tags.join(' ')
}

function renderMethodDoc(
  indent: string,
  description: string,
  extraTags: readonly string[]
): string[] {
  const summary = sanitizeDocText(description, MAX_DOC_SUMMARY_CHARS)
  const lines = [`${indent}/**`, `${indent} * ${summary}`]
  for (const tag of extraTags) {
    if (tag.length > 0) {
      lines.push(`${indent} * ${tag}`)
    }
  }
  lines.push(`${indent} */`)
  return lines
}

/**
 * Resolves unique `serverSlug` and `method` identifiers across the complete MCP
 * snapshot before ranking, filtering, or paging so stubs remain stable across pages.
 */
function bindMcpStubDescriptors(tools: readonly McpStubToolDescriptor[]): BoundMcpStubDescriptor[] {
  const usedSlugs = new Set<string>()
  const servers = new Map<string, { slug: string; methods: Set<string> }>()
  return tools.map((tool) => {
    let server = servers.get(tool.serverId)
    if (!server) {
      const baseSlug = sanitizeIdentifier(toServerSlug(tool.serverName), 'server')
      server = { slug: uniqueIdentifier(baseSlug, usedSlugs), methods: new Set() }
      servers.set(tool.serverId, server)
    }
    const baseMethod = sanitizeIdentifier(tool.name, 'call')
    const method = uniqueIdentifier(baseMethod, server.methods)
    return {
      serverId: tool.serverId,
      serverName: tool.serverName,
      serverSlug: server.slug,
      toolName: tool.name,
      method,
      description: tool.description || tool.title || tool.name,
      inputSchema: tool.inputSchema,
      readOnly: tool.annotations?.readOnlyHint,
      destructive: tool.annotations?.destructiveHint ?? true,
      idempotent: tool.annotations?.idempotentHint,
      openWorld: tool.annotations?.openWorldHint ?? true,
      schemaDigest: tool.schemaDigest
    }
  })
}

function renderBoundMethod(
  descriptor: BoundMcpStubDescriptor,
  options?: JsonSchemaToTsOptions
): string {
  const indent = '    '
  const tags: string[] = [
    `@server ${sanitizeDocText(descriptor.serverName, 64)} (${descriptor.serverId})`
  ]
  if (descriptor.method !== descriptor.toolName) {
    tags.push(`@tool ${sanitizeDocText(descriptor.toolName, 128)}`)
  }
  tags.push(formatAnnotationTags(descriptor))
  const optionalMark = hasRequiredInputProperties(descriptor.inputSchema) ? '' : '?'
  const inputTs = jsonSchemaToTypeScript(descriptor.inputSchema, options)
  return [
    ...renderMethodDoc(indent, descriptor.description, tags),
    `${indent}function ${descriptor.method}(args${optionalMark}: ${inputTs}): Promise<McpToolResult>;`
  ].join('\n')
}

/**
 * Renders compact `declare namespace mcp { ... }` `.d.ts` stubs for pre-bound
 * MCP descriptors (used by `SearchMcpTools({ format: "ts_stub" })`).
 */
function renderBoundMcpStubs(
  descriptors: readonly BoundMcpStubDescriptor[],
  options?: JsonSchemaToTsOptions
): string {
  if (descriptors.length === 0) return 'declare namespace mcp {}\n'
  const groups = new Map<string, BoundMcpStubDescriptor[]>()
  for (const descriptor of descriptors) {
    const existing = groups.get(descriptor.serverId)
    if (existing) {
      existing.push(descriptor)
    } else {
      groups.set(descriptor.serverId, [descriptor])
    }
  }
  const blocks = [...groups.values()].map((methods) => {
    const rendered = methods.map((descriptor) => renderBoundMethod(descriptor, options))
    return `  namespace ${methods[0].serverSlug} {\n${rendered.join('\n\n')}\n  }`
  })
  return `${MCP_RESULT_DECLARATION}\ndeclare namespace mcp {\n${blocks.join('\n\n')}\n}\n`
}

/**
 * Renders compact `declare namespace mcp { ... }` `.d.ts` stubs directly from
 * raw MCP tool descriptors using `@mico/code-mode` schema helpers.
 */
function renderMcpStubDeclarations(
  tools: readonly McpStubToolDescriptor[],
  options?: JsonSchemaToTsOptions
): string {
  return renderBoundMcpStubs(bindMcpStubDescriptors(tools), options)
}

export { bindMcpStubDescriptors, renderBoundMcpStubs, renderMcpStubDeclarations }
export type { BoundMcpStubDescriptor }
