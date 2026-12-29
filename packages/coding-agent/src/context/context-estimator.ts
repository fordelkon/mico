import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type { ContextMeasurement, ContextTokenBreakdown } from '@mico/protocol'

const MAX_SCHEMA_NODES = 100_000

const TOKEN_CALIBRATION_MIN_FACTOR = 0.6
const TOKEN_CALIBRATION_MAX_FACTOR = 1.8
const DEFAULT_TOKEN_CALIBRATION_ALPHA = 0.3

const PROJECT_GUIDANCE_WRAPPER_PREFIX =
  'Context for the current user request; does not replace that request.'

const WORKSPACE_GUIDANCE_PREFIXES: readonly string[] = [
  'Project instructions supplied by the user',
  'Project instruction diagnostic for ',
  'Scoped project instructions from ',
  'Design tokens from ',
  'Workspace context snapshot',
  'Workspace snapshot ('
]

const SKILLS_AND_MCP_PREFIXES: readonly string[] = [
  'Available skills',
  'Skill instructions',
  'Skill discovery data for this request.',
  'The user explicitly invoked this skill.',
  'MCP server capability map',
  'MCP tools are available',
  'MCP tools are unavailable',
  'MCP servers are unavailable',
  'Available MCP'
]

const COMPACTION_CHECKPOINT_PREFIXES: readonly string[] = ['Historical conversation checkpoint']

const RECALLED_MEMORY_PREFIXES: readonly string[] = [
  'Remembered user and project context',
  'Saved memory reference for this request.',
  'Historical task progress from before the conversation checkpoint.',
  'Saved task handoff'
]

type ContextTokenBucket = keyof ContextTokenBreakdown
type MessagePart = ChatProviderMessage['parts'][number]

interface CachedPartTokenCount {
  readonly rawText: string
  readonly toolName?: string
  readonly tokens: number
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
  readonly snapshot: readonly ChatProviderTool[]
  readonly profiles: readonly CachedToolTokenProfile[]
  readonly totalTokens: number
  readonly schemaTruncated: boolean
}

const partTokenCache = new WeakMap<MessagePart, CachedPartTokenCount>()
const userBucketCache = new WeakMap<ChatProviderMessage, CachedUserBucketAttribution>()
const singleToolProfileCache = new WeakMap<ChatProviderTool, CachedToolTokenProfile>()
const toolsArrayProfileByRef = new WeakMap<readonly ChatProviderTool[], CachedToolsArrayProfile>()
const toolsArrayProfileByFirstTool = new WeakMap<ChatProviderTool, CachedToolsArrayProfile>()

interface UsageCalibrationState {
  readonly factor: number
  readonly samples: number
  readonly lastEstimatedTokens?: number
  readonly lastReportedInputTokens?: number
}

interface EstimateContextOptions {
  readonly calibrationFactor?: number
}

function createUsageCalibrationState(): UsageCalibrationState {
  return { factor: 1, samples: 0 }
}

function clampCalibrationFactor(factor: number | undefined): number {
  if (factor === undefined || !Number.isFinite(factor) || factor <= 0) return 1
  return Math.min(TOKEN_CALIBRATION_MAX_FACTOR, Math.max(TOKEN_CALIBRATION_MIN_FACTOR, factor))
}

/**
 * Updates the exponential moving average (EMA) calibration multiplier comparing
 * local heuristic estimates against provider-reported input token usage.
 * Clamped strictly to `[0.6, 1.8]` to prevent anomalous spikes from distorting budgets.
 */
function updateTokenCalibration(
  prev: UsageCalibrationState | undefined,
  estimatedTokens: number,
  reportedInputTokens: number,
  alpha = DEFAULT_TOKEN_CALIBRATION_ALPHA
): UsageCalibrationState {
  const baseline = prev ?? createUsageCalibrationState()
  if (
    !Number.isFinite(estimatedTokens) ||
    estimatedTokens <= 0 ||
    !Number.isFinite(reportedInputTokens) ||
    reportedInputTokens <= 0
  ) {
    return baseline
  }
  const observedRatio = clampCalibrationFactor(reportedInputTokens / estimatedTokens)
  const safeAlpha = Number.isFinite(alpha)
    ? Math.min(1, Math.max(0.05, alpha))
    : DEFAULT_TOKEN_CALIBRATION_ALPHA
  const nextRaw =
    baseline.samples === 0
      ? observedRatio
      : baseline.factor * (1 - safeAlpha) + observedRatio * safeAlpha
  return {
    factor: clampCalibrationFactor(nextRaw),
    samples: baseline.samples + 1,
    lastEstimatedTokens: Math.trunc(estimatedTokens),
    lastReportedInputTokens: Math.trunc(reportedInputTokens)
  }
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

function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => text.startsWith(prefix))
}

/**
 * Attributes injected `role: 'user'` context messages to their `claude-devtools` / `agentlint`
 * waterfall bucket based on Mico's untrusted-attribution headers.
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

  const trimmed = firstText.trimStart()
  const hasGuidanceWrapper = trimmed.startsWith(PROJECT_GUIDANCE_WRAPPER_PREFIX)
  const candidate = hasGuidanceWrapper
    ? trimmed.slice(PROJECT_GUIDANCE_WRAPPER_PREFIX.length).trimStart()
    : trimmed

  let bucket: ContextTokenBucket | null = null
  if (startsWithAny(candidate, WORKSPACE_GUIDANCE_PREFIXES)) bucket = 'workspaceGuidance'
  else if (startsWithAny(candidate, SKILLS_AND_MCP_PREFIXES)) bucket = 'skillsAndMcpCatalog'
  else if (startsWithAny(candidate, COMPACTION_CHECKPOINT_PREFIXES)) bucket = 'compactionCheckpoint'
  else if (startsWithAny(candidate, RECALLED_MEMORY_PREFIXES)) bucket = 'recalledMemory'
  else if (hasGuidanceWrapper) bucket = 'workspaceGuidance'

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

function scaleBucketValue(tokens: number, factor: number): number {
  if (tokens <= 0) return 0
  return Math.max(1, Math.round(tokens * factor))
}

function applyCalibrationToMeasurement(
  breakdown: ContextTokenBreakdown,
  toolDefinitions: ContextMeasurement['toolDefinitions'],
  rawFactor: number | undefined
): number {
  const factor = clampCalibrationFactor(rawFactor)
  breakdown.systemAndTools = scaleBucketValue(breakdown.systemAndTools, factor)
  breakdown.workspaceGuidance = scaleBucketValue(breakdown.workspaceGuidance, factor)
  breakdown.skillsAndMcpCatalog = scaleBucketValue(breakdown.skillsAndMcpCatalog, factor)
  breakdown.recalledMemory = scaleBucketValue(breakdown.recalledMemory, factor)
  breakdown.conversationText = scaleBucketValue(breakdown.conversationText, factor)
  breakdown.toolObservations = scaleBucketValue(breakdown.toolObservations, factor)
  breakdown.reasoning = scaleBucketValue(breakdown.reasoning, factor)
  if (breakdown.compactionCheckpoint !== undefined && breakdown.compactionCheckpoint > 0) {
    breakdown.compactionCheckpoint = scaleBucketValue(breakdown.compactionCheckpoint, factor)
  }
  if (toolDefinitions) {
    for (const def of toolDefinitions) {
      def.tokens = scaleBucketValue(def.tokens, factor)
    }
  }
  return (
    breakdown.systemAndTools +
    breakdown.workspaceGuidance +
    breakdown.skillsAndMcpCatalog +
    breakdown.recalledMemory +
    (breakdown.compactionCheckpoint ?? 0) +
    breakdown.conversationText +
    breakdown.toolObservations +
    breakdown.reasoning
  )
}

const ROLE_TOKEN_COUNTS = {
  system: estimateTextTokens('system'),
  user: estimateTextTokens('user'),
  assistant: estimateTextTokens('assistant'),
  tool: estimateTextTokens('tool')
} satisfies Record<ChatProviderMessage['role'], number>

function getMemoizedPartTokens(part: MessagePart): number {
  if (part.type === 'text' || part.type === 'reasoning') {
    const cached = partTokenCache.get(part)
    if (cached !== undefined && cached.rawText === part.text && cached.toolName === undefined) {
      return cached.tokens
    }
    const tokens = estimateTextTokens(part.text)
    partTokenCache.set(part, { rawText: part.text, tokens })
    return tokens
  }
  const rawPayload = part.type === 'tool-call' ? part.argumentsJson : part.output
  const cached = partTokenCache.get(part)
  if (cached !== undefined && cached.rawText === rawPayload && cached.toolName === part.toolName) {
    return cached.tokens
  }
  const tokens = estimateTextTokens(part.toolName) + estimateTextTokens(rawPayload)
  partTokenCache.set(part, { rawText: rawPayload, toolName: part.toolName, tokens })
  return tokens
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

function matchesCachedToolsArrayProfile(
  tools: readonly ChatProviderTool[],
  cached: CachedToolsArrayProfile
): boolean {
  if (cached.snapshot.length !== tools.length) return false
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i]
    const profile = cached.profiles[i]
    if (
      tool !== cached.snapshot[i] ||
      tool.name !== profile.name ||
      tool.description !== profile.description ||
      tool.inputSchema !== profile.inputSchema
    ) {
      return false
    }
  }
  return true
}

function resolveToolsArrayProfile(tools: readonly ChatProviderTool[]): CachedToolsArrayProfile {
  const byRef = toolsArrayProfileByRef.get(tools)
  if (byRef !== undefined && matchesCachedToolsArrayProfile(tools, byRef)) {
    return byRef
  }
  const first = tools[0]
  if (first !== undefined) {
    const byFirst = toolsArrayProfileByFirstTool.get(first)
    if (byFirst !== undefined && matchesCachedToolsArrayProfile(tools, byFirst)) {
      toolsArrayProfileByRef.set(tools, byFirst)
      return byFirst
    }
  }
  const snapshot = [...tools]
  const profiles: CachedToolTokenProfile[] = []
  let totalTokens = 0
  let schemaTruncated = false
  for (const tool of snapshot) {
    const profile = getMemoizedToolTokenProfile(tool)
    profiles.push(profile)
    totalTokens += profile.tokens
    if (profile.schemaTruncated) schemaTruncated = true
  }
  const computed: CachedToolsArrayProfile = {
    snapshot,
    profiles,
    totalTokens,
    schemaTruncated
  }
  toolsArrayProfileByRef.set(tools, computed)
  if (first !== undefined) {
    toolsArrayProfileByFirstTool.set(first, computed)
  }
  return computed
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
        addTokens(roleBucket, getMemoizedPartTokens(part))
      } else if (part.type === 'reasoning') {
        addTokens('reasoning', getMemoizedPartTokens(part))
      } else {
        addTokens('toolObservations', getMemoizedPartTokens(part))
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

  if (options?.calibrationFactor !== undefined && options.calibrationFactor !== 1) {
    estimatedInputTokens = applyCalibrationToMeasurement(
      breakdown,
      toolDefinitions,
      options.calibrationFactor
    )
  }

  const measurement: ContextMeasurement = {
    policyId: 'unicode-heuristic-v1',
    estimatedInputTokens,
    breakdown
  }
  if (schemaTruncated) measurement.schemaTruncated = true
  if (toolDefinitions) measurement.toolDefinitions = toolDefinitions
  return measurement
}

/** Measures the full bucket breakdown with optional provider-calibrated multiplier. */
function measureContextBreakdown(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] = [],
  options?: EstimateContextOptions
): ContextMeasurement {
  return estimatePreparedContextTokens(messages, tools, options)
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
  DEFAULT_TOKEN_CALIBRATION_ALPHA,
  TOKEN_CALIBRATION_MAX_FACTOR,
  TOKEN_CALIBRATION_MIN_FACTOR,
  addContextMeasurementBucket,
  clampCalibrationFactor,
  createUsageCalibrationState,
  estimateInputTokens,
  estimatePreparedContextTokens,
  estimateTextTokens,
  measureContextBreakdown,
  updateTokenCalibration
}
export type { EstimateContextOptions, UsageCalibrationState }
