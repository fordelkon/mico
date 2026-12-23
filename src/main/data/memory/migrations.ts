import type { SqliteMigration } from '../sqlite-database'

type MemoryMigrationId = '0001_memory_mvcc_bitemporal'

interface MemoryMigration extends SqliteMigration {
  id: MemoryMigrationId
}

const memoryMigrations: readonly MemoryMigration[] = [
  {
    id: '0001_memory_mvcc_bitemporal',
    sql: `
      CREATE TABLE memory_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      CREATE TABLE memory_commits (
        commit_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        actor TEXT NOT NULL,
        op_kind TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('user', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        current_version_id TEXT,
        current_revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK(status IN ('active', 'deleted')),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        recall_count INTEGER NOT NULL DEFAULT 0,
        helpful_count INTEGER NOT NULL DEFAULT 0,
        misleading_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope, project_id, key)
      );

      CREATE INDEX idx_memory_entries_scope_project_status
        ON memory_entries(scope, project_id, status, updated_at DESC);

      CREATE TABLE memory_versions (
        version_id TEXT PRIMARY KEY NOT NULL,
        entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        commit_seq INTEGER NOT NULL REFERENCES memory_commits(commit_seq),
        category TEXT NOT NULL CHECK(category IN ('user', 'feedback', 'project', 'reference')),
        knowledge_class TEXT NOT NULL CHECK(knowledge_class IN ('constraint', 'procedural', 'belief', 'preference', 'episodic')),
        enforcement TEXT NOT NULL CHECK(enforcement IN ('hard_guardrail', 'default_policy', 'soft_style')),
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        conditions_json TEXT,
        exceptions_json TEXT,
        verification_state TEXT CHECK(verification_state IS NULL OR verification_state IN ('verified', 'unverified', 'rejected')),
        source_kind TEXT CHECK(source_kind IS NULL OR source_kind IN ('user', 'assistant')),
        source_session_id TEXT,
        source_event_seq INTEGER,
        source_quote TEXT,
        taint_level TEXT NOT NULL DEFAULT 'clean' CHECK(taint_level IN ('clean', 'untrusted_context')),
        valid_from_at INTEGER NOT NULL,
        valid_to_at INTEGER,
        recorded_at INTEGER NOT NULL,
        superseded_by_ver TEXT,
        superseded_commit_seq INTEGER,
        last_verified_at INTEGER,
        UNIQUE(entry_id, revision)
      );

      CREATE INDEX idx_memory_versions_entry_commit
        ON memory_versions(entry_id, commit_seq, superseded_commit_seq);

      CREATE TABLE memory_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        version_id TEXT NOT NULL REFERENCES memory_versions(version_id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        symbol TEXT,
        snippet_sha256 TEXT,
        normalized_token_sha TEXT,
        start_line INTEGER,
        end_line INTEGER,
        git_branch TEXT,
        last_drift_state TEXT CHECK(last_drift_state IS NULL OR last_drift_state IN ('fresh', 'moved', 'changed', 'unresolved', 'missing', 'unverified')),
        resolved_file_path TEXT,
        resolved_symbol TEXT,
        last_checked_mtime_ms INTEGER,
        last_checked_size INTEGER,
        last_checked_at INTEGER
      );

      CREATE INDEX idx_memory_evidence_version
        ON memory_evidence(version_id);

      CREATE INDEX idx_memory_evidence_file_path
        ON memory_evidence(file_path);

      CREATE TABLE memory_tombstones (
        entry_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
        scope TEXT NOT NULL CHECK(scope IN ('user', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        commit_seq INTEGER NOT NULL REFERENCES memory_commits(commit_seq),
        rejected_fingerprint TEXT,
        reason TEXT,
        deleted_at INTEGER NOT NULL,
        UNIQUE(scope, project_id, key)
      );

      CREATE INDEX idx_memory_tombstones_scope_project
        ON memory_tombstones(scope, project_id, deleted_at DESC);

      CREATE TABLE memory_relations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
        target_entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        created_commit_seq INTEGER NOT NULL REFERENCES memory_commits(commit_seq),
        resolved_commit_seq INTEGER REFERENCES memory_commits(commit_seq)
      );

      CREATE INDEX idx_memory_relations_source ON memory_relations(source_entry_id);
      CREATE INDEX idx_memory_relations_target ON memory_relations(target_entry_id);

      CREATE VIRTUAL TABLE memory_fts USING fts5(
        entry_id UNINDEXED,
        scope UNINDEXED,
        project_id UNINDEXED,
        key_tokens,
        summary_tokens,
        content_tokens,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE memory_recall_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        snapshot_commit_seq INTEGER NOT NULL,
        task_phase TEXT NOT NULL,
        query_text TEXT NOT NULL,
        recalled_json TEXT NOT NULL,
        corpus_missing_json TEXT,
        bytes_injected INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX idx_memory_recall_log_session
        ON memory_recall_log(session_id, created_at DESC);
    `
  }
]

export type { MemoryMigration, MemoryMigrationId }
export { memoryMigrations }
