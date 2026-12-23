import type { SessionDatabase } from '@main/data/sessions/database'
import {
  RECENT_RUN_LIMIT,
  type RunDiagnostics,
  type SessionDiagnostics,
  SessionDiagnosticsSchema
} from '@shared/ipc/schemas/diagnostics'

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
 * alongside total/input/output token counts without widening the strict IPC contract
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

  let seen = 0
  for (const row of queryRunDiagnostics(database, sessionId)) {
    summary.reportedTokens = addOptionalSum(summary.reportedTokens, row.reportedTokens)
    summary.inputTokens = addOptionalSum(summary.inputTokens, row.inputTokens)
    summary.outputTokens = addOptionalSum(summary.outputTokens, row.outputTokens)
    summary.cachedInputTokens = addOptionalSum(summary.cachedInputTokens, row.cachedInputTokens)
    summary.cacheWriteTokens = addOptionalSum(summary.cacheWriteTokens, row.cacheWriteTokens)
    summary.tokenSteps += row.tokenSteps
    summary.cachedSteps += row.cachedSteps
    summary.cacheWriteSteps += row.cacheWriteSteps
    if (seen < RECENT_RUN_LIMIT) {
      summary.recent.push({
        turnOrdinal: row.turnOrdinal,
        attempt: row.attempt,
        status: row.status,
        reportedTokens: row.reportedTokens,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedInputTokens: row.cachedInputTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        tokenSteps: row.tokenSteps,
        cachedSteps: row.cachedSteps,
        cacheWriteSteps: row.cacheWriteSteps,
        sampled: false
      })
    }
    seen += 1
  }

  return summary
}

export { getSessionCacheDiagnostics, getSessionDiagnostics }
export type { RunTokenCacheSummary, SessionTokenCacheSummary }
