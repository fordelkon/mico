import { basename } from 'node:path'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { UsagePeriod, UsageRow } from '@shared/ipc/schemas/system-settings'

// Extract only counters. Keep large observations and assistant text out of aggregation tables.
const query = `
WITH events AS MATERIALIZED (
  SELECT r.id, r.status, s.cwd, e.kind,
    CASE WHEN e.kind = 'run_started' THEN json_extract(e.payload_json, '$.profile.modelId') END AS modelId,
    CASE WHEN e.kind = 'model_step_accepted' AND octet_length(e.payload_json) <= 262144
      THEN json_extract(e.payload_json, '$.usage') END AS usage
  FROM runs r JOIN sessions s ON s.id = r.session_id JOIN runtime_events e ON e.run_id = r.id
  WHERE r.started_at >= ? AND e.kind IN ('run_started', 'model_step_accepted', 'tool_trace_recorded', 'context_checkpoint_recorded')
), attempts AS (
  SELECT id, status, cwd, MAX(modelId) AS model,
    SUM(kind = 'tool_trace_recorded') AS calls, SUM(kind = 'context_checkpoint_recorded') AS checkpoints,
    SUM(kind = 'model_step_accepted') AS steps,
    COUNT(COALESCE(json_extract(usage,'$.totalTokens'),json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens'))) AS reportedSteps,
    SUM(COALESCE(json_extract(usage,'$.totalTokens'),
        json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')
        + COALESCE(json_extract(usage,'$.cachedInputTokens'),0)
        + COALESCE(json_extract(usage,'$.cacheWriteTokens'),0))) AS tokens,
    SUM(json_extract(usage,'$.inputTokens')) AS input,
    SUM(json_extract(usage,'$.outputTokens')) AS output,
    SUM(json_extract(usage,'$.cachedInputTokens')) AS cacheRead,
    SUM(json_extract(usage,'$.cacheWriteTokens')) AS cacheWrite
  FROM events GROUP BY id
)
SELECT COALESCE(model,'Unknown model') AS model, COALESCE(cwd,'') AS workspace,
  COUNT(*) AS runs, SUM(status = 'failed') AS failed, SUM(calls) AS calls,
  SUM(checkpoints) AS checkpoints, SUM(steps) AS steps, SUM(reportedSteps) AS reportedSteps,
  SUM(tokens) AS tokens, SUM(input) AS input, SUM(output) AS output,
  SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite
FROM attempts GROUP BY model, cwd ORDER BY tokens DESC, runs DESC`

export function readUsage(database: SessionDatabase, period: UsagePeriod): UsageRow[] {
  const start = period === 'all' ? 0 : Date.now() - Number(period) * 86400000
  const rows = database.connection.prepare<[number], UsageRow>(query).all(start)
  return rows.map((row) => ({
    ...row,
    workspace: row.workspace ? basename(row.workspace) || row.workspace : 'No project'
  }))
}
