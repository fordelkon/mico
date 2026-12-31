import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  ChatDocumentPartSchema,
  type ChatMessage,
  ChatMessageRoleSchema,
  ChatReasoningPartSchema,
  type ChatSkillInvocationPart,
  ChatSkillInvocationPartSchema,
  type ChatToolTracePart,
  ChatToolTracePartSchema,
  SteeringMarkerSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type { CasBlobStore } from '@main/data/cas-blob-store'

import { parseToolTracePayload, type StoredToolTrace } from '@mico/coding-agent'
import { readVerifiedBlob } from './event-integrity'

/**
 * The renderer-visible form of a persisted chat message: the parts that carry
 * transcript meaning, without model-only payload such as tool call arguments.
 */
type VisibleMessage = {
  role: ChatMessage['role']
  parts: Array<
    | { type: 'text'; text: string }
    | { type: 'document'; name: string; text: string }
    | { type: 'reasoning'; text: string }
    | ChatToolTracePart
    | ChatSkillInvocationPart
    | z.infer<typeof SteeringMarkerSchema>
  >
  metadata?: { completionState?: 'complete' | 'stopped' }
}

/** Run-level tool activity totals appended once when a run reaches a terminal state. */
type ToolTraceSummary = {
  total: number
  succeeded: number
  failed: number
  summary: string
}

const VisibleMessageSchema: z.ZodType<VisibleMessage> = z.object({
  role: ChatMessageRoleSchema,
  parts: z.array(
    z.union([
      z.object({ type: z.literal('text'), text: z.string() }),
      ChatDocumentPartSchema,
      ChatReasoningPartSchema,
      ChatToolTracePartSchema,
      SteeringMarkerSchema,
      ChatSkillInvocationPartSchema
    ])
  ),
  metadata: z.object({ completionState: z.enum(['complete', 'stopped']).optional() }).optional()
})

const ToolTraceSummarySchema: z.ZodType<ToolTraceSummary> = z.object({
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  summary: z.string().trim().min(1).max(500)
})

const PresentationRefSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('edit'),
    editsBlobDigest: z.string(),
    isTruncated: z.boolean()
  }),
  z.object({
    type: z.literal('write'),
    contentBlobDigest: z.string(),
    isTruncated: z.boolean(),
    operation: z.enum(['created', 'replaced', 'unknown'])
  }),
  z.object({
    type: z.enum(['bash', 'read', 'search', 'code-program']),
    contentBlobDigest: z.string(),
    isTruncated: z.boolean()
  })
])

// Keep the journal writer constrained to the same references that replay accepts.
type StoredToolPresentationRef = z.infer<typeof PresentationRefSchema>

/** Removes the presentation payload from a `StoredToolTrace` so metadata stays compact. */
function stripToolTracePresentation(trace: StoredToolTrace): StoredToolTrace {
  const { presentation: _presentation, ...meta } = trace
  return meta
}

/**
 * Hydrates a normalized `tool_traces` row by resolving its CAS `presentation_ref_json`
 * blob when present and verifying blob integrity on read.
 */
function hydrateToolTraceRecord(
  traceMetaJson: string,
  presentationRefJson: string | null,
  blobs: CasBlobStore
): StoredToolTrace {
  if (!presentationRefJson) {
    return parseToolTracePayload(`{"trace":${traceMetaJson}}`).trace
  }

  // SAFETY: traceMetaJson stores canonical JSON of StoredToolTrace without presentation, validated below by parseToolTracePayload.
  const base = JSON.parse(traceMetaJson) as StoredToolTrace
  const ref = PresentationRefSchema.parse(JSON.parse(presentationRefJson))
  if (ref.type === 'edit') {
    const editsJson = readVerifiedBlob(blobs, ref.editsBlobDigest)
    // SAFETY: editsBlobDigest stores JSON-serialized edit entries validated below by parseToolTracePayload.
    const edits = JSON.parse(editsJson) as Extract<
      NonNullable<StoredToolTrace['presentation']>,
      { type: 'edit' }
    >['edits']
    return parseToolTracePayload(
      JSON.stringify({
        trace: {
          ...base,
          presentation: {
            type: 'edit',
            edits,
            isTruncated: ref.isTruncated
          }
        }
      })
    ).trace
  }

  const content = readVerifiedBlob(blobs, ref.contentBlobDigest)
  const presentation =
    ref.type === 'write'
      ? {
          type: 'write' as const,
          content,
          isTruncated: ref.isTruncated,
          operation: ref.operation
        }
      : {
          type: ref.type,
          content,
          isTruncated: ref.isTruncated
        }
  return parseToolTracePayload(
    JSON.stringify({
      trace: {
        ...base,
        presentation
      }
    })
  ).trace
}

/**
 * Persisted transcripts preserve the exact stream order: an agent run is the
 * activity between two text outputs, so reasoning, tool traces and interim
 * texts keep their positions instead of collapsing into one trailing blob.
 */
function visibleMessage(message: ChatMessage): VisibleMessage {
  const parts: VisibleMessage['parts'] = []
  for (const part of message.parts) {
    if (part.type === 'text') parts.push({ type: 'text', text: part.text })
    else if (part.type === 'document') parts.push(part)
    else if (part.type === 'reasoning') parts.push({ type: 'reasoning', text: part.text })
    else if (
      part.type === 'tool-trace' ||
      part.type === 'data-skill-invocation' ||
      part.type === 'data-steering'
    )
      parts.push(part)
  }
  const visible: VisibleMessage = {
    role: message.role,
    parts
  }
  if (message.metadata) visible.metadata = message.metadata
  return VisibleMessageSchema.parse(visible)
}

function parseVisibleMessage(raw: string): VisibleMessage {
  return VisibleMessageSchema.parse(JSON.parse(raw))
}

function toReplayAssistant(
  assistant: Extract<ChatProviderMessage, { role: 'assistant' }>
): Extract<ChatProviderMessage, { role: 'assistant' }> {
  return {
    ...assistant,
    parts: assistant.parts.filter(
      (part) => part.type !== 'reasoning' || Boolean(part.providerMetadata)
    )
  }
}

export type { StoredToolPresentationRef, ToolTraceSummary, VisibleMessage }
export {
  ToolTraceSummarySchema,
  VisibleMessageSchema,
  hydrateToolTraceRecord,
  parseVisibleMessage,
  stripToolTracePresentation,
  toReplayAssistant,
  visibleMessage
}
