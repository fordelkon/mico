import { type McpErrorEnvelope, truncateUtf8Prefix } from '@mico/protocol'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_TIMEOUT_MS,
  type McpToolAnnotations,
  MIN_MCP_TIMEOUT_MS
} from '@shared/ipc/schemas/mcp'

const MAX_ERROR_DETAIL_BYTES = 1_536

type RawToolAnnotations = {
  readonly title?: string
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

type McpFailureOptions = {
  readonly envelope?: McpErrorEnvelope
  readonly isToolError?: boolean
  readonly cause?: Error
}

class McpFailure extends Error {
  readonly envelope?: McpErrorEnvelope
  readonly isToolError: boolean

  constructor(message: string, options: McpFailureOptions = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'McpFailure'
    this.isToolError = options.isToolError ?? false
    if (options.envelope !== undefined) this.envelope = options.envelope
  }
}

/**
 * Normalizes MCP tool annotations with fail-closed MCP specification defaults:
 * readOnlyHint=false, destructiveHint=true, idempotentHint=false, openWorldHint=true.
 */
function normalizeMcpToolAnnotations(
  raw?: RawToolAnnotations,
  toolTitle?: string
): McpToolAnnotations {
  const titleCandidate = (raw?.title?.trim() || toolTitle?.trim())?.slice(0, 256)
  const annotations: McpToolAnnotations = {
    readOnlyHint: raw?.readOnlyHint ?? false,
    destructiveHint: raw?.destructiveHint ?? true,
    idempotentHint: raw?.idempotentHint ?? false,
    openWorldHint: raw?.openWorldHint ?? true
  }
  if (titleCandidate) annotations.title = titleCandidate
  return annotations
}

function clampMcpTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_MCP_TIMEOUT_MS
  return Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.trunc(timeoutMs)))
}

function boundUtf8Detail(text: string, maxByteLen = MAX_ERROR_DETAIL_BYTES): string {
  return truncateUtf8Prefix(text.trim().toWellFormed(), maxByteLen, '…').text
}

function classifyMcpToolError(redactedDetail: string): McpErrorEnvelope {
  const detail = redactedDetail || 'The MCP tool reported an error without details.'
  if (
    /\b(?:401|403|unauthorized|forbidden|permission\s+denied|access\s+denied|invalid\s+(?:api[_\s]?key|token|credentials?))\b/i.test(
      detail
    )
  ) {
    return {
      errorClass: 'auth',
      retryable: false,
      suggestedAction: 'Verify server credentials or permissions before retrying.',
      detail
    }
  }
  if (
    /\b(?:429|rate[\s-]?limit|too\s+many\s+requests|quota\s+exceeded|throttl\w*)\b/i.test(detail)
  ) {
    return {
      errorClass: 'rate_limit',
      retryable: true,
      suggestedAction: 'Wait briefly and retry with narrower scope or a smaller batch.',
      detail
    }
  }
  if (/\b(?:504|timed?\s*out|deadline\s+exceeded)\b/i.test(detail)) {
    return {
      errorClass: 'timeout',
      retryable: true,
      suggestedAction:
        'Check for partial effects, narrow the request, or increase timeout before retrying.',
      detail
    }
  }
  if (
    /\b(?:400|invalid|missing\s+required|schema|validation|bad\s+request|must\s+be|expected\s+(?:string|number|integer|boolean|object|array))\b/i.test(
      detail
    )
  ) {
    return {
      errorClass: 'validation',
      retryable: true,
      suggestedAction: 'Correct the tool arguments against its input schema and retry.',
      detail
    }
  }
  if (/\b(?:404|not\s+found|does\s+not\s+exist|no\s+such|unknown\s+id)\b/i.test(detail)) {
    return {
      errorClass: 'not_found',
      retryable: false,
      suggestedAction: 'Verify the target identifier using a search or list tool before retrying.',
      detail
    }
  }
  return {
    errorClass: 'tool_error',
    retryable: false,
    suggestedAction: 'Inspect the error detail and check for partial effects before retrying.',
    detail
  }
}

function formatSerfFailureMessage(envelope: McpErrorEnvelope): string {
  return `MCP tool error [${envelope.errorClass}, retryable=${envelope.retryable}]: ${envelope.detail} Next action: ${envelope.suggestedAction}`
}

function isAuthHttpError(error: Error | null): boolean {
  return error instanceof StreamableHTTPError && [401, 403].includes(error.code ?? 0)
}

function isReconnectablePreCallError(
  error: Error | null,
  callerSignal: AbortSignal,
  deadline: AbortSignal
): boolean {
  if (callerSignal.aborted || deadline.aborted) return false
  if (error instanceof McpFailure) return false
  if (isAuthHttpError(error)) return false
  return true
}

function normalizeMcpError(
  error: Error | null,
  callerSignal: AbortSignal,
  deadline: AbortSignal
): McpFailure {
  if (callerSignal.aborted) {
    return new McpFailure('MCP operation cancelled.', {
      envelope: {
        errorClass: 'unknown',
        retryable: false,
        suggestedAction: 'Do not retry a cancelled operation unless requested.',
        detail: 'MCP operation cancelled.'
      }
    })
  }
  if (deadline.aborted) {
    return new McpFailure('MCP operation timed out. Check the server before retrying.', {
      envelope: {
        errorClass: 'timeout',
        retryable: true,
        suggestedAction:
          'Check for partial effects, narrow the request, or increase server timeout before retrying.',
        detail: 'MCP operation timed out.'
      }
    })
  }
  if (error instanceof McpFailure) return error
  if (isAuthHttpError(error)) {
    return new McpFailure(
      'MCP server denied access. Check the endpoint and server authentication.',
      {
        envelope: {
          errorClass: 'auth',
          retryable: false,
          suggestedAction: 'Check the endpoint URL and server authentication configuration.',
          detail: 'MCP server denied access.'
        }
      }
    )
  }
  return new McpFailure('MCP connection failed. Check the server and test the connection again.', {
    envelope: {
      errorClass: 'transport',
      retryable: true,
      suggestedAction: 'Check the server and test the connection again before retrying.',
      detail: 'MCP connection failed.'
    }
  })
}

export type { McpFailureOptions, RawToolAnnotations }
export {
  boundUtf8Detail,
  clampMcpTimeoutMs,
  classifyMcpToolError,
  formatSerfFailureMessage,
  isReconnectablePreCallError,
  MAX_ERROR_DETAIL_BYTES,
  McpFailure,
  normalizeMcpError,
  normalizeMcpToolAnnotations
}
