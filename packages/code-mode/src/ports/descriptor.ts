import type { JsonObject } from '@mico/ai-providers'
import type { CodeModeNamespace, McpToolAnnotations } from '@mico/protocol'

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
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
  readonly mcp?: CodeModeMcpDescriptorMeta
  readonly hidden?: boolean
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

export type { CodeModeMcpDescriptorMeta, CodeModeToolDescriptor, McpStubToolDescriptor }
