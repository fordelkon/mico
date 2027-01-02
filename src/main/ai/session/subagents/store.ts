import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type {
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeStateUpdate
} from '@mico/coding-agent'
import {
  ACTIVE_SUBAGENT_RUN_STATES,
  attenuateApprovalMode,
  attenuateSandboxMode,
  type SubagentEventRecord,
  type SubagentRunRecord
} from '@mico/protocol'
import {
  appendSubagentEvent,
  consumePendingSubagentSteering,
  enqueueSubagentSteering,
  expirePendingSteering,
  listSubagentEvents,
  loadSubagentWorkerHistory
} from './events-steering'
import { SubagentForkBlobStore } from './fork-blobs'
import {
  acknowledgeSubagentNotices,
  listPendingSubagentNotices,
  recordSubagentSettlementNotice,
  type SubagentNoticeEntry
} from './notices'
import {
  existingWorktreeColumns,
  INTERRUPTED_RECOVERY_ERROR,
  type SubagentRunDetailVersion,
  type SubagentRunRow,
  type SubagentRunsRepoDependencies,
  serializeSubagentCanonical,
  serializeWorktreeColumns,
  splitModelKey,
  toSubagentRunRecord
} from './types'

/**
 * Owns durable MVCC + CAS persistence for `subagent_runs`, `subagent_events`,
 * and `subagent_steering`, matching `SubagentRunStorePort` for full-history
 * worker resumption, worktree merge/discard auditing, and crash recovery.
 */
class SubagentRunsRepo implements SubagentRunStorePort {
  private readonly forkBlobs: SubagentForkBlobStore

  constructor(
    private readonly deps: SubagentRunsRepoDependencies,
    forkBlobs?: SubagentForkBlobStore
  ) {
    this.forkBlobs = forkBlobs ?? new SubagentForkBlobStore(deps)
  }

  bindBackgroundNotices(
    noticeFor: NonNullable<SubagentRunsRepoDependencies['noticeFor']>
  ): SubagentRunsRepo {
    return new SubagentRunsRepo({ ...this.deps, noticeFor }, this.forkBlobs)
  }

  pendingNotices(parentRunId: string, policyKey: string): readonly SubagentNoticeEntry[] {
    return listPendingSubagentNotices(this.deps.database, parentRunId, policyKey)
  }

  /** Called inside the same transaction that records the parent model step or explicit wait. */
  acknowledgeNotices(parentRunId: string, policyKey: string, keys: Iterable<string>): void {
    acknowledgeSubagentNotices(this.deps.database, parentRunId, policyKey, keys)
  }

  createRun(run: SubagentRunRecord, initialHistory?: SubagentWorkerHistorySnapshot): void {
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const now = run.updatedAt || this.deps.now()
      const branchId = this.deps.eventLog.getActiveBranchId(run.sessionId)
      const txId = beginTx(db, {
        sessionId: run.sessionId,
        actor: this.deps.ownerId,
        op: 'subagent_run_started',
        now
      })

      let parentRunId: string | null = null
      let parentSubagentRunId: string | null = null
      if (run.parentRunId !== undefined) {
        const isParentSubagent = Boolean(
          prepareCached<[string]>(db, 'SELECT 1 FROM subagent_runs WHERE id = ?').get(
            run.parentRunId
          )
        )
        if (isParentSubagent) {
          parentSubagentRunId = run.parentRunId
        } else {
          parentRunId = run.parentRunId
        }
      }

      const historyBlobDigest =
        initialHistory !== undefined
          ? this.forkBlobs.storeWorkerHistory(run.sessionId, initialHistory, txId, now)
          : null

      const { providerId, modelId } = splitModelKey(run.modelKey)
      const worktree = serializeWorktreeColumns(run.worktree)

      prepareCached(
        db,
        `INSERT INTO subagent_runs (
           id, assignment_id, session_id, branch_id, parent_run_id, parent_subagent_run_id, parent_tool_call_id,
           role, role_name, task_node_id, task, premises_json, state, delegation_depth,
           context_mode, effective_context_mode, fork_fallback_reason, isolation_mode,
           sandbox_mode, approval_mode, model_key, provider_id, model_id, thinking_effort,
           max_steps, steps_used, max_tool_calls, tool_calls_used,
           max_input_tokens, input_tokens_used, timeout_ms, elapsed_ms,
           approval_wait_ms, soft_warned_at_step,
           input_tokens, cached_input_tokens, cache_write_tokens,
           output_tokens, reasoning_tokens, total_tokens, steps_with_usage,
           summary_preview, artifact_handle, structured_output_json, error,
           worktree_state, worktree_path, worktree_branch, base_commit_sha, head_commit_sha,
           merge_policy, owned_paths_json, touched_files_json, verify_command, verify_passed,
           diff_stat_json, conflict_files_json, history_blob_digest, pending_approval_id,
           last_event_seq, created_tx, updated_tx, created_at, started_at, updated_at, finished_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?, NULL,
           ?, ?, ?, ?,
           ?, ?, ?, ?,
           0, NULL,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?, NULL,
           ?, ?, ?, ?,
           0, ?, ?, ?, ?, ?, ?
         )`
      ).run(
        run.runId,
        run.assignmentId ?? null,
        run.sessionId,
        branchId,
        parentRunId,
        parentSubagentRunId,
        run.parentToolCallId ?? null,
        run.role,
        run.title ?? null,
        run.taskNodeId ?? null,
        run.task,
        run.premises !== undefined ? serializeSubagentCanonical(run.premises) : null,
        run.state,
        run.delegationDepth,
        run.contextMode,
        run.effectiveContextMode ?? null,
        run.forkFallbackReason ?? null,
        run.isolationMode,
        run.sandboxMode,
        run.approvalMode,
        run.modelKey ?? null,
        providerId,
        modelId,
        run.budget.maxSteps,
        run.budget.stepsUsed,
        run.budget.maxToolCalls,
        run.budget.toolCallsUsed,
        run.budget.maxInputTokens,
        run.budget.inputTokensUsed,
        run.budget.timeoutMs,
        run.budget.elapsedMs,
        run.usage.inputTokens,
        run.usage.cachedInputTokens,
        run.usage.cacheWriteTokens,
        run.usage.outputTokens,
        run.usage.reasoningTokens,
        run.usage.totalTokens,
        run.usage.stepsWithUsage,
        run.summary ?? null,
        run.artifactHandle ?? null,
        run.structuredOutput !== undefined
          ? serializeSubagentCanonical(run.structuredOutput)
          : null,
        run.error ?? null,
        worktree.worktreeState,
        worktree.worktreePath,
        worktree.worktreeBranch,
        worktree.baseCommitSha,
        worktree.headCommitSha,
        worktree.mergePolicy,
        worktree.ownedPathsJson,
        worktree.touchedFilesJson,
        initialHistory?.verifyCommand ?? null,
        worktree.diffStatJson,
        worktree.conflictFilesJson,
        historyBlobDigest,
        run.pendingApprovalId ?? null,
        txId,
        txId,
        run.createdAt,
        run.startedAt ?? null,
        run.updatedAt,
        run.finishedAt ?? null
      )

      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, run.sessionId)

      this.deps.eventLog.recordAudit({
        txId,
        sessionId: run.sessionId,
        branchId,
        runId: parentRunId,
        actor: this.deps.ownerId,
        action: 'subagent_run_started',
        targetKind: 'subagent_run',
        targetId: run.runId,
        details: {
          assignmentId: run.assignmentId ?? null,
          role: run.role,
          state: run.state,
          delegationDepth: run.delegationDepth,
          contextMode: run.contextMode,
          isolationMode: run.isolationMode,
          sandboxMode: run.sandboxMode,
          approvalMode: run.approvalMode
        },
        now
      })
    })
  }

  updateRunProgress(runId: string, update: SubagentRunProgressUpdate): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], SubagentRunRow>(
        db,
        'SELECT * FROM subagent_runs WHERE id = ?'
      ).get(runId)
      if (!existing) return null

      const now = update.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_run_progress',
        now
      })

      let nextHistoryDigest = existing.history_blob_digest
      let nextVerifyCommand = existing.verify_command
      if (update.history !== undefined) {
        const storedDigest = this.forkBlobs.storeWorkerHistory(
          existing.session_id,
          update.history,
          txId,
          now
        )
        if (existing.history_blob_digest === storedDigest) {
          this.deps.eventLog.blobs.release(storedDigest)
        }
        nextHistoryDigest = storedDigest
        if (update.history.verifyCommand !== undefined) {
          nextVerifyCommand = update.history.verifyCommand
        }
      }

      const requeued = update.state === 'queued'
      if (requeued) expirePendingSteering(this.deps.database, runId)
      const nextPendingApprovalId =
        update.pendingApprovalId === null
          ? null
          : update.pendingApprovalId !== undefined
            ? update.pendingApprovalId
            : existing.pending_approval_id

      const nextWorktree =
        update.worktree !== undefined
          ? serializeWorktreeColumns(update.worktree)
          : existingWorktreeColumns(existing)

      const updated = prepareCached<unknown[], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = ?,
             assignment_id = ?,
             approval_mode = ?,
             sandbox_mode = ?,
             effective_context_mode = ?,
             fork_fallback_reason = ?,
             max_steps = ?,
             steps_used = ?,
             max_tool_calls = ?,
             tool_calls_used = ?,
             max_input_tokens = ?,
             input_tokens_used = ?,
             timeout_ms = ?,
             elapsed_ms = ?,
             input_tokens = ?,
             cached_input_tokens = ?,
             cache_write_tokens = ?,
             output_tokens = ?,
             reasoning_tokens = ?,
             total_tokens = ?,
             steps_with_usage = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             verify_command = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             history_blob_digest = ?,
             pending_approval_id = ?,
             summary_preview = ?,
             artifact_handle = ?,
             structured_output_json = ?,
             error = ?,
             started_at = ?,
             finished_at = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?
         RETURNING *`
      ).get(
        update.state ?? existing.state,
        update.assignmentId ?? existing.assignment_id,
        attenuateApprovalMode(existing.approval_mode, update.approvalMode),
        attenuateSandboxMode(existing.sandbox_mode, update.sandboxMode),
        update.effectiveContextMode ?? existing.effective_context_mode,
        update.forkFallbackReason ?? existing.fork_fallback_reason,
        update.budget?.maxSteps ?? existing.max_steps,
        update.budget?.stepsUsed ?? existing.steps_used,
        update.budget?.maxToolCalls ?? existing.max_tool_calls,
        update.budget?.toolCallsUsed ?? existing.tool_calls_used,
        update.budget?.maxInputTokens ?? existing.max_input_tokens,
        update.budget?.inputTokensUsed ?? existing.input_tokens_used,
        update.budget?.timeoutMs ?? existing.timeout_ms,
        update.budget?.elapsedMs ?? existing.elapsed_ms,
        update.usage?.inputTokens ?? existing.input_tokens,
        update.usage?.cachedInputTokens ?? existing.cached_input_tokens,
        update.usage?.cacheWriteTokens ?? existing.cache_write_tokens,
        update.usage?.outputTokens ?? existing.output_tokens,
        update.usage?.reasoningTokens ?? existing.reasoning_tokens,
        update.usage?.totalTokens ?? existing.total_tokens,
        update.usage?.stepsWithUsage ?? existing.steps_with_usage,
        nextWorktree.worktreeState,
        nextWorktree.worktreePath,
        nextWorktree.worktreeBranch,
        nextWorktree.baseCommitSha,
        nextWorktree.headCommitSha,
        nextWorktree.mergePolicy,
        nextWorktree.ownedPathsJson,
        nextWorktree.touchedFilesJson,
        nextVerifyCommand,
        nextWorktree.diffStatJson,
        nextWorktree.conflictFilesJson,
        nextHistoryDigest,
        nextPendingApprovalId,
        update.summary ?? (requeued ? null : existing.summary_preview),
        requeued ? null : existing.artifact_handle,
        requeued ? null : existing.structured_output_json,
        requeued ? null : existing.error,
        update.startedAt ?? (requeued ? null : existing.started_at),
        requeued ? null : existing.finished_at,
        txId,
        now,
        runId
      )

      return updated ? toSubagentRunRecord(updated) : null
    })
  }

  settleRun(runId: string, settlement: SubagentRunSettlement): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], SubagentRunRow>(
        db,
        'SELECT * FROM subagent_runs WHERE id = ?'
      ).get(runId)
      if (!existing) return null

      const now = settlement.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_run_settled',
        now
      })

      const historyDigest = this.forkBlobs.storeWorkerHistory(
        existing.session_id,
        settlement.history,
        txId,
        now
      )
      if (existing.history_blob_digest === historyDigest) {
        this.deps.eventLog.blobs.release(historyDigest)
      }
      this.forkBlobs.evictRun(runId)

      const nextWorktree =
        settlement.worktree !== undefined
          ? serializeWorktreeColumns(settlement.worktree)
          : existingWorktreeColumns(existing)

      const updated = prepareCached<unknown[], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = ?,
             effective_context_mode = ?,
             fork_fallback_reason = ?,
             max_steps = ?,
             steps_used = ?,
             max_tool_calls = ?,
             tool_calls_used = ?,
             max_input_tokens = ?,
             input_tokens_used = ?,
             timeout_ms = ?,
             elapsed_ms = ?,
             input_tokens = ?,
             cached_input_tokens = ?,
             cache_write_tokens = ?,
             output_tokens = ?,
             reasoning_tokens = ?,
             total_tokens = ?,
             steps_with_usage = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             verify_command = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             history_blob_digest = ?,
             pending_approval_id = NULL,
             summary_preview = ?,
             artifact_handle = ?,
             structured_output_json = ?,
             error = ?,
             updated_tx = ?,
             updated_at = ?,
             finished_at = ?
         WHERE id = ?
         RETURNING *`
      ).get(
        settlement.state,
        settlement.effectiveContextMode ?? existing.effective_context_mode,
        settlement.forkFallbackReason ?? existing.fork_fallback_reason,
        settlement.budget.maxSteps,
        settlement.budget.stepsUsed,
        settlement.budget.maxToolCalls,
        settlement.budget.toolCallsUsed,
        settlement.budget.maxInputTokens,
        settlement.budget.inputTokensUsed,
        settlement.budget.timeoutMs,
        settlement.budget.elapsedMs,
        settlement.usage.inputTokens,
        settlement.usage.cachedInputTokens,
        settlement.usage.cacheWriteTokens,
        settlement.usage.outputTokens,
        settlement.usage.reasoningTokens,
        settlement.usage.totalTokens,
        settlement.usage.stepsWithUsage,
        nextWorktree.worktreeState,
        nextWorktree.worktreePath,
        nextWorktree.worktreeBranch,
        nextWorktree.baseCommitSha,
        nextWorktree.headCommitSha,
        nextWorktree.mergePolicy,
        nextWorktree.ownedPathsJson,
        nextWorktree.touchedFilesJson,
        settlement.history.verifyCommand ?? existing.verify_command,
        nextWorktree.diffStatJson,
        nextWorktree.conflictFilesJson,
        historyDigest,
        settlement.summary !== undefined ? settlement.summary : existing.summary_preview,
        settlement.artifactHandle ?? null,
        settlement.structuredOutput !== undefined
          ? serializeSubagentCanonical(settlement.structuredOutput)
          : null,
        settlement.error ?? null,
        txId,
        now,
        settlement.finishedAt,
        runId
      )
      expirePendingSteering(this.deps.database, runId)

      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, existing.session_id)

      this.deps.eventLog.recordAudit({
        txId,
        sessionId: existing.session_id,
        branchId: existing.branch_id,
        runId: existing.parent_run_id,
        actor: this.deps.ownerId,
        action: 'subagent_run_settled',
        targetKind: 'subagent_run',
        targetId: runId,
        details: {
          assignmentId: existing.assignment_id,
          role: existing.role,
          previousState: existing.state,
          state: settlement.state,
          stepsUsed: settlement.budget.stepsUsed,
          totalTokens: settlement.usage.totalTokens,
          artifactHandle: settlement.artifactHandle ?? null,
          worktreeState: nextWorktree.worktreeState
        },
        now
      })

      if (!updated) return null
      const run = toSubagentRunRecord(updated)
      const notice = this.deps.noticeFor?.(run)
      if (notice && updated.parent_run_id && updated.parent_subagent_run_id === null) {
        recordSubagentSettlementNotice(this.deps.database, {
          settlementKey: notice.key,
          subagentRunId: runId,
          policyKey: notice.policyKey,
          notice: notice.text,
          txId
        })
      }
      return run
    })
  }

  updateWorktreeState(
    runId: string,
    update: SubagentWorktreeStateUpdate
  ): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], SubagentRunRow>(
        db,
        'SELECT * FROM subagent_runs WHERE id = ?'
      ).get(runId)
      if (!existing) return null

      const nextState = update.state ?? existing.state
      const auditAction =
        update.worktree.state === 'merged' || nextState === 'merged'
          ? 'subagent_worktree_merged'
          : update.worktree.state === 'discarded' || nextState === 'discarded'
            ? 'subagent_worktree_discarded'
            : null

      const now = update.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: auditAction ?? 'subagent_worktree_updated',
        now
      })

      const worktree = serializeWorktreeColumns(update.worktree)

      const updated = prepareCached<unknown[], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             summary_preview = ?,
             error = ?,
             finished_at = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?
         RETURNING *`
      ).get(
        nextState,
        worktree.worktreeState,
        worktree.worktreePath,
        worktree.worktreeBranch,
        worktree.baseCommitSha,
        worktree.headCommitSha,
        worktree.mergePolicy,
        worktree.ownedPathsJson,
        worktree.touchedFilesJson,
        worktree.diffStatJson,
        worktree.conflictFilesJson,
        update.summary !== undefined ? update.summary : existing.summary_preview,
        update.error !== undefined ? update.error : existing.error,
        update.finishedAt !== undefined ? update.finishedAt : existing.finished_at,
        txId,
        now,
        runId
      )

      if (auditAction !== null) {
        prepareCached<[number, number, string]>(
          db,
          'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
        ).run(txId, now, existing.session_id)
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: existing.session_id,
          branchId: existing.branch_id,
          runId: existing.parent_run_id,
          actor: this.deps.ownerId,
          action: auditAction,
          targetKind: 'subagent_run',
          targetId: runId,
          details: {
            role: existing.role,
            previousWorktreeState: existing.worktree_state,
            worktreeState: update.worktree.state,
            branchName: update.worktree.branchName ?? null,
            worktreePath: update.worktree.worktreePath ?? null,
            conflictFiles: update.worktree.conflictFiles ?? null
          },
          now
        })
      }

      return updated ? toSubagentRunRecord(updated) : null
    })
  }

  appendEvent(event: SubagentEventRecord): void {
    appendSubagentEvent(this.deps, event)
  }

  enqueueSteering(entry: SubagentSteeringEntry): void {
    enqueueSubagentSteering(this.deps, entry)
  }

  consumePendingSteering(runId: string, ids?: readonly string[]): readonly SubagentSteeringEntry[] {
    return consumePendingSubagentSteering(this.deps, runId, ids)
  }

  getRun(runId: string): SubagentRunRecord | null {
    const row = prepareCached<[string], SubagentRunRow>(
      this.deps.database.connection,
      'SELECT * FROM subagent_runs WHERE id = ?'
    ).get(runId)
    return row ? toSubagentRunRecord(row) : null
  }

  getDetailVersion(runId: string): SubagentRunDetailVersion | null {
    const row = prepareCached<
      [string],
      { updated_tx: number; last_event_seq: number; history_blob_digest: string | null }
    >(
      this.deps.database.connection,
      'SELECT updated_tx, last_event_seq, history_blob_digest FROM subagent_runs WHERE id = ?'
    ).get(runId)
    if (!row) return null
    return {
      updatedTx: row.updated_tx,
      lastEventSeq: row.last_event_seq,
      historyBlobDigest: row.history_blob_digest
    }
  }

  canCoordinate(runId: string, parentRunId?: string): boolean {
    // A later turn may resume the worker, but must not redirect its notices to another branch.
    const parent = parentRunId ?? null
    return Boolean(
      prepareCached<[string, string | null, string | null]>(
        this.deps.database.connection,
        `SELECT 1 FROM subagent_runs AS w
         JOIN sessions AS s ON s.id = w.session_id AND s.active_branch_id = w.branch_id
         WHERE w.id = ? AND (? IS NULL OR EXISTS (
           SELECT 1 FROM runs AS p
           LEFT JOIN runs AS origin ON origin.id = w.parent_run_id
           WHERE p.id = ? AND p.session_id = w.session_id AND p.branch_id = w.branch_id
             AND (w.parent_run_id IS NULL OR (
               origin.session_id = p.session_id AND origin.branch_id = p.branch_id
               AND origin.profile_digest IS p.profile_digest
             ))
         ))`
      ).get(runId, parent, parent)
    )
  }

  listRuns(filter: ListSubagentRunsFilter = {}): readonly SubagentRunRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (filter.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.parentRunId !== undefined) {
      conditions.push('(parent_run_id = ? OR parent_subagent_run_id = ?)')
      params.push(filter.parentRunId, filter.parentRunId)
    }
    if (filter.states !== undefined) {
      if (filter.states.length === 0) return []
      conditions.push(`state IN (${filter.states.map(() => '?').join(', ')})`)
      params.push(...filter.states)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = prepareCached<Array<string | number>, SubagentRunRow>(
      this.deps.database.connection,
      `SELECT * FROM subagent_runs
       ${whereClause}
       ORDER BY created_at ASC, id ASC`
    ).all(...params)
    return rows.map(toSubagentRunRecord)
  }

  listEvents(
    runId: string,
    options: ListSubagentEventsOptions = {}
  ): readonly SubagentEventRecord[] {
    return listSubagentEvents(this.deps, runId, options)
  }

  loadWorkerHistory(runId: string): SubagentWorkerHistorySnapshot | null {
    return loadSubagentWorkerHistory(this.deps, runId)
  }

  recoverInterrupted(sessionId?: string, now?: number): readonly SubagentRunRecord[] {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const statePlaceholders = ACTIVE_SUBAGENT_RUN_STATES.map(() => '?').join(', ')
      const params: string[] = [...ACTIVE_SUBAGENT_RUN_STATES]
      let sessionClause = ''
      if (sessionId !== undefined) {
        sessionClause = 'AND session_id = ?'
        params.push(sessionId)
      }

      const interrupted = prepareCached<string[], SubagentRunRow>(
        db,
        `SELECT * FROM subagent_runs
         WHERE state IN (${statePlaceholders})
         ${sessionClause}
         ORDER BY created_at ASC, id ASC`
      ).all(...params)

      if (interrupted.length === 0) return []

      const abortRun = prepareCached<[string, number, number, number, string], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = 'aborted',
             pending_approval_id = NULL,
             error = ?,
             finished_at = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?
         RETURNING *`
      )

      const recovered: SubagentRunRecord[] = []
      for (const row of interrupted) {
        const txId = beginTx(db, {
          sessionId: row.session_id,
          actor: this.deps.ownerId,
          op: 'subagent_run_settled',
          now: effectiveNow
        })

        const updated = abortRun.get(
          INTERRUPTED_RECOVERY_ERROR,
          effectiveNow,
          txId,
          effectiveNow,
          row.id
        )

        expirePendingSteering(this.deps.database, row.id)

        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          runId: row.parent_run_id,
          actor: this.deps.ownerId,
          action: 'subagent_run_settled',
          targetKind: 'subagent_run',
          targetId: row.id,
          details: {
            assignmentId: row.assignment_id,
            role: row.role,
            previousState: row.state,
            state: 'aborted',
            recoveredOnStartup: true
          },
          now: effectiveNow
        })

        if (updated) recovered.push(toSubagentRunRecord(updated))
      }

      return recovered
    })
  }
}

export { SubagentRunsRepo }
