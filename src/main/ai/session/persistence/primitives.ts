import { createHash } from 'node:crypto'
import { prepareCached } from '@main/data/sqlite-database'
import type { ApprovalMode, SandboxMode } from '@mico/protocol'
import type Database from 'better-sqlite3'
import * as z from 'zod'

const DEFAULT_BRANCH_ID = 'main'

const StringArraySchema = z.array(z.string())
const JsonObjectSchema = z.record(z.string(), z.json())

/** Complete `sessions` table row selected by `findSessionRow` and session-list queries. */
type SessionRow = {
  id: string
  title: string
  project_id: string | null
  cwd: string | null
  default_execution_profile_json: string | null
  sandbox_mode: SandboxMode
  approval_mode: ApprovalMode
  active_branch_id: string
  head_tx_id: number
  created_at: number
  updated_at: number
  last_activity_at: number
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function totalChanges(db: Database.Database): number {
  return (
    prepareCached<[], { changes: number }>(db, 'SELECT total_changes() AS changes').get()
      ?.changes ?? -1
  )
}

function findSessionRow(db: Database.Database, sessionId: string): SessionRow {
  const row = prepareCached<[string], SessionRow>(db, 'SELECT * FROM sessions WHERE id = ?').get(
    sessionId
  )
  if (!row) throw new Error('Session does not exist.')
  return row
}

function isPermissionDeniedResult(
  toolName: string,
  output: string,
  errorKind: string | undefined
): boolean {
  if (errorKind === 'denied') return true
  return (
    output ===
    `Permission denied by the user for ${toolName}. The operation was not executed. Do not repeat this operation during this turn.`
  )
}

export type { SessionRow }
export {
  DEFAULT_BRANCH_ID,
  findSessionRow,
  isPermissionDeniedResult,
  JsonObjectSchema,
  StringArraySchema,
  sha256Utf8,
  totalChanges
}
