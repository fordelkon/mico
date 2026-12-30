import type { JsonObject } from '@mico/ai-providers'
import type {
  ApprovalGrantRequest,
  CodeModeNamespace,
  McpToolAnnotations,
  PermissionSessionRule
} from '@mico/protocol'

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

type CodeModeMcpDescriptorMeta = {
  readonly serverId: string
  readonly serverName: string
  readonly serverSlug?: string
  readonly toolName: string
  readonly schemaDigest?: string
}

/**
 * Single-source-of-truth descriptor for any tool exposed into the Code Mode SDK.
 * Drives both `.d.ts` declaration generation and 1:1 QuickJS runtime bindings.
 */
type CodeModeToolDescriptor = {
  readonly name: string
  readonly namespace: CodeModeNamespace
  readonly method: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly outputSchema?: JsonObject
  readonly isConcurrencySafe?: boolean
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
  readonly mcp?: CodeModeMcpDescriptorMeta
  readonly hidden?: boolean
}

type CodeModePreApprovedDecision = {
  readonly approved: true
  /** Input shown to the user after preflight hooks, or their replacement if edited. */
  readonly expectedInput?: JsonObject
  readonly modifiedInput?: JsonObject
  readonly sessionRule?: PermissionSessionRule
  readonly grant?: ApprovalGrantRequest
  readonly reason?: string
}

type McpStubToolDescriptor = {
  readonly serverId: string
  readonly serverName: string
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly annotations?: McpToolAnnotations
  readonly schemaDigest?: string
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

function toCamelCaseMethodName(toolName: string): string {
  const parts = toolName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
  if (parts.length === 0) return 'tool'
  const [first, ...rest] = parts
  const combined =
    first.toLowerCase() +
    rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join('')
  return sanitizeIdentifier(combined, 'tool')
}

export {
  type CodeModeMcpDescriptorMeta,
  type CodeModePreApprovedDecision,
  type CodeModeToolDescriptor,
  type McpStubToolDescriptor,
  sanitizeIdentifier,
  toCamelCaseMethodName
}
