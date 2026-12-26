import { randomUUID } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogStore } from './catalog-store'
import { CatalogDatabase } from './database'

let db: CatalogDatabase
let store: CatalogStore

beforeEach(async () => {
  db = new CatalogDatabase({ getUserDataPath: () => ':memory:' })
  await db.initialize()
  store = new CatalogStore(db)
})

afterEach(() => {
  db.close()
})

describe('CatalogStore SQLite MVCC + FTS5', () => {
  it('user syncs skills when indexing a workspace, then MVCC revisions advance and FTS5 searches positive columns only', () => {
    expect(store.getRevisions()).toEqual({ skills: 0, mcp: 0 })

    const rev1 = store.syncSkills(
      'project-1',
      [
        {
          skillId: 'project-agents:css-anim',
          name: 'css-anim',
          source: 'project-agents',
          canonicalPath: '/repo/.agents/skills/css-anim/SKILL.md',
          baseDirectory: '/repo/.agents/skills/css-anim',
          dev: '1',
          ino: '100',
          mtimeMs: 1000,
          size: 256,
          contentHash: 'hash-css',
          description:
            'Build CSS animation transitions. Do not use for SQL database migrations — use db-audit instead.',
          domain: 'frontend',
          tags: ['css', 'animation'],
          trustGrade: 'SAFE',
          userInvocable: true,
          disableModelInvocation: false,
          bodyLines: 40
        },
        {
          skillId: 'project-agents:db-audit',
          name: 'db-audit',
          source: 'project-agents',
          canonicalPath: '/repo/.agents/skills/db-audit/SKILL.md',
          baseDirectory: '/repo/.agents/skills/db-audit',
          dev: '1',
          ino: '101',
          mtimeMs: 1001,
          size: 312,
          contentHash: 'hash-db',
          description: 'Audit SQL database migrations safely.',
          domain: 'database',
          tags: ['sql', 'migrations'],
          trustGrade: 'SAFE',
          userInvocable: true,
          disableModelInvocation: false,
          bodyLines: 25
        },
        {
          skillId: 'project-agents:manual-sql',
          name: 'manual-sql',
          source: 'project-agents',
          canonicalPath: '/repo/.agents/skills/manual-sql/SKILL.md',
          baseDirectory: '/repo/.agents/skills/manual-sql',
          dev: '1',
          ino: '102',
          mtimeMs: 1002,
          size: 128,
          contentHash: 'hash-manual',
          description: 'Manual SQL reset.',
          domain: 'database',
          trustGrade: 'REJECT',
          userInvocable: true,
          disableModelInvocation: true,
          bodyLines: 12
        }
      ],
      1_700_000_000_000
    )

    expect(rev1).toBe(1)
    expect(store.getRevision('skills')).toBe(1)
    expect(store.listSkills('project-1')).toHaveLength(3)
    expect(
      store.getSkillStatRecords('project-1').get('/repo/.agents/skills/db-audit/SKILL.md')
    ).toMatchObject({
      dev: '1',
      ino: '101',
      contentHash: 'hash-db'
    })

    // FTS5 searches positive columns only: css-anim excluded SQL via negative clause, manual-sql is disabled.
    const hits = store.searchSkillsFts('project-1', 'SQL migrations')
    expect(hits.map((hit) => hit.entry.skillId)).toEqual(['project-agents:db-audit'])

    // Punctuation/FTS operators never throw syntax errors.
    const safeHits = store.searchSkillsFts('project-1', '"sql": (migrations) NOT *')
    expect(safeHits.map((hit) => hit.entry.skillId)).toEqual(['project-agents:db-audit'])

    const frontendHits = store.searchSkillsFts('project-1', 'css', { domain: 'frontend' })
    expect(frontendHits.map((hit) => hit.entry.skillId)).toEqual(['project-agents:css-anim'])
  })

  it('user syncs and removes MCP servers when managing catalogs, then FTS5, protocol mode, and cascades stay consistent', () => {
    const serverId = randomUUID()
    const revision = randomUUID()
    const rev1 = store.syncMcpServer(
      {
        serverId,
        name: 'GitHub',
        transport: 'stdio',
        target: '["npx","github-mcp"]',
        enabled: true,
        catalogId: randomUUID(),
        revision,
        serverInfoName: 'github-mcp',
        serverInfoVersion: '2.1.0',
        protocolMode: 'legacy',
        timeoutMs: 45_000
      },
      [
        {
          serverId,
          toolName: 'issue',
          serverName: 'GitHub',
          namespace: 'github',
          title: 'Get Issue',
          description: 'Fetch a single issue by number.',
          paramNames: ['repo', 'issueNumber'],
          inputSchema: {
            type: 'object',
            properties: { repo: { type: 'string' }, issueNumber: { type: 'integer' } }
          },
          schemaBytes: 120,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true
          },
          timeoutMs: 15_000,
          protocolMode: 'legacy',
          allowed: true
        },
        {
          serverId,
          toolName: 'issue_create',
          serverName: 'GitHub',
          namespace: 'github',
          title: 'Create Issue',
          description: 'Create a new issue in a repository.',
          paramNames: ['repo', 'title', 'body'],
          inputSchema: {
            type: 'object',
            properties: { repo: { type: 'string' }, title: { type: 'string' } }
          },
          schemaBytes: 135,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true
          },
          allowed: true
        }
      ],
      1_700_000_000_000
    )

    expect(rev1).toBe(1)
    expect(store.getServerProtocolMode(serverId, revision)).toBe('legacy')
    expect(store.getServerProtocolMode(serverId, randomUUID())).toBeUndefined()

    store.setServerProtocolMode(serverId, revision, 'modern', 1_700_000_001_000)
    expect(store.getServerProtocolMode(serverId, revision)).toBe('modern')

    const hits = store.searchMcpToolsFts('issueNumber', { namespace: 'github' })
    expect(hits.map((hit) => hit.entry.toolName)).toEqual(['issue'])
    expect(hits[0]?.entry.annotations.readOnlyHint).toBe(true)
    expect(hits[0]?.entry.timeoutMs).toBe(15_000)

    const rev2 = store.removeMcpServer(serverId, 1_700_000_002_000)
    expect(rev2).toBe(2)
    expect(store.listMcpServers()).toEqual([])
    expect(store.listMcpTools()).toEqual([])
    expect(store.searchMcpToolsFts('issue')).toEqual([])
  })

  it('user initializes the catalog database when no path provider is supplied, then initialization rejects explicitly', async () => {
    const unconfigured = new CatalogDatabase()
    await expect(unconfigured.initialize()).rejects.toThrow(
      'Catalog database requires getUserDataPath to be supplied.'
    )
  })
})
