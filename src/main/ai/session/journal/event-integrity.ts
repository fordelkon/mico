import { createHash } from 'node:crypto'

import { canonicalJson } from '@main/data/canonical-json'
import type { CasBlobStore } from '@main/data/cas-blob-store'
import type { ProviderUsage } from '@mico/ai-providers'
import * as z from 'zod'

const IntegrityJsonSchema = z.json()

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function assertPayloadDigest(row: { payload_json: string; payload_digest: string }): void {
  if (digest(row.payload_json) !== row.payload_digest)
    throw new Error('Runtime event payload digest does not match its stored value.')
}

function assertDigestMatches(canonicalPayload: string, expectedDigest: string): void {
  if (digest(canonicalPayload) !== expectedDigest)
    throw new Error('Runtime event payload digest does not match its stored value.')
}

function readVerifiedBlob(
  blobs: CasBlobStore,
  blobDigest: string,
  expectedDigest?: string
): string {
  const text = blobs.getText(blobDigest)
  if (text === undefined) throw new Error('Stored payload blob does not exist.')
  const actual = digest(text)
  if (actual !== blobDigest || (expectedDigest !== undefined && actual !== expectedDigest))
    throw new Error('Runtime event payload digest does not match its stored value.')
  return text
}

type ModelStepUsageColumns = {
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  cached_input_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
}

function reconstructUsageFromRow(row: ModelStepUsageColumns): ProviderUsage | undefined {
  const usage: ProviderUsage = {}
  let hasAny = false
  if (row.input_tokens !== null) {
    usage.inputTokens = row.input_tokens
    hasAny = true
  }
  if (row.output_tokens !== null) {
    usage.outputTokens = row.output_tokens
    hasAny = true
  }
  if (row.reasoning_tokens !== null) {
    usage.reasoningTokens = row.reasoning_tokens
    hasAny = true
  }
  if (row.cached_input_tokens !== null) {
    usage.cachedInputTokens = row.cached_input_tokens
    hasAny = true
  }
  if (row.cache_write_tokens !== null) {
    usage.cacheWriteTokens = row.cache_write_tokens
    hasAny = true
  }
  if (row.total_tokens !== null) {
    usage.totalTokens = row.total_tokens
    hasAny = true
  }
  return hasAny ? usage : undefined
}

function normalizeUsage(usage: ProviderUsage | undefined): ProviderUsage | undefined {
  if (!usage) return undefined
  return reconstructUsageFromRow({
    input_tokens: usage.inputTokens ?? null,
    output_tokens: usage.outputTokens ?? null,
    reasoning_tokens: usage.reasoningTokens ?? null,
    cached_input_tokens: usage.cachedInputTokens ?? null,
    cache_write_tokens: usage.cacheWriteTokens ?? null,
    total_tokens: usage.totalTokens ?? null
  })
}

function buildModelStepDigestPayload(input: {
  stepIndex: number
  assistantJson: string
  usage: ProviderUsage | undefined
}): string {
  const assistant = IntegrityJsonSchema.parse(JSON.parse(input.assistantJson))
  const normalizedUsage = normalizeUsage(input.usage)
  if (normalizedUsage === undefined) {
    return canonicalJson({ index: input.stepIndex, assistant })
  }
  return canonicalJson({
    index: input.stepIndex,
    assistant,
    usage: IntegrityJsonSchema.parse(JSON.parse(JSON.stringify(normalizedUsage)))
  })
}

function buildAgentStepDigestPayload(input: {
  stepIndex: number
  assistantJson: string
  continuationPrompt: string | null
}): string {
  const assistant = IntegrityJsonSchema.parse(JSON.parse(input.assistantJson))
  if (input.continuationPrompt === null) {
    return canonicalJson({ index: input.stepIndex, assistant })
  }
  return canonicalJson({
    index: input.stepIndex,
    assistant,
    continuationPrompt: input.continuationPrompt
  })
}

function buildToolLedgerDigestPayload(input: {
  stepIndex: number
  toolCallId: string
  toolName: string
  isError: boolean
  resultBlobDigest: string | null
  resultHandle: string | null
  traceMetaJson: string | null
}): string {
  return canonicalJson({
    stepIndex: input.stepIndex,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    isError: input.isError,
    resultBlobDigest: input.resultBlobDigest,
    resultHandle: input.resultHandle,
    traceMeta: input.traceMetaJson
      ? IntegrityJsonSchema.parse(JSON.parse(input.traceMetaJson))
      : null
  })
}

function buildToolTraceDigestPayload(input: {
  stepIndex: number | null
  traceMetaJson: string
  presentationRefJson: string | null
}): string {
  return canonicalJson({
    stepIndex: input.stepIndex,
    traceMeta: IntegrityJsonSchema.parse(JSON.parse(input.traceMetaJson)),
    presentationRef: input.presentationRefJson
      ? IntegrityJsonSchema.parse(JSON.parse(input.presentationRefJson))
      : null
  })
}

function buildSteeringDigestPayload(input: {
  sessionId: string
  requestId: string
  id: string
  text: string
}): string {
  return canonicalJson({
    sessionId: input.sessionId,
    requestId: input.requestId,
    id: input.id,
    text: input.text
  })
}

export type { ModelStepUsageColumns }
export {
  assertDigestMatches,
  assertPayloadDigest,
  buildAgentStepDigestPayload,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolLedgerDigestPayload,
  buildToolTraceDigestPayload,
  digest,
  normalizeUsage,
  readVerifiedBlob,
  reconstructUsageFromRow
}
