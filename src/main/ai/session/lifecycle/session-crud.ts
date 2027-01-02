import { canonicalJson } from '@main/data/canonical-json'
import { visibleNodes } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx, SessionLeaseManager } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import { redactSecrets } from '@mico/coding-agent'
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type ExecutionProfileSnapshot,
  type PersistedSession,
  SANDBOX_MODES,
  type SandboxMode,
  type SessionSummary
} from '@mico/protocol'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import type { MemorySource } from '@shared/ipc/schemas/memory'
import type { SessionFollowUps } from '../journal/follow-ups'
import type { SessionSteering } from '../journal/steering'
import type { SessionEventLog } from '../persistence/event-log'
import { DEFAULT_BRANCH_ID, findSessionRow, type SessionRow } from '../persistence/primitives'
import type { SessionRuns } from './runs'

const DEFAULT_SANDBOX_MODE: SandboxMode = 'workspace-write'
const DEFAULT_APPROVAL_MODE: ApprovalMode = 'ask'
const VALID_SANDBOX_MODES = new Set<string>(SANDBOX_MODES)
const VALID_APPROVAL_MODES = new Set<string>(APPROVAL_MODES)

function assertValidSandboxMode(mode: SandboxMode): SandboxMode {
  if (!VALID_SANDBOX_MODES.has(mode)) {
    throw new Error(`Unsupported sandbox mode "${mode}".`)
  }
  return mode
}

function assertValidApprovalMode(mode: ApprovalMode): ApprovalMode {
  if (!VALID_APPROVAL_MODES.has(mode)) {
    throw new Error(`Unsupported approval mode "${mode}".`)
  }
  return mode
}

function toSessionSummary(row: SessionRow): SessionSummary {
  // SAFETY: default profiles are serialized by canonicalJson from an ExecutionProfileSnapshot.
  const summary: SessionSummary = {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    cwd: row.cwd,
    defaultProfile: row.default_execution_profile_json
      ? // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
        (JSON.parse(row.default_execution_profile_json) as ExecutionProfileSnapshot)
      : null,
    sandboxMode: row.sandbox_mode,
    approvalMode: row.approval_mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at
  }
  if (row.active_branch_id !== DEFAULT_BRANCH_ID) summary.branchId = row.active_branch_id
  return summary
}

type SessionMeta = {
  readonly cwd: string | null
  readonly projectId: string | null
  readonly sandboxMode: SandboxMode
  readonly approvalMode: ApprovalMode
}

type CreateSessionInput = {
  title: string
  defaultProfile: ExecutionProfileSnapshot | null
  projectId?: string | null
  cwd?: string | null
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
}

type UpdateExecutionModesInput = {
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  actor?: string
}

type MemoryAnchorInput = {
  sessionId: string
  sourceEventSeq: number
  sourceQuote?: string
}

interface SessionCrudRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly followUps: SessionFollowUps
  readonly steering: SessionSteering
  readonly runs: SessionRuns
  readonly assertSessionIdle?: (sessionId: string) => void
  readonly onSessionDeleted?: (sessionId: string) => void
  readonly clearCompactionLeaseEpoch: (sessionId: string) => void
}

/** Owns core `sessions` CRUD, metadata updates, memory anchor lookup, and fenced deletion. */
class SessionCrudRepo {
  constructor(private readonly deps: SessionCrudRepoDependencies) {}

  private get leases(): SessionLeaseManager {
    return new SessionLeaseManager(this.deps.database.connection)
  }

  private findSession(id: string): SessionRow {
    return findSessionRow(this.deps.database.connection, id)
  }

  getSessionMeta(sessionId: string): SessionMeta | null {
    const row = prepareCached<
      [string],
      {
        cwd: string | null
        project_id: string | null
        sandbox_mode: SandboxMode
        approval_mode: ApprovalMode
      }
    >(
      this.deps.database.connection,
      'SELECT cwd, project_id, sandbox_mode, approval_mode FROM sessions WHERE id = ?'
    ).get(sessionId)
    if (!row) return null
    return {
      cwd: row.cwd,
      projectId: row.project_id,
      sandboxMode: row.sandbox_mode,
      approvalMode: row.approval_mode
    }
  }

  createSession({
    title,
    defaultProfile,
    projectId = null,
    cwd = null,
    sandboxMode = DEFAULT_SANDBOX_MODE,
    approvalMode = DEFAULT_APPROVAL_MODE
  }: CreateSessionInput): SessionSummary {
    if ((projectId === null) !== (cwd === null))
      throw new Error('Project sessions require a current working directory.')
    const validSandboxMode = assertValidSandboxMode(sandboxMode)
    const validApprovalMode = assertValidApprovalMode(approvalMode)
    const id = this.deps.createId()
    const now = this.deps.now()
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const txId = beginTx(db, {
        sessionId: id,
        actor: this.deps.ownerId,
        op: 'create_session',
        now
      })
      db.prepare(
        `INSERT INTO sessions (
           id, title, project_id, cwd, default_execution_profile_json,
           sandbox_mode, approval_mode, active_branch_id, head_tx_id,
           created_at, updated_at, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        title,
        projectId,
        cwd,
        defaultProfile ? canonicalJson(defaultProfile) : null,
        validSandboxMode,
        validApprovalMode,
        DEFAULT_BRANCH_ID,
        txId,
        now,
        now,
        now
      )
      db.prepare(
        `INSERT INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?)`
      ).run(DEFAULT_BRANCH_ID, id, DEFAULT_BRANCH_ID, txId, now)
      this.deps.eventLog.recordAudit({
        txId,
        sessionId: id,
        branchId: DEFAULT_BRANCH_ID,
        actor: this.deps.ownerId,
        action: 'session_created',
        targetKind: 'session',
        targetId: id,
        now
      })
    })
    return {
      id,
      title,
      projectId,
      cwd,
      defaultProfile,
      sandboxMode: validSandboxMode,
      approvalMode: validApprovalMode,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now
    }
  }

  listSessions(): SessionSummary[] {
    return this.deps.database.connection
      .prepare<[], SessionRow>('SELECT * FROM sessions ORDER BY last_activity_at DESC')
      .all()
      .map(toSessionSummary)
  }

  countSessions(): number {
    const row = this.deps.database.connection
      .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM sessions')
      .get()
    return row?.count ?? 0
  }

  loadSession(sessionId: string): PersistedSession & { followUps?: FollowUp[] } {
    const session = this.findSession(sessionId)
    const followUps = this.deps.followUps.list(sessionId)
    const steering = this.deps.steering.list(sessionId)
    const loaded: PersistedSession & { followUps?: FollowUp[] } = {
      ...toSessionSummary(session),
      messages: this.deps.eventLog.getTranscript(sessionId),
      recovery: this.deps.runs.getRecovery(sessionId)
    }
    if (loaded.branchId) {
      const branch = this.deps.database.connection
        .prepare<[string, string], { name: string }>(
          'SELECT name FROM session_branches WHERE session_id = ? AND id = ?'
        )
        .get(sessionId, loaded.branchId)
      loaded.branchName = branch?.name
    }
    if (followUps.length) loaded.followUps = followUps
    if (steering.length) loaded.steering = steering
    return loaded
  }

  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null {
    return toSessionSummary(this.findSession(sessionId)).defaultProfile
  }

  renameSession(sessionId: string, title: string): SessionSummary {
    const now = this.deps.now()
    const result = this.deps.database.connection
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now, sessionId)
    if (!result.changes) throw new Error('Session does not exist.')
    return toSessionSummary(this.findSession(sessionId))
  }

  updateDefaultProfile(
    sessionId: string,
    defaultProfile: ExecutionProfileSnapshot
  ): SessionSummary {
    const now = this.deps.now()
    const result = this.deps.database.connection
      .prepare(
        'UPDATE sessions SET default_execution_profile_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(canonicalJson(defaultProfile), now, sessionId)
    if (!result.changes) throw new Error('Session does not exist.')
    return toSessionSummary(this.findSession(sessionId))
  }

  updateDefaultProfileIfCurrent(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): boolean {
    return this.deps.database.transaction(() => {
      if (canonicalJson(this.getDefaultProfile(sessionId)) !== canonicalJson(expected)) return false
      this.updateDefaultProfile(sessionId, profile)
      return true
    })
  }

  updateExecutionModes(sessionId: string, modes: UpdateExecutionModesInput): SessionSummary {
    if (modes.sandboxMode !== undefined) assertValidSandboxMode(modes.sandboxMode)
    if (modes.approvalMode !== undefined) assertValidApprovalMode(modes.approvalMode)
    return this.deps.database.transaction(() => {
      const existing = this.findSession(sessionId)
      const nextSandboxMode = modes.sandboxMode ?? existing.sandbox_mode
      const nextApprovalMode = modes.approvalMode ?? existing.approval_mode
      if (
        nextSandboxMode === existing.sandbox_mode &&
        nextApprovalMode === existing.approval_mode
      ) {
        return toSessionSummary(existing)
      }
      const db = this.deps.database.connection
      const now = this.deps.now()
      const actor = modes.actor ?? this.deps.ownerId
      const txId = beginTx(db, {
        sessionId,
        actor,
        op: 'session_modes_updated',
        now
      })
      db.prepare(
        `UPDATE sessions
         SET sandbox_mode = ?, approval_mode = ?, head_tx_id = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextSandboxMode, nextApprovalMode, txId, now, sessionId)
      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        branchId: existing.active_branch_id,
        actor,
        action: 'session_modes_updated',
        targetKind: 'session',
        targetId: sessionId,
        details: {
          previousSandboxMode: existing.sandbox_mode,
          sandboxMode: nextSandboxMode,
          previousApprovalMode: existing.approval_mode,
          approvalMode: nextApprovalMode
        },
        now
      })
      return toSessionSummary(this.findSession(sessionId))
    })
  }

  renameSessionIfCurrentTitle(
    sessionId: string,
    currentTitle: string,
    title: string
  ): SessionSummary | null {
    const now = this.deps.now()
    const result = this.deps.database.connection
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title = ?')
      .run(title, now, sessionId, currentTitle)
    return result.changes ? toSessionSummary(this.findSession(sessionId)) : null
  }

  deleteSession(sessionId: string): void {
    this.deps.database.transaction(() => {
      const now = this.deps.now()
      this.deps.assertSessionIdle?.(sessionId)
      if (this.leases.isHeld(sessionId, 'compaction', now))
        throw new Error('A summary is running for this session.')
      this.deps.runs.assertIdle(sessionId, 'Session has an active run.')
      const db = this.deps.database.connection
      const existing = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)
      if (!existing) throw new Error('Session does not exist.')
      this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'delete',
          ownerId: this.deps.ownerId,
          ttlMs: 30_000,
          now
        },
        'Session deletion is already in progress.'
      )
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'delete_session',
        now
      })
      const result = db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
      if (!result.changes) throw new Error('Session does not exist.')
      this.deps.clearCompactionLeaseEpoch(sessionId)
      this.deps.eventLog.blobs.pruneUnreferenced()
      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        actor: this.deps.ownerId,
        action: 'session_deleted',
        targetKind: 'session',
        targetId: sessionId,
        now
      })
    })
    this.deps.onSessionDeleted?.(sessionId)
  }

  /** Resolve a host-owned anchor without disclosing attachments, tools or assistant output. */
  getMemorySource(anchor: MemoryAnchorInput, projectId: string | null): MemorySource | null {
    const { sessionId, sourceEventSeq, sourceQuote } = anchor
    const row = this.deps.database.connection
      .prepare<
        [string, number, string | null, string],
        { sessionTitle: string; turnId: string; turnOrdinal: number; recordedAt: number }
      >(`SELECT s.title AS sessionTitle, t.id AS turnId, t.ordinal AS turnOrdinal, n.created_at AS recordedAt
        FROM session_nodes n JOIN sessions s ON s.id = n.session_id
        JOIN turns t ON t.session_id = s.id AND t.id = n.turn_id
        WHERE n.session_id = ? AND n.session_sequence = ? AND s.project_id IS ?
          AND n.kind = 'user_message_recorded' AND n.payload_digest = t.user_message_digest
          AND n.id IN (${visibleNodes})`)
      .get(sessionId, sourceEventSeq, projectId, sessionId)
    if (!row) return null
    const message = this.deps.eventLog.getTurnUserMessage(row.turnId)
    if (message.role !== 'user') return null
    const original = message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
    if (!original.trim()) return null
    // Redact before slicing so neither edge can expose part of a credential.
    const safe = redactSecrets(original).text
    const index = sourceQuote && original.includes(sourceQuote) ? safe.indexOf(sourceQuote) : -1
    let start = Math.max(0, Math.min(index - 120, safe.length - 640))
    if (start > 0 && /[\uDC00-\uDFFF]/.test(safe.charAt(start))) start++
    const excerpt = safe.slice(start, start + 640).replace(/[\uD800-\uDBFF]$/, '')
    return {
      sessionTitle: redactSecrets(row.sessionTitle)
        .text.slice(0, 256)
        .replace(/[\uD800-\uDBFF]$/, ''),
      turnOrdinal: row.turnOrdinal,
      recordedAt: row.recordedAt,
      excerpt,
      quoteMatched: index >= 0,
      truncated: excerpt.length < safe.length
    }
  }
}

export type {
  CreateSessionInput,
  MemoryAnchorInput,
  SessionCrudRepoDependencies,
  SessionMeta,
  UpdateExecutionModesInput
}
export { SessionCrudRepo }
