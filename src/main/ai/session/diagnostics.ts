import type { SessionDatabase } from '@main/data/sessions/database'
import {
  RECENT_RUN_LIMIT,
  type RunDiagnostics,
  type SessionDiagnostics,
  SessionDiagnosticsSchema
} from '@shared/ipc/schemas/diagnostics'

// Keep prompt, tool and result payloads out of the grouping and sorting tables.
// Only terminal summaries contain counts for both successful and failed traces.
const overview = `
  WITH events AS MATERIALIZED (
    SELECT run_id, kind,
      CASE WHEN kind = 'tool_trace_summary_recorded' AND octet_length(payload_json) <= 4096
        THEN json_extract(payload_json, '$.summary.failed') END AS failures
    FROM runtime_events WHERE session_id = ?
  )
  SELECT r.id, t.ordinal AS turnOrdinal, r.attempt, r.status,
    CASE WHEN r.status <> 'interrupted' AND r.finished_at >= r.started_at
      THEN r.finished_at - r.started_at END AS elapsedMs,
    COUNT(*) FILTER (WHERE kind = 'model_step_accepted') AS modelSteps,
    COUNT(*) FILTER (WHERE kind = 'tool_trace_recorded') AS toolCalls,
    MAX(failures) AS failures,
    COUNT(*) FILTER (WHERE kind = 'steering_received') AS updatesReceived,
    COUNT(*) FILTER (WHERE kind = 'steering_applied') AS updatesApplied,
    COUNT(*) FILTER (WHERE kind = 'context_checkpoint_recorded') AS checkpoints,
    COUNT(*) FILTER (WHERE kind = 'compaction_notice_recorded') AS compactionNotices
  FROM runs r JOIN turns t ON t.id = r.turn_id JOIN events e ON e.run_id = r.id
  WHERE r.session_id = ? GROUP BY r.id ORDER BY t.ordinal DESC, r.attempt DESC`

// Select by metadata first. SQLite can read octet_length(column) without loading
// overflow pages. The lazy CASE keeps large observations away from JSON extraction.
// A permission-denied result can also come from a suppressed repeat of a denied call.
const details = `
  WITH sample AS MATERIALIZED (
    SELECT rowid AS event FROM runtime_events
    WHERE run_id = ? AND kind IN ('tool_execution_settled', 'model_step_accepted')
    ORDER BY session_sequence DESC LIMIT 128
  ), facts AS MATERIALIZED (
    SELECT CASE WHEN octet_length(payload_json) <= 8192 THEN
      CASE kind WHEN 'model_step_accepted' THEN
        json_object(
          'tokens', COALESCE(
            json_extract(payload_json, '$.usage.totalTokens'),
            json_extract(payload_json, '$.usage.inputTokens') + json_extract(payload_json, '$.usage.outputTokens')
          ),
          'inputTokens', json_extract(payload_json, '$.usage.inputTokens'),
          'outputTokens', json_extract(payload_json, '$.usage.outputTokens'),
          'cachedInputTokens', json_extract(payload_json, '$.usage.cachedInputTokens'),
          'cacheWriteTokens', json_extract(payload_json, '$.usage.cacheWriteTokens')
        )
      ELSE json_object(
        'tool', json_extract(payload_json, '$.result.toolName'),
        'failed', json_extract(payload_json, '$.result.isError'),
        'denied', CASE
          WHEN json_extract(payload_json, '$.trace.errorKind') = 'denied' THEN 1
          WHEN json_extract(payload_json, '$.result.output') =
            'Permission denied by the user for ' || json_extract(payload_json, '$.result.toolName') ||
            '. The operation was not executed. Do not repeat this operation during this turn.'
            THEN 1
          ELSE 0
        END
      ) END END AS fact
    FROM sample JOIN runtime_events e ON e.rowid = sample.event
  )
  SELECT COUNT(fact) AS observed,
    COUNT(*) FILTER (WHERE json_extract(fact, '$.failed') = 0) AS successes,
    COUNT(*) FILTER (WHERE json_extract(fact, '$.failed') = 1) AS failures,
    COUNT(DISTINCT json_extract(fact, '$.tool')) FILTER (WHERE json_extract(fact, '$.failed') = 1) AS failedTools,
    COUNT(*) FILTER (WHERE json_extract(fact, '$.failed') = 1 AND json_extract(fact, '$.denied') = 1) AS permissionDenials,
    SUM(json_extract(fact, '$.tokens')) AS reportedTokens,
    SUM(json_extract(fact, '$.inputTokens')) AS inputTokens,
    SUM(json_extract(fact, '$.outputTokens')) AS outputTokens,
    SUM(json_extract(fact, '$.cachedInputTokens')) AS cachedInputTokens,
    SUM(json_extract(fact, '$.cacheWriteTokens')) AS cacheWriteTokens,
    COUNT(json_extract(fact, '$.tokens')) AS tokenSteps,
    COUNT(json_extract(fact, '$.cachedInputTokens')) AS cachedSteps,
    COUNT(json_extract(fact, '$.cacheWriteTokens')) AS cacheWriteSteps
  FROM facts`

type Attempt = Pick<
  RunDiagnostics,
  | 'turnOrdinal'
  | 'attempt'
  | 'status'
  | 'elapsedMs'
  | 'modelSteps'
  | 'toolCalls'
  | 'updatesReceived'
  | 'updatesApplied'
> &
  Pick<SessionDiagnostics, 'checkpoints' | 'compactionNotices'> & {
    id: string
    failures: number | null
  }
type Details = Pick<RunDiagnostics, 'permissionDenials' | 'reportedTokens' | 'tokenSteps'> & {
  observed: number
  successes: number
  failures: number
  failedTools: number
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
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
  const inspect = database.connection.prepare(details)
  // SAFETY: the fixed SELECT returns only schema-owned attempt fields and event counts.
  const attempts = database.connection
    .prepare(overview)
    .iterate(sessionId, sessionId) as Iterable<Attempt>
  for (const { id, failures, checkpoints, compactionNotices, ...run } of attempts) {
    // SAFETY: the aggregate query always returns a single row with the declared scalar fields.
    const detail = report.runs < RECENT_RUN_LIMIT ? (inspect.get(id) as Details) : undefined
    const toolFailures = failures ?? detail?.failures ?? 0
    const toolSuccesses = failures === null ? (detail?.successes ?? 0) : run.toolCalls - failures
    if (detail)
      report.recent.push({
        ...run,
        toolFailures,
        toolSuccesses,
        repeatedFailures: detail.failures - detail.failedTools,
        permissionDenials: detail.permissionDenials,
        reportedTokens: detail.reportedTokens,
        tokenSteps: detail.tokenSteps,
        sampled: detail.observed < run.modelSteps + run.toolCalls
      })
    report.runs++
    if (run.attempt === 1) report.turns++
    if (run.status === 'failed') report.failedRuns++
    if (run.status === 'interrupted') report.interruptedRuns++
    if (run.status === 'cancelled') report.cancelledRuns++
    report.toolCalls += run.toolCalls
    report.toolSuccesses += toolSuccesses
    report.toolFailures += toolFailures
    report.modelSteps += run.modelSteps
    report.updatesReceived += run.updatesReceived
    report.updatesApplied += run.updatesApplied
    report.checkpoints += checkpoints
    report.compactionNotices += compactionNotices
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
  const inspect = database.connection.prepare(details)
  // SAFETY: the fixed SELECT returns only schema-owned attempt fields and event counts.
  const attempts = database.connection
    .prepare(overview)
    .iterate(sessionId, sessionId) as Iterable<Attempt>
  let seen = 0
  for (const { id, turnOrdinal, attempt, status, modelSteps, toolCalls } of attempts) {
    // SAFETY: the aggregate query always returns a single row with the declared scalar fields.
    const detail = inspect.get(id) as Details
    summary.reportedTokens = addOptionalSum(summary.reportedTokens, detail.reportedTokens)
    summary.inputTokens = addOptionalSum(summary.inputTokens, detail.inputTokens)
    summary.outputTokens = addOptionalSum(summary.outputTokens, detail.outputTokens)
    summary.cachedInputTokens = addOptionalSum(summary.cachedInputTokens, detail.cachedInputTokens)
    summary.cacheWriteTokens = addOptionalSum(summary.cacheWriteTokens, detail.cacheWriteTokens)
    summary.tokenSteps += detail.tokenSteps
    summary.cachedSteps += detail.cachedSteps
    summary.cacheWriteSteps += detail.cacheWriteSteps
    if (seen < RECENT_RUN_LIMIT) {
      summary.recent.push({
        turnOrdinal,
        attempt,
        status,
        reportedTokens: detail.reportedTokens,
        inputTokens: detail.inputTokens,
        outputTokens: detail.outputTokens,
        cachedInputTokens: detail.cachedInputTokens,
        cacheWriteTokens: detail.cacheWriteTokens,
        tokenSteps: detail.tokenSteps,
        cachedSteps: detail.cachedSteps,
        cacheWriteSteps: detail.cacheWriteSteps,
        sampled: detail.observed < modelSteps + toolCalls
      })
    }
    seen += 1
  }
  return summary
}

export { getSessionCacheDiagnostics, getSessionDiagnostics }
export type { RunTokenCacheSummary, SessionTokenCacheSummary }
