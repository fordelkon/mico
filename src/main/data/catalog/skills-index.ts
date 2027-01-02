import type { SkillCollision, SkillLintWarning, SkillSource, SkillTrustGrade } from '@mico/protocol'
import {
  SkillCollisionSchema,
  SkillLintWarningSchema,
  SkillSourceSchema,
  SkillTrustGradeSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

import {
  buildFtsMatchQuery,
  expandIdentifiersForFts,
  parseJsonOrUndefined,
  splitDescriptionColumns
} from './catalog-fts'
import type { CatalogDatabase } from './database'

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

/** SQLite + FTS5 index for workspace and global skills scoped by `scope_key`. */
class SkillsIndex {
  constructor(
    private readonly db: CatalogDatabase,
    private readonly bumpRevision: (now: number) => number
  ) {}

  syncSkills(scopeKey: string, entries: readonly StoredSkillEntry[], now = Date.now()): number {
    return this.db.transaction(() => {
      const nextRev = this.bumpRevision(now)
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
}

export { SkillsIndex }
export type { SkillFtsSearchHit, SkillFtsSearchOptions, SkillStatCacheRecord, StoredSkillEntry }
