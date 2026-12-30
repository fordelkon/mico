import type { JsonObject } from '@mico/ai-providers'
import type { McpToolAnnotations } from '@mico/protocol/schemas'

interface McpToolCallResult {
  /** Bounded text for the model-facing presenter. */
  readonly text: string
  /** Complete JSON after host binding redaction, independent of the text preview. */
  readonly structuredJson?: string
}

interface McpTool {
  readonly serverId: string
  readonly serverName: string
  /** Credential-free endpoint or executable with arguments, for the approval UI only. */
  readonly target: string
  readonly name: string
  readonly title?: string
  readonly namespace?: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly schemaDigest?: string
  readonly schemaBytes?: number
  readonly annotations?: McpToolAnnotations
  readonly timeoutMs?: number
  /** Optional local check before prompting. Must not contact a server or grant approval. */
  readonly assertCallable?: (args: JsonObject) => void | Promise<void>
  /** Recheck identity, current permissions and schema before sending the approved input. */
  readonly call: (args: JsonObject, signal: AbortSignal) => Promise<string>
  /** Same checks and single dispatch as call, with an optional machine-readable result. */
  readonly callWithData?: (args: JsonObject, signal: AbortSignal) => Promise<McpToolCallResult>
}

interface McpToolSource {
  /** Return enabled tools from local discovery data without starting an external server. */
  snapshot(): readonly McpTool[] | Promise<readonly McpTool[]>
}

export type { McpTool, McpToolCallResult, McpToolSource }
