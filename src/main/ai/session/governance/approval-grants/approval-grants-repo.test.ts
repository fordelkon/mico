import { ApprovalGrantSchema } from '@mico/protocol/schemas'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createSessionStore,
  removeTemporaryPaths,
  TEST_PROFILE
} from '../../__tests__/test-helpers'
import { formatBashToken, tokenizeBashPrefix } from './matcher'
import { toProtocolApprovalGrant } from './store'

const DIGEST_V1 = 'a'.repeat(64)
const DIGEST_V2 = 'b'.repeat(64)

describe('ApprovalGrantsRepo', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user creates an active grant twice when upserting the same key, then idempotency preserves id and records audits', async () => {
    let clock = 10_000
    let seq = 0
    const { database, runtime } = await createSessionStore({
      createId: () => `id-${++seq}`,
      now: () => (clock += 100)
    })
    const session = runtime.createSession({
      title: 'Grants',
      defaultProfile: TEST_PROFILE,
      projectId: 'proj-1',
      cwd: '/repo/app'
    })

    const first = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      branchId: 'main',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:query',
      schemaDigest: DIGEST_V1,
      label: 'Allow query',
      expiresAt: 50_000
    })

    const second = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      branchId: 'main',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:query',
      schemaDigest: DIGEST_V1,
      label: 'Allow query (extended)',
      expiresAt: 80_000
    })

    expect(second.id).toBe(first.id)
    expect(second.createdAt).toBe(first.createdAt)
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt)
    expect(second.label).toBe('Allow query (extended)')
    expect(second.expiresAt).toBe(80_000)

    const protocolGrant = toProtocolApprovalGrant(second)
    expect(ApprovalGrantSchema.parse(protocolGrant)).toEqual({
      id: first.id,
      scope: 'session',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:query',
      schemaDigest: DIGEST_V1,
      createdAt: first.createdAt,
      expiresAt: 80_000,
      sessionId: session.id
    })

    const auditActions = database.connection
      .prepare<[], { action: string; target_id: string | null }>(
        "SELECT action, target_id FROM audit_journal WHERE action = 'approval_grant_created' ORDER BY rowid ASC"
      )
      .all()
    expect(auditActions).toEqual([
      { action: 'approval_grant_created', target_id: first.id },
      { action: 'approval_grant_created', target_id: first.id }
    ])

    // Scope constraint errors fail closed before persisting.
    expect(() =>
      runtime.approvalGrants.createGrant({
        scope: 'session',
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test'
      })
    ).toThrow(/sessionId/i)
    expect(() =>
      runtime.approvalGrants.createGrant({
        scope: 'workspace',
        matcherKind: 'file_dir',
        matcherValue: 'src'
      })
    ).toThrow(/projectId/i)
    expect(() =>
      runtime.approvalGrants.createGrant({
        scope: 'workspace',
        sessionId: session.id,
        projectId: 'proj-1',
        matcherKind: 'file_dir',
        matcherValue: 'src'
      })
    ).toThrow(/sessionId/i)
    expect(() =>
      runtime.approvalGrants.createGrant({
        scope: 'global',
        projectId: 'proj-1',
        matcherKind: 'network_domain',
        matcherValue: 'example.com'
      })
    ).toThrow(/global/i)
  })

  it('user matches grants across scopes when schema digests match or drift, then narrowest scope wins and drift fails closed', async () => {
    let clock = 1_000
    const { runtime } = await createSessionStore({ now: () => (clock += 50) })
    const session = runtime.createSession({
      title: 'Scope Precedence',
      defaultProfile: TEST_PROFILE,
      projectId: 'proj-a',
      cwd: '/repo/a'
    })

    const globalGrant = runtime.approvalGrants.createGrant({
      scope: 'global',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:fetch',
      schemaDigest: DIGEST_V1
    })
    const workspaceGrant = runtime.approvalGrants.createGrant({
      scope: 'workspace',
      projectId: 'proj-a',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:fetch',
      schemaDigest: DIGEST_V1
    })
    const sessionGrant = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:fetch',
      schemaDigest: DIGEST_V1
    })
    const turnGrant = runtime.approvalGrants.createGrant({
      scope: 'turn',
      sessionId: session.id,
      branchId: 'main',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv-1:fetch',
      schemaDigest: DIGEST_V1
    })

    const baseLookup = {
      sessionId: session.id,
      branchId: 'main',
      projectId: 'proj-a',
      matcherKind: 'mcp_tool' as const,
      matcherValue: 'srv-1:fetch',
      schemaDigest: DIGEST_V1
    }

    // Narrowest scope precedence: turn -> session -> workspace -> global.
    expect(runtime.approvalGrants.findMatchingGrant(baseLookup)?.id).toBe(turnGrant.id)
    // Wrong branch skips branch-pinned turn grant and falls back to session grant.
    expect(
      runtime.approvalGrants.findMatchingGrant({ ...baseLookup, branchId: 'fork-1' })?.id
    ).toBe(sessionGrant.id)

    runtime.approvalGrants.revokeGrant(turnGrant.id)
    expect(runtime.approvalGrants.findMatchingGrant(baseLookup)?.id).toBe(sessionGrant.id)

    runtime.approvalGrants.revokeGrant(sessionGrant.id)
    expect(runtime.approvalGrants.findMatchingGrant(baseLookup)?.id).toBe(workspaceGrant.id)

    runtime.approvalGrants.revokeGrant(workspaceGrant.id)
    expect(runtime.approvalGrants.findMatchingGrant(baseLookup)?.id).toBe(globalGrant.id)

    // Schema drift or missing digest fails closed immediately.
    expect(
      runtime.approvalGrants.findMatchingGrant({ ...baseLookup, schemaDigest: DIGEST_V2 })
    ).toBeNull()
    expect(runtime.approvalGrants.findMatchingGrant({ ...baseLookup, schemaDigest: '' })).toBeNull()
  })

  it('user checks file_dir and bash_prefix grants when matching paths or commands, then containment and token prefixes enforce boundaries', async () => {
    const { runtime } = await createSessionStore({ now: () => 5_000 })
    const session = runtime.createSession({
      title: 'Matcher Boundaries',
      defaultProfile: TEST_PROFILE,
      projectId: 'proj-b',
      cwd: '/repo/work'
    })

    const dirGrant = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'file_dir',
      matcherValue: '/repo/work/src/',
      canonicalCwd: '/repo/work'
    })
    const nestedDirGrant = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'file_dir',
      matcherValue: '/repo/work/src/deep',
      canonicalCwd: '/repo/work'
    })
    const bashGrant = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'bash_prefix',
      matcherValue: '  pnpm   test  ',
      canonicalCwd: '/repo/work'
    })

    expect(dirGrant.matcherValue).toBe('/repo/work/src')
    expect(bashGrant.matcherValue).toBe('pnpm test')

    // Canonical directory containment matches self and descendants, preferring deeper dir.
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src',
        canonicalCwd: '/repo/work'
      })?.id
    ).toBe(dirGrant.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src/index.ts',
        canonicalCwd: '/repo/work'
      })?.id
    ).toBe(dirGrant.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src/deep/file.ts',
        canonicalCwd: '/repo/work'
      })?.id
    ).toBe(nestedDirGrant.id)

    // Sibling prefix, path traversal, and wrong cwd fail closed.
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src-other/index.ts',
        canonicalCwd: '/repo/work'
      })
    ).toBeNull()
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src/../.env',
        canonicalCwd: '/repo/work'
      })
    ).toBeNull()
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'file_dir',
        matcherValue: '/repo/work/src/index.ts',
        canonicalCwd: '/repo/other'
      })
    ).toBeNull()

    // Bash token prefix-array matching allows additional args and blocks bypasses.
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test',
        canonicalCwd: '/repo/work'
      })?.id
    ).toBe(bashGrant.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test src/app.test.ts --reporter verbose',
        canonicalCwd: '/repo/work'
      })?.id
    ).toBe(bashGrant.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm testing',
        canonicalCwd: '/repo/work'
      })
    ).toBeNull()
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test && rm -rf /',
        canonicalCwd: '/repo/work'
      })
    ).toBeNull()
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'NODE_OPTIONS=--inspect pnpm test',
        canonicalCwd: '/repo/work'
      })
    ).toBeNull()
    expect(() =>
      runtime.approvalGrants.createGrant({
        scope: 'session',
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test; echo hi'
      })
    ).toThrow(/shell operators/i)
  })

  it('user tracks grant usage, expiry, and revocation when managing lifecycle, then queries and audits stay accurate', async () => {
    let clock = 10_000
    const { database, runtime } = await createSessionStore({ now: () => clock })
    const session = runtime.createSession({
      title: 'Lifecycle',
      defaultProfile: TEST_PROFILE,
      projectId: 'proj-life',
      cwd: '/repo/life'
    })

    const mcpOld = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'mcp_tool',
      matcherValue: 'srv:write',
      schemaDigest: DIGEST_V1
    })
    const mcpCurrent = runtime.approvalGrants.createGrant({
      scope: 'workspace',
      projectId: 'proj-life',
      matcherKind: 'mcp_tool',
      matcherValue: 'srv:write',
      schemaDigest: DIGEST_V2
    })
    const shortLived = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'network_domain',
      matcherValue: 'API.Example.COM',
      expiresAt: 15_000
    })

    const afterUse = runtime.approvalGrants.recordUse(mcpOld.id, 12_000)
    expect(afterUse?.useCount).toBe(1)
    expect(afterUse?.lastUsedAt).toBe(12_000)

    // Schema drift revokes only grants whose digest disagrees with currentSchemaDigest.
    expect(
      runtime.approvalGrants.revokeBySchemaDrift('mcp_tool', 'srv:write', DIGEST_V2, 13_000)
    ).toBe(1)
    expect(runtime.approvalGrants.getGrant(mcpOld.id)).toMatchObject({
      revokedAt: 13_000,
      revokedReason: 'schema_drift'
    })
    expect(runtime.approvalGrants.getGrant(mcpCurrent.id)?.revokedAt).toBeNull()
    expect(runtime.approvalGrants.recordUse(mcpOld.id, 13_500)).toBeNull()

    // Expiry revokes grants whose expires_at <= now and excludes them from default listings.
    clock = 15_000
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'network_domain',
        matcherValue: 'api.example.com'
      })
    ).toBeNull()
    expect(runtime.approvalGrants.listGrants({ sessionId: session.id })).toEqual([])
    expect(runtime.approvalGrants.expireStale(15_000)).toBe(1)
    expect(runtime.approvalGrants.getGrant(shortLived.id)).toMatchObject({
      revokedAt: 15_000,
      revokedReason: 'expired'
    })
    expect(
      runtime.approvalGrants.listGrants({
        sessionId: session.id,
        includeExpired: true,
        includeRevoked: true
      })
    ).toHaveLength(2)

    // Re-creating a previously expired or revoked grant succeeds cleanly with a new row.
    const regranted = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'network_domain',
      matcherValue: 'api.example.com',
      expiresAt: 30_000
    })
    expect(regranted.id).not.toBe(shortLived.id)
    expect(regranted.matcherValue).toBe('api.example.com')

    expect(
      runtime.approvalGrants.revokeAllGrants({
        projectId: 'proj-life',
        reason: 'workspace_reset',
        now: 16_000
      })
    ).toBe(1)
    expect(runtime.approvalGrants.getGrant(mcpCurrent.id)?.revokedReason).toBe('workspace_reset')

    const auditSummary = database.connection
      .prepare<[], { action: string; count: number }>(
        `SELECT action, COUNT(*) AS count
         FROM audit_journal
         WHERE action IN ('approval_grant_created', 'approval_grant_revoked', 'approval_grant_expired')
         GROUP BY action
         ORDER BY action ASC`
      )
      .all()
    expect(auditSummary).toEqual([
      { action: 'approval_grant_created', count: 4 },
      { action: 'approval_grant_expired', count: 1 },
      { action: 'approval_grant_revoked', count: 2 }
    ])
  })

  it('user updates session sandbox and approval modes when managing sessions, then modes persist across queries and record audits', async () => {
    let clock = 20_000
    const { database, runtime } = await createSessionStore({ now: () => (clock += 100) })

    const created = runtime.createSession({
      title: 'Modes Session',
      defaultProfile: TEST_PROFILE
    })
    expect(created.sandboxMode).toBe('workspace-write')
    expect(created.approvalMode).toBe('ask')
    expect(runtime.loadSession(created.id)).toMatchObject({
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
    expect(runtime.listSessions()[0]).toMatchObject({
      id: created.id,
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })

    const updated = runtime.updateExecutionModes(created.id, {
      sandboxMode: 'read-only',
      approvalMode: 'plan'
    })
    expect(updated.sandboxMode).toBe('read-only')
    expect(updated.approvalMode).toBe('plan')
    expect(runtime.loadSession(created.id)).toMatchObject({
      sandboxMode: 'read-only',
      approvalMode: 'plan'
    })

    // Partial update preserves the untouched execution mode.
    const partial = runtime.updateExecutionModes(created.id, { approvalMode: 'dont-ask' })
    expect(partial.sandboxMode).toBe('read-only')
    expect(partial.approvalMode).toBe('dont-ask')

    const auditRows = database.connection
      .prepare<[], { action: string; details_json: string }>(
        "SELECT action, details_json FROM audit_journal WHERE action = 'session_modes_updated' ORDER BY rowid ASC"
      )
      .all()
    expect(auditRows).toHaveLength(2)
    expect(JSON.parse(auditRows[0]?.details_json ?? '{}')).toEqual({
      approvalMode: 'plan',
      previousApprovalMode: 'ask',
      previousSandboxMode: 'workspace-write',
      sandboxMode: 'read-only'
    })
    expect(JSON.parse(auditRows[1]?.details_json ?? '{}')).toEqual({
      approvalMode: 'dont-ask',
      previousApprovalMode: 'plan',
      previousSandboxMode: 'read-only',
      sandboxMode: 'read-only'
    })
  })

  it('user grants escaped bash prefixes when matching commands, then cache stays coherent', async () => {
    let clock = 30_000
    const { runtime } = await createSessionStore({ now: () => clock })
    const session = runtime.createSession({
      title: 'Bash Escapes & Cache',
      defaultProfile: TEST_PROFILE,
      projectId: 'proj-cache',
      cwd: '/repo/cache'
    })

    // Escaped \$ and \` inside double quotes produce literal characters in POSIX sh,
    // whereas unescaped $ or ` inside double quotes fail closed.
    expect(tokenizeBashPrefix('echo "\\$HOME" "\\`literal\\`"')).toEqual([
      'echo',
      '$HOME',
      '`literal`'
    ])
    expect(tokenizeBashPrefix('echo "$HOME"')).toBeNull()
    expect(tokenizeBashPrefix('echo "`id`"')).toBeNull()

    // Tokens containing both single quotes and `$` or backticks use POSIX single-quote
    // escaping ('...'\\''...') and round-trip cleanly through tokenizeBashPrefix.
    for (const token of ["arg'$literal", "arg'`cmd`", "'$HOME'", "it's $HOME and `id`"]) {
      const formatted = formatBashToken(token)
      expect(formatted).toBe(`'${token.replaceAll("'", "'\\''")}'`)
      expect(tokenizeBashPrefix(`echo ${formatted}`)).toEqual(['echo', token])
    }

    const literalDollarGrant = runtime.approvalGrants.createGrant({
      scope: 'session',
      sessionId: session.id,
      matcherKind: 'bash_prefix',
      matcherValue: `python3 -c 'print("ok")' "arg'\\$literal"`
    })
    expect(literalDollarGrant.matcherValue).toBe(`python3 -c 'print("ok")' 'arg'\\''$literal'`)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: `python3 -c 'print("ok")' "arg'\\$literal" --verbose`
      })?.id
    ).toBe(literalDollarGrant.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: `python3 -c 'print("ok")' 'arg'\\''$literal' --verbose`
      })?.id
    ).toBe(literalDollarGrant.id)

    // Generational cache synchronizes updatedAt/useCount on recordUse and invalidates on expiry/revocation.
    const used = runtime.approvalGrants.recordUse(literalDollarGrant.id, 31_000)
    expect(used?.useCount).toBe(1)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        sessionId: session.id,
        matcherKind: 'bash_prefix',
        matcherValue: `python3 -c 'print("ok")' "arg'\\$literal"`
      })?.useCount
    ).toBe(1)

    const expiring = runtime.approvalGrants.createGrant({
      scope: 'workspace',
      projectId: 'proj-cache',
      matcherKind: 'network_domain',
      matcherValue: 'cache.example.com',
      expiresAt: 35_000
    })
    expect(
      runtime.approvalGrants.findMatchingGrant({
        projectId: 'proj-cache',
        matcherKind: 'network_domain',
        matcherValue: 'cache.example.com',
        now: 34_999
      })?.id
    ).toBe(expiring.id)
    expect(
      runtime.approvalGrants.findMatchingGrant({
        projectId: 'proj-cache',
        matcherKind: 'network_domain',
        matcherValue: 'cache.example.com',
        now: 35_000
      })
    ).toBeNull()
  })
})
