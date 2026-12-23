import type { JsonObject } from '@mico/ai-providers'
import {
  SkillCollisionSchema,
  SkillLintWarningSchema,
  SkillSourceSchema,
  SkillTrustGradeSchema,
  type SkillCollision,
  type SkillLintWarning,
  type SkillSource,
  type SkillTrustGrade
} from '@mico/coding-agent/contracts'
import { McpToolAnnotationsSchema, type McpToolAnnotations } from '@shared/ipc/schemas/mcp'
import * as z from 'zod'

import type { CatalogDatabase } from './database'

type CatalogDomain = 'skills' | 'mcp'
type McpProtocolMode = 'modern' | 'legacy'

interface StoredSkillEntry {
  readonly skillId: string
  readonly name: string
  readonly source: SkillSource
  readonly canonicalPath: string
  readonly baseDirectory: string
  readonly dev: string
  readonly ino: string
  readonly mtimeMs: number
  readonly size: number
  readonly contentHash: string
  readonly description: string
  readonly positiveText?: string
  readonly negativeText?: string
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly trustGrade: SkillTrustGrade
  readonly userInvocable: boolean
  readonly disableModelInvocation: boolean
  readonly bodyLines: number
  readonly lintWarnings?: readonly SkillLintWarning[]
  readonly collisions?: readonly SkillCollision[]
}

interface SkillStatCacheRecord {
  readonly skillId: string
  readonly canonicalPath: string
  readonly dev: string
  readonly ino: string
  readonly mtimeMs: number
  readonly size: number
  readonly contentHash: string
}

interface SkillFtsSearchOptions {
  readonly domain?: string
  readonly trustGrade?: SkillTrustGrade
  readonly includeDisabledModelInvocation?: boolean
  readonly limit?: number
}

interface SkillFtsSearchHit {
  readonly entry: StoredSkillEntry
  readonly bm25Rank: number
}

interface StoredMcpServerEntry {
  readonly serverId: string
  readonly name: string
  readonly transport: 'http' | 'stdio'
  readonly target: string
  readonly enabled: boolean
  readonly catalogId?: string
  readonly revision: string
  readonly serverInfoName?: string
  readonly serverInfoVersion?: string
  readonly protocolMode?: McpProtocolMode
  readonly timeoutMs?: number
}

interface StoredMcpToolEntry {
  readonly serverId: string
  readonly toolName: string
  readonly serverName: string
  readonly namespace: string
  readonly title?: string
  readonly description: string
  readonly positiveText?: string
  readonly negativeText?: string
  readonly paramNames: readonly string[]
  readonly inputSchema: JsonObject
  readonly schemaBytes: number
  readonly annotations: McpToolAnnotations
  readonly timeoutMs?: number
  readonly protocolMode?: McpProtocolMode
  readonly allowed: boolean
}

interface McpToolFtsSearchOptions {
  readonly serverId?: string
  readonly namespace?: string
  readonly onlyAllowed?: boolean
  readonly limit?: number
}

interface McpToolFtsSearchHit {
  readonly entry: StoredMcpToolEntry
  readonly bm25Rank: number
}

const NEGATIVE_SPLIT_MARKER =
  /(?:\b(?:do\s+not\s+use|don't\s+use|never\s+use|not\s+(?:meant\s+|intended\s+|suitable\s+)?for|excludes?\s*:|avoid\s+(?:using\s+)?(?:this\s+)?(?:\w+\s+){0,3}?for|avoid\s+using)\b|不适用于|不要用于|请勿用于|切勿用于|避免用于|排除\s*[:：]?)/i

const RevisionRowSchema = z.object({ rev: z.number().int().nonnegative() })
const RevisionPairRowSchema = z.object({
  domain: z.enum(['skills', 'mcp']),
  rev: z.number().int().nonnegative()
})
const ProtocolRowSchema = z.object({
  protocol_mode: z.enum(['modern', 'legacy']).nullable()
})

const SkillRowSchema = z.object({
  skill_id: z.string(),
  name: z.string(),
  source: SkillSourceSchema,
  canonical_path: z.string(),
  base_directory: z.string(),
  dev: z.string(),
  ino: z.string(),
  mtime_ms: z.number(),
  size: z.number().int().nonnegative(),
  content_hash: z.string(),
  description: z.string(),
  positive_text: z.string(),
  negative_text: z.string(),
  when_to_use: z.string().nullable(),
  when_not_to_use: z.string().nullable(),
  excludes_json: z.string().nullable(),
  domain: z.string().nullable(),
  tags_text: z.string(),
  trust_grade: SkillTrustGradeSchema,
  user_invocable: z.number().int(),
  disable_model_invocation: z.number().int(),
  body_lines: z.number().int().nonnegative(),
  lint_warnings_json: z.string().nullable(),
  collisions_json: z.string().nullable()
})

const SkillFtsRowSchema = SkillRowSchema.extend({
  bm25_rank: z.number()
})

const McpServerRowSchema = z.object({
  server_id: z.string(),
  name: z.string(),
  transport: z.enum(['http', 'stdio']),
  target: z.string(),
  enabled: z.number().int(),
  catalog_id: z.string().nullable(),
  revision: z.string(),
  server_info_name: z.string().nullable(),
  server_info_version: z.string().nullable(),
  protocol_mode: z.enum(['modern', 'legacy']).nullable(),
  timeout_ms: z.number().int().nullable()
})

const McpToolRowSchema = z.object({
  server_id: z.string(),
  tool_name: z.string(),
  server_name: z.string(),
  namespace: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  positive_text: z.string(),
  negative_text: z.string(),
  param_names: z.string(),
  input_schema_json: z.string(),
  schema_bytes: z.number().int().nonnegative(),
  annotations_json: z.string(),
  timeout_ms: z.number().int().nullable(),
  protocol_mode: z.enum(['modern', 'legacy']).nullable(),
  allowed: z.number().int()
})

const McpToolFtsRowSchema = McpToolRowSchema.extend({
  bm25_rank: z.number()
})

const JsonObjectSchema = z.record(z.string(), z.json())

type DescriptionColumns = {
  readonly positiveText: string
  readonly negativeText: string
}

type CatalogRevisions = {
  readonly skills: number
  readonly mcp: number
}

type MutableSkillEntry = {
  skillId: string
  name: string
  source: SkillSource
  canonicalPath: string
  baseDirectory: string
  dev: string
  ino: string
  mtimeMs: number
  size: number
  contentHash: string
  description: string
  positiveText: string
  negativeText: string
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  trustGrade: SkillTrustGrade
  userInvocable: boolean
  disableModelInvocation: boolean
  bodyLines: number
  lintWarnings?: readonly SkillLintWarning[]
  collisions?: readonly SkillCollision[]
}

type MutableMcpServerEntry = {
  serverId: string
  name: string
  transport: 'http' | 'stdio'
  target: string
  enabled: boolean
  catalogId?: string
  revision: string
  serverInfoName?: string
  serverInfoVersion?: string
  protocolMode?: McpProtocolMode
  timeoutMs?: number
}

type MutableMcpToolEntry = {
  serverId: string
  toolName: string
  serverName: string
  namespace: string
  title?: string
  description: string
  positiveText: string
  negativeText: string
  paramNames: readonly string[]
  inputSchema: JsonObject
  schemaBytes: number
  annotations: McpToolAnnotations
  timeoutMs?: number
  protocolMode?: McpProtocolMode
  allowed: boolean
}

function splitDescriptionColumns(
  description: string,
  whenToUse?: string,
  whenNotToUse?: string,
  excludes?: readonly string[]
): DescriptionColumns {
  const sentences = description
    .normalize('NFKC')
    .split(/(?<=[.!?;。！？\n])\s+|[\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  const positiveParts: string[] = []
  const negativeParts: string[] = []
  for (const sentence of sentences) {
    const match = NEGATIVE_SPLIT_MARKER.exec(sentence)
    if (!match) {
      positiveParts.push(sentence)
      continue
    }
    if (match.index > 0) {
      const before = sentence
        .slice(0, match.index)
        .replace(/[,;，；—–\s(-]+$/, '')
        .trim()
      if (before) positiveParts.push(before)
    }
    negativeParts.push(sentence.slice(match.index).trim())
  }
  if (whenToUse?.trim()) positiveParts.push(whenToUse.trim())
  if (whenNotToUse?.trim()) negativeParts.push(whenNotToUse.trim())
  if (excludes?.length) negativeParts.push(excludes.join(' '))

  return {
    positiveText: positiveParts.join(' ').trim(),
    negativeText: negativeParts.join(' ').trim()
  }
}

/** Splits camelCase/snake_case tokens into space-separated FTS5-friendly text. */
function expandIdentifiersForFts(text: string): string {
  const normalized = text.normalize('NFKC')
  const expanded = normalized
    .replace(/[._/-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  return `${normalized} ${expanded}`.trim()
}

/** Converts arbitrary user search text into a safe FTS5 MATCH expression over positive columns. */
function buildFtsMatchQuery(
  query: string,
  columns: readonly string[],
  combinator: 'AND' | 'OR' = 'AND'
): string | null {
  const tokens = query
    .normalize('NFKC')
    .replace(/[._/-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
  if (!tokens || tokens.length === 0) return null
  const unique = [
    ...new Set(tokens.filter((token) => token.length >= 2 || /\p{Script=Han}/u.test(token)))
  ]
  if (unique.length === 0) return null
  const columnPrefix = `{${columns.join(' ')}} : `
  return unique
    .map((token) => `${columnPrefix}"${token.replaceAll('"', '""')}"*`)
    .join(` ${combinator} `)
}

function parseJsonOrUndefined<T>(raw: string | null, schema: z.ZodType<T>): T | undefined {
  if (!raw) return undefined
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function hydrateSkillRow(row: z.output<typeof SkillRowSchema>): StoredSkillEntry {
  const excludes = parseJsonOrUndefined(row.excludes_json, z.array(z.string()))
  const lintWarnings = parseJsonOrUndefined(row.lint_warnings_json, z.array(SkillLintWarningSchema))
  const collisions = parseJsonOrUndefined(row.collisions_json, z.array(SkillCollisionSchema))
  const tags = row.tags_text
    .split(/\s+/)
    .map((tag) => tag.trim())
    .filter(Boolean)

  const entry: MutableSkillEntry = {
    skillId: row.skill_id,
    name: row.name,
    source: row.source,
    canonicalPath: row.canonical_path,
    baseDirectory: row.base_directory,
    dev: row.dev,
    ino: row.ino,
    mtimeMs: row.mtime_ms,
    size: row.size,
    contentHash: row.content_hash,
    description: row.description,
    positiveText: row.positive_text,
    negativeText: row.negative_text,
    trustGrade: row.trust_grade,
    userInvocable: row.user_invocable === 1,
    disableModelInvocation: row.disable_model_invocation === 1,
    bodyLines: row.body_lines
  }
  if (row.when_to_use !== null) entry.whenToUse = row.when_to_use
  if (row.when_not_to_use !== null) entry.whenNotToUse = row.when_not_to_use
  if (excludes && excludes.length > 0) entry.excludes = excludes
  if (row.domain !== null) entry.domain = row.domain
  if (tags.length > 0) entry.tags = tags
  if (lintWarnings && lintWarnings.length > 0) entry.lintWarnings = lintWarnings
  if (collisions && collisions.length > 0) entry.collisions = collisions
  return entry
}

function hydrateMcpServerRow(row: z.output<typeof McpServerRowSchema>): StoredMcpServerEntry {
  const entry: MutableMcpServerEntry = {
    serverId: row.server_id,
    name: row.name,
    transport: row.transport,
    target: row.target,
    enabled: row.enabled === 1,
    revision: row.revision
  }
  if (row.catalog_id !== null) entry.catalogId = row.catalog_id
  if (row.server_info_name !== null) entry.serverInfoName = row.server_info_name
  if (row.server_info_version !== null) entry.serverInfoVersion = row.server_info_version
  if (row.protocol_mode !== null) entry.protocolMode = row.protocol_mode
  if (row.timeout_ms !== null) entry.timeoutMs = row.timeout_ms
  return entry
}

function hydrateMcpToolRow(row: z.output<typeof McpToolRowSchema>): StoredMcpToolEntry {
  const schemaParsed = JsonObjectSchema.safeParse(JSON.parse(row.input_schema_json))
  const inputSchema: JsonObject = schemaParsed.success ? schemaParsed.data : { type: 'object' }
  const annotationsParsed = McpToolAnnotationsSchema.safeParse(JSON.parse(row.annotations_json))
  const annotations: McpToolAnnotations = annotationsParsed.success
    ? annotationsParsed.data
    : {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
  const paramNames = row.param_names
    .split(/\s+/)
    .map((param) => param.trim())
    .filter(Boolean)

  const entry: MutableMcpToolEntry = {
    serverId: row.server_id,
    toolName: row.tool_name,
    serverName: row.server_name,
    namespace: row.namespace,
    description: row.description,
    positiveText: row.positive_text,
    negativeText: row.negative_text,
    paramNames,
    inputSchema,
    schemaBytes: row.schema_bytes,
    annotations,
    allowed: row.allowed === 1
  }
  if (row.title !== null) entry.title = row.title
  if (row.timeout_ms !== null) entry.timeoutMs = row.timeout_ms
  if (row.protocol_mode !== null) entry.protocolMode = row.protocol_mode
  return entry
}

/**
 * MVCC + FTS5 catalog index backing high-scale skills and MCP tool catalogs.
 * Revision watermarks (`catalog_revisions`) monotonically advance on every committed write.
 */
class CatalogStore {
  constructor(private readonly db: CatalogDatabase) {}

  getRevision(domain: CatalogDomain): number {
    const row = this.db.connection
      .prepare('SELECT rev FROM catalog_revisions WHERE domain = ?')
      .get(domain)
    const parsed = RevisionRowSchema.safeParse(row)
    return parsed.success ? parsed.data.rev : 0
  }

  getRevisions(): CatalogRevisions {
    const rows = this.db.connection.prepare('SELECT domain, rev FROM catalog_revisions').all()
    let skills = 0
    let mcp = 0
    for (const row of rows) {
      const parsed = RevisionPairRowSchema.safeParse(row)
      if (!parsed.success) continue
      if (parsed.data.domain === 'skills') skills = parsed.data.rev
      else mcp = parsed.data.rev
    }
    return { skills, mcp }
  }

  #bumpRevision(domain: CatalogDomain, now: number): number {
    this.db.connection
      .prepare('UPDATE catalog_revisions SET rev = rev + 1, updated_at = ? WHERE domain = ?')
      .run(now, domain)
    return this.getRevision(domain)
  }

  syncSkills(scopeKey: string, entries: readonly StoredSkillEntry[], now = Date.now()): number {
    return this.db.transaction(() => {
      const nextRev = this.#bumpRevision('skills', now)
      this.db.connection.prepare('DELETE FROM skill_entries WHERE scope_key = ?').run(scopeKey)
      this.db.connection.prepare('DELETE FROM skills_fts WHERE scope_key = ?').run(scopeKey)

      const insertEntry = this.db.connection.prepare(`
        INSERT INTO skill_entries (
          scope_key, skill_id, name, source, canonical_path, base_directory,
          dev, ino, mtime_ms, size, content_hash, description,
          positive_text, negative_text, when_to_use, when_not_to_use, excludes_json,
          domain, tags_text, trust_grade, user_invocable, disable_model_invocation,
          body_lines, lint_warnings_json, collisions_json, catalog_rev, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
      `)
      const insertFts = this.db.connection.prepare(`
        INSERT INTO skills_fts (scope_key, skill_id, name, positive_text, negative_text, tags_domain)
        VALUES (?, ?, ?, ?, ?, ?)
      `)

      for (const entry of entries) {
        const split = splitDescriptionColumns(
          entry.description,
          entry.whenToUse,
          entry.whenNotToUse,
          entry.excludes
        )
        const positiveText = entry.positiveText ?? split.positiveText
        const negativeText = entry.negativeText ?? split.negativeText
        const tagsText = (entry.tags ?? []).join(' ')
        const tagsDomain = [entry.domain ?? '', tagsText].filter(Boolean).join(' ')

        insertEntry.run(
          scopeKey,
          entry.skillId,
          entry.name,
          entry.source,
          entry.canonicalPath,
          entry.baseDirectory,
          entry.dev,
          entry.ino,
          entry.mtimeMs,
          entry.size,
          entry.contentHash,
          entry.description,
          positiveText,
          negativeText,
          entry.whenToUse ?? null,
          entry.whenNotToUse ?? null,
          entry.excludes?.length ? JSON.stringify(entry.excludes) : null,
          entry.domain ?? null,
          tagsText,
          entry.trustGrade,
          entry.userInvocable ? 1 : 0,
          entry.disableModelInvocation ? 1 : 0,
          entry.bodyLines,
          entry.lintWarnings?.length ? JSON.stringify(entry.lintWarnings) : null,
          entry.collisions?.length ? JSON.stringify(entry.collisions) : null,
          nextRev,
          now
        )
        insertFts.run(
          scopeKey,
          entry.skillId,
          expandIdentifiersForFts(entry.name),
          expandIdentifiersForFts(positiveText),
          expandIdentifiersForFts(negativeText),
          expandIdentifiersForFts(tagsDomain)
        )
      }
      return nextRev
    })
  }

  listSkills(scopeKey: string): StoredSkillEntry[] {
    const rows = this.db.connection
      .prepare('SELECT * FROM skill_entries WHERE scope_key = ? ORDER BY skill_id ASC')
      .all(scopeKey)
    return rows.map((row) => hydrateSkillRow(SkillRowSchema.parse(row)))
  }

  getSkillStatRecords(scopeKey: string): Map<string, SkillStatCacheRecord> {
    const map = new Map<string, SkillStatCacheRecord>()
    for (const entry of this.listSkills(scopeKey)) {
      map.set(entry.canonicalPath, {
        skillId: entry.skillId,
        canonicalPath: entry.canonicalPath,
        dev: entry.dev,
        ino: entry.ino,
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        contentHash: entry.contentHash
      })
    }
    return map
  }

  searchSkillsFts(
    scopeKey: string,
    query: string,
    options: SkillFtsSearchOptions = {}
  ): SkillFtsSearchHit[] {
    // Search ONLY positive columns (name, positive_text, tags_domain) so negative triggers never boost hits.
    const columns = ['name', 'positive_text', 'tags_domain'] as const
    const andQuery = buildFtsMatchQuery(query, columns, 'AND')
    if (!andQuery) return []
    const orQuery = buildFtsMatchQuery(query, columns, 'OR')
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)))

    const runQuery = (matchQuery: string): SkillFtsSearchHit[] => {
      const clauses = ['f.scope_key = ?', 'skills_fts MATCH ?']
      const params: Array<string | number> = [scopeKey, matchQuery]
      if (!options.includeDisabledModelInvocation) {
        clauses.push('e.disable_model_invocation = 0')
      }
      if (options.domain) {
        clauses.push('lower(e.domain) = lower(?)')
        params.push(options.domain)
      }
      if (options.trustGrade) {
        clauses.push('e.trust_grade = ?')
        params.push(options.trustGrade)
      }
      params.push(limit)

      const rows = this.db.connection
        .prepare(`
          SELECT e.*, bm25(skills_fts, 0.0, 0.0, 3.0, 1.0, 0.0, 2.0) AS bm25_rank
          FROM skills_fts f
          JOIN skill_entries e
            ON e.scope_key = f.scope_key AND e.skill_id = f.skill_id
          WHERE ${clauses.join(' AND ')}
          ORDER BY bm25_rank ASC, e.skill_id ASC
          LIMIT ?
        `)
        .all(...params)

      return rows.map((row) => {
        const parsed = SkillFtsRowSchema.parse(row)
        return {
          entry: hydrateSkillRow(parsed),
          bm25Rank: parsed.bm25_rank
        }
      })
    }

    const exactHits = runQuery(andQuery)
    if (exactHits.length > 0 || !orQuery || orQuery === andQuery) return exactHits
    return runQuery(orQuery)
  }

  syncMcpServer(
    server: StoredMcpServerEntry,
    tools: readonly StoredMcpToolEntry[],
    now = Date.now()
  ): number {
    return this.db.transaction(() => {
      const nextRev = this.#bumpRevision('mcp', now)
      this.db.connection
        .prepare(`
          INSERT INTO mcp_servers (
            server_id, name, transport, target, enabled, catalog_id, revision,
            server_info_name, server_info_version, protocol_mode, timeout_ms,
            catalog_rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(server_id) DO UPDATE SET
            name = excluded.name,
            transport = excluded.transport,
            target = excluded.target,
            enabled = excluded.enabled,
            catalog_id = excluded.catalog_id,
            revision = excluded.revision,
            server_info_name = excluded.server_info_name,
            server_info_version = excluded.server_info_version,
            protocol_mode = excluded.protocol_mode,
            timeout_ms = excluded.timeout_ms,
            catalog_rev = excluded.catalog_rev,
            updated_at = excluded.updated_at
        `)
        .run(
          server.serverId,
          server.name,
          server.transport,
          server.target,
          server.enabled ? 1 : 0,
          server.catalogId ?? null,
          server.revision,
          server.serverInfoName ?? null,
          server.serverInfoVersion ?? null,
          server.protocolMode ?? null,
          server.timeoutMs ?? null,
          nextRev,
          now
        )

      this.db.connection.prepare('DELETE FROM mcp_tools WHERE server_id = ?').run(server.serverId)
      this.db.connection
        .prepare('DELETE FROM mcp_tools_fts WHERE server_id = ?')
        .run(server.serverId)

      const insertTool = this.db.connection.prepare(`
        INSERT INTO mcp_tools (
          server_id, tool_name, server_name, namespace, title, description,
          positive_text, negative_text, param_names, input_schema_json,
          schema_bytes, annotations_json, timeout_ms, protocol_mode,
          allowed, catalog_rev, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertToolFts = this.db.connection.prepare(`
        INSERT INTO mcp_tools_fts (
          server_id, tool_key, tool_name, server_namespace, param_names, positive_text, negative_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)

      for (const tool of tools) {
        const split = splitDescriptionColumns(tool.description)
        const positiveText = tool.positiveText ?? split.positiveText
        const negativeText = tool.negativeText ?? split.negativeText
        const paramNamesText = tool.paramNames.join(' ')
        const serverNamespace = `${tool.serverName} ${tool.namespace} ${tool.title ?? ''}`.trim()

        insertTool.run(
          tool.serverId,
          tool.toolName,
          tool.serverName,
          tool.namespace,
          tool.title ?? null,
          tool.description,
          positiveText,
          negativeText,
          paramNamesText,
          JSON.stringify(tool.inputSchema),
          tool.schemaBytes,
          JSON.stringify(tool.annotations),
          tool.timeoutMs ?? server.timeoutMs ?? null,
          tool.protocolMode ?? server.protocolMode ?? null,
          tool.allowed ? 1 : 0,
          nextRev,
          now
        )
        insertToolFts.run(
          tool.serverId,
          tool.toolName,
          expandIdentifiersForFts(tool.toolName),
          expandIdentifiersForFts(serverNamespace),
          expandIdentifiersForFts(paramNamesText),
          expandIdentifiersForFts(positiveText),
          expandIdentifiersForFts(negativeText)
        )
      }
      return nextRev
    })
  }

  removeMcpServer(serverId: string, now = Date.now()): number {
    return this.db.transaction(() => {
      this.db.connection.prepare('DELETE FROM mcp_tools_fts WHERE server_id = ?').run(serverId)
      this.db.connection.prepare('DELETE FROM mcp_servers WHERE server_id = ?').run(serverId)
      return this.#bumpRevision('mcp', now)
    })
  }

  getServerProtocolMode(serverId: string, revision: string): McpProtocolMode | undefined {
    const row = this.db.connection
      .prepare('SELECT protocol_mode FROM mcp_servers WHERE server_id = ? AND revision = ?')
      .get(serverId, revision)
    const parsed = ProtocolRowSchema.safeParse(row)
    return parsed.success ? (parsed.data.protocol_mode ?? undefined) : undefined
  }

  setServerProtocolMode(
    serverId: string,
    revision: string,
    mode: McpProtocolMode,
    now = Date.now()
  ): void {
    this.db.transaction(() => {
      this.db.connection
        .prepare(
          'UPDATE mcp_servers SET protocol_mode = ?, updated_at = ? WHERE server_id = ? AND revision = ?'
        )
        .run(mode, now, serverId, revision)
      this.db.connection
        .prepare('UPDATE mcp_tools SET protocol_mode = ?, updated_at = ? WHERE server_id = ?')
        .run(mode, now, serverId)
    })
  }

  listMcpServers(): StoredMcpServerEntry[] {
    const rows = this.db.connection
      .prepare('SELECT * FROM mcp_servers ORDER BY name ASC, server_id ASC')
      .all()
    return rows.map((row) => hydrateMcpServerRow(McpServerRowSchema.parse(row)))
  }

  listMcpTools(options: { serverId?: string; onlyAllowed?: boolean } = {}): StoredMcpToolEntry[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options.serverId) {
      clauses.push('server_id = ?')
      params.push(options.serverId)
    }
    if (options.onlyAllowed) {
      clauses.push('allowed = 1')
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.connection
      .prepare(`SELECT * FROM mcp_tools ${where} ORDER BY server_name ASC, tool_name ASC`)
      .all(...params)
    return rows.map((row) => hydrateMcpToolRow(McpToolRowSchema.parse(row)))
  }

  searchMcpToolsFts(query: string, options: McpToolFtsSearchOptions = {}): McpToolFtsSearchHit[] {
    // Search positive columns only (tool_name, server_namespace, param_names, positive_text).
    const columns = ['tool_name', 'server_namespace', 'param_names', 'positive_text'] as const
    const andQuery = buildFtsMatchQuery(query, columns, 'AND')
    if (!andQuery) return []
    const orQuery = buildFtsMatchQuery(query, columns, 'OR')
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)))

    const runQuery = (matchQuery: string): McpToolFtsSearchHit[] => {
      const clauses = ['mcp_tools_fts MATCH ?']
      const params: Array<string | number> = [matchQuery]
      if (options.onlyAllowed !== false) {
        clauses.push('t.allowed = 1')
      }
      if (options.serverId) {
        clauses.push('t.server_id = ?')
        params.push(options.serverId)
      }
      if (options.namespace) {
        clauses.push('lower(t.namespace) = lower(?)')
        params.push(options.namespace)
      }
      params.push(limit)

      const rows = this.db.connection
        .prepare(`
          SELECT t.*, bm25(mcp_tools_fts, 0.0, 0.0, 3.0, 2.0, 2.5, 1.0, 0.0) AS bm25_rank
          FROM mcp_tools_fts f
          JOIN mcp_tools t
            ON t.server_id = f.server_id AND t.tool_name = f.tool_key
          WHERE ${clauses.join(' AND ')}
          ORDER BY bm25_rank ASC, t.tool_name ASC
          LIMIT ?
        `)
        .all(...params)

      return rows.map((row) => {
        const parsed = McpToolFtsRowSchema.parse(row)
        return {
          entry: hydrateMcpToolRow(parsed),
          bm25Rank: parsed.bm25_rank
        }
      })
    }

    const exactHits = runQuery(andQuery)
    if (exactHits.length > 0 || !orQuery || orQuery === andQuery) return exactHits
    return runQuery(orQuery)
  }
}

export { CatalogStore }
export type {
  CatalogDomain,
  McpProtocolMode,
  McpToolFtsSearchHit,
  McpToolFtsSearchOptions,
  SkillFtsSearchHit,
  SkillFtsSearchOptions,
  SkillStatCacheRecord,
  StoredMcpServerEntry,
  StoredMcpToolEntry,
  StoredSkillEntry
}
