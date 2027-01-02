import { randomUUID } from 'node:crypto'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type {
  RetryEvent,
  TelemetrySink,
  TelemetrySpanEnd,
  TelemetrySpanStart
} from '@mico/agent-core'
import type { ProviderUsage } from '@mico/ai-providers'

type AuxiliaryStepSourceKind =
  'subagent_step' | 'critic_step' | 'compaction_step' | 'classifier_step'

interface RecordAuxiliaryStepInput {
  readonly id?: string
  readonly sessionId: string
  readonly runId?: string | null
  readonly sourceKind: AuxiliaryStepSourceKind
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string | null
  readonly role?: string | null
  readonly workerId?: string | null
  readonly providerId?: string | null
  readonly modelId?: string | null
  readonly usage?: ProviderUsage
  readonly durationMs?: number | null
  readonly createdAt?: number
}

interface AuxiliaryStepRecord {
  readonly id: string
  readonly sessionId: string
  readonly runId: string | null
  readonly sourceKind: AuxiliaryStepSourceKind
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | null
  readonly role: string | null
  readonly workerId: string | null
  readonly providerId: string | null
  readonly modelId: string | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly cachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly totalTokens: number | null
  readonly durationMs: number | null
  readonly createdTx: number
  readonly createdAt: number
}

interface AuxiliaryTokenBucket {
  readonly steps: number
  readonly reportedSteps: number
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly cachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly totalTokens: number | null
  readonly durationMs: number
}

interface AuxiliaryUsageSummary {
  readonly total: AuxiliaryTokenBucket
  readonly bySource: {
    readonly subagent_step: AuxiliaryTokenBucket
    readonly critic_step: AuxiliaryTokenBucket
    readonly compaction_step: AuxiliaryTokenBucket
    readonly classifier_step: AuxiliaryTokenBucket
  }
  readonly subagentTokens: number
  readonly criticTokens: number
  readonly compactionTokens: number
  readonly classifierTokens: number
}

interface AuxiliaryUsageStoreOptions {
  readonly now?: () => number
}

type AuxiliaryRunTotalsRow = {
  runId: string | null
  reportedTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  tokenSteps: number
  cachedSteps: number
  cacheWriteSteps: number
}

type AuxiliarySourceBreakdownRow = {
  sourceKind: AuxiliaryStepSourceKind
  steps: number
  tokens: number
}

type RecentAuxiliaryStepRow = {
  id: string
  runId: string | null
  sourceKind: AuxiliaryStepSourceKind
  role: string | null
  modelId: string | null
  providerId: string | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  totalTokens: number | null
  durationMs: number | null
  createdAt: number
}

type RawAuxiliaryStepRow = {
  id: string
  session_id: string
  run_id: string | null
  source_kind: AuxiliaryStepSourceKind
  trace_id: string
  span_id: string
  parent_span_id: string | null
  role: string | null
  worker_id: string | null
  provider_id: string | null
  model_id: string | null
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  cached_input_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
  duration_ms: number | null
  created_tx: number
  created_at: number
}

type RawAuxiliaryBucketRow = {
  source_kind: AuxiliaryStepSourceKind
  steps: number
  reported_steps: number
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  cached_input_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
  duration_ms: number
}

function normalizeOptionalNonNegativeInt(value: number | null | undefined): number | null {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}

function emptyBucket(): AuxiliaryTokenBucket {
  return {
    steps: 0,
    reportedSteps: 0,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    durationMs: 0
  }
}

function addOptionalSum(current: number | null, delta: number | null): number | null {
  if (delta === null) return current
  return (current ?? 0) + delta
}

function toRecord(row: RawAuxiliaryStepRow): AuxiliaryStepRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    runId: row.run_id,
    sourceKind: row.source_kind,
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    role: row.role,
    workerId: row.worker_id,
    providerId: row.provider_id,
    modelId: row.model_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedInputTokens: row.cached_input_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    totalTokens: row.total_tokens,
    durationMs: row.duration_ms,
    createdTx: row.created_tx,
    createdAt: row.created_at
  }
}

interface MutableAuxiliaryBuckets {
  subagent_step: AuxiliaryTokenBucket
  critic_step: AuxiliaryTokenBucket
  compaction_step: AuxiliaryTokenBucket
  classifier_step: AuxiliaryTokenBucket
}

function summarizeBucketRows(rows: readonly RawAuxiliaryBucketRow[]): AuxiliaryUsageSummary {
  const bySource: MutableAuxiliaryBuckets = {
    subagent_step: emptyBucket(),
    critic_step: emptyBucket(),
    compaction_step: emptyBucket(),
    classifier_step: emptyBucket()
  }

  let totalSteps = 0
  let totalReportedSteps = 0
  let totalInput: number | null = null
  let totalOutput: number | null = null
  let totalReasoning: number | null = null
  let totalCachedInput: number | null = null
  let totalCacheWrite: number | null = null
  let totalTokens: number | null = null
  let totalDurationMs = 0

  for (const row of rows) {
    const bucket: AuxiliaryTokenBucket = {
      steps: row.steps,
      reportedSteps: row.reported_steps,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      totalTokens: row.total_tokens,
      durationMs: row.duration_ms
    }
    bySource[row.source_kind] = bucket
    totalSteps += bucket.steps
    totalReportedSteps += bucket.reportedSteps
    totalInput = addOptionalSum(totalInput, bucket.inputTokens)
    totalOutput = addOptionalSum(totalOutput, bucket.outputTokens)
    totalReasoning = addOptionalSum(totalReasoning, bucket.reasoningTokens)
    totalCachedInput = addOptionalSum(totalCachedInput, bucket.cachedInputTokens)
    totalCacheWrite = addOptionalSum(totalCacheWrite, bucket.cacheWriteTokens)
    totalTokens = addOptionalSum(totalTokens, bucket.totalTokens)
    totalDurationMs += bucket.durationMs
  }

  return {
    total: {
      steps: totalSteps,
      reportedSteps: totalReportedSteps,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      reasoningTokens: totalReasoning,
      cachedInputTokens: totalCachedInput,
      cacheWriteTokens: totalCacheWrite,
      totalTokens,
      durationMs: totalDurationMs
    },
    bySource,
    subagentTokens: bySource.subagent_step.totalTokens ?? 0,
    criticTokens: bySource.critic_step.totalTokens ?? 0,
    compactionTokens: bySource.compaction_step.totalTokens ?? 0,
    classifierTokens: bySource.classifier_step.totalTokens ?? 0
  }
}

const SUMMARY_SELECT_COLUMNS = `
  source_kind,
  COUNT(*) AS steps,
  COUNT(COALESCE(total_tokens, input_tokens + output_tokens)) AS reported_steps,
  SUM(input_tokens) AS input_tokens,
  SUM(output_tokens) AS output_tokens,
  SUM(reasoning_tokens) AS reasoning_tokens,
  SUM(cached_input_tokens) AS cached_input_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(COALESCE(total_tokens, input_tokens + output_tokens)) AS total_tokens,
  COALESCE(SUM(COALESCE(duration_ms, 0)), 0) AS duration_ms
`

const AUXILIARY_BY_RUN_QUERY = `
  SELECT
    run_id AS runId,
    SUM(COALESCE(total_tokens, input_tokens + output_tokens)) AS reportedTokens,
    SUM(input_tokens) AS inputTokens,
    SUM(output_tokens) AS outputTokens,
    SUM(cached_input_tokens) AS cachedInputTokens,
    SUM(cache_write_tokens) AS cacheWriteTokens,
    COUNT(COALESCE(total_tokens, input_tokens + output_tokens)) AS tokenSteps,
    COUNT(cached_input_tokens) AS cachedSteps,
    COUNT(cache_write_tokens) AS cacheWriteSteps
  FROM auxiliary_model_steps
  WHERE session_id = ?
  GROUP BY run_id
`

const AUXILIARY_SOURCE_BREAKDOWN_QUERY = `
  SELECT
    source_kind AS sourceKind,
    COUNT(*) AS steps,
    COALESCE(SUM(COALESCE(total_tokens, input_tokens + output_tokens)), 0) AS tokens
  FROM auxiliary_model_steps
  WHERE session_id = ?
  GROUP BY source_kind
`

const LIST_RECENT_AUXILIARY_STEPS_QUERY = `
  SELECT
    id,
    run_id AS runId,
    source_kind AS sourceKind,
    role,
    model_id AS modelId,
    provider_id AS providerId,
    input_tokens AS inputTokens,
    output_tokens AS outputTokens,
    cached_input_tokens AS cachedInputTokens,
    cache_write_tokens AS cacheWriteTokens,
    total_tokens AS totalTokens,
    duration_ms AS durationMs,
    created_at AS createdAt
  FROM auxiliary_model_steps
  WHERE session_id = ?
  ORDER BY created_at DESC, created_tx DESC
  LIMIT ?
`

function queryAuxiliaryRunTotals(
  database: SessionDatabase,
  sessionId: string
): AuxiliaryRunTotalsRow[] {
  return prepareCached<[string], AuxiliaryRunTotalsRow>(
    database.connection,
    AUXILIARY_BY_RUN_QUERY
  ).all(sessionId)
}

function queryAuxiliarySourceBreakdown(
  database: SessionDatabase,
  sessionId: string
): AuxiliarySourceBreakdownRow[] {
  return prepareCached<[string], AuxiliarySourceBreakdownRow>(
    database.connection,
    AUXILIARY_SOURCE_BREAKDOWN_QUERY
  ).all(sessionId)
}

function listRecentAuxiliarySteps(
  database: SessionDatabase,
  sessionId: string,
  limit: number
): RecentAuxiliaryStepRow[] {
  return prepareCached<[string, number], RecentAuxiliaryStepRow>(
    database.connection,
    LIST_RECENT_AUXILIARY_STEPS_QUERY
  ).all(sessionId, limit)
}

/**
 * Durable accounting store over `auxiliary_model_steps` (migration `0002_tier2_tier3_harness`)
 * tracking token usage and latency for subagent, spec-critic, compaction, and classifier steps.
 */
class AuxiliaryUsageStore {
  readonly #database: SessionDatabase
  readonly #now: () => number

  constructor(database: SessionDatabase, options: AuxiliaryUsageStoreOptions = {}) {
    this.#database = database
    this.#now = options.now ?? (() => Date.now())
  }

  recordStep(input: RecordAuxiliaryStepInput): AuxiliaryStepRecord {
    const id = input.id ?? randomUUID()
    const createdAt = Math.max(0, Math.floor(input.createdAt ?? this.#now()))
    const inputTokens = normalizeOptionalNonNegativeInt(input.usage?.inputTokens)
    const outputTokens = normalizeOptionalNonNegativeInt(input.usage?.outputTokens)
    const reasoningTokens = normalizeOptionalNonNegativeInt(input.usage?.reasoningTokens)
    const cachedInputTokens = normalizeOptionalNonNegativeInt(input.usage?.cachedInputTokens)
    const cacheWriteTokens = normalizeOptionalNonNegativeInt(input.usage?.cacheWriteTokens)
    const totalTokens = normalizeOptionalNonNegativeInt(input.usage?.totalTokens)
    const durationMs = normalizeOptionalNonNegativeInt(input.durationMs)
    const runId = input.runId ?? null
    const parentSpanId = input.parentSpanId ?? null
    const role = input.role ?? null
    const workerId = input.workerId ?? null
    const providerId = input.providerId ?? null
    const modelId = input.modelId ?? null

    const createdTx = this.#database.transaction(() => {
      const db = this.#database.connection
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor: 'auxiliary-usage',
        op: `auxiliary_${input.sourceKind}`,
        now: createdAt
      })
      db.prepare(
        `INSERT INTO auxiliary_model_steps (
           id, session_id, run_id, source_kind, trace_id, span_id, parent_span_id,
           role, worker_id, provider_id, model_id,
           input_tokens, output_tokens, reasoning_tokens,
           cached_input_tokens, cache_write_tokens, total_tokens,
           duration_ms, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        runId,
        input.sourceKind,
        input.traceId,
        input.spanId,
        parentSpanId,
        role,
        workerId,
        providerId,
        modelId,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedInputTokens,
        cacheWriteTokens,
        totalTokens,
        durationMs,
        txId,
        createdAt
      )
      return txId
    })

    return {
      id,
      sessionId: input.sessionId,
      runId,
      sourceKind: input.sourceKind,
      traceId: input.traceId,
      spanId: input.spanId,
      parentSpanId,
      role,
      workerId,
      providerId,
      modelId,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedInputTokens,
      cacheWriteTokens,
      totalTokens,
      durationMs,
      createdTx,
      createdAt
    }
  }

  summarizeBySession(sessionId: string): AuxiliaryUsageSummary {
    const rows = prepareCached<[string], RawAuxiliaryBucketRow>(
      this.#database.connection,
      `SELECT ${SUMMARY_SELECT_COLUMNS}
       FROM auxiliary_model_steps
       WHERE session_id = ?
       GROUP BY source_kind`
    ).all(sessionId)
    return summarizeBucketRows(rows)
  }

  summarizeByRun(runId: string): AuxiliaryUsageSummary {
    const rows = prepareCached<[string], RawAuxiliaryBucketRow>(
      this.#database.connection,
      `SELECT ${SUMMARY_SELECT_COLUMNS}
       FROM auxiliary_model_steps
       WHERE run_id = ?
       GROUP BY source_kind`
    ).all(runId)
    return summarizeBucketRows(rows)
  }

  listBySession(sessionId: string): AuxiliaryStepRecord[] {
    const rows = prepareCached<[string], RawAuxiliaryStepRow>(
      this.#database.connection,
      `SELECT id, session_id, run_id, source_kind, trace_id, span_id, parent_span_id,
              role, worker_id, provider_id, model_id,
              input_tokens, output_tokens, reasoning_tokens,
              cached_input_tokens, cache_write_tokens, total_tokens,
              duration_ms, created_tx, created_at
       FROM auxiliary_model_steps
       WHERE session_id = ?
       ORDER BY created_tx ASC, created_at ASC`
    ).all(sessionId)
    return rows.map(toRecord)
  }

  listByRun(runId: string): AuxiliaryStepRecord[] {
    const rows = prepareCached<[string], RawAuxiliaryStepRow>(
      this.#database.connection,
      `SELECT id, session_id, run_id, source_kind, trace_id, span_id, parent_span_id,
              role, worker_id, provider_id, model_id,
              input_tokens, output_tokens, reasoning_tokens,
              cached_input_tokens, cache_write_tokens, total_tokens,
              duration_ms, created_tx, created_at
       FROM auxiliary_model_steps
       WHERE run_id = ?
       ORDER BY created_tx ASC, created_at ASC`
    ).all(runId)
    return rows.map(toRecord)
  }
}

interface TelemetryUsageSinkOptions {
  readonly store: AuxiliaryUsageStore
  readonly sessionId: string
  readonly runId?: string | null
  readonly providerId?: string | null
  readonly modelId?: string | null
  /** Optional known primary root turn span ID so primary turn steps are skipped cleanly. */
  readonly rootTurnSpanId?: string
  /** Optional downstream TelemetrySink (e.g., TelemetryCollector.sink) that still receives all events. */
  readonly forwardTo?: TelemetrySink
  /** Optional non-throwing error callback when persistence fails. */
  readonly onError?: (error: Error) => void
}

interface TrackedSubagentTurnMeta {
  readonly parentSpanId: string
  readonly role?: string
  readonly workerId?: string
}

interface MutableTrackedSubagentTurnMeta {
  parentSpanId: string
  role?: string
  workerId?: string
}

interface SubagentIdentity {
  readonly role?: string
  readonly workerId?: string
}

interface ClassifiedAuxiliarySpan {
  readonly sourceKind: AuxiliaryStepSourceKind
  readonly role?: string
  readonly workerId?: string
}

interface MutableClassifiedAuxiliarySpan {
  sourceKind: AuxiliaryStepSourceKind
  role?: string
  workerId?: string
}

const MAX_TRACKED_SUBAGENT_TURNS = 256

function parseSubagentIdentity(token: string | undefined): SubagentIdentity {
  if (!token) return {}
  if (token.startsWith('subagent:') || token.startsWith('delegate-task:')) {
    const parts = token.split(':')
    const role = parts[1]?.trim() || undefined
    const workerId = parts.slice(2).join(':').trim() || undefined
    return role !== undefined && workerId !== undefined
      ? { role, workerId }
      : role !== undefined
        ? { role }
        : {}
  }
  if (token.startsWith('delegate-research:')) {
    const parts = token.split(':')
    const workerId = parts.slice(1).join(':').trim() || undefined
    return workerId !== undefined ? { role: 'research', workerId } : { role: 'research' }
  }
  return {}
}

function classifyAuxiliaryModelStep(
  span: TelemetrySpanEnd,
  primaryTurnSpanId: string | undefined,
  subagentTurns: ReadonlyMap<string, TrackedSubagentTurnMeta>
): ClassifiedAuxiliarySpan | null {
  if (span.kind !== 'model_step') return null

  const lowerName = span.name.toLowerCase()
  if (lowerName.includes('critic')) {
    return { sourceKind: 'critic_step', role: 'critic' }
  }
  if (lowerName.includes('compact')) {
    return { sourceKind: 'compaction_step', role: 'compaction' }
  }
  if (
    lowerName.includes('permission-classifier') ||
    lowerName.includes('permission_classifier') ||
    lowerName.includes('auto-classifier') ||
    lowerName.includes('auto_classifier') ||
    lowerName === 'classifier' ||
    lowerName.startsWith('classifier:') ||
    lowerName.startsWith('classifier-') ||
    lowerName.startsWith('classifier_')
  ) {
    return { sourceKind: 'classifier_step', role: 'classifier' }
  }

  if (
    lowerName.startsWith('subagent') ||
    lowerName.startsWith('delegate-task') ||
    lowerName.startsWith('delegate-research')
  ) {
    const parsed = parseSubagentIdentity(span.name)
    const fallback = parseSubagentIdentity(span.parentSpanId)
    const result: MutableClassifiedAuxiliarySpan = {
      sourceKind: 'subagent_step'
    }
    const role = parsed.role ?? fallback.role
    const workerId = parsed.workerId ?? fallback.workerId
    if (role !== undefined) result.role = role
    if (workerId !== undefined) result.workerId = workerId
    return result
  }

  if (span.parentSpanId !== undefined) {
    const trackedTurn = subagentTurns.get(span.parentSpanId)
    if (trackedTurn !== undefined) {
      const result: MutableClassifiedAuxiliarySpan = {
        sourceKind: 'subagent_step'
      }
      if (trackedTurn.role !== undefined) result.role = trackedTurn.role
      if (trackedTurn.workerId !== undefined) result.workerId = trackedTurn.workerId
      return result
    }

    const parsedParent = parseSubagentIdentity(span.parentSpanId)
    if (parsedParent.role !== undefined || parsedParent.workerId !== undefined) {
      const result: MutableClassifiedAuxiliarySpan = {
        sourceKind: 'subagent_step'
      }
      if (parsedParent.role !== undefined) result.role = parsedParent.role
      if (parsedParent.workerId !== undefined) result.workerId = parsedParent.workerId
      return result
    }

    // Primary turn model steps have parentSpanId === primaryTurnSpanId; skip them to avoid double-counting.
    if (primaryTurnSpanId !== undefined && span.parentSpanId === primaryTurnSpanId) {
      return null
    }
    return { sourceKind: 'subagent_step' }
  }

  return null
}

/**
 * Creates a fail-safe `@mico/agent-core` `TelemetrySink` that automatically persists
 * auxiliary `model_step` spans (subagents, spec-critic, compaction, classifier) into
 * `auxiliary_model_steps` without ever throwing or interrupting the primary turn.
 */
function createTelemetryUsageSink(options: TelemetryUsageSinkOptions): TelemetrySink {
  let primaryTurnSpanId: string | undefined = options.rootTurnSpanId
  const subagentTurns = new Map<string, TrackedSubagentTurnMeta>()

  const reportError = (error: Error): void => {
    try {
      options.onError?.(error)
    } catch {
      // Never allow an observer callback to disrupt the primary turn.
    }
  }

  return {
    onSpanStart(span: TelemetrySpanStart): void {
      try {
        options.forwardTo?.onSpanStart?.(span)
      } catch (error) {
        reportError(
          error instanceof Error ? error : new Error('Telemetry forward onSpanStart failed.')
        )
      }
      try {
        if (span.kind !== 'turn') return
        if (span.parentSpanId === undefined) {
          if (primaryTurnSpanId === undefined) {
            primaryTurnSpanId = span.spanId
          }
          return
        }
        const identity = parseSubagentIdentity(span.parentSpanId)
        if (subagentTurns.size >= MAX_TRACKED_SUBAGENT_TURNS) {
          const oldest = subagentTurns.keys().next().value
          if (oldest !== undefined) subagentTurns.delete(oldest)
        }
        const meta: MutableTrackedSubagentTurnMeta = {
          parentSpanId: span.parentSpanId
        }
        if (identity.role !== undefined) meta.role = identity.role
        if (identity.workerId !== undefined) meta.workerId = identity.workerId
        subagentTurns.set(span.spanId, meta)
      } catch (error) {
        reportError(
          error instanceof Error ? error : new Error('Telemetry usage sink onSpanStart failed.')
        )
      }
    },

    onSpanEnd(span: TelemetrySpanEnd): void {
      try {
        options.forwardTo?.onSpanEnd?.(span)
      } catch (error) {
        reportError(
          error instanceof Error ? error : new Error('Telemetry forward onSpanEnd failed.')
        )
      }
      try {
        const classified = classifyAuxiliaryModelStep(span, primaryTurnSpanId, subagentTurns)
        if (classified === null) return
        options.store.recordStep({
          sessionId: options.sessionId,
          runId: options.runId ?? null,
          sourceKind: classified.sourceKind,
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId ?? null,
          role: classified.role ?? null,
          workerId: classified.workerId ?? null,
          providerId: span.providerId ?? options.providerId ?? null,
          modelId: span.modelId ?? options.modelId ?? null,
          usage: span.usage,
          durationMs: span.durationMs
        })
      } catch (error) {
        reportError(
          error instanceof Error ? error : new Error('Failed to persist auxiliary usage step.')
        )
      }
    },

    onRetry(event: RetryEvent): void {
      try {
        options.forwardTo?.onRetry?.(event)
      } catch (error) {
        reportError(error instanceof Error ? error : new Error('Telemetry forward onRetry failed.'))
      }
    }
  }
}

export type { AuxiliaryRunTotalsRow, AuxiliarySourceBreakdownRow, RecentAuxiliaryStepRow }
export {
  AuxiliaryUsageStore,
  addOptionalSum,
  createTelemetryUsageSink,
  listRecentAuxiliarySteps,
  queryAuxiliaryRunTotals,
  queryAuxiliarySourceBreakdown
}
