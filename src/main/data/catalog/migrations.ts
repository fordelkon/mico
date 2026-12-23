type CatalogMigration = {
  id: '0001_catalog_index'
  sql: string
}

const catalogMigrations: readonly CatalogMigration[] = [
  {
    id: '0001_catalog_index',
    sql: `
      CREATE TABLE catalog_revisions (
        domain TEXT PRIMARY KEY NOT NULL CHECK(domain IN ('skills', 'mcp')),
        rev INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      INSERT INTO catalog_revisions (domain, rev, updated_at) VALUES
        ('skills', 0, 0),
        ('mcp', 0, 0);

      CREATE TABLE skill_entries (
        scope_key TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        base_directory TEXT NOT NULL,
        dev TEXT NOT NULL,
        ino TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        description TEXT NOT NULL,
        positive_text TEXT NOT NULL,
        negative_text TEXT NOT NULL,
        when_to_use TEXT,
        when_not_to_use TEXT,
        excludes_json TEXT,
        domain TEXT,
        tags_text TEXT NOT NULL,
        trust_grade TEXT NOT NULL CHECK(trust_grade IN ('SAFE', 'CAUTION', 'UNSAFE', 'REJECT')),
        user_invocable INTEGER NOT NULL,
        disable_model_invocation INTEGER NOT NULL,
        body_lines INTEGER NOT NULL,
        lint_warnings_json TEXT,
        collisions_json TEXT,
        catalog_rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope_key, skill_id)
      );

      CREATE INDEX skill_entries_scope_domain ON skill_entries(scope_key, domain);
      CREATE INDEX skill_entries_canonical_path ON skill_entries(canonical_path);

      CREATE VIRTUAL TABLE skills_fts USING fts5(
        scope_key UNINDEXED,
        skill_id UNINDEXED,
        name,
        positive_text,
        negative_text,
        tags_domain,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE mcp_servers (
        server_id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('http', 'stdio')),
        target TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        catalog_id TEXT,
        revision TEXT NOT NULL,
        server_info_name TEXT,
        server_info_version TEXT,
        protocol_mode TEXT CHECK(protocol_mode IN ('modern', 'legacy')),
        timeout_ms INTEGER,
        catalog_rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE mcp_tools (
        server_id TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        server_name TEXT NOT NULL,
        namespace TEXT NOT NULL,
        title TEXT,
        description TEXT NOT NULL,
        positive_text TEXT NOT NULL,
        negative_text TEXT NOT NULL,
        param_names TEXT NOT NULL,
        input_schema_json TEXT NOT NULL,
        schema_bytes INTEGER NOT NULL,
        annotations_json TEXT NOT NULL,
        timeout_ms INTEGER,
        protocol_mode TEXT CHECK(protocol_mode IN ('modern', 'legacy')),
        allowed INTEGER NOT NULL DEFAULT 1,
        catalog_rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, tool_name)
      );

      CREATE INDEX mcp_tools_namespace ON mcp_tools(namespace);

      CREATE VIRTUAL TABLE mcp_tools_fts USING fts5(
        server_id UNINDEXED,
        tool_key UNINDEXED,
        tool_name,
        server_namespace,
        param_names,
        positive_text,
        negative_text,
        tokenize='unicode61 remove_diacritics 2'
      );
    `
  }
]

export { catalogMigrations }
export type { CatalogMigration }
