import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import {
  matchAttributedUserText,
  stripGuidanceWrapper,
  type ContextMeasurement,
  type ContextTokenBreakdown
} from '@mico/protocol'
import { applyCalibrationToMeasurement } from './calibration'
import { createToolArrayCache } from './tool-array-cache'

const MAX_SCHEMA_NODES = 100_000

type ContextTokenBucket = keyof ContextTokenBreakdown
type MessagePart = ChatProviderMessage['parts'][number]

interface CachedPartTokenCount {
  readonly rawText: string
  readonly toolName?: string
  readonly payloadTokens: number
  readonly totalTokens: number
}

interface CachedUserBucketAttribution {
  readonly firstTextPart: MessagePart | undefined
  readonly firstText: string
  readonly bucket: ContextTokenBucket | null
}

interface CachedToolTokenProfile {
  readonly name: string
  readonly description: string
  readonly inputSchema: ChatProviderTool['inputSchema']
  readonly displayName: string
  readonly tokens: number
  readonly schemaTruncated: boolean
}

interface CachedToolsArrayProfile {
  readonly profiles: readonly CachedToolTokenProfile[]
  readonly totalTokens: number
  readonly schemaTruncated: boolean
}

const partTokenCache = new WeakMap<MessagePart, CachedPartTokenCount>()
const userBucketCache = new WeakMap<ChatProviderMessage, CachedUserBucketAttribution>()
const singleToolProfileCache = new WeakMap<ChatProviderTool, CachedToolTokenProfile>()
const toolsArrayProfileCache = createToolArrayCache<CachedToolsArrayProfile>()

interface EstimateContextOptions {
  readonly calibrationFactor?: number
}

function createEmptyBreakdown(): ContextTokenBreakdown {
  return {
    systemAndTools: 0,
    workspaceGuidance: 0,
    skillsAndMcpCatalog: 0,
    recalledMemory: 0,
    conversationText: 0,
    toolObservations: 0,
    reasoning: 0
  }
}

/**
 * Attributes injected `role: 'user'` context messages to their `claude-devtools` / `agentlint`
 * waterfall bucket based on Mico's canonical attributed-context registry.
 */
function classifyAttributedUserBucket(message: ChatProviderMessage): ContextTokenBucket | null {
  if (message.role !== 'user') return null
  const firstTextPart = message.parts.find((part) => part.type === 'text')
  const firstText = firstTextPart ? firstTextPart.text : ''
  const cached = userBucketCache.get(message)
  if (
    cached !== undefined &&
    cached.firstTextPart === firstTextPart &&
    cached.firstText === firstText
  ) {
    return cached.bucket
  }
  if (!firstTextPart) {
    userBucketCache.set(message, { firstTextPart: undefined, firstText: '', bucket: null })
    return null
  }

  const { hadWrapper } = stripGuidanceWrapper(firstText)
  const matched = matchAttributedUserText(firstText)
  const bucket: ContextTokenBucket | null =
    matched?.estimatorBucket ?? (hadWrapper ? 'workspaceGuidance' : null)

  userBucketCache.set(message, { firstTextPart, firstText, bucket })
  return bucket
}

function estimateTextTokens(text: string): number {
  let ascii = 0
  let nonAscii = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      ascii += 1
    } else {
      nonAscii += 1
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1
        }
      }
    }
  }
  return Math.ceil(ascii / 4 + nonAscii)
}

function addBucketTokens(
  breakdown: ContextTokenBreakdown,
  bucket: ContextTokenBucket,
  delta: number
): void {
  if (bucket === 'compactionCheckpoint') {
    const next = (breakdown.compactionCheckpoint ?? 0) + delta
    if (next > 0) breakdown.compactionCheckpoint = next
    else delete breakdown.compactionCheckpoint
    return
  }
  breakdown[bucket] += delta
}

function getBucketTokens(breakdown: ContextTokenBreakdown, bucket: ContextTokenBucket): number {
  return breakdown[bucket] ?? 0
}

/**
 * Adjusts `estimatedInputTokens` and its matching `breakdown` bucket atomically so callers
 * splicing optional context items (`catalog`, `handoff`, `verifyChanges`) preserve the exact
 * additive invariant (`sum(breakdown) === estimatedInputTokens`).
 */
function addContextMeasurementBucket(
  measurement: ContextMeasurement,
  bucket: keyof ContextTokenBreakdown,
  deltaTokens: number
): void {
  if (!Number.isFinite(deltaTokens)) return
  const delta = Math.trunc(deltaTokens)
  if (delta === 0) return

  if (measurement.breakdown) {
    if (delta > 0) {
      measurement.estimatedInputTokens += delta
      addBucketTokens(measurement.breakdown, bucket, delta)
    } else {
      const currentBucket = getBucketTokens(measurement.breakdown, bucket)
      const applied = -Math.min(currentBucket, measurement.estimatedInputTokens, -delta)
      measurement.estimatedInputTokens += applied
      addBucketTokens(measurement.breakdown, bucket, applied)
    }
    return
  }

  measurement.estimatedInputTokens = Math.max(0, measurement.estimatedInputTokens + delta)
}

const ROLE_TOKEN_COUNTS = Object.freeze({
  system: estimateTextTokens('system'),
  user: estimateTextTokens('user'),
  assistant: estimateTextTokens('assistant'),
  tool: estimateTextTokens('tool')
} satisfies Record<ChatProviderMessage['role'], number>)

function getMemoizedPartTokenEntry(part: MessagePart): CachedPartTokenCount {
  if (part.type === 'text' || part.type === 'reasoning') {
    const cached = partTokenCache.get(part)
    if (cached !== undefined && cached.rawText === part.text && cached.toolName === undefined) {
      return cached
    }
    const tokens = estimateTextTokens(part.text)
    const entry: CachedPartTokenCount = {
      rawText: part.text,
      payloadTokens: tokens,
      totalTokens: tokens
    }
    partTokenCache.set(part, entry)
    return entry
  }
  const rawPayload = part.type === 'tool-call' ? part.argumentsJson : part.output
  const cached = partTokenCache.get(part)
  if (cached !== undefined && cached.rawText === rawPayload && cached.toolName === part.toolName) {
    return cached
  }
  const payloadTokens = estimateTextTokens(rawPayload)
  const totalTokens = estimateTextTokens(part.toolName) + payloadTokens
  const entry: CachedPartTokenCount = {
    rawText: rawPayload,
    toolName: part.toolName,
    payloadTokens,
    totalTokens
  }
  partTokenCache.set(part, entry)
  return entry
}

/** Estimates total tokens for one message part (including `toolName` for tool parts). */
function estimatePartTokens(part: MessagePart): number {
  return getMemoizedPartTokenEntry(part).totalTokens
}

/** Estimates payload-only tokens for one message part (excluding `toolName` for tool parts). */
function estimatePartPayloadTokens(part: MessagePart): number {
  return getMemoizedPartTokenEntry(part).payloadTokens
}

function getMemoizedToolTokenProfile(tool: ChatProviderTool): CachedToolTokenProfile {
  const cached = singleToolProfileCache.get(tool)
  if (
    cached !== undefined &&
    cached.name === tool.name &&
    cached.description === tool.description &&
    cached.inputSchema === tool.inputSchema
  ) {
    return cached
  }
  let tokens = estimateTextTokens(tool.name) + estimateTextTokens(tool.description)
  let schemaTruncated = false
  // Iterative traversal avoids stack overflow and serialization of large schemas.
  const pending: JsonValue[] = [tool.inputSchema]
  let visited = 0
  while (pending.length && visited < MAX_SCHEMA_NODES) {
    const value = pending.pop()
    visited += 1
    if (!(value instanceof Object)) {
      tokens += estimateTextTokens(JSON.stringify(value) ?? '')
    } else if (Array.isArray(value)) {
      const remaining = MAX_SCHEMA_NODES - visited - pending.length
      if (value.length > remaining) schemaTruncated = true
      pending.push(...value.slice(0, remaining))
    } else {
      const entries = Object.entries(value)
      const remaining = MAX_SCHEMA_NODES - visited - pending.length
      if (entries.length > remaining) schemaTruncated = true
      for (const [key, child] of entries.slice(0, remaining)) {
        tokens += estimateTextTokens(key)
        pending.push(child)
      }
    }
  }
  schemaTruncated ||= pending.length > 0
  const computed: CachedToolTokenProfile = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    displayName: tool.name.slice(0, 128),
    tokens,
    schemaTruncated
  }
  singleToolProfileCache.set(tool, computed)
  return computed
}

function resolveToolsArrayProfile(tools: readonly ChatProviderTool[]): CachedToolsArrayProfile {
  return toolsArrayProfileCache.getOrCompute(tools, (snapshot) => {
    const profiles: CachedToolTokenProfile[] = []
    let totalTokens = 0
    let schemaTruncated = false
    for (const tool of snapshot) {
      const profile = getMemoizedToolTokenProfile(tool)
      profiles.push(profile)
      totalTokens += profile.tokens
      if (profile.schemaTruncated) schemaTruncated = true
    }
    return {
      profiles,
      totalTokens,
      schemaTruncated
    }
  })
}

/** Estimates bounded heuristic tokens for a single tool definition (memoized per tool). */
function estimateToolTokens(tool: ChatProviderTool): number {
  return getMemoizedToolTokenProfile(tool).tokens
}

/**
 * Application projection only: excludes provider framing, metadata and hidden Responses state.
 * Computes a `claude-devtools`-style bucket breakdown whose values sum identically to
 * `estimatedInputTokens`.
 */
function estimatePreparedContextTokens(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] = [],
  options?: EstimateContextOptions
): ContextMeasurement {
  const breakdown = createEmptyBreakdown()
  let estimatedInputTokens = 0
  const addTokens = (bucket: ContextTokenBucket, tokens: number): void => {
    if (tokens === 0) return
    estimatedInputTokens += tokens
    addBucketTokens(breakdown, bucket, tokens)
  }

  for (const message of messages) {
    const roleBucket: ContextTokenBucket =
      message.role === 'system'
        ? 'systemAndTools'
        : message.role === 'tool'
          ? 'toolObservations'
          : (classifyAttributedUserBucket(message) ?? 'conversationText')
    addTokens(roleBucket, ROLE_TOKEN_COUNTS[message.role])

    for (const part of message.parts) {
      if (part.type === 'text') {
        addTokens(roleBucket, estimatePartTokens(part))
      } else if (part.type === 'reasoning') {
        addTokens('reasoning', estimatePartTokens(part))
      } else {
        addTokens('toolObservations', estimatePartTokens(part))
      }
    }
  }

  let schemaTruncated = false
  let toolDefinitions: ContextMeasurement['toolDefinitions']
  if (tools.length > 0) {
    const toolsProfile = resolveToolsArrayProfile(tools)
    addTokens('systemAndTools', toolsProfile.totalTokens)
    schemaTruncated = toolsProfile.schemaTruncated
    // Keep the optional display detail bounded even for hosts with large custom tool sets.
    if (tools.length <= 128) {
      toolDefinitions = toolsProfile.profiles.map((profile) => ({
        name: profile.displayName,
        tokens: profile.tokens
      }))
    }
  }

  const measurement: ContextMeasurement = {
    policyId: 'unicode-heuristic-v1',
    estimatedInputTokens,
    breakdown
  }
  if (schemaTruncated) measurement.schemaTruncated = true
  if (toolDefinitions) measurement.toolDefinitions = toolDefinitions
  if (options?.calibrationFactor !== undefined && options.calibrationFactor !== 1) {
    applyCalibrationToMeasurement(measurement, options.calibrationFactor)
  }
  return measurement
}

/** Estimates total prepared input tokens with optional provider-calibrated multiplier. */
function estimateInputTokens(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] = [],
  options?: EstimateContextOptions
): number {
  return estimatePreparedContextTokens(messages, tools, options).estimatedInputTokens
}

export {
  ROLE_TOKEN_COUNTS,
  addContextMeasurementBucket,
  estimateInputTokens,
  estimatePartPayloadTokens,
  estimatePartTokens,
  estimatePreparedContextTokens,
  estimateTextTokens,
  estimateToolTokens
}
export type { EstimateContextOptions }
