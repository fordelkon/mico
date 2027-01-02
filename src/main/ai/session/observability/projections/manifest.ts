import type { ArtifactHandleStore } from '@main/data/sessions/artifact-handle-store'
import type { CasBlobStore } from '@main/data/sessions/cas-blobs'
import { redactSecrets } from '@mico/coding-agent'
import {
  type ContextProjectionArtifactPreview,
  type ContextProjectionBlock,
  type ContextProjectionPart,
  type ContextProjectionSnapshot,
  type ContextProjectionTool,
  sliceUtf16Safe
} from '@mico/protocol'
import {
  ContextProjectionBlockSchema,
  ContextProjectionPartSchema,
  ContextProjectionSnapshotSchema,
  ContextProjectionToolSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { sha256Utf8 } from '../../persistence/primitives'

const PART_CAS_INLINE_MAX_BYTES = 256
const MAX_STORED_PROJECTION_STEPS = 120
const MAX_ARTIFACT_PREVIEW_CHARS = 65_536

const TaskPhaseSchema = z.enum(['focused_execution', 'verification', 'planning_or_qa'])
const ContextProjectionToolsSchema = z.array(ContextProjectionToolSchema)

const ManifestExternalizedPartSchema = ContextProjectionPartSchema.omit({ text: true }).extend({
  textBlobDigest: z.string().min(1)
})
const ManifestPartSchema = z.union([ContextProjectionPartSchema, ManifestExternalizedPartSchema])
const ManifestBlockSchema = ContextProjectionBlockSchema.omit({ parts: true }).extend({
  parts: z.array(ManifestPartSchema)
})
const ContextProjectionManifestV2Schema = ContextProjectionSnapshotSchema.omit({
  tools: true,
  blocks: true
}).extend({
  manifestVersion: z.literal(2),
  tools: ContextProjectionToolsSchema.optional(),
  toolsBlobDigest: z.string().min(1).optional(),
  blocks: z.array(ManifestBlockSchema)
})
const StoredProjectionEnvelopeSchema = z.union([
  ContextProjectionManifestV2Schema,
  ContextProjectionSnapshotSchema
])

type ManifestPart = z.infer<typeof ManifestPartSchema>
type ManifestBlock = z.infer<typeof ManifestBlockSchema>
type ContextProjectionManifestV2 = z.infer<typeof ContextProjectionManifestV2Schema>
type StoredProjectionEnvelope = z.infer<typeof StoredProjectionEnvelopeSchema>

type PreparedReferencedBlob = {
  readonly text: string
  readonly encoding: 'utf-8' | 'json'
}

type SerializedProjectionTools = {
  readonly json: string
  readonly digest: string
}

/**
 * Instance-scoped memoization cache for serialized step projection tool catalogs.
 * Eliminates hidden module-global mutable state while keeping repeated per-step
 * tool serialization and SHA-256 hashing O(1) within a session coordinator.
 */
class ProjectionToolsCache {
  private readonly byRef = new WeakMap<
    readonly ContextProjectionTool[],
    SerializedProjectionTools
  >()
  private lastSerialized: SerializedProjectionTools | undefined

  serialize(tools: readonly ContextProjectionTool[]): SerializedProjectionTools {
    const cached = this.byRef.get(tools)
    if (cached) return cached
    const json = JSON.stringify(tools)
    const digest =
      this.lastSerialized && this.lastSerialized.json === json
        ? this.lastSerialized.digest
        : sha256Utf8(json)
    const entry: SerializedProjectionTools = { json, digest }
    this.byRef.set(tools, entry)
    this.lastSerialized = entry
    return entry
  }
}

type PrepareStepContextProjectionContext = {
  readonly runId: string
  readonly defaultModelId?: string | null
  readonly defaultProviderId?: string | null
  readonly toolsCache?: ProjectionToolsCache
}

type PreparedStepContextProjection = {
  readonly runId: string
  readonly stepIndex: number
  readonly createdAt: number
  readonly modelId: string
  readonly providerId: string
  readonly userPromptPreview: string
  readonly manifestJson: string
  readonly manifestDigest: string
  readonly referencedBlobs: ReadonlyMap<string, PreparedReferencedBlob>
  readonly estimatedInputTokens: number
  readonly budgetTokens: number | null
  readonly contextWindow: number | null
  readonly maxTokens: number | null
  readonly breakdownJson: string | null
  readonly blockCount: number
  readonly toolCount: number
  readonly shortenedToolResults: number
  readonly archivedToolInputs: number
  readonly snippedCount: number
  readonly foldedCount: number
  readonly reclaimedTokens: number
  readonly cacheStableBlocks: number
  readonly firstDivergenceIndex: number | null
  readonly hasRuntimeMeter: 0 | 1
  readonly thinkingEffort: string | null
  readonly taskPhase: string | null
  readonly wireProtocol: string | null
  readonly calibrationFactor: number | null
  readonly idleTtlExpired: 0 | 1
  readonly toolsDigestChanged: 0 | 1
  readonly budgetExceeded: 0 | 1
}

type RecordStepContextProjectionOptions = {
  readonly maxRetainedSteps?: number
  readonly prepared?: PreparedStepContextProjection
  readonly toolsCache?: ProjectionToolsCache
}

function serializeProjectionTools(
  tools: readonly ContextProjectionTool[],
  toolsCache?: ProjectionToolsCache
): SerializedProjectionTools {
  if (toolsCache) return toolsCache.serialize(tools)
  const json = JSON.stringify(tools)
  return { json, digest: sha256Utf8(json) }
}

function externalizePart(
  part: ContextProjectionPart,
  referencedBlobs: Map<string, PreparedReferencedBlob>
): ManifestPart {
  if (Buffer.byteLength(part.text, 'utf8') <= PART_CAS_INLINE_MAX_BYTES) {
    return part
  }
  const digest = sha256Utf8(part.text)
  if (!referencedBlobs.has(digest)) {
    referencedBlobs.set(digest, { text: part.text, encoding: 'utf-8' })
  }
  const externalized: z.infer<typeof ManifestExternalizedPartSchema> = {
    type: part.type,
    textBlobDigest: digest,
    rawBytes: part.rawBytes,
    projectedBytes: part.projectedBytes,
    estimatedTokens: part.estimatedTokens,
    transforms: part.transforms
  }
  if (part.toolCallId !== undefined) externalized.toolCallId = part.toolCallId
  if (part.toolName !== undefined) externalized.toolName = part.toolName
  if (part.isError !== undefined) externalized.isError = part.isError
  if (part.truncated !== undefined) externalized.truncated = part.truncated
  if (part.calibratedTokens !== undefined) externalized.calibratedTokens = part.calibratedTokens
  if (part.originalTokens !== undefined) externalized.originalTokens = part.originalTokens
  if (part.artifactHandle !== undefined) externalized.artifactHandle = part.artifactHandle
  if (part.foldSpanKey !== undefined) externalized.foldSpanKey = part.foldSpanKey
  if (part.redactedSecretsCount !== undefined) {
    externalized.redactedSecretsCount = part.redactedSecretsCount
  }
  if (part.latchedFromPriorStep !== undefined) {
    externalized.latchedFromPriorStep = part.latchedFromPriorStep
  }
  if (part.observationAgeSteps !== undefined) {
    externalized.observationAgeSteps = part.observationAgeSteps
  }
  if (part.inHotWindow !== undefined) externalized.inHotWindow = part.inHotWindow
  if (part.crusherDetail !== undefined) externalized.crusherDetail = part.crusherDetail
  if (part.hasMemoryHints !== undefined) externalized.hasMemoryHints = part.hasMemoryHints
  return externalized
}

/**
 * Prepares the deduplicated v2 CAS manifest and summary columns before acquiring
 * the SQLite write transaction so CPU hashing/serialization happens outside the lock.
 */
function prepareStepContextProjection(
  stepIndex: number,
  snapshot: ContextProjectionSnapshot,
  context: PrepareStepContextProjectionContext
): PreparedStepContextProjection {
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new Error('Invalid step index for context projection.')
  }
  const modelId = snapshot.modelId ?? context.defaultModelId ?? 'unknown'
  const providerId = snapshot.providerId ?? context.defaultProviderId ?? 'unknown'
  const referencedBlobs = new Map<string, PreparedReferencedBlob>()

  const manifestBlocks: ManifestBlock[] = snapshot.blocks.map((block) => ({
    ...block,
    parts: block.parts.map((part) => externalizePart(part, referencedBlobs))
  }))

  let toolsBlobDigest: string | undefined
  if (snapshot.tools.length > 0) {
    const serializedTools = serializeProjectionTools(snapshot.tools, context.toolsCache)
    toolsBlobDigest = serializedTools.digest
    if (!referencedBlobs.has(toolsBlobDigest)) {
      referencedBlobs.set(toolsBlobDigest, { text: serializedTools.json, encoding: 'json' })
    }
  }

  const manifest: ContextProjectionManifestV2 = {
    manifestVersion: 2,
    schemaVersion: snapshot.schemaVersion,
    runId: context.runId,
    stepIndex,
    createdAt: snapshot.createdAt,
    modelId,
    providerId,
    userPromptPreview: snapshot.userPromptPreview,
    measurement: snapshot.measurement,
    pipeline: snapshot.pipeline,
    decisions: snapshot.decisions,
    blocks: manifestBlocks
  }
  if (snapshot.turnOrdinal !== undefined) manifest.turnOrdinal = snapshot.turnOrdinal
  if (snapshot.attempt !== undefined) manifest.attempt = snapshot.attempt
  if (toolsBlobDigest !== undefined) {
    manifest.toolsBlobDigest = toolsBlobDigest
  } else {
    manifest.tools = []
  }
  if (snapshot.reportedUsage !== undefined) manifest.reportedUsage = snapshot.reportedUsage

  const hasRuntimeMeter: 0 | 1 = snapshot.blocks.some((block) => block.source === 'runtime_meter')
    ? 1
    : 0
  const breakdownJson = snapshot.measurement.breakdown
    ? JSON.stringify(snapshot.measurement.breakdown)
    : null
  const calibrationFactor =
    Number.isFinite(snapshot.pipeline.calibrationFactor) && snapshot.pipeline.calibrationFactor > 0
      ? snapshot.pipeline.calibrationFactor
      : null

  const manifestJson = JSON.stringify(manifest)
  return {
    runId: context.runId,
    stepIndex,
    createdAt: snapshot.createdAt,
    modelId,
    providerId,
    userPromptPreview: snapshot.userPromptPreview,
    manifestJson,
    manifestDigest: sha256Utf8(manifestJson),
    referencedBlobs,
    estimatedInputTokens: snapshot.measurement.estimatedInputTokens,
    budgetTokens: snapshot.measurement.applicationInputBudgetTokens ?? null,
    contextWindow: snapshot.measurement.contextWindow ?? null,
    maxTokens: snapshot.measurement.maxTokens ?? null,
    breakdownJson,
    blockCount: snapshot.blocks.length,
    toolCount: snapshot.pipeline.toolCount,
    shortenedToolResults: snapshot.pipeline.shortenedToolResults,
    archivedToolInputs: snapshot.pipeline.archivedToolInputs,
    snippedCount: snapshot.pipeline.snippedCount,
    foldedCount: snapshot.pipeline.foldedCount,
    reclaimedTokens: snapshot.pipeline.reclaimedObservationTokens,
    cacheStableBlocks: snapshot.pipeline.prefixCacheStableBlocks,
    firstDivergenceIndex: snapshot.pipeline.firstDivergenceIndex,
    hasRuntimeMeter,
    thinkingEffort: snapshot.pipeline.thinkingEffort ?? null,
    taskPhase: snapshot.pipeline.taskPhase ?? null,
    wireProtocol: snapshot.pipeline.wireProtocol ?? null,
    calibrationFactor,
    idleTtlExpired: snapshot.pipeline.idleTtlExpired ? 1 : 0,
    toolsDigestChanged: snapshot.pipeline.toolsDigestChanged ? 1 : 0,
    budgetExceeded: snapshot.pipeline.budgetExceeded ? 1 : 0
  }
}

function hydratePart(
  blobs: CasBlobStore,
  part: ManifestPart,
  textCache: Map<string, string>
): ContextProjectionPart | null {
  if (!('textBlobDigest' in part)) return part
  let hydratedText = textCache.get(part.textBlobDigest)
  if (hydratedText === undefined) {
    hydratedText = blobs.getText(part.textBlobDigest)
    if (hydratedText === undefined) return null
    textCache.set(part.textBlobDigest, hydratedText)
  }
  const hydrated: ContextProjectionPart = {
    type: part.type,
    text: hydratedText,
    rawBytes: part.rawBytes,
    projectedBytes: part.projectedBytes,
    estimatedTokens: part.estimatedTokens,
    transforms: part.transforms
  }
  if (part.toolCallId !== undefined) hydrated.toolCallId = part.toolCallId
  if (part.toolName !== undefined) hydrated.toolName = part.toolName
  if (part.isError !== undefined) hydrated.isError = part.isError
  if (part.truncated !== undefined) hydrated.truncated = part.truncated
  if (part.calibratedTokens !== undefined) hydrated.calibratedTokens = part.calibratedTokens
  if (part.originalTokens !== undefined) hydrated.originalTokens = part.originalTokens
  if (part.artifactHandle !== undefined) hydrated.artifactHandle = part.artifactHandle
  if (part.foldSpanKey !== undefined) hydrated.foldSpanKey = part.foldSpanKey
  if (part.redactedSecretsCount !== undefined) {
    hydrated.redactedSecretsCount = part.redactedSecretsCount
  }
  if (part.latchedFromPriorStep !== undefined) {
    hydrated.latchedFromPriorStep = part.latchedFromPriorStep
  }
  if (part.observationAgeSteps !== undefined) {
    hydrated.observationAgeSteps = part.observationAgeSteps
  }
  if (part.inHotWindow !== undefined) hydrated.inHotWindow = part.inHotWindow
  if (part.crusherDetail !== undefined) hydrated.crusherDetail = part.crusherDetail
  if (part.hasMemoryHints !== undefined) hydrated.hasMemoryHints = part.hasMemoryHints
  return hydrated
}

function hydrateProjectionEnvelope(
  blobs: CasBlobStore,
  envelope: StoredProjectionEnvelope
): ContextProjectionSnapshot | null {
  if (!('manifestVersion' in envelope)) {
    return envelope
  }

  let tools: ContextProjectionTool[]
  if (envelope.toolsBlobDigest !== undefined) {
    const toolsText = blobs.getText(envelope.toolsBlobDigest)
    if (toolsText === undefined) return null
    tools = ContextProjectionToolsSchema.parse(JSON.parse(toolsText))
  } else {
    tools = envelope.tools ?? []
  }

  const textCache = new Map<string, string>()
  const blocks: ContextProjectionBlock[] = []
  for (const block of envelope.blocks) {
    const parts: ContextProjectionPart[] = []
    for (const part of block.parts) {
      const hydratedPart = hydratePart(blobs, part, textCache)
      if (!hydratedPart) return null
      parts.push(hydratedPart)
    }
    blocks.push({ ...block, parts })
  }

  const snapshot: ContextProjectionSnapshot = {
    schemaVersion: envelope.schemaVersion,
    stepIndex: envelope.stepIndex,
    createdAt: envelope.createdAt,
    userPromptPreview: envelope.userPromptPreview,
    measurement: envelope.measurement,
    pipeline: envelope.pipeline,
    decisions: envelope.decisions,
    tools,
    blocks
  }
  if (envelope.runId !== undefined) snapshot.runId = envelope.runId
  if (envelope.turnOrdinal !== undefined) snapshot.turnOrdinal = envelope.turnOrdinal
  if (envelope.attempt !== undefined) snapshot.attempt = envelope.attempt
  if (envelope.modelId !== undefined) snapshot.modelId = envelope.modelId
  if (envelope.providerId !== undefined) snapshot.providerId = envelope.providerId
  if (envelope.reportedUsage !== undefined) snapshot.reportedUsage = envelope.reportedUsage
  return snapshot
}

/**
 * Reads a stored CAS artifact for a session, redacts all embedded secrets,
 * and caps the returned preview at `MAX_ARTIFACT_PREVIEW_CHARS`.
 */
function readArtifactPreview(
  artifacts: ArtifactHandleStore,
  sessionId: string,
  handle: string
): ContextProjectionArtifactPreview | null {
  let rawText: string | undefined
  try {
    rawText = artifacts.get(sessionId, handle)
  } catch {
    return null
  }
  if (rawText === undefined) return null
  const rawBytes = Buffer.byteLength(rawText, 'utf8')
  const redacted = redactSecrets(rawText)
  const truncated = redacted.text.length > MAX_ARTIFACT_PREVIEW_CHARS
  const text = truncated ? sliceUtf16Safe(redacted.text, MAX_ARTIFACT_PREVIEW_CHARS) : redacted.text
  return {
    handle,
    text,
    rawBytes,
    truncated,
    redactedSecretsCount: redacted.redactedCount
  }
}

export type {
  PreparedStepContextProjection,
  PrepareStepContextProjectionContext,
  RecordStepContextProjectionOptions
}
export {
  hydrateProjectionEnvelope,
  MAX_ARTIFACT_PREVIEW_CHARS,
  MAX_STORED_PROJECTION_STEPS,
  ProjectionToolsCache,
  prepareStepContextProjection,
  readArtifactPreview,
  StoredProjectionEnvelopeSchema,
  TaskPhaseSchema
}
