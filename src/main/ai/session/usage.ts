import { basename } from 'node:path'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { UsagePeriod, UsageRow } from '@shared/ipc/schemas/system-settings'

// Aggregates exact token, cache, step, tool-call, and checkpoint totals directly from
// normalized tables (`runs`, `model_steps`, `auxiliary_model_steps`, `tool_ledger`,
// `context_checkpoints`) with no payload-size truncation limits.
const query = `
WITH scoped_runs AS MATERIALIZED (
  SELECT r.id, r.status, r.model_id, s.cwd
  FROM runs r
  JOIN sessions s ON s.id = r.session_id
  WHERE r.started_at >= ?
),
run_steps AS (
  SELECT
    ms.run_id,
    COUNT(*) AS steps,
    COUNT(COALESCE(ms.total_tokens, ms.input_tokens + ms.output_tokens)) AS reportedSteps,
    SUM(COALESCE(
      ms.total_tokens,
      ms.input_tokens + ms.output_tokens
        + COALESCE(ms.cached_input_tokens, 0)
        + COALESCE(ms.cache_write_tokens, 0)
    )) AS tokens,
    SUM(ms.input_tokens) AS input,
    SUM(ms.output_tokens) AS output,
    SUM(ms.cached_input_tokens) AS cacheRead,
    SUM(ms.cache_write_tokens) AS cacheWrite
  FROM model_steps ms
  JOIN scoped_runs sr ON sr.id = ms.run_id
  WHERE ms.source_kind = 'model_step'
  GROUP BY ms.run_id
),
run_tools AS (
  SELECT
    tl.run_id,
    COUNT(*) AS calls
  FROM tool_ledger tl
  JOIN scoped_runs sr ON sr.id = tl.run_id
  WHERE tl.state IN ('settled', 'reconciled_completed', 'reconciled_failed')
  GROUP BY tl.run_id
),
run_checkpoints AS (
  SELECT
    cc.run_id,
    COUNT(*) AS checkpoints
  FROM context_checkpoints cc
  JOIN scoped_runs sr ON sr.id = cc.run_id
  GROUP BY cc.run_id
),
primary_agg AS (
  SELECT
    COALESCE(sr.model_id, 'Unknown model') AS model,
    COALESCE(sr.cwd, '') AS workspace,
    COUNT(*) AS runs,
    SUM(CASE WHEN sr.status = 'failed' THEN 1 ELSE 0 END) AS failed,
    COALESCE(SUM(COALESCE(rt.calls, 0)), 0) AS calls,
    COALESCE(SUM(COALESCE(rc.checkpoints, 0)), 0) AS checkpoints,
    COALESCE(SUM(COALESCE(rs.steps, 0)), 0) AS steps,
    COALESCE(SUM(COALESCE(rs.reportedSteps, 0)), 0) AS reportedSteps,
    SUM(rs.tokens) AS tokens,
    SUM(rs.input) AS input,
    SUM(rs.output) AS output,
    SUM(rs.cacheRead) AS cacheRead,
    SUM(rs.cacheWrite) AS cacheWrite
  FROM scoped_runs sr
  LEFT JOIN run_steps rs ON rs.run_id = sr.id
  LEFT JOIN run_tools rt ON rt.run_id = sr.id
  LEFT JOIN run_checkpoints rc ON rc.run_id = sr.id
  GROUP BY COALESCE(sr.model_id, 'Unknown model'), COALESCE(sr.cwd, '')
),
auxiliary_agg AS (
  SELECT
    COALESCE(ams.model_id, r.model_id, 'Unknown model') AS model,
    COALESCE(s.cwd, '') AS workspace,
    0 AS runs,
    0 AS failed,
    0 AS calls,
    0 AS checkpoints,
    COUNT(*) AS steps,
    COUNT(COALESCE(ams.total_tokens, ams.input_tokens + ams.output_tokens)) AS reportedSteps,
    SUM(COALESCE(
      ams.total_tokens,
      ams.input_tokens + ams.output_tokens
        + COALESCE(ams.cached_input_tokens, 0)
        + COALESCE(ams.cache_write_tokens, 0)
    )) AS tokens,
    SUM(ams.input_tokens) AS input,
    SUM(ams.output_tokens) AS output,
    SUM(ams.cached_input_tokens) AS cacheRead,
    SUM(ams.cache_write_tokens) AS cacheWrite
  FROM auxiliary_model_steps ams
  JOIN sessions s ON s.id = ams.session_id
  LEFT JOIN runs r ON r.id = ams.run_id
  WHERE COALESCE(r.started_at, ams.created_at) >= ?
  GROUP BY COALESCE(ams.model_id, r.model_id, 'Unknown model'), COALESCE(s.cwd, '')
),
combined AS (
  SELECT * FROM primary_agg
  UNION ALL
  SELECT * FROM auxiliary_agg
)
SELECT
  model,
  workspace,
  SUM(runs) AS runs,
  SUM(failed) AS failed,
  SUM(calls) AS calls,
  SUM(checkpoints) AS checkpoints,
  SUM(steps) AS steps,
  SUM(reportedSteps) AS reportedSteps,
  SUM(tokens) AS tokens,
  SUM(input) AS input,
  SUM(output) AS output,
  SUM(cacheRead) AS cacheRead,
  SUM(cacheWrite) AS cacheWrite
FROM combined
GROUP BY model, workspace
ORDER BY tokens DESC, runs DESC
`

export function readUsage(database: SessionDatabase, period: UsagePeriod): UsageRow[] {
  const start = period === 'all' ? 0 : Date.now() - Number(period) * 86400000
  const rows = database.connection.prepare<[number, number], UsageRow>(query).all(start, start)
  return rows.map((row) => ({
    ...row,
    workspace: row.workspace ? basename(row.workspace) || row.workspace : 'No project'
  }))
}
