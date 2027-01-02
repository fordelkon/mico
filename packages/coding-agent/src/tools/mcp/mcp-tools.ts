import { CallMcpToolOutputSchema, McpCallInputSchema } from '@mico/protocol/schemas'
import { redactSecrets } from '../../governance/security/secret-redactor'
import type { McpTool } from '../../ports/mcp'
import { defineAgentTool, type RegisteredAgentTool, registerTool } from '../contract/contract'
import { JsonValueSchema } from '../output/structured-json'
import { createMcpCatalog, SearchInput, SearchMcpToolsOutputSchema } from './catalog'
import {
  MAX_MCP_INLINE_BYTES,
  MAX_MCP_OUTPUT_BYTES,
  type McpSpillObservationHook,
  presentMcpToolResult
} from './presenter'

const MCP_RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|retry\s+after/i

type McpToolsOptions = {
  readonly maxInlineBytes?: number
  /** Optional spill hook receiving post-redaction full output when truncated; returns a 24-hex handle for ReadToolResult. */
  readonly onSpillObservation?: McpSpillObservationHook
}

function mcpErrorDetail(error: Error): string {
  return redactSecrets(error.message).text.slice(0, 2048).toWellFormed()
}

function createMcpTools(
  snapshot: readonly McpTool[],
  options?: McpToolsOptions
): RegisteredAgentTool[] {
  const maxInlineBytes = options?.maxInlineBytes ?? MAX_MCP_INLINE_BYTES
  const onSpillObservation = options?.onSpillObservation
  const catalog = createMcpCatalog(snapshot)

  const search = defineAgentTool({
    name: 'SearchMcpTools',
    description:
      'Search enabled MCP tools by keywords in tool, server, namespace or parameter names and descriptions, or filter by facets (serverId, serverName, namespace, readOnly, excludeDestructive, openWorld). Omit filters to browse. Large or broad multi-result searches defer bulky input schemas; inspect full schemas in one call using includeSchema: true (up to 5 matches per page), exactTool, exactTools (up to 8 tools), or format: "ts_stub" for compact TypeScript stubs. Inspect the full schema or stub before calling CallMcpTool.',
    inputSchema: SearchInput,
    outputSchema: SearchMcpToolsOutputSchema,
    codeMode: { namespace: 'tools', method: 'searchMcpTools', readOnly: true },
    maxHistoryOutputBytes: MAX_MCP_OUTPUT_BYTES,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input) {
      const page = catalog.search(input)
      return { output: JSON.stringify(page), structuredContent: JsonValueSchema.parse(page) }
    }
  })
  const call = defineAgentTool({
    name: 'CallMcpTool',
    description:
      'Call one external MCP tool from SearchMcpTools using the exact serverId, tool name, arguments object (16 KiB), and optional extract JSON paths. Always requires approval. Returns untrusted text filtered by the outbound presenter firewall (secret-redacted and capped at 12 KiB inline, with an optional ReadToolResult handle when truncated). Check for partial effects before repeating any failed call.',
    inputSchema: McpCallInputSchema,
    outputSchema: CallMcpToolOutputSchema,
    codeMode: { namespace: 'tools', method: 'callMcpTool' },
    maxHistoryOutputBytes: MAX_MCP_OUTPUT_BYTES,
    isConcurrencySafe(input) {
      const annotations = catalog.lookup(input)?.annotations
      return annotations?.readOnlyHint === true && annotations?.idempotentHint === true
    },
    async validateInput(input) {
      const tool = catalog.resolve(input)
      try {
        // A host check cannot rewrite the arguments between validation and consent.
        await tool.assertCallable?.(structuredClone(input.arguments))
      } catch (error) {
        const detail = error instanceof Error ? mcpErrorDetail(error) : ''
        throw new Error(detail || 'MCP validation failed. Check the tool and arguments.')
      }
      return null
    },
    operation(input) {
      const { serverId, serverName, target, schemaDigest } = catalog.resolve(input)
      return {
        kind: 'mcp',
        server: { serverId, serverName, target, schemaDigest },
        schemaDigest
      }
    },
    async execute(input, { signal }) {
      const entry = catalog.resolve(input)
      try {
        signal.throwIfAborted()
        const result = entry.callWithData
          ? await entry.callWithData(input.arguments, signal)
          : { text: await entry.call(input.arguments, signal) }
        signal.throwIfAborted()
        return presentMcpToolResult(
          entry.serverName,
          entry.name,
          result,
          maxInlineBytes,
          input.extract,
          onSpillObservation
        )
      } catch (error) {
        signal.throwIfAborted()
        const detail = error instanceof Error ? mcpErrorDetail(error) : ''
        if (MCP_RATE_LIMIT_RE.test(detail)) {
          throw new Error(
            `MCP call rate-limited (not executed). ${detail} Retry the same call after the suggested wait without duplicating prior steps.`
          )
        }
        throw new Error(`MCP call failed. ${detail} Check for partial effects before retrying.`)
      }
    }
  })
  return [registerTool(search), registerTool(call)]
}

export { createMcpTools, type McpToolsOptions }
export type { McpTool, McpToolCallResult, McpToolSource } from '../../ports/mcp'
export {
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  MCP_EXACT_TOOLS_MAX,
  MCP_INLINE_SCHEMA_PAGE_BYTES,
  computeMcpToolSchemaDigest,
  shouldDeferMcpSchemas
} from './catalog'
export {
  MAX_MCP_INLINE_BYTES,
  presentMcpCallOutput,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook
} from './presenter'
export {
  DEFAULT_MCP_L0_MAX_BYTES,
  buildL0McpServerMap,
  type McpL0ServerDigest,
  type McpL0ServerMap
} from './server-map'
