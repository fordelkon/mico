import type { SessionDatabase } from '@main/data/sessions/database'
import {
  RECENT_RUN_LIMIT,
  type RunDiagnostics,
  type SessionDiagnostics,
  SessionDiagnosticsSchema
} from '@shared/ipc/schemas/diagnostics'
import type { AuxiliaryStepSourceKind } from './auxiliary-usage'

// Aggregates run diagnostics directly from normalized tables (`runs`, `model_steps`,
// `tool_ledger`, `turn_steering`, `context_checkpoints`, `compaction_notices`) without
// scanning raw JSON event payloads or applying byte-size truncation heuristics.
const diagnosticsQuery = `
  WITH step_stats AS (
    SELECT
      run_id,
      COUNT(*) AS modelSteps,
      SUM(COALESCE(total_tokens, input_tokens + output_tokens)) AS reportedTokens,
      SUM(input_tokens) AS inputTokens,
      SUM(output_tokens) AS outputTokens,
      SUM(cached_input_tokens) AS cachedInputTokens,
      SUM(cache_write_tokens) AS cacheWriteTokens,
      COUNT(COALESCE(total_tokens, input_tokens + output_tokens)) AS tokenSteps,
      COUNT(cached_input_tokens) AS cachedSteps,
      COUNT(cache_write_tokens) AS cacheWriteSteps
    FROM model_steps
    WHERE session_id = ? AND source_kind = 'model_step'
    GROUP BY run_id
  ),
  tool_stats AS (
    SELECT
      run_id,
      COUNT(*) AS toolCalls,
      COUNT(*) FILTER (WHERE is_error = 0) AS toolSuccesses,
      COUNT(*) FILTER (WHERE is_error = 1) AS toolFailures,
      COUNT(DISTINCT tool_name) FILTER (WHERE is_error = 1) AS failedTools,
      COUNT(*) FILTER (WHERE is_error = 1 AND is_permission_denied = 1) AS permissionDenials
    FROM tool_ledger
    WHERE session_id = ?
      AND state IN ('settled', 'reconciled_completed', 'reconciled_failed')
    GROUP BY run_id
  ),
  steering_stats AS (
    SELECT
      run_id,
      COUNT(*) AS updatesReceived,
      COUNT(*) FILTER (WHERE status = 'applied') AS updatesApplied
    FROM turn_steering
    WHERE session_id = ?
    GROUP BY run_id
  ),
  checkpoint_stats AS (
    SELECT
      run_id,
      COUNT(*) AS checkpoints
    FROM context_checkpoints
    WHERE session_id = ?
    GROUP BY run_id
  ),
  notice_stats AS (
    SELECT
      run_id,
      COUNT(*) AS compactionNotices
    FROM compaction_notices
    WHERE session_id = ?
    GROUP BY run_id
  )
  SELECT
    r.id,
    t.ordinal AS turnOrdinal,
    r.attempt,
    r.status,
    CASE WHEN r.status <> 'interrupted' AND r.finished_at >= r.started_at
      THEN r.finished_at - r.started_at END AS elapsedMs,
    COALESCE(ms.modelSteps, 0) AS modelSteps,
    COALESCE(tl.toolCalls, 0) AS toolCalls,
    COALESCE(tl.toolSuccesses, 0) AS toolSuccesses,
    COALESCE(tl.toolFailures, 0) AS toolFailures,
    COALESCE(tl.failedTools, 0) AS failedTools,
    COALESCE(tl.permissionDenials, 0) AS permissionDenials,
    COALESCE(ts.updatesReceived, 0) AS updatesReceived,
    COALESCE(ts.updatesApplied, 0) AS updatesApplied,
    COALESCE(cc.checkpoints, 0) AS checkpoints,
    COALESCE(cn.compactionNotices, 0) AS compactionNotices,
    ms.reportedTokens,
    ms.inputTokens,
    ms.outputTokens,
    ms.cachedInputTokens,
    ms.cacheWriteTokens,
    COALESCE(ms.tokenSteps, 0) AS tokenSteps,
    COALESCE(ms.cachedSteps, 0) AS cachedSteps,
    COALESCE(ms.cacheWriteSteps, 0) AS cacheWriteSteps
  FROM runs r
  JOIN turns t ON t.id = r.turn_id
  LEFT JOIN step_stats ms ON ms.run_id = r.id
  LEFT JOIN tool_stats tl ON tl.run_id = r.id
  LEFT JOIN steering_stats ts ON ts.run_id = r.id
  LEFT JOIN checkpoint_stats cc ON cc.run_id = r.id
  LEFT JOIN notice_stats cn ON cn.run_id = r.id
  WHERE r.session_id = ?
  ORDER BY t.ordinal DESC, r.attempt DESC
`

const auxiliaryByRunQuery = `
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

const auxiliaryBreakdownQuery = `
  SELECT
    source_kind AS sourceKind,
    COUNT(*) AS steps,
    COALESCE(SUM(COALESCE(total_tokens, input_tokens + output_tokens)), 0) AS tokens
  FROM auxiliary_model_steps
  WHERE session_id = ?
  GROUP BY source_kind
`

type RunDiagnosticsRow = {
  id: string
  turnOrdinal: number
  attempt: number
  status: RunDiagnostics['status']
  elapsedMs: number | null
  modelSteps: number
  toolCalls: number
  toolSuccesses: number
  toolFailures: number
  failedTools: number
  permissionDenials: number
  updatesReceived: number
  updatesApplied: number
  checkpoints: number
  compactionNotices: number
  reportedTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  tokenSteps: number
  cachedSteps: number
  cacheWriteSteps: number
}

type AuxiliaryRunRow = {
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

type AuxiliaryBreakdownRow = {
  sourceKind: AuxiliaryStepSourceKind
  steps: number
  tokens: number
}

interface AuxiliaryTokenBreakdown {
  subagentTokens: number
  criticTokens: number
  compactionTokens: number
  classifierTokens: number
}

interface RunTokenCacheSummary {
  turnOrdinal: number
  attempt: number
  status: RunDiagnostics['status']
  reportedTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  tokenSteps: number
  cachedSteps: number
  cacheWriteSteps: number
  sampled: boolean
}

interface SessionTokenCacheSummary {
  sessionId: string
  reportedTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  tokenSteps: number
  cachedSteps: number
  cacheWriteSteps: number
  auxiliaryTokens?: AuxiliaryTokenBreakdown
  recent: RunTokenCacheSummary[]
}

function addOptionalSum(current: number | null, delta: number | null): number | null {
  if (delta === null) return current
  return (current ?? 0) + delta
}

function queryRunDiagnostics(database: SessionDatabase, sessionId: string): RunDiagnosticsRow[] {
  // SAFETY: fixed SQL selects exact scalar columns matching RunDiagnosticsRow.
  return database.connection
    .prepare(diagnosticsQuery)
    .all(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId) as RunDiagnosticsRow[]
}

function queryAuxiliaryRunTotals(database: SessionDatabase, sessionId: string): AuxiliaryRunRow[] {
  // SAFETY: fixed SQL selects exact scalar columns matching AuxiliaryRunRow.
  return database.connection.prepare(auxiliaryByRunQuery).all(sessionId) as AuxiliaryRunRow[]
}

function queryAuxiliaryBreakdown(
  database: SessionDatabase,
  sessionId: string
): AuxiliaryBreakdownRow[] {
  // SAFETY: fixed SQL selects exact scalar columns matching AuxiliaryBreakdownRow.
  return database.connection
    .prepare(auxiliaryBreakdownQuery)
    .all(sessionId) as AuxiliaryBreakdownRow[]
}

function getSessionDiagnostics(database: SessionDatabase, sessionId: string): SessionDiagnostics {
  const report: SessionDiagnostics = {
    sessionId,
    turns: 0,
    runs: 0,
    failedRuns: 0,
    interruptedRuns: 0,
    cancelledRuns: 0,
    modelSteps: 0,
    toolCalls: 0,
    toolSuccesses: 0,
    toolFailures: 0,
    updatesReceived: 0,
    updatesApplied: 0,
    checkpoints: 0,
    compactionNotices: 0,
    recent: []
  }

  for (const row of queryRunDiagnostics(database, sessionId)) {
    if (report.runs < RECENT_RUN_LIMIT) {
      report.recent.push({
        turnOrdinal: row.turnOrdinal,
        attempt: row.attempt,
        status: row.status,
        elapsedMs: row.elapsedMs,
        modelSteps: row.modelSteps,
        toolCalls: row.toolCalls,
        toolSuccesses: row.toolSuccesses,
        toolFailures: row.toolFailures,
        updatesReceived: row.updatesReceived,
        updatesApplied: row.updatesApplied,
        repeatedFailures: Math.max(0, row.toolFailures - row.failedTools),
        permissionDenials: row.permissionDenials,
        reportedTokens: row.reportedTokens,
        tokenSteps: row.tokenSteps,
        sampled: false
      })
    }
    report.runs++
    if (row.attempt === 1) report.turns++
    if (row.status === 'failed') report.failedRuns++
    if (row.status === 'interrupted') report.interruptedRuns++
    if (row.status === 'cancelled') report.cancelledRuns++
    report.toolCalls += row.toolCalls
    report.toolSuccesses += row.toolSuccesses
    report.toolFailures += row.toolFailures
    report.modelSteps += row.modelSteps
    report.updatesReceived += row.updatesReceived
    report.updatesApplied += row.updatesApplied
    report.checkpoints += row.checkpoints
    report.compactionNotices += row.compactionNotices
  }

  return SessionDiagnosticsSchema.parse(report)
}

/**
 * Summarizes prompt-cache token metrics (`cachedInputTokens`, `cacheWriteTokens`)
 * alongside total/input/output token counts (including `auxiliary_model_steps` totals and
 * optional per-source `auxiliaryTokens` breakdown) without widening the strict IPC contract
 * of `SessionDiagnosticsSchema`.
 */
function getSessionCacheDiagnostics(
  database: SessionDatabase,
  sessionId: string
): SessionTokenCacheSummary {
  const summary: SessionTokenCacheSummary = {
    sessionId,
    reportedTokens: null,
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    tokenSteps: 0,
    cachedSteps: 0,
    cacheWriteSteps: 0,
    recent: []
  }

  const auxByRun = new Map<string, AuxiliaryRunRow>()
  const unattachedAux: AuxiliaryRunRow[] = []
  for (const auxRow of queryAuxiliaryRunTotals(database, sessionId)) {
    if (auxRow.runId !== null) {
      auxByRun.set(auxRow.runId, auxRow)
    } else {
      unattachedAux.push(auxRow)
    }
  }

  const seenRunIds = new Set<string>()
  let seen = 0
  for (const row of queryRunDiagnostics(database, sessionId)) {
    seenRunIds.add(row.id)
    const aux = auxByRun.get(row.id)
    const runReported = addOptionalSum(row.reportedTokens, aux?.reportedTokens ?? null)
    const runInput = addOptionalSum(row.inputTokens, aux?.inputTokens ?? null)
    const runOutput = addOptionalSum(row.outputTokens, aux?.outputTokens ?? null)
    const runCachedInput = addOptionalSum(row.cachedInputTokens, aux?.cachedInputTokens ?? null)
    const runCacheWrite = addOptionalSum(row.cacheWriteTokens, aux?.cacheWriteTokens ?? null)
    const runTokenSteps = row.tokenSteps + (aux?.tokenSteps ?? 0)
    const runCachedSteps = row.cachedSteps + (aux?.cachedSteps ?? 0)
    const runCacheWriteSteps = row.cacheWriteSteps + (aux?.cacheWriteSteps ?? 0)

    summary.reportedTokens = addOptionalSum(summary.reportedTokens, runReported)
    summary.inputTokens = addOptionalSum(summary.inputTokens, runInput)
    summary.outputTokens = addOptionalSum(summary.outputTokens, runOutput)
    summary.cachedInputTokens = addOptionalSum(summary.cachedInputTokens, runCachedInput)
    summary.cacheWriteTokens = addOptionalSum(summary.cacheWriteTokens, runCacheWrite)
    summary.tokenSteps += runTokenSteps
    summary.cachedSteps += runCachedSteps
    summary.cacheWriteSteps += runCacheWriteSteps

    if (seen < RECENT_RUN_LIMIT) {
      summary.recent.push({
        turnOrdinal: row.turnOrdinal,
        attempt: row.attempt,
        status: row.status,
        reportedTokens: runReported,
        inputTokens: runInput,
        outputTokens: runOutput,
        cachedInputTokens: runCachedInput,
        cacheWriteTokens: runCacheWrite,
        tokenSteps: runTokenSteps,
        cachedSteps: runCachedSteps,
        cacheWriteSteps: runCacheWriteSteps,
        sampled: false
      })
    }
    seen += 1
  }

  // Include session-scoped auxiliary rows (`run_id IS NULL` or runs not in `runs` list).
  for (const [runId, aux] of auxByRun.entries()) {
    if (!seenRunIds.has(runId)) unattachedAux.push(aux)
  }
  for (const aux of unattachedAux) {
    summary.reportedTokens = addOptionalSum(summary.reportedTokens, aux.reportedTokens)
    summary.inputTokens = addOptionalSum(summary.inputTokens, aux.inputTokens)
    summary.outputTokens = addOptionalSum(summary.outputTokens, aux.outputTokens)
    summary.cachedInputTokens = addOptionalSum(summary.cachedInputTokens, aux.cachedInputTokens)
    summary.cacheWriteTokens = addOptionalSum(summary.cacheWriteTokens, aux.cacheWriteTokens)
    summary.tokenSteps += aux.tokenSteps
    summary.cachedSteps += aux.cachedSteps
    summary.cacheWriteSteps += aux.cacheWriteSteps
  }

  const breakdownRows = queryAuxiliaryBreakdown(database, sessionId)
  if (breakdownRows.length > 0) {
    const auxiliaryTokens: AuxiliaryTokenBreakdown = {
      subagentTokens: 0,
      criticTokens: 0,
      compactionTokens: 0,
      classifierTokens: 0
    }
    for (const row of breakdownRows) {
      if (row.sourceKind === 'subagent_step') auxiliaryTokens.subagentTokens += row.tokens
      else if (row.sourceKind === 'critic_step') auxiliaryTokens.criticTokens += row.tokens
      else if (row.sourceKind === 'compaction_step') auxiliaryTokens.compactionTokens += row.tokens
      else if (row.sourceKind === 'classifier_step') auxiliaryTokens.classifierTokens += row.tokens
    }
    summary.auxiliaryTokens = auxiliaryTokens
  }

  return summary
}

export { getSessionCacheDiagnostics, getSessionDiagnostics }
export type { AuxiliaryTokenBreakdown, RunTokenCacheSummary, SessionTokenCacheSummary }
