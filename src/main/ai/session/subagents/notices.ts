import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'

type SubagentNoticeEntry = {
  readonly key: string
  readonly text: string
}

type RecordSubagentNoticeInput = {
  readonly settlementKey: string
  readonly subagentRunId: string
  readonly policyKey: string
  readonly notice: string
  readonly txId: number
}

function listPendingSubagentNotices(
  database: SessionDatabase,
  parentRunId: string,
  policyKey: string
): readonly SubagentNoticeEntry[] {
  const db = database.connection
  const anyPending = prepareCached<[string], { present: number }>(
    db,
    `SELECT 1 AS present FROM subagent_notices
      WHERE policy_key = ? AND delivered_by IS NULL AND notice IS NOT NULL
      LIMIT 1`
  ).get(policyKey)
  if (!anyPending) return []
  return prepareCached<[string, string], SubagentNoticeEntry>(
    db,
    `SELECT n.settlement_key AS key, n.notice AS text
       FROM runs AS p
       JOIN sessions AS s ON s.id = p.session_id AND s.active_branch_id = p.branch_id
       JOIN subagent_runs AS w ON w.session_id = p.session_id AND w.branch_id = p.branch_id
       JOIN runs AS origin ON origin.id = w.parent_run_id
         AND origin.session_id = p.session_id AND origin.branch_id = p.branch_id
         AND origin.profile_digest = p.profile_digest
       JOIN subagent_notices AS n ON n.subagent_run_id = w.id
      WHERE p.id = ? AND p.status = 'running' AND n.policy_key = ?
        AND n.delivered_by IS NULL AND n.notice IS NOT NULL
      ORDER BY n.created_tx LIMIT 8`
  ).all(parentRunId, policyKey)
}

/** Called inside the same transaction that records the parent model step or explicit wait. */
function acknowledgeSubagentNotices(
  database: SessionDatabase,
  parentRunId: string,
  policyKey: string,
  keys: Iterable<string>
): void {
  const mark = prepareCached<[string, string, string, string]>(
    database.connection,
    `UPDATE subagent_notices SET delivered_by = ?, notice = NULL
      WHERE policy_key = ? AND settlement_key = ? AND delivered_by IS NULL
        AND EXISTS (
          SELECT 1 FROM subagent_runs AS w
          JOIN runs AS p ON p.session_id = w.session_id AND p.branch_id = w.branch_id
          JOIN sessions AS s ON s.id = p.session_id AND s.active_branch_id = p.branch_id
          JOIN runs AS origin ON origin.id = w.parent_run_id
            AND origin.session_id = p.session_id AND origin.branch_id = p.branch_id
            AND origin.profile_digest = p.profile_digest
          WHERE w.id = subagent_notices.subagent_run_id AND p.id = ? AND p.status = 'running'
        )`
  )
  for (const key of keys) mark.run(parentRunId, policyKey, key, parentRunId)
}

function recordSubagentSettlementNotice(
  database: SessionDatabase,
  input: RecordSubagentNoticeInput
): void {
  prepareCached<[string, string, string, string, number]>(
    database.connection,
    `INSERT INTO subagent_notices
      (settlement_key, subagent_run_id, policy_key, notice, created_tx)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(settlement_key) DO NOTHING`
  ).run(input.settlementKey, input.subagentRunId, input.policyKey, input.notice, input.txId)
}

export type { RecordSubagentNoticeInput, SubagentNoticeEntry }
export { acknowledgeSubagentNotices, listPendingSubagentNotices, recordSubagentSettlementNotice }
