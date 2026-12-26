import * as z from 'zod'

import type { CatalogDatabase } from './database'
import {
  McpIndex,
  type McpProtocolMode,
  type McpToolFtsSearchHit,
  type McpToolFtsSearchOptions,
  type StoredMcpServerEntry,
  type StoredMcpToolEntry
} from './mcp-index'
import {
  SkillsIndex,
  type SkillFtsSearchHit,
  type SkillFtsSearchOptions,
  type SkillStatCacheRecord,
  type StoredSkillEntry
} from './skills-index'

type CatalogDomain = 'skills' | 'mcp'

type CatalogRevisions = {
  readonly skills: number
  readonly mcp: number
}

const RevisionRowSchema = z.object({ rev: z.number().int().nonnegative() })
const RevisionPairRowSchema = z.object({
  domain: z.enum(['skills', 'mcp']),
  rev: z.number().int().nonnegative()
})

/**
 * MVCC + FTS5 catalog index backing high-scale skills and MCP tool catalogs.
 * Revision watermarks (`catalog_revisions`) monotonically advance on every committed write.
 */
class CatalogStore {
  readonly #skills: SkillsIndex
  readonly #mcp: McpIndex

  constructor(private readonly db: CatalogDatabase) {
    this.#skills = new SkillsIndex(db, (now) => this.#bumpRevision('skills', now))
    this.#mcp = new McpIndex(db, (now) => this.#bumpRevision('mcp', now))
  }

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
    return this.#skills.syncSkills(scopeKey, entries, now)
  }

  listSkills(scopeKey: string): StoredSkillEntry[] {
    return this.#skills.listSkills(scopeKey)
  }

  getSkillStatRecords(scopeKey: string): Map<string, SkillStatCacheRecord> {
    return this.#skills.getSkillStatRecords(scopeKey)
  }

  searchSkillsFts(
    scopeKey: string,
    query: string,
    options: SkillFtsSearchOptions = {}
  ): SkillFtsSearchHit[] {
    return this.#skills.searchSkillsFts(scopeKey, query, options)
  }

  syncMcpServer(
    server: StoredMcpServerEntry,
    tools: readonly StoredMcpToolEntry[],
    now = Date.now()
  ): number {
    return this.#mcp.syncMcpServer(server, tools, now)
  }

  removeMcpServer(serverId: string, now = Date.now()): number {
    return this.#mcp.removeMcpServer(serverId, now)
  }

  getServerProtocolMode(serverId: string, revision: string): McpProtocolMode | undefined {
    return this.#mcp.getServerProtocolMode(serverId, revision)
  }

  setServerProtocolMode(
    serverId: string,
    revision: string,
    mode: McpProtocolMode,
    now = Date.now()
  ): void {
    this.#mcp.setServerProtocolMode(serverId, revision, mode, now)
  }

  listMcpServers(): StoredMcpServerEntry[] {
    return this.#mcp.listMcpServers()
  }

  listMcpTools(options: { serverId?: string; onlyAllowed?: boolean } = {}): StoredMcpToolEntry[] {
    return this.#mcp.listMcpTools(options)
  }

  searchMcpToolsFts(query: string, options: McpToolFtsSearchOptions = {}): McpToolFtsSearchHit[] {
    return this.#mcp.searchMcpToolsFts(query, options)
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
