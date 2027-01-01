import type Database from 'better-sqlite3'
import * as z from 'zod'

import { canonicalJsonFromUnknown } from '../canonical-json'
import { CasBlobStore } from '../cas-blobs'
import type { SqliteMigration } from '../sqlite-database'

type SessionMigrationId =
  | '0001_mvcc_session_store'
  | '0002_tier2_tier3_harness'
  | '0003_step_context_projections'
  | '0004_projection_cas_blocks'
  | '0005_artifact_run_links'
  | '0005_auto_classification_permission'
  | '0006_retained_intent_origins'
  | '0007_governance_modes_and_grants'
  | '0008_subagent_runs_and_events'
  | '0009_code_mode_store_and_replay'
  | '0010_turbo_approval'
  | '0011_subagent_notices'
  | '0012_subagent_parent_wait'
  | '0013_subagent_workspace_and_task_nodes'
  | '0014_subagent_assignments'
  | '0015_subagent_run_identity'

interface SessionMigration extends SqliteMigration {
  id: SessionMigrationId
}

type ColumnDefinition = {
  readonly name: string
  readonly definition: string
}

function addColumnsIfMissing(
  sqlite: Database.Database,
  table: 'subagent_runs' | 'working_task_nodes',
  columns: readonly ColumnDefinition[]
): void {
  const existing = new Set(
    sqlite
      .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name)
  )
  for (const { name, definition } of columns) {
    if (existing.has(name)) continue
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition};`)
  }
}

// Both inline histories and fork envelopes carry the previous identity at the top level.
// Replace their CAS references atomically, leaving shared fork payloads and audit records intact.
function migrateSubagentHistories(sqlite: Database.Database): void {
  const blobs = new CasBlobStore(sqlite)
  const envelope = z.looseObject({
    workerId: z.string().min(1),
    effectiveContextMode: z.string().optional()
  })
  const histories = sqlite
    .prepare<
      [],
      {
        id: string
        history_blob_digest: string
        updated_tx: number
        updated_at: number
        has_json: number
      }
    >(
      'SELECT id, history_blob_digest, updated_tx, updated_at, structured_output_json IS NOT NULL AS has_json FROM subagent_runs WHERE history_blob_digest IS NOT NULL'
    )
    .all()
  const replace = sqlite.prepare('UPDATE subagent_runs SET history_blob_digest = ? WHERE id = ?')
  for (const row of histories) {
    const text = blobs.getVerifiedText(row.history_blob_digest)
    if (!text) continue
    // Leave opaque blobs alone unless they carry the old subagent identity.
    const parsed = envelope.safeParse(JSON.parse(text))
    if (!parsed.success) continue
    const { workerId: _workerId, ...history } = parsed.data
    history.historyFormatVersion = 2
    history.outputFormat ??= row.has_json ? 'json' : 'markdown'
    if (history.effectiveContextMode === 'fresh') history.effectiveContextMode = 'isolated'
    const { digest } = blobs.putText(canonicalJsonFromUnknown(history), {
      encoding: 'json',
      txId: row.updated_tx,
      now: row.updated_at
    })
    // subagent_runs_au_history releases this run's reference to the replaced blob.
    replace.run(digest, row.id)
  }
}

const sessionMigrations: readonly SessionMigration[] = [
  {
    id: '0001_mvcc_session_store',
    sql: `
      CREATE TABLE mvcc_tx (
        tx_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        actor TEXT NOT NULL,
        op TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX mvcc_tx_session ON mvcc_tx(session_id, tx_id);

      CREATE TABLE kind_registry (
        domain TEXT NOT NULL,
        kind TEXT NOT NULL,
        introduced TEXT NOT NULL,
        PRIMARY KEY (domain, kind)
      );

      INSERT INTO kind_registry (domain, kind, introduced) VALUES
        ('node', 'run_started', '0001_mvcc_session_store'),
        ('node', 'user_message_recorded', '0001_mvcc_session_store'),
        ('node', 'turn_context_recorded', '0001_mvcc_session_store'),
        ('node', 'model_request_started', '0001_mvcc_session_store'),
        ('node', 'model_step_accepted', '0001_mvcc_session_store'),
        ('node', 'tool_execution_started', '0001_mvcc_session_store'),
        ('node', 'tool_execution_settled', '0001_mvcc_session_store'),
        ('node', 'tool_execution_reconciled', '0001_mvcc_session_store'),
        ('node', 'tool_trace_recorded', '0001_mvcc_session_store'),
        ('node', 'tool_trace_summary_recorded', '0001_mvcc_session_store'),
        ('node', 'assistant_output_snapshot', '0001_mvcc_session_store'),
        ('node', 'assistant_output_finalized', '0001_mvcc_session_store'),
        ('node', 'steering_received', '0001_mvcc_session_store'),
        ('node', 'steering_applied', '0001_mvcc_session_store'),
        ('node', 'context_checkpoint_recorded', '0001_mvcc_session_store'),
        ('node', 'compaction_notice_recorded', '0001_mvcc_session_store'),
        ('node', 'run_completed', '0001_mvcc_session_store'),
        ('node', 'run_failed', '0001_mvcc_session_store'),
        ('node', 'run_cancelled', '0001_mvcc_session_store'),
        ('node', 'branch_created', '0001_mvcc_session_store'),
        ('node', 'constraint_recorded', '0001_mvcc_session_store'),
        ('node', 'context_fold_recorded', '0001_mvcc_session_store'),
        ('audit', 'session_created', '0001_mvcc_session_store'),
        ('audit', 'session_deleted', '0001_mvcc_session_store'),
        ('audit', 'branch_created', '0001_mvcc_session_store'),
        ('audit', 'run_started', '0001_mvcc_session_store'),
        ('audit', 'run_completed', '0001_mvcc_session_store'),
        ('audit', 'run_failed', '0001_mvcc_session_store'),
        ('audit', 'run_cancelled', '0001_mvcc_session_store'),
        ('audit', 'run_interrupted', '0001_mvcc_session_store'),
        ('audit', 'tool_permission_denied', '0001_mvcc_session_store'),
        ('audit', 'tool_execution_reconciled', '0001_mvcc_session_store'),
        ('audit', 'context_checkpoint_recorded', '0001_mvcc_session_store'),
        ('audit', 'compaction_notice_recorded', '0001_mvcc_session_store'),
        ('audit', 'constraint_recorded', '0001_mvcc_session_store'),
        ('audit', 'context_fold_recorded', '0001_mvcc_session_store'),
        ('artifact', 'tool_output', '0001_mvcc_session_store'),
        ('artifact', 'tool_error', '0001_mvcc_session_store'),
        ('artifact', 'archived_write_args', '0001_mvcc_session_store'),
        ('projection', 'transcript', '0001_mvcc_session_store'),
        ('projection', 'replay', '0001_mvcc_session_store'),
        ('projection', 'diagnostics', '0001_mvcc_session_store');

      CREATE TABLE blobs (
        digest TEXT PRIMARY KEY NOT NULL,
        encoding TEXT NOT NULL DEFAULT 'utf-8',
        compression TEXT NOT NULL CHECK(compression IN ('none', 'gzip')),
        raw_bytes INTEGER NOT NULL,
        stored_bytes INTEGER NOT NULL,
        utf16_length INTEGER NOT NULL,
        payload BLOB NOT NULL,
        ref_count INTEGER NOT NULL DEFAULT 1,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX blobs_ref_count ON blobs(ref_count) WHERE ref_count <= 0;

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        project_id TEXT,
        cwd TEXT,
        active_branch_id TEXT NOT NULL DEFAULT 'main',
        default_execution_profile_json TEXT,
        head_tx_id INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL
      );
      CREATE INDEX sessions_last_activity_at ON sessions(last_activity_at DESC);
      CREATE INDEX sessions_project_id ON sessions(project_id);

      CREATE TABLE session_leases (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        lease_kind TEXT NOT NULL CHECK(lease_kind IN ('run', 'compaction', 'delete')),
        owner_id TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, lease_kind)
      );
      CREATE INDEX session_leases_expires ON session_leases(expires_at);

      CREATE TABLE session_branches (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        parent_branch_id TEXT,
        fork_node_id TEXT,
        head_node_id TEXT,
        name TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, id),
        UNIQUE(session_id, name)
      );
      CREATE INDEX session_branches_session ON session_branches(session_id, created_at);

      CREATE TABLE turns (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        ordinal INTEGER NOT NULL,
        checkpoint_event_id TEXT,
        user_message_blob_digest TEXT REFERENCES blobs(digest),
        user_message_digest TEXT,
        turn_context_blob_digest TEXT REFERENCES blobs(digest),
        turn_context_digest TEXT,
        created_tx INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, ordinal)
      );
      CREATE INDEX turns_session_ordinal ON turns(session_id, ordinal);

      CREATE TRIGGER turns_ad AFTER DELETE ON turns BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1)
          WHERE OLD.user_message_blob_digest IS NOT NULL AND digest = OLD.user_message_blob_digest;
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1)
          WHERE OLD.turn_context_blob_digest IS NOT NULL AND digest = OLD.turn_context_blob_digest;
      END;
      CREATE TRIGGER turns_au_user_message AFTER UPDATE OF user_message_blob_digest ON turns
        WHEN OLD.user_message_blob_digest IS NOT NULL AND OLD.user_message_blob_digest IS NOT NEW.user_message_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.user_message_blob_digest;
      END;
      CREATE TRIGGER turns_au_context AFTER UPDATE OF turn_context_blob_digest ON turns
        WHEN OLD.turn_context_blob_digest IS NOT NULL AND OLD.turn_context_blob_digest IS NOT NEW.turn_context_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.turn_context_blob_digest;
      END;

      CREATE TABLE runs (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        retry_source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
        lease_epoch INTEGER,
        provider_id TEXT,
        model_id TEXT,
        profile_json TEXT,
        profile_digest TEXT,
        started_seq INTEGER,
        terminal_seq INTEGER,
        request_started_at INTEGER,
        final_message_blob_digest TEXT REFERENCES blobs(digest),
        final_message_digest TEXT,
        final_message_kind TEXT CHECK(final_message_kind IS NULL OR final_message_kind IN ('finalized', 'snapshot')),
        failure_json TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        UNIQUE(turn_id, attempt),
        UNIQUE(session_id, request_id)
      );
      CREATE INDEX runs_session_id ON runs(session_id);
      CREATE INDEX runs_session_branch_started ON runs(session_id, branch_id, started_seq);
      CREATE INDEX runs_session_terminal ON runs(session_id, terminal_seq) WHERE terminal_seq IS NOT NULL;
      CREATE INDEX runs_started_at ON runs(started_at, model_id);
      CREATE UNIQUE INDEX runs_one_running_per_session ON runs(session_id) WHERE status = 'running';

      CREATE TRIGGER runs_ad AFTER DELETE ON runs
        WHEN OLD.final_message_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.final_message_blob_digest;
      END;
      CREATE TRIGGER runs_au_final_message AFTER UPDATE OF final_message_blob_digest ON runs
        WHEN OLD.final_message_blob_digest IS NOT NULL AND OLD.final_message_blob_digest IS NOT NEW.final_message_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.final_message_blob_digest;
      END;

      CREATE TABLE session_nodes (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        parent_node_id TEXT REFERENCES session_nodes(id) ON DELETE SET NULL ON UPDATE CASCADE,
        session_sequence INTEGER NOT NULL,
        tx_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
        payload_blob_digest TEXT REFERENCES blobs(digest),
        payload_digest TEXT NOT NULL,
        meta_json TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, session_sequence)
      );
      CREATE INDEX session_nodes_session_seq ON session_nodes(session_id, session_sequence);
      CREATE INDEX session_nodes_branch ON session_nodes(session_id, branch_id, session_sequence);
      CREATE INDEX session_nodes_run ON session_nodes(run_id, session_sequence) WHERE run_id IS NOT NULL;
      CREATE INDEX session_nodes_parent ON session_nodes(parent_node_id) WHERE parent_node_id IS NOT NULL;
      CREATE INDEX session_nodes_session_kind ON session_nodes(session_id, kind, session_sequence);

      CREATE TRIGGER session_nodes_ad AFTER DELETE ON session_nodes
        WHEN OLD.payload_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.payload_blob_digest;
      END;

      CREATE TABLE artifact_handles (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        handle TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        tool_call_id TEXT,
        tool_name TEXT,
        kind TEXT NOT NULL DEFAULT 'tool_output',
        blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        l0_preview TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        utf16_length INTEGER NOT NULL,
        pinned_checkpoint_id TEXT,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, handle)
      );
      CREATE INDEX artifact_handles_blob ON artifact_handles(blob_digest);
      CREATE INDEX artifact_handles_run ON artifact_handles(run_id) WHERE run_id IS NOT NULL;
      CREATE INDEX artifact_handles_pinned
        ON artifact_handles(session_id, pinned_checkpoint_id)
        WHERE pinned_checkpoint_id IS NOT NULL;

      CREATE TRIGGER artifact_handles_ad AFTER DELETE ON artifact_handles BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.blob_digest;
      END;
      CREATE TRIGGER artifact_handles_au AFTER UPDATE OF blob_digest ON artifact_handles
        WHEN OLD.blob_digest IS NOT NEW.blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.blob_digest;
      END;

      CREATE TABLE artifact_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        content TEXT NOT NULL,
        UNIQUE(session_id, handle, chunk_index),
        FOREIGN KEY (session_id, handle) REFERENCES artifact_handles(session_id, handle) ON DELETE CASCADE
      );
      CREATE INDEX artifact_chunks_handle ON artifact_chunks(session_id, handle, chunk_index);

      CREATE VIRTUAL TABLE artifact_chunks_fts USING fts5(
        content,
        content='artifact_chunks',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER artifact_chunks_ai AFTER INSERT ON artifact_chunks BEGIN
        INSERT INTO artifact_chunks_fts(rowid, content) VALUES (NEW.id, NEW.content);
      END;
      CREATE TRIGGER artifact_chunks_ad AFTER DELETE ON artifact_chunks BEGIN
        INSERT INTO artifact_chunks_fts(artifact_chunks_fts, rowid, content)
        VALUES ('delete', OLD.id, OLD.content);
      END;
      CREATE TRIGGER artifact_chunks_au AFTER UPDATE ON artifact_chunks BEGIN
        INSERT INTO artifact_chunks_fts(artifact_chunks_fts, rowid, content)
        VALUES ('delete', OLD.id, OLD.content);
        INSERT INTO artifact_chunks_fts(rowid, content) VALUES (NEW.id, NEW.content);
      END;

      CREATE TABLE model_steps (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        session_sequence INTEGER NOT NULL,
        assistant_blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        has_tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        continuation_provider TEXT,
        continuation_response_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        payload_digest TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, step_index)
      );
      CREATE INDEX model_steps_session ON model_steps(session_id, session_sequence);
      CREATE INDEX model_steps_turn ON model_steps(turn_id, run_id, step_index);
      CREATE INDEX model_steps_run_seq ON model_steps(run_id, session_sequence);

      CREATE TRIGGER model_steps_ad AFTER DELETE ON model_steps BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.assistant_blob_digest;
      END;

      CREATE TABLE tool_ledger (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        tool_call_id TEXT NOT NULL,
        call_ordinal INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        idempotency_key TEXT,
        args_blob_digest TEXT REFERENCES blobs(digest),
        args_sha256 TEXT,
        state TEXT NOT NULL CHECK(state IN (
          'accepted',
          'started',
          'settled',
          'unknown_pending_reconcile',
          'reconciled_completed',
          'reconciled_failed',
          'reconciled_not_executed'
        )),
        is_error INTEGER,
        error_kind TEXT,
        is_permission_denied INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        result_blob_digest TEXT REFERENCES blobs(digest),
        result_handle TEXT,
        trace_meta_json TEXT,
        reconciliation_evidence_json TEXT,
        payload_digest TEXT,
        started_seq INTEGER,
        settled_seq INTEGER,
        started_at INTEGER,
        settled_at INTEGER,
        reconciled_at INTEGER,
        reconciled_by TEXT,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        PRIMARY KEY (run_id, step_index, tool_call_id)
      );
      CREATE INDEX tool_ledger_session ON tool_ledger(session_id, run_id, step_index, call_ordinal);
      CREATE INDEX tool_ledger_run_stats ON tool_ledger(run_id, state, is_error, is_permission_denied, tool_name);
      CREATE INDEX tool_ledger_turn_unknown
        ON tool_ledger(turn_id)
        WHERE state IN ('started', 'unknown_pending_reconcile');
      CREATE INDEX tool_ledger_task_progress
        ON tool_ledger(session_id, settled_seq DESC)
        WHERE tool_name = 'RecordTaskProgress' AND is_error = 0 AND state = 'settled';

      CREATE TRIGGER tool_ledger_ad AFTER DELETE ON tool_ledger BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1)
          WHERE OLD.args_blob_digest IS NOT NULL AND digest = OLD.args_blob_digest;
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1)
          WHERE OLD.result_blob_digest IS NOT NULL AND digest = OLD.result_blob_digest;
      END;
      CREATE TRIGGER tool_ledger_au_result AFTER UPDATE OF result_blob_digest ON tool_ledger
        WHEN OLD.result_blob_digest IS NOT NULL AND OLD.result_blob_digest IS NOT NEW.result_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.result_blob_digest;
      END;

      CREATE TABLE tool_traces (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_index INTEGER,
        tool_call_id TEXT NOT NULL,
        session_sequence INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('completed', 'failed')),
        error_kind TEXT,
        duration_ms INTEGER,
        trace_meta_json TEXT NOT NULL,
        presentation_ref_json TEXT,
        presentation_blob_digest TEXT REFERENCES blobs(digest),
        payload_digest TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX tool_traces_run_seq ON tool_traces(run_id, session_sequence);
      CREATE INDEX tool_traces_run_call ON tool_traces(run_id, tool_call_id, step_index);

      CREATE TRIGGER tool_traces_ad AFTER DELETE ON tool_traces
        WHEN OLD.presentation_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.presentation_blob_digest;
      END;

      CREATE TABLE turn_steering (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'applied', 'expired')),
        received_seq INTEGER NOT NULL,
        applied_seq INTEGER,
        applied_step INTEGER,
        payload_digest TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      );
      CREATE INDEX turn_steering_run ON turn_steering(run_id, status, received_seq);
      CREATE INDEX turn_steering_session_seq ON turn_steering(session_id, received_seq);
      CREATE INDEX turn_steering_session_applied
        ON turn_steering(session_id, applied_seq DESC)
        WHERE status = 'applied';

      CREATE TABLE session_follow_ups (
        position INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        text TEXT NOT NULL,
        UNIQUE(session_id, id)
      );
      CREATE INDEX session_follow_ups_session ON session_follow_ups(session_id, position);

      CREATE TABLE context_checkpoints (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        session_sequence INTEGER NOT NULL,
        through_sequence INTEGER NOT NULL,
        source_digest TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK(trigger IN ('manual', 'auto')),
        summary_blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        pinned_slots_json TEXT,
        payload_digest TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, branch_id, through_sequence)
      );
      CREATE INDEX context_checkpoints_session_seq
        ON context_checkpoints(session_id, branch_id, session_sequence DESC);

      CREATE TRIGGER context_checkpoints_ad AFTER DELETE ON context_checkpoints BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.summary_blob_digest;
      END;

      CREATE TABLE compaction_notices (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        session_sequence INTEGER NOT NULL,
        through_sequence INTEGER NOT NULL,
        source_digest TEXT NOT NULL,
        reason TEXT NOT NULL CHECK(reason IN ('rejected', 'source_changed', 'profile_changed', 'cancelled', 'failed')),
        message TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX compaction_notices_session_run ON compaction_notices(session_id, run_id);
      CREATE INDEX compaction_notices_session_seq ON compaction_notices(session_id, session_sequence);

      CREATE TABLE session_constraints (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        kind TEXT NOT NULL DEFAULT 'user_constraint',
        scope TEXT NOT NULL DEFAULT 'session',
        content TEXT NOT NULL,
        source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        source_node_id TEXT REFERENCES session_nodes(id) ON DELETE SET NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'revoked')),
        superseded_by TEXT,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX session_constraints_active
        ON session_constraints(session_id, branch_id, priority DESC, created_at ASC)
        WHERE status = 'active';

      CREATE TABLE context_folds (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        start_sequence INTEGER NOT NULL,
        end_sequence INTEGER NOT NULL,
        summary TEXT NOT NULL,
        summary_blob_digest TEXT REFERENCES blobs(digest),
        retained_handles_json TEXT NOT NULL DEFAULT '[]',
        estimated_saved_tokens INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'reverted')),
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        CHECK(end_sequence >= start_sequence)
      );
      CREATE INDEX context_folds_active
        ON context_folds(session_id, branch_id, start_sequence, end_sequence)
        WHERE status = 'active';

      CREATE TRIGGER context_folds_ad AFTER DELETE ON context_folds
        WHEN OLD.summary_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.summary_blob_digest;
      END;

      CREATE TABLE projection_snapshots (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        projection_kind TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        through_tx INTEGER NOT NULL,
        through_sequence INTEGER NOT NULL,
        snapshot_blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, branch_id, projection_kind)
      );

      CREATE TRIGGER projection_snapshots_ad AFTER DELETE ON projection_snapshots BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.snapshot_blob_digest;
      END;
      CREATE TRIGGER projection_snapshots_au AFTER UPDATE OF snapshot_blob_digest ON projection_snapshots
        WHEN OLD.snapshot_blob_digest IS NOT NEW.snapshot_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.snapshot_blob_digest;
      END;

      CREATE TABLE audit_journal (
        id TEXT PRIMARY KEY NOT NULL,
        tx_id INTEGER NOT NULL,
        session_id TEXT,
        branch_id TEXT,
        run_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target_kind TEXT,
        target_id TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        prev_hash TEXT,
        entry_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX audit_journal_session ON audit_journal(session_id, tx_id);
      CREATE INDEX audit_journal_tx ON audit_journal(tx_id);

      CREATE TABLE working_tasks (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        session_sequence INTEGER NOT NULL,
        goal TEXT NOT NULL,
        completed_json TEXT NOT NULL DEFAULT '[]',
        next_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'retired')),
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX working_tasks_session_seq
        ON working_tasks(session_id, branch_id, session_sequence DESC);
    `
  },
  {
    id: '0002_tier2_tier3_harness',
    sql: `
      INSERT INTO kind_registry (domain, kind, introduced) VALUES
        ('node', 'mid_turn_checkpoint_recorded', '0002_tier2_tier3_harness'),
        ('node', 'task_graph_updated', '0002_tier2_tier3_harness'),
        ('audit', 'authorization_decision_recorded', '0002_tier2_tier3_harness'),
        ('audit', 'durable_approval_created', '0002_tier2_tier3_harness'),
        ('audit', 'durable_approval_decided', '0002_tier2_tier3_harness'),
        ('audit', 'goal_state_changed', '0002_tier2_tier3_harness'),
        ('audit', 'task_graph_updated', '0002_tier2_tier3_harness'),
        ('artifact', 'durable_approval_args', '0002_tier2_tier3_harness');

      CREATE TABLE authorization_decisions (
        id TEXT PRIMARY KEY NOT NULL,
        tx_id INTEGER NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        step_index INTEGER,
        approval_id TEXT,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_sha256 TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN (
          'auto_approved',
          'user_approved',
          'user_modified',
          'session_rule_approved',
          'user_denied',
          'policy_blocked',
          'approval_expired',
          'approval_cancelled'
        )),
        reason TEXT NOT NULL,
        intent TEXT,
        sandbox_mode TEXT,
        actor TEXT NOT NULL,
        rule_scope_json TEXT,
        modified_args_sha256 TEXT,
        feedback TEXT,
        discharged_at INTEGER,
        witness_digest TEXT,
        prev_hash TEXT,
        entry_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX authorization_decisions_session_tx
        ON authorization_decisions(session_id, tx_id, created_at);
      CREATE INDEX authorization_decisions_run
        ON authorization_decisions(run_id, tool_call_id)
        WHERE run_id IS NOT NULL;
      CREATE INDEX authorization_decisions_approval
        ON authorization_decisions(approval_id)
        WHERE approval_id IS NOT NULL;

      CREATE TABLE session_taint (
        session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        private_data_read INTEGER NOT NULL DEFAULT 0 CHECK(private_data_read IN (0, 1)),
        untrusted_external_ingested INTEGER NOT NULL DEFAULT 0 CHECK(untrusted_external_ingested IN (0, 1)),
        tainted_at_tx INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE auxiliary_model_steps (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('subagent_step', 'critic_step', 'compaction_step')),
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        role TEXT,
        worker_id TEXT,
        provider_id TEXT,
        model_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX auxiliary_model_steps_session
        ON auxiliary_model_steps(session_id, created_tx);
      CREATE INDEX auxiliary_model_steps_run
        ON auxiliary_model_steps(run_id, source_kind)
        WHERE run_id IS NOT NULL;
      CREATE INDEX auxiliary_model_steps_trace
        ON auxiliary_model_steps(trace_id, parent_span_id);

      CREATE TABLE working_task_nodes (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        node_id TEXT NOT NULL,
        graph_revision INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (
          'pending',
          'in_progress',
          'blocked',
          'verified',
          'failed',
          'superseded'
        )),
        scope_files_json TEXT NOT NULL DEFAULT '[]',
        acceptance_check TEXT,
        evidence_receipt_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, branch_id, node_id)
      );
      CREATE INDEX working_task_nodes_session_status
        ON working_task_nodes(session_id, branch_id, status);

      CREATE TABLE working_task_edges (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        node_id TEXT NOT NULL,
        depends_on_node_id TEXT NOT NULL,
        PRIMARY KEY (session_id, branch_id, node_id, depends_on_node_id),
        FOREIGN KEY (session_id, branch_id, node_id)
          REFERENCES working_task_nodes(session_id, branch_id, node_id) ON DELETE CASCADE,
        FOREIGN KEY (session_id, branch_id, depends_on_node_id)
          REFERENCES working_task_nodes(session_id, branch_id, node_id) ON DELETE CASCADE
      );
      CREATE INDEX working_task_edges_dep
        ON working_task_edges(session_id, branch_id, depends_on_node_id);

      CREATE TABLE durable_approvals (
        approval_id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        goal_id TEXT,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_sha256 TEXT NOT NULL,
        args_blob_digest TEXT REFERENCES blobs(digest),
        cwd TEXT NOT NULL,
        reason TEXT NOT NULL,
        workspace_tree_sha TEXT,
        mcp_catalog_revision INTEGER,
        idempotency_key TEXT NOT NULL,
        owner_id TEXT,
        claim_epoch INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN (
          'pending',
          'approved',
          'rejected',
          'expired',
          'discharged',
          'cancelled'
        )),
        decision_json TEXT,
        witness_digest TEXT,
        requested_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        discharged_at INTEGER,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL
      );
      CREATE INDEX durable_approvals_session_status
        ON durable_approvals(session_id, status, expires_at);
      CREATE INDEX durable_approvals_goal
        ON durable_approvals(goal_id, status)
        WHERE goal_id IS NOT NULL;

      CREATE TRIGGER durable_approvals_ad AFTER DELETE ON durable_approvals
        WHEN OLD.args_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.args_blob_digest;
      END;

      CREATE TABLE goals (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'active',
          'verifying',
          'waiting_approval',
          'waiting_reconciliation',
          'hibernated',
          'paused',
          'completed',
          'failed',
          'cancelled'
        )),
        required_checks_json TEXT NOT NULL DEFAULT '[]',
        locked_test_globs_json TEXT NOT NULL DEFAULT '[]',
        budget_json TEXT NOT NULL DEFAULT '{}',
        spent_turns INTEGER NOT NULL DEFAULT 0,
        spent_steps INTEGER NOT NULL DEFAULT 0,
        spent_duration_ms INTEGER NOT NULL DEFAULT 0,
        spent_cost_usd REAL NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        worktree_path TEXT,
        receipt_json TEXT,
        last_error TEXT,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX goals_session_status
        ON goals(session_id, status, updated_at DESC);

      CREATE TABLE goal_attempts (
        id TEXT PRIMARY KEY NOT NULL,
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        attempt_number INTEGER NOT NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN (
          'running',
          'verified',
          'verification_failed',
          'waiting_approval',
          'waiting_reconciliation',
          'failed',
          'cancelled'
        )),
        steps_used INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        verification_summary TEXT,
        receipt_sha256 TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        UNIQUE(goal_id, attempt_number)
      );
      CREATE INDEX goal_attempts_goal_num
        ON goal_attempts(goal_id, attempt_number DESC);
    `
  },
  {
    id: '0003_step_context_projections',
    sql: `
      CREATE TABLE model_step_projections (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        projection_blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        model_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        user_prompt_preview TEXT NOT NULL DEFAULT '',
        estimated_input_tokens INTEGER NOT NULL,
        budget_tokens INTEGER,
        context_window INTEGER,
        max_tokens INTEGER,
        breakdown_json TEXT,
        block_count INTEGER NOT NULL DEFAULT 0,
        tool_count INTEGER NOT NULL DEFAULT 0,
        shortened_tool_results INTEGER NOT NULL DEFAULT 0,
        archived_tool_inputs INTEGER NOT NULL DEFAULT 0,
        snipped_count INTEGER NOT NULL DEFAULT 0,
        folded_count INTEGER NOT NULL DEFAULT 0,
        reclaimed_tokens INTEGER NOT NULL DEFAULT 0,
        cache_stable_blocks INTEGER NOT NULL DEFAULT 0,
        first_divergence_index INTEGER,
        has_runtime_meter INTEGER NOT NULL DEFAULT 0 CHECK(has_runtime_meter IN (0, 1)),
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, step_index)
      );
      CREATE INDEX model_step_projections_session
        ON model_step_projections(session_id, created_at DESC, step_index DESC);
      CREATE INDEX model_step_projections_turn
        ON model_step_projections(turn_id, run_id, step_index);

      CREATE TRIGGER model_step_projections_ad AFTER DELETE ON model_step_projections BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.projection_blob_digest;
      END;
      CREATE TRIGGER model_step_projections_au AFTER UPDATE OF projection_blob_digest ON model_step_projections
        WHEN OLD.projection_blob_digest IS NOT NEW.projection_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.projection_blob_digest;
      END;
    `
  },
  {
    id: '0004_projection_cas_blocks',
    sql: `
      ALTER TABLE model_step_projections ADD COLUMN thinking_effort TEXT;
      ALTER TABLE model_step_projections ADD COLUMN task_phase TEXT;
      ALTER TABLE model_step_projections ADD COLUMN wire_protocol TEXT;
      ALTER TABLE model_step_projections ADD COLUMN calibration_factor REAL;
      ALTER TABLE model_step_projections ADD COLUMN idle_ttl_expired INTEGER NOT NULL DEFAULT 0 CHECK(idle_ttl_expired IN (0, 1));
      ALTER TABLE model_step_projections ADD COLUMN tools_digest_changed INTEGER NOT NULL DEFAULT 0 CHECK(tools_digest_changed IN (0, 1));
      ALTER TABLE model_step_projections ADD COLUMN budget_exceeded INTEGER NOT NULL DEFAULT 0 CHECK(budget_exceeded IN (0, 1));

      CREATE INDEX model_step_projections_session_run
        ON model_step_projections(session_id, run_id, step_index);

      CREATE TABLE projection_blob_refs (
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        blob_digest TEXT NOT NULL REFERENCES blobs(digest),
        PRIMARY KEY (run_id, step_index, blob_digest),
        FOREIGN KEY (run_id, step_index) REFERENCES model_step_projections(run_id, step_index) ON DELETE CASCADE
      );
      CREATE INDEX projection_blob_refs_digest ON projection_blob_refs(blob_digest);
      CREATE TRIGGER projection_blob_refs_ad AFTER DELETE ON projection_blob_refs BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.blob_digest;
      END;
      CREATE TRIGGER projection_blob_refs_au AFTER UPDATE OF blob_digest ON projection_blob_refs
        WHEN OLD.blob_digest IS NOT NEW.blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.blob_digest;
      END;
    `
  },
  {
    // Both 0005 IDs shipped independently. Their full IDs remain stable on either upgrade path.
    id: '0005_artifact_run_links',
    sql: `
      -- A content-addressed handle can originate independently in several branches.
      CREATE TABLE artifact_run_links (
        session_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        tool_name TEXT,
        FOREIGN KEY (session_id, handle) REFERENCES artifact_handles(session_id, handle) ON DELETE CASCADE,
        UNIQUE (session_id, handle, run_id)
      );
      CREATE UNIQUE INDEX artifact_branch_only ON artifact_run_links(session_id, handle, branch_id)
        WHERE run_id IS NULL;
      CREATE INDEX artifact_run_links_run ON artifact_run_links(run_id) WHERE run_id IS NOT NULL;

      INSERT OR IGNORE INTO artifact_run_links(session_id, handle, branch_id, run_id, tool_name)
      SELECT t.session_id, t.result_handle, r.branch_id, r.id, t.tool_name
        FROM tool_ledger t JOIN runs r ON r.id = t.run_id AND r.session_id = t.session_id
        JOIN artifact_handles h ON h.session_id = t.session_id AND h.handle = t.result_handle;
      INSERT OR IGNORE INTO artifact_run_links(session_id, handle, branch_id, run_id, tool_name)
      SELECT h.session_id, h.handle, r.branch_id, r.id, h.tool_name
        FROM artifact_handles h JOIN runs r ON r.id = h.run_id AND r.session_id = h.session_id;
      -- Pre-branch spill files have no provable fork position. Preserve them on main only.
      INSERT INTO artifact_run_links(session_id, handle, branch_id, run_id, tool_name)
      SELECT h.session_id, h.handle, 'main', NULL, h.tool_name FROM artifact_handles h
        WHERE NOT EXISTS (SELECT 1 FROM artifact_run_links l
                          WHERE l.session_id = h.session_id AND l.handle = h.handle);
    `
  },
  {
    id: '0005_auto_classification_permission',
    sql: `
      CREATE TABLE retained_user_intents (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('user_message', 'goal_spec', 'explicit_restriction')),
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX retained_user_intents_session_seq
        ON retained_user_intents(session_id, seq ASC);

      ALTER TABLE authorization_decisions ADD COLUMN decision_source TEXT
        CHECK(decision_source IS NULL OR decision_source IN ('policy', 'user', 'classifier'));
      ALTER TABLE authorization_decisions ADD COLUMN rationale TEXT;

      CREATE TABLE auxiliary_model_steps_v5 (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('subagent_step', 'critic_step', 'compaction_step', 'classifier_step')),
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        role TEXT,
        worker_id TEXT,
        provider_id TEXT,
        model_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        created_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO auxiliary_model_steps_v5 (
        id, session_id, run_id, source_kind, trace_id, span_id, parent_span_id,
        role, worker_id, provider_id, model_id,
        input_tokens, output_tokens, reasoning_tokens,
        cached_input_tokens, cache_write_tokens, total_tokens,
        duration_ms, created_tx, created_at
      )
      SELECT
        id, session_id, run_id, source_kind, trace_id, span_id, parent_span_id,
        role, worker_id, provider_id, model_id,
        input_tokens, output_tokens, reasoning_tokens,
        cached_input_tokens, cache_write_tokens, total_tokens,
        duration_ms, created_tx, created_at
      FROM auxiliary_model_steps;
      DROP TABLE auxiliary_model_steps;
      ALTER TABLE auxiliary_model_steps_v5 RENAME TO auxiliary_model_steps;
      CREATE INDEX auxiliary_model_steps_session
        ON auxiliary_model_steps(session_id, created_tx);
      CREATE INDEX auxiliary_model_steps_run
        ON auxiliary_model_steps(run_id, source_kind)
        WHERE run_id IS NOT NULL;
      CREATE INDEX auxiliary_model_steps_trace
        ON auxiliary_model_steps(trace_id, parent_span_id);
    `
  },
  {
    id: '0006_retained_intent_origins',
    sql: `
      -- Older rows have no trustworthy run identity. Keep their hashes and primary branch intact.
      ALTER TABLE retained_user_intents ADD COLUMN branch_id TEXT NOT NULL DEFAULT 'main';
      ALTER TABLE retained_user_intents ADD COLUMN run_id TEXT REFERENCES runs(id) ON DELETE CASCADE;
      CREATE INDEX retained_user_intents_run ON retained_user_intents(run_id) WHERE run_id IS NOT NULL;
      CREATE INDEX retained_user_intents_branch_seq ON retained_user_intents(session_id, branch_id, seq);
    `
  },
  {
    id: '0007_governance_modes_and_grants',
    sql: `
      INSERT INTO kind_registry (domain, kind, introduced) VALUES
        ('audit', 'session_modes_updated', '0007_governance_modes_and_grants'),
        ('audit', 'approval_grant_created', '0007_governance_modes_and_grants'),
        ('audit', 'approval_grant_revoked', '0007_governance_modes_and_grants'),
        ('audit', 'approval_grant_expired', '0007_governance_modes_and_grants');

      ALTER TABLE sessions ADD COLUMN sandbox_mode TEXT NOT NULL DEFAULT 'workspace-write'
        CHECK(sandbox_mode IN ('read-only', 'workspace-write', 'full-access'));
      ALTER TABLE sessions ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask'
        CHECK(approval_mode IN ('plan', 'ask', 'accept-edits', 'auto', 'dont-ask'));

      ALTER TABLE authorization_decisions ADD COLUMN approval_mode TEXT
        CHECK(approval_mode IS NULL OR approval_mode IN ('plan', 'ask', 'accept-edits', 'auto', 'dont-ask'));
      ALTER TABLE authorization_decisions ADD COLUMN grant_id TEXT;

      ALTER TABLE session_taint ADD COLUMN sensitivity_tier TEXT NOT NULL DEFAULT 'none'
        CHECK(sensitivity_tier IN ('none', 'workspace_source', 'sensitive_secret'));
      ALTER TABLE session_taint ADD COLUMN tainted_turn_id TEXT;
      ALTER TABLE session_taint ADD COLUMN declassified_at_tx INTEGER;

      CREATE TABLE approval_grants (
        id TEXT PRIMARY KEY NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('turn', 'session', 'workspace', 'global')),
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT,
        project_id TEXT,
        matcher_kind TEXT NOT NULL CHECK(matcher_kind IN (
          'bash_prefix',
          'file_dir',
          'mcp_tool',
          'network_domain',
          'code_mode_edit_plan'
        )),
        matcher_value TEXT NOT NULL,
        canonical_cwd TEXT,
        schema_digest TEXT NOT NULL DEFAULT '',
        label TEXT,
        created_by TEXT NOT NULL DEFAULT 'user',
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER,
        revoked_reason TEXT,
        CHECK(
          (scope IN ('turn', 'session') AND session_id IS NOT NULL)
          OR (scope = 'workspace' AND project_id IS NOT NULL AND session_id IS NULL)
          OR (scope = 'global' AND session_id IS NULL AND project_id IS NULL)
        )
      );
      CREATE UNIQUE INDEX approval_grants_active_unique ON approval_grants(
        scope,
        COALESCE(session_id, ''),
        COALESCE(branch_id, ''),
        COALESCE(project_id, ''),
        matcher_kind,
        matcher_value,
        COALESCE(canonical_cwd, ''),
        schema_digest
      ) WHERE revoked_at IS NULL;
      CREATE INDEX approval_grants_lookup
        ON approval_grants(matcher_kind, schema_digest, scope, session_id, project_id)
        WHERE revoked_at IS NULL;
      CREATE INDEX approval_grants_expires
        ON approval_grants(expires_at)
        WHERE revoked_at IS NULL AND expires_at IS NOT NULL;
    `
  },
  {
    id: '0008_subagent_runs_and_events',
    sql: `
      INSERT INTO kind_registry (domain, kind, introduced) VALUES
        ('node', 'subagent_run_started', '0008_subagent_runs_and_events'),
        ('node', 'subagent_run_settled', '0008_subagent_runs_and_events'),
        ('audit', 'subagent_run_started', '0008_subagent_runs_and_events'),
        ('audit', 'subagent_run_settled', '0008_subagent_runs_and_events'),
        ('audit', 'subagent_worktree_merged', '0008_subagent_runs_and_events'),
        ('audit', 'subagent_worktree_discarded', '0008_subagent_runs_and_events'),
        ('artifact', 'subagent_report', '0008_subagent_runs_and_events');

      CREATE TABLE subagent_runs (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        parent_subagent_run_id TEXT REFERENCES subagent_runs(id) ON DELETE SET NULL,
        parent_tool_call_id TEXT,
        worker_id TEXT NOT NULL,
        role TEXT NOT NULL,
        role_name TEXT,
        task TEXT NOT NULL,
        premises_json TEXT,
        state TEXT NOT NULL CHECK(state IN (
          'queued',
          'running',
          'waiting_approval',
          'wrapping_up',
          'partial_budget',
          'waiting_merge',
          'completed',
          'failed',
          'timeout',
          'aborted',
          'merged',
          'discarded'
        )),
        delegation_depth INTEGER NOT NULL DEFAULT 1 CHECK(delegation_depth >= 1),
        context_mode TEXT NOT NULL CHECK(context_mode IN ('fresh', 'isolated', 'fork')),
        effective_context_mode TEXT
          CHECK(effective_context_mode IS NULL OR effective_context_mode IN ('fresh', 'isolated', 'fork')),
        fork_fallback_reason TEXT
          CHECK(fork_fallback_reason IS NULL OR fork_fallback_reason IN (
            'heterogeneous_model',
            'cold_cache',
            'missing_context',
            'fork_disabled'
          )),
        isolation_mode TEXT NOT NULL DEFAULT 'shared-readonly'
          CHECK(isolation_mode IN ('shared-readonly', 'worktree')),
        sandbox_mode TEXT NOT NULL DEFAULT 'read-only'
          CHECK(sandbox_mode IN ('read-only', 'workspace-write', 'full-access')),
        approval_mode TEXT NOT NULL DEFAULT 'ask'
          CHECK(approval_mode IN ('plan', 'ask', 'accept-edits', 'auto', 'dont-ask')),
        model_key TEXT,
        provider_id TEXT,
        model_id TEXT,
        thinking_effort TEXT,
        max_steps INTEGER NOT NULL,
        steps_used INTEGER NOT NULL DEFAULT 0,
        max_tool_calls INTEGER NOT NULL,
        tool_calls_used INTEGER NOT NULL DEFAULT 0,
        max_input_tokens INTEGER NOT NULL,
        input_tokens_used INTEGER NOT NULL DEFAULT 0,
        timeout_ms INTEGER NOT NULL,
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        approval_wait_ms INTEGER NOT NULL DEFAULT 0,
        soft_warned_at_step INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        steps_with_usage INTEGER NOT NULL DEFAULT 0,
        summary_preview TEXT,
        artifact_handle TEXT,
        structured_output_json TEXT,
        error TEXT,
        worktree_state TEXT NOT NULL DEFAULT 'none' CHECK(worktree_state IN (
          'none',
          'active',
          'ready_for_merge',
          'merged',
          'conflict',
          'discarded'
        )),
        worktree_path TEXT,
        worktree_branch TEXT,
        base_commit_sha TEXT,
        head_commit_sha TEXT,
        merge_policy TEXT CHECK(merge_policy IS NULL OR merge_policy IN ('auto', 'manual')),
        owned_paths_json TEXT,
        touched_files_json TEXT,
        verify_command TEXT,
        verify_passed INTEGER CHECK(verify_passed IS NULL OR verify_passed IN (0, 1)),
        diff_stat_json TEXT,
        conflict_files_json TEXT,
        history_blob_digest TEXT REFERENCES blobs(digest),
        pending_approval_id TEXT,
        last_event_seq INTEGER NOT NULL DEFAULT 0,
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX subagent_runs_session_branch
        ON subagent_runs(session_id, branch_id, created_at DESC);
      CREATE INDEX subagent_runs_parent_run
        ON subagent_runs(parent_run_id)
        WHERE parent_run_id IS NOT NULL;
      CREATE INDEX subagent_runs_parent_subagent
        ON subagent_runs(parent_subagent_run_id)
        WHERE parent_subagent_run_id IS NOT NULL;
      CREATE INDEX subagent_runs_worker
        ON subagent_runs(session_id, worker_id);
      CREATE INDEX subagent_runs_active
        ON subagent_runs(session_id, state)
        WHERE state IN ('queued', 'running', 'waiting_approval', 'wrapping_up', 'waiting_merge');

      CREATE TRIGGER subagent_runs_ad AFTER DELETE ON subagent_runs
        WHEN OLD.history_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.history_blob_digest;
      END;
      CREATE TRIGGER subagent_runs_au_history AFTER UPDATE OF history_blob_digest ON subagent_runs
        WHEN OLD.history_blob_digest IS NOT NULL AND OLD.history_blob_digest IS NOT NEW.history_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.history_blob_digest;
      END;

      CREATE TABLE subagent_events (
        id TEXT PRIMARY KEY NOT NULL,
        subagent_run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN (
          'spawned',
          'state_changed',
          'tool_call',
          'approval_requested',
          'approval_resolved',
          'message_sent',
          'progress',
          'budget_warning',
          'worktree_updated',
          'completed',
          'failed',
          'aborted'
        )),
        state TEXT CHECK(state IS NULL OR state IN (
          'queued',
          'running',
          'waiting_approval',
          'wrapping_up',
          'partial_budget',
          'waiting_merge',
          'completed',
          'failed',
          'timeout',
          'aborted',
          'merged',
          'discarded'
        )),
        worker_id TEXT,
        role TEXT,
        step_index INTEGER,
        tool_call_id TEXT,
        tool_name TEXT,
        approval_id TEXT,
        summary TEXT,
        payload_json TEXT,
        payload_blob_digest TEXT REFERENCES blobs(digest),
        created_at INTEGER NOT NULL,
        UNIQUE(subagent_run_id, seq)
      );
      CREATE INDEX subagent_events_run_seq
        ON subagent_events(subagent_run_id, seq ASC);
      CREATE INDEX subagent_events_session_created
        ON subagent_events(session_id, created_at DESC);

      CREATE TRIGGER subagent_events_ad AFTER DELETE ON subagent_events
        WHEN OLD.payload_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.payload_blob_digest;
      END;
      CREATE TRIGGER subagent_events_au_payload AFTER UPDATE OF payload_blob_digest ON subagent_events
        WHEN OLD.payload_blob_digest IS NOT NULL AND OLD.payload_blob_digest IS NOT NEW.payload_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.payload_blob_digest;
      END;

      CREATE TABLE subagent_steering (
        id TEXT PRIMARY KEY NOT NULL,
        subagent_run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'expired')),
        created_tx INTEGER NOT NULL,
        applied_tx INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX subagent_steering_run_status
        ON subagent_steering(subagent_run_id, status, created_at ASC);
    `
  },
  {
    id: '0009_code_mode_store_and_replay',
    sql: `
      INSERT INTO kind_registry (domain, kind, introduced) VALUES
        ('audit', 'code_mode_store_updated', '0009_code_mode_store_and_replay'),
        ('audit', 'code_mode_replay_committed', '0009_code_mode_store_and_replay');

      CREATE TABLE code_mode_store (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        value_bytes INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, branch_id, key)
      );
      CREATE INDEX code_mode_store_session_branch
        ON code_mode_store(session_id, branch_id);

      CREATE TABLE code_mode_replay_logs (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id TEXT NOT NULL DEFAULT 'main',
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN ('running', 'paused_approval', 'completed', 'failed', 'aborted')),
        log_blob_digest TEXT REFERENCES blobs(digest),
        created_tx INTEGER NOT NULL,
        updated_tx INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX code_mode_replay_logs_session_branch
        ON code_mode_replay_logs(session_id, branch_id, updated_at DESC);
      CREATE INDEX code_mode_replay_logs_run
        ON code_mode_replay_logs(run_id)
        WHERE run_id IS NOT NULL;

      CREATE TRIGGER code_mode_replay_logs_ad AFTER DELETE ON code_mode_replay_logs
        WHEN OLD.log_blob_digest IS NOT NULL BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.log_blob_digest;
      END;
      CREATE TRIGGER code_mode_replay_logs_au_log AFTER UPDATE OF log_blob_digest ON code_mode_replay_logs
        WHEN OLD.log_blob_digest IS NOT NULL AND OLD.log_blob_digest IS NOT NEW.log_blob_digest BEGIN
        UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = OLD.log_blob_digest;
      END;
    `
  },
  {
    id: '0010_turbo_approval',
    // Replace only the constrained columns so foreign keys and CAS triggers stay intact.
    sql: `
      ALTER TABLE sessions RENAME COLUMN approval_mode TO previous_mode;
      ALTER TABLE sessions ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask'
        CHECK(approval_mode IN ('plan', 'ask', 'auto', 'turbo', 'dont-ask'));
      UPDATE sessions SET approval_mode = previous_mode WHERE previous_mode NOT IN ('ask', 'accept-edits');
      ALTER TABLE sessions DROP COLUMN previous_mode;

      -- Historical decisions include the original mode in the audit hash.
      ALTER TABLE authorization_decisions RENAME COLUMN approval_mode TO previous_mode;
      ALTER TABLE authorization_decisions ADD COLUMN approval_mode TEXT
        CHECK(approval_mode IS NULL OR approval_mode IN ('plan', 'ask', 'accept-edits', 'auto', 'turbo', 'dont-ask'));
      UPDATE authorization_decisions SET approval_mode = previous_mode WHERE previous_mode IS NOT NULL;
      ALTER TABLE authorization_decisions DROP COLUMN previous_mode;

      ALTER TABLE subagent_runs RENAME COLUMN approval_mode TO previous_mode;
      ALTER TABLE subagent_runs ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask'
        CHECK(approval_mode IN ('plan', 'ask', 'auto', 'turbo', 'dont-ask'));
      UPDATE subagent_runs SET approval_mode = previous_mode WHERE previous_mode NOT IN ('ask', 'accept-edits');
      ALTER TABLE subagent_runs DROP COLUMN previous_mode;
    `
  },
  {
    id: '0011_subagent_notices',
    // Historical runs lack reliable background/foreground identity. Never backfill them.
    sql: `
      CREATE TABLE subagent_notices (
        settlement_key TEXT PRIMARY KEY NOT NULL,
        subagent_run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
        policy_key TEXT NOT NULL,
        notice TEXT,
        created_tx INTEGER NOT NULL,
        delivered_by TEXT
      );
      CREATE INDEX subagent_notices_unread
        ON subagent_notices(subagent_run_id, policy_key) WHERE delivered_by IS NULL;
    `
  },
  {
    id: '0012_subagent_parent_wait',
    // Replace the constrained columns in place to preserve child rows, notices and CAS triggers.
    sql: `
      DROP INDEX subagent_runs_active;
      ALTER TABLE subagent_runs RENAME COLUMN state TO previous_state;
      ALTER TABLE subagent_runs ADD COLUMN state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN (
        'queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up',
        'partial_budget', 'waiting_merge', 'completed', 'failed', 'timeout', 'aborted', 'merged', 'discarded'
      ));
      UPDATE subagent_runs SET state = previous_state WHERE previous_state <> 'queued';
      ALTER TABLE subagent_runs DROP COLUMN previous_state;
      CREATE INDEX subagent_runs_active ON subagent_runs(session_id, state)
        WHERE state IN ('queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up', 'waiting_merge');

      ALTER TABLE subagent_events RENAME COLUMN state TO previous_state;
      ALTER TABLE subagent_events ADD COLUMN state TEXT CHECK(state IS NULL OR state IN (
        'queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up',
        'partial_budget', 'waiting_merge', 'completed', 'failed', 'timeout', 'aborted', 'merged', 'discarded'
      ));
      UPDATE subagent_events SET state = previous_state WHERE previous_state IS NOT NULL;
      ALTER TABLE subagent_events DROP COLUMN previous_state;
    `
  },
  {
    id: '0013_subagent_workspace_and_task_nodes',
    // Replace isolation_mode in place to preserve child rows, notices, and CAS triggers,
    // and add task orchestration columns conditionally for databases created on intermediate commits.
    sql: `
      ALTER TABLE subagent_runs RENAME COLUMN isolation_mode TO previous_isolation_mode;
      ALTER TABLE subagent_runs ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'shared-readonly'
        CHECK(isolation_mode IN ('shared-readonly', 'shared-workspace', 'worktree'));
      UPDATE subagent_runs SET isolation_mode = previous_isolation_mode
        WHERE previous_isolation_mode <> 'shared-readonly';
      ALTER TABLE subagent_runs DROP COLUMN previous_isolation_mode;
    `,
    afterSql(sqlite) {
      addColumnsIfMissing(sqlite, 'subagent_runs', [{ name: 'task_node_id', definition: 'TEXT' }])
      addColumnsIfMissing(sqlite, 'working_task_nodes', [
        { name: 'role', definition: 'TEXT' },
        { name: 'assigned_run_id', definition: 'TEXT' },
        {
          name: 'isolation_mode',
          definition:
            "TEXT CHECK(isolation_mode IS NULL OR isolation_mode IN ('shared-readonly', 'shared-workspace', 'worktree'))"
        }
      ])
    }
  },
  {
    id: '0014_subagent_assignments',
    // Keep historical runs unassigned and replace only the constrained columns, preserving CAS triggers.
    sql: `
      ALTER TABLE subagent_runs ADD COLUMN assignment_id TEXT;
      DROP INDEX subagent_runs_active;
      ALTER TABLE subagent_runs RENAME COLUMN state TO previous_state;
      ALTER TABLE subagent_runs ADD COLUMN state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN (
        'queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up', 'needs_decision',
        'partial_budget', 'waiting_merge', 'completed', 'failed', 'timeout', 'aborted', 'merged', 'discarded'
      ));
      UPDATE subagent_runs SET state = previous_state WHERE previous_state <> 'queued';
      ALTER TABLE subagent_runs DROP COLUMN previous_state;
      CREATE INDEX subagent_runs_active ON subagent_runs(session_id, state)
        WHERE state IN ('queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up', 'waiting_merge');

      ALTER TABLE subagent_events RENAME COLUMN state TO previous_state;
      ALTER TABLE subagent_events ADD COLUMN state TEXT CHECK(state IS NULL OR state IN (
        'queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up', 'needs_decision',
        'partial_budget', 'waiting_merge', 'completed', 'failed', 'timeout', 'aborted', 'merged', 'discarded'
      ));
      UPDATE subagent_events SET state = previous_state WHERE previous_state IS NOT NULL;
      ALTER TABLE subagent_events DROP COLUMN previous_state;

      UPDATE subagent_steering SET status = 'expired'
        WHERE status = 'pending' AND subagent_run_id IN (
          SELECT id FROM subagent_runs
          WHERE state NOT IN ('queued', 'running', 'waiting_approval', 'waiting_parent', 'wrapping_up')
        );
    `
  },
  {
    id: '0015_subagent_run_identity',
    sql: `
      DROP INDEX subagent_runs_worker;
      ALTER TABLE subagent_runs DROP COLUMN worker_id;
      ALTER TABLE subagent_events DROP COLUMN worker_id;

      ALTER TABLE subagent_runs RENAME COLUMN context_mode TO previous_context;
      ALTER TABLE subagent_runs RENAME COLUMN effective_context_mode TO previous_effective_context;
      ALTER TABLE subagent_runs ADD COLUMN context_mode TEXT NOT NULL DEFAULT 'isolated'
        CHECK(context_mode IN ('isolated', 'fork'));
      ALTER TABLE subagent_runs ADD COLUMN effective_context_mode TEXT
        CHECK(effective_context_mode IS NULL OR effective_context_mode IN ('isolated', 'fork'));
      UPDATE subagent_runs SET
        context_mode = CASE WHEN previous_context = 'fresh' THEN 'isolated' ELSE previous_context END,
        effective_context_mode = CASE WHEN previous_effective_context = 'fresh' THEN 'isolated' ELSE previous_effective_context END;
      ALTER TABLE subagent_runs DROP COLUMN previous_context;
      ALTER TABLE subagent_runs DROP COLUMN previous_effective_context;
    `,
    afterSql: migrateSubagentHistories
  }
]

export type { SessionMigration, SessionMigrationId }
export { sessionMigrations }
