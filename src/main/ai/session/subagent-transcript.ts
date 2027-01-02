import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import {
  extractToolTarget,
  redactSecrets,
  sanitizeToolInputPreview,
  summarizeToolResult
} from '@mico/coding-agent'
import { sliceUtf16Safe } from '@mico/protocol'
import type { SubagentTranscriptPart } from '@shared/ipc/schemas/agents'
import * as z from 'zod'

const MAX_TRANSCRIPT_PARTS = 200
const MAX_TRANSCRIPT_BUDGET_CHARS = 128 * 1024
const MAX_TRANSCRIPT_TEXT_CHARS = 32_768
const MAX_TRANSCRIPT_INSTRUCTION_CHARS = 4_096
const MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS = 4_096
const MAX_TRANSCRIPT_TOOL_DETAIL_CHARS = 512
const MAX_TRANSCRIPT_TOOL_SUMMARY_CHARS = 512

const JsonObjectSchema = z.record(z.string(), z.json())

function boundText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return sliceUtf16Safe(text, 1)
  return `${sliceUtf16Safe(text, maxChars - 1)}…`
}

function parseToolCallArguments(argumentsJson: string): JsonObject | undefined {
  if (!argumentsJson.trim()) return undefined
  try {
    const parsed = JsonObjectSchema.safeParse(JSON.parse(argumentsJson))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function indexToolCallInputs(
  messages: readonly ChatProviderMessage[]
): ReadonlyMap<string, JsonObject> {
  const inputsByCallId = new Map<string, JsonObject>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (part.type !== 'tool-call' || !part.toolCallId) continue
      const parsed = parseToolCallArguments(part.argumentsJson)
      if (parsed) {
        inputsByCallId.set(part.toolCallId, parsed)
      }
    }
  }
  return inputsByCallId
}

/** User-role messages also contain private harness instructions. Only replay confirmed sends. */
function subagentTranscript(
  messages: readonly ChatProviderMessage[],
  sent: readonly string[] = []
): SubagentTranscriptPart[] {
  const parts: SubagentTranscriptPart[] = []
  const instructions = sent.map((text) => redactSecrets(text).text)
  const toolInputsByCallId = indexToolCallInputs(messages)
  let remaining = MAX_TRANSCRIPT_BUDGET_CHARS

  for (
    let i = messages.length - 1;
    i >= 0 && parts.length < MAX_TRANSCRIPT_PARTS && remaining > 0;
    i--
  ) {
    const message = messages[i]
    if (message.role === 'system') continue
    if (message.role === 'user') {
      // Match only a complete, single-part send. The rendered string comes from the event.
      const part = message.parts[0]
      if (!instructions.length || message.parts.length !== 1 || part?.type !== 'text') continue
      const index = instructions.lastIndexOf(redactSecrets(part.text).text)
      if (index < 0) continue
      const [instruction] = instructions.splice(index, 1)
      const text = sliceUtf16Safe(
        instruction,
        Math.min(remaining, MAX_TRANSCRIPT_INSTRUCTION_CHARS)
      )
      parts.push({ kind: 'instruction', text })
      remaining -= text.length
      continue
    }
    for (const part of message.parts.toReversed()) {
      if (parts.length >= MAX_TRANSCRIPT_PARTS || remaining <= 0) break
      if (part.type === 'tool-call') continue
      if (
        part.type === 'reasoning' &&
        (part.redacted ||
          Object.values(part.providerMetadata ?? {}).some(
            (metadata) => metadata.redacted || metadata.redactedData
          ))
      ) {
        continue
      }
      const source = part.type === 'tool-result' ? part.toolName : part.text
      if (!source?.trim()) continue
      const cleaned = redactSecrets(source).text
      const text = boundText(cleaned, Math.min(remaining, MAX_TRANSCRIPT_TEXT_CHARS))
      remaining -= text.length

      if (part.type !== 'tool-result') {
        parts.push({ kind: part.type, text })
        continue
      }

      const rawInput = part.toolCallId ? toolInputsByCallId.get(part.toolCallId) : undefined
      const toolPart: SubagentTranscriptPart = {
        kind: 'tool',
        text,
        isError: part.isError,
        toolCallId: part.toolCallId
      }

      const rawDetail = extractToolTarget(part.toolName, rawInput)
      if (rawDetail && remaining > 0) {
        const detail = boundText(rawDetail, Math.min(remaining, MAX_TRANSCRIPT_TOOL_DETAIL_CHARS))
        if (detail) {
          toolPart.toolDetail = detail
          remaining -= detail.length
        }
      }

      const rawOutput = part.output ?? ''
      const summarized = summarizeToolResult(part.toolName, rawInput, rawOutput, part.isError)
      const rawSummary = part.isError
        ? (summarized.errorLine ?? summarized.summary)
        : summarized.summary
      if (rawSummary && remaining > 0) {
        const summary = boundText(
          rawSummary,
          Math.min(remaining, MAX_TRANSCRIPT_TOOL_SUMMARY_CHARS)
        )
        if (summary) {
          toolPart.toolSummary = summary
          remaining -= summary.length
        }
      }

      const inputPreview = sanitizeToolInputPreview(part.toolName, rawInput)
      if (inputPreview && remaining > 0) {
        const serializedLen = JSON.stringify(inputPreview).length
        if (serializedLen <= remaining) {
          toolPart.toolInput = inputPreview
          remaining -= serializedLen
        }
      }

      if (part.toolName !== 'MessageParent' && rawOutput.trim() && remaining > 0) {
        const redactedOutput = redactSecrets(rawOutput).text
        const outputPreview = boundText(
          redactedOutput,
          Math.min(remaining, MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS)
        )
        if (outputPreview) {
          toolPart.toolOutput = outputPreview
          remaining -= outputPreview.length
        }
      }

      parts.push(toolPart)
    }
  }
  return parts.reverse()
}

export { subagentTranscript }
