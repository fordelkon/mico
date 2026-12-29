import { posix } from 'node:path'

import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  type ApprovalGrant,
  type ApprovalGrantMatcherKind,
  type ApprovalGrantScope
} from '@mico/protocol'
import type { SessionEventLog } from '../journal/event-log'

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//
const VALID_SCOPES = new Set<string>(APPROVAL_GRANT_SCOPES)
const VALID_MATCHERS = new Set<string>(APPROVAL_GRANT_MATCHERS)

const SCOPE_PRECEDENCE = {
  turn: 0,
  session: 1,
  workspace: 2,
  global: 3
} as const satisfies Readonly<Record<ApprovalGrantScope, number>>

type ApprovalGrantRow = {
  id: string
  scope: ApprovalGrantScope
  session_id: string | null
  branch_id: string | null
  project_id: string | null
  matcher_kind: ApprovalGrantMatcherKind
  matcher_value: string
  canonical_cwd: string | null
  schema_digest: string
  label: string | null
  created_by: string
  created_tx: number
  updated_tx: number
  created_at: number
  updated_at: number
  expires_at: number | null
  last_used_at: number | null
  use_count: number
  revoked_at: number | null
  revoked_reason: string | null
}

type ApprovalGrantRecord = {
  id: string
  scope: ApprovalGrantScope
  sessionId: string | null
  branchId: string | null
  projectId: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd: string | null
  schemaDigest: string
  label: string | null
  createdBy: string
  createdTx: number
  updatedTx: number
  createdAt: number
  updatedAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  useCount: number
  revokedAt: number | null
  revokedReason: string | null
}

type CreateApprovalGrantInput = {
  id?: string
  scope: ApprovalGrantScope
  sessionId?: string | null
  branchId?: string | null
  projectId?: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd?: string | null
  schemaDigest?: string | null
  label?: string | null
  createdBy?: string
  expiresAt?: number | null
  now?: number
}

type FindMatchingApprovalGrantInput = {
  sessionId?: string | null
  branchId?: string | null
  projectId?: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd?: string | null
  schemaDigest?: string
  now?: number
}

type ListApprovalGrantsOptions = {
  sessionId?: string
  branchId?: string
  projectId?: string
  scope?: ApprovalGrantScope
  includeExpired?: boolean
  includeRevoked?: boolean
  now?: number
}

type RevokeAllApprovalGrantsInput = {
  sessionId?: string
  branchId?: string
  projectId?: string
  scope?: ApprovalGrantScope
  reason?: string
  now?: number
}

interface ApprovalGrantsRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
}

/**
 * Parses a single simple shell command into normalized argv tokens.
 * Returns `null` (fail-closed) for compound operators, pipelines, redirections,
 * subshells, substitutions, newlines, unterminated quotes, or leading env overrides.
 */
function tokenizeBashPrefix(command: string): readonly string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens: string[] = []
  let index = 0

  while (index < trimmed.length) {
    while (index < trimmed.length && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index += 1
    }
    if (index >= trimmed.length) break

    let word = ''
    let hadQuoted = false
    while (index < trimmed.length) {
      const ch = trimmed[index]
      if (ch === ' ' || ch === '\t') break
      if (
        ch === '|' ||
        ch === '&' ||
        ch === ';' ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '`' ||
        ch === '$'
      ) {
        return null
      }
      if (ch === '\\') {
        if (index + 1 >= trimmed.length || trimmed[index + 1] === '\n') return null
        word += trimmed[index + 1]
        index += 2
        continue
      }
      if (ch === "'") {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== "'") {
          word += trimmed[index]
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      if (ch === '"') {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== '"') {
          const inner = trimmed[index]
          if (inner === '`' || inner === '$') return null
          if (inner === '\\') {
            if (index + 1 >= trimmed.length) return null
            const next = trimmed[index + 1]
            if (next === '\n') return null
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              word += next
              index += 2
              continue
            }
            word += inner + next
            index += 2
            continue
          }
          word += inner
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      word += ch
      index += 1
    }

    if (tokens.length === 0 && !hadQuoted && ENV_ASSIGNMENT_RE.test(word)) {
      return null
    }
    tokens.push(word)
  }

  return tokens.length > 0 ? tokens : null
}

function formatBashToken(token: string): string {
  if (!/[\s"'\\|&;()<>$`]/.test(token)) return token
  if (!token.includes("'")) return `'${token}'`
  return `"${token
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', '\\$')
    .replaceAll('`', '\\`')}"`
}

function normalizeCanonicalPath(raw: string): string {
  const unified = raw.trim().replaceAll('\\', '/')
  if (!unified) return ''
  const normalized = posix.normalize(unified)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1)
  }
  return normalized
}

function isEscapingPath(normalizedPath: string): boolean {
  return normalizedPath === '..' || normalizedPath.startsWith('../')
}

function normalizeMatcherValue(kind: ApprovalGrantMatcherKind, rawValue: string): string {
  const trimmed = rawValue.trim()
  if (!trimmed) {
    throw new Error('Approval grant matcher value cannot be empty.')
  }
  if (kind === 'bash_prefix') {
    const tokens = tokenizeBashPrefix(trimmed)
    if (!tokens || tokens.length === 0) {
      throw new Error(
        'Bash prefix approval grant value must be a simple command prefix without shell operators.'
      )
    }
    return tokens.map(formatBashToken).join(' ')
  }
  if (kind === 'file_dir') {
    const normalized = normalizeCanonicalPath(trimmed)
    if (!normalized || isEscapingPath(normalized)) {
      throw new Error('File directory approval grant value must be a canonical non-escaping path.')
    }
    return normalized
  }
  if (kind === 'network_domain') {
    if (/\s/.test(trimmed)) {
      throw new Error('Network domain approval grant value cannot contain whitespace.')
    }
    return trimmed.toLowerCase()
  }
  return trimmed
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOptionalTimestamp(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null
  if (!Number.isFinite(value)) {
    throw new Error('Approval grant expiration timestamp must be a finite integer.')
  }
  return Math.max(0, Math.trunc(value))
}

function toApprovalGrantRecord(row: ApprovalGrantRow): ApprovalGrantRecord {
  return {
    id: row.id,
    scope: row.scope,
    sessionId: row.session_id,
    branchId: row.branch_id,
    projectId: row.project_id,
    matcherKind: row.matcher_kind,
    matcherValue: row.matcher_value,
    canonicalCwd: row.canonical_cwd,
    schemaDigest: row.schema_digest,
    label: row.label,
    createdBy: row.created_by,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason
  }
}

function toProtocolApprovalGrant(record: ApprovalGrantRecord): ApprovalGrant {
  const grant: ApprovalGrant = {
    id: record.id,
    scope: record.scope,
    matcherKind: record.matcherKind,
    matcherValue: record.matcherValue,
    createdAt: record.createdAt
  }
  if (record.schemaDigest.length > 0) grant.schemaDigest = record.schemaDigest
  if (record.expiresAt !== null) grant.expiresAt = record.expiresAt
  if (record.sessionId !== null) grant.sessionId = record.sessionId
  if (record.projectId !== null) grant.workspaceId = record.projectId
  if (record.revokedAt !== null) grant.revokedAt = record.revokedAt
  return grant
}

type IndexedApprovalGrant = {
  row: ApprovalGrantRow
  readonly bashTokens: readonly string[] | null
  readonly normalizedFileDir: string | null
  readonly loweredMatcherValue: string
}

type GrantMatcherBucket = {
  readonly bashByFirstToken: Map<string, IndexedApprovalGrant[]>
  readonly fileDirs: IndexedApprovalGrant[]
  readonly exactByValue: Map<string, IndexedApprovalGrant[]>
}

type ActiveGrantIndex = {
  readonly byId: Map<string, IndexedApprovalGrant>
  readonly buckets: Map<string, GrantMatcherBucket>
}

function isNormalizedPathWithinDir(normalizedDir: string, normalizedTarget: string): boolean {
  if (!normalizedDir || !normalizedTarget || isEscapingPath(normalizedDir)) return false
  if (normalizedDir === '.') {
    return !normalizedTarget.startsWith('/') && !WINDOWS_DRIVE_RE.test(normalizedTarget)
  }
  if (normalizedDir === '/') {
    return normalizedTarget.startsWith('/')
  }
  return normalizedTarget === normalizedDir || normalizedTarget.startsWith(`${normalizedDir}/`)
}

function grantScopeMatchesLookup(
  row: ApprovalGrantRow,
  sessionId: string | null,
  branchId: string | null,
  projectId: string | null,
  normalizedCwd: string | null
): boolean {
  if (row.canonical_cwd !== null) {
    if (normalizedCwd === null || row.canonical_cwd !== normalizedCwd) return false
  }
  if (row.scope === 'global') return true
  if (row.scope === 'workspace') {
    return projectId !== null && row.project_id === projectId
  }
  // 'turn' | 'session'
  if (sessionId === null || row.session_id !== sessionId) return false
  if (branchId !== null) {
    return row.branch_id === null || row.branch_id === branchId
  }
  return row.branch_id === null
}

/**
 * Owns durable, scope-layered `approval_grants` persistence with exact
 * `schema_digest` binding (fail-closed on MCP schema drift), canonical path
 * containment, normalized bash prefix-array matching, expiry, audit trail,
 * and a generational in-memory active-grant index.
 */
class ApprovalGrantsRepo {
  private activeIndex: ActiveGrantIndex | undefined

  constructor(private readonly deps: ApprovalGrantsRepoDependencies) {}

  invalidateCache(): void {
    this.activeIndex = undefined
  }

  private ensureActiveIndex(): ActiveGrantIndex {
    if (this.activeIndex) return this.activeIndex
    const rows = prepareCached<[], ApprovalGrantRow>(
      this.deps.database.connection,
      'SELECT * FROM approval_grants WHERE revoked_at IS NULL'
    ).all()

    const byId = new Map<string, IndexedApprovalGrant>()
    const buckets = new Map<string, GrantMatcherBucket>()

    for (const row of rows) {
      const bashTokens =
        row.matcher_kind === 'bash_prefix' ? tokenizeBashPrefix(row.matcher_value) : null
      const normalizedFileDir =
        row.matcher_kind === 'file_dir' ? normalizeCanonicalPath(row.matcher_value) : null
      const loweredMatcherValue =
        row.matcher_kind === 'network_domain' ? row.matcher_value.toLowerCase() : row.matcher_value

      const entry: IndexedApprovalGrant = {
        row,
        bashTokens,
        normalizedFileDir,
        loweredMatcherValue
      }
      byId.set(row.id, entry)

      const bucketKey = `${row.matcher_kind}\0${row.schema_digest}`
      let bucket = buckets.get(bucketKey)
      if (!bucket) {
        bucket = {
          bashByFirstToken: new Map(),
          fileDirs: [],
          exactByValue: new Map()
        }
        buckets.set(bucketKey, bucket)
      }

      if (row.matcher_kind === 'bash_prefix') {
        const firstToken = bashTokens?.[0]
        if (firstToken !== undefined) {
          const list = bucket.bashByFirstToken.get(firstToken)
          if (list) list.push(entry)
          else bucket.bashByFirstToken.set(firstToken, [entry])
        }
      } else if (row.matcher_kind === 'file_dir') {
        bucket.fileDirs.push(entry)
      } else {
        const key = row.matcher_kind === 'network_domain' ? loweredMatcherValue : row.matcher_value
        const list = bucket.exactByValue.get(key)
        if (list) list.push(entry)
        else bucket.exactByValue.set(key, [entry])
      }
    }

    this.activeIndex = { byId, buckets }
    return this.activeIndex
  }

  getGrant(grantId: string): ApprovalGrantRecord | null {
    const row = prepareCached<[string], ApprovalGrantRow>(
      this.deps.database.connection,
      'SELECT * FROM approval_grants WHERE id = ?'
    ).get(grantId)
    return row ? toApprovalGrantRecord(row) : null
  }

  createGrant(input: CreateApprovalGrantInput): ApprovalGrantRecord {
    if (!VALID_SCOPES.has(input.scope)) {
      throw new Error(`Unsupported approval grant scope "${input.scope}".`)
    }
    if (!VALID_MATCHERS.has(input.matcherKind)) {
      throw new Error(`Unsupported approval grant matcher kind "${input.matcherKind}".`)
    }

    const sessionId = normalizeOptionalString(input.sessionId)
    const branchId = normalizeOptionalString(input.branchId)
    const projectId = normalizeOptionalString(input.projectId)

    if (input.scope === 'turn' || input.scope === 'session') {
      if (!sessionId) {
        throw new Error('Turn and session approval grants require a sessionId.')
      }
    } else if (input.scope === 'workspace') {
      if (!projectId) {
        throw new Error('Workspace approval grants require a projectId.')
      }
      if (sessionId !== null) {
        throw new Error('Workspace approval grants cannot bind to a sessionId.')
      }
    } else {
      if (sessionId !== null || projectId !== null) {
        throw new Error('Global approval grants cannot bind to a sessionId or projectId.')
      }
    }

    const matcherValue = normalizeMatcherValue(input.matcherKind, input.matcherValue)
    const rawCwd = normalizeOptionalString(input.canonicalCwd)
    const canonicalCwd = rawCwd ? normalizeCanonicalPath(rawCwd) : null
    const schemaDigest = input.schemaDigest?.trim() ?? ''
    const label = normalizeOptionalString(input.label)
    const createdBy = normalizeOptionalString(input.createdBy) ?? 'user'
    const expiresAt = normalizeOptionalTimestamp(input.expiresAt)
    const storedBranchId = input.scope === 'turn' || input.scope === 'session' ? branchId : null

    this.invalidateCache()
    return this.deps.database.transaction(() => {
      try {
        const db = this.deps.database.connection
        const now = input.now ?? this.deps.now()

        const existing = prepareCached<
          [string, string, string, string, string, string, string, string],
          ApprovalGrantRow
        >(
          db,
          `SELECT * FROM approval_grants
           WHERE revoked_at IS NULL
             AND scope = ?
             AND COALESCE(session_id, '') = ?
             AND COALESCE(branch_id, '') = ?
             AND COALESCE(project_id, '') = ?
             AND matcher_kind = ?
             AND matcher_value = ?
             AND COALESCE(canonical_cwd, '') = ?
             AND schema_digest = ?
           LIMIT 1`
        ).get(
          input.scope,
          sessionId ?? '',
          storedBranchId ?? '',
          projectId ?? '',
          input.matcherKind,
          matcherValue,
          canonicalCwd ?? '',
          schemaDigest
        )

        let activeExisting: ApprovalGrantRow | undefined = existing
        if (existing && existing.expires_at !== null && existing.expires_at <= now) {
          const expireTxId = beginTx(db, {
            sessionId: existing.session_id,
            actor: this.deps.ownerId,
            op: 'approval_grant_expired',
            now
          })
          prepareCached<[number, number, number, string]>(
            db,
            `UPDATE approval_grants
             SET revoked_at = ?, revoked_reason = 'expired', updated_tx = ?, updated_at = ?
             WHERE id = ? AND revoked_at IS NULL`
          ).run(now, expireTxId, now, existing.id)
          this.deps.eventLog.recordAudit({
            txId: expireTxId,
            sessionId: existing.session_id,
            branchId: existing.branch_id,
            actor: this.deps.ownerId,
            action: 'approval_grant_expired',
            targetKind: 'approval_grant',
            targetId: existing.id,
            details: {
              scope: existing.scope,
              matcherKind: existing.matcher_kind,
              matcherValue: existing.matcher_value,
              expiresAt: existing.expires_at
            },
            now
          })
          activeExisting = undefined
        }

        const txId = beginTx(db, {
          sessionId,
          actor: createdBy,
          op: 'approval_grant_created',
          now
        })

        if (activeExisting) {
          const nextLabel = input.label !== undefined ? label : activeExisting.label
          const nextExpiresAt =
            input.expiresAt !== undefined ? expiresAt : activeExisting.expires_at
          const updated = prepareCached<
            [string | null, number | null, number, number, string],
            ApprovalGrantRow
          >(
            db,
            `UPDATE approval_grants
             SET label = ?, expires_at = ?, updated_tx = ?, updated_at = ?
             WHERE id = ?
             RETURNING *`
          ).get(nextLabel, nextExpiresAt, txId, now, activeExisting.id)
          this.deps.eventLog.recordAudit({
            txId,
            sessionId,
            branchId: storedBranchId,
            actor: createdBy,
            action: 'approval_grant_created',
            targetKind: 'approval_grant',
            targetId: activeExisting.id,
            details: {
              scope: input.scope,
              matcherKind: input.matcherKind,
              matcherValue,
              projectId,
              schemaDigest,
              expiresAt: nextExpiresAt,
              upserted: true
            },
            now
          })
          if (!updated) throw new Error('Approval grant disappeared during upsert.')
          return toApprovalGrantRecord(updated)
        }

        const id = input.id ?? this.deps.createId()
        const inserted = prepareCached<
          [
            string,
            ApprovalGrantScope,
            string | null,
            string | null,
            string | null,
            ApprovalGrantMatcherKind,
            string,
            string | null,
            string,
            string | null,
            string,
            number,
            number,
            number,
            number,
            number | null
          ],
          ApprovalGrantRow
        >(
          db,
          `INSERT INTO approval_grants (
             id, scope, session_id, branch_id, project_id, matcher_kind, matcher_value,
             canonical_cwd, schema_digest, label, created_by, created_tx, updated_tx,
             created_at, updated_at, expires_at, last_used_at, use_count, revoked_at, revoked_reason
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL)
           RETURNING *`
        ).get(
          id,
          input.scope,
          sessionId,
          storedBranchId,
          projectId,
          input.matcherKind,
          matcherValue,
          canonicalCwd,
          schemaDigest,
          label,
          createdBy,
          txId,
          txId,
          now,
          now,
          expiresAt
        )
        this.deps.eventLog.recordAudit({
          txId,
          sessionId,
          branchId: storedBranchId,
          actor: createdBy,
          action: 'approval_grant_created',
          targetKind: 'approval_grant',
          targetId: id,
          details: {
            scope: input.scope,
            matcherKind: input.matcherKind,
            matcherValue,
            projectId,
            schemaDigest,
            expiresAt,
            upserted: false
          },
          now
        })

        if (!inserted) throw new Error('Approval grant failed to persist.')
        return toApprovalGrantRecord(inserted)
      } finally {
        this.invalidateCache()
      }
    })
  }

  findMatchingGrant(input: FindMatchingApprovalGrantInput): ApprovalGrantRecord | null {
    const effectiveNow = input.now ?? this.deps.now()
    const schemaDigest = input.schemaDigest?.trim() ?? ''
    const sessionId = normalizeOptionalString(input.sessionId)
    const branchId = normalizeOptionalString(input.branchId)
    const projectId = normalizeOptionalString(input.projectId)
    const rawCwd = normalizeOptionalString(input.canonicalCwd)
    const normalizedCwd = rawCwd ? normalizeCanonicalPath(rawCwd) : null

    let targetBashTokens: readonly string[] | null = null
    let normalizedTargetValue = ''

    if (input.matcherKind === 'bash_prefix') {
      targetBashTokens = tokenizeBashPrefix(input.matcherValue)
      if (!targetBashTokens) return null
    } else if (input.matcherKind === 'file_dir') {
      normalizedTargetValue = normalizeCanonicalPath(input.matcherValue)
      if (!normalizedTargetValue || isEscapingPath(normalizedTargetValue)) return null
    } else if (input.matcherKind === 'network_domain') {
      normalizedTargetValue = input.matcherValue.trim().toLowerCase()
      if (!normalizedTargetValue) return null
    } else {
      normalizedTargetValue = input.matcherValue.trim()
      if (!normalizedTargetValue) return null
    }

    const index = this.ensureActiveIndex()
    const bucket = index.buckets.get(`${input.matcherKind}\0${schemaDigest}`)
    if (!bucket) return null

    let candidates: readonly IndexedApprovalGrant[]
    if (input.matcherKind === 'bash_prefix') {
      if (!targetBashTokens || targetBashTokens.length === 0) return null
      candidates = bucket.bashByFirstToken.get(targetBashTokens[0]) ?? []
    } else if (input.matcherKind === 'file_dir') {
      candidates = bucket.fileDirs
    } else {
      candidates = bucket.exactByValue.get(normalizedTargetValue) ?? []
    }
    if (candidates.length === 0) return null

    const matched: Array<{ row: ApprovalGrantRow; specificity: number }> = []
    for (const candidate of candidates) {
      const { row } = candidate
      if (row.revoked_at !== null) continue
      if (row.expires_at !== null && row.expires_at <= effectiveNow) continue
      if (!grantScopeMatchesLookup(row, sessionId, branchId, projectId, normalizedCwd)) {
        continue
      }

      if (input.matcherKind === 'bash_prefix') {
        const grantTokens = candidate.bashTokens
        if (!grantTokens || !targetBashTokens || targetBashTokens.length < grantTokens.length) {
          continue
        }
        let prefixMatches = true
        for (let i = 1; i < grantTokens.length; i += 1) {
          if (targetBashTokens[i] !== grantTokens[i]) {
            prefixMatches = false
            break
          }
        }
        if (!prefixMatches) continue
        matched.push({ row, specificity: grantTokens.length * 10_000 + row.matcher_value.length })
      } else if (input.matcherKind === 'file_dir') {
        const normalizedDir = candidate.normalizedFileDir
        if (!normalizedDir || !isNormalizedPathWithinDir(normalizedDir, normalizedTargetValue)) {
          continue
        }
        matched.push({
          row,
          specificity: normalizedDir === '.' ? 0 : normalizedDir.length
        })
      } else {
        matched.push({ row, specificity: row.matcher_value.length })
      }
    }

    if (matched.length === 0) return null

    if (matched.length > 1) {
      matched.sort((left, right) => {
        const scopeDiff = SCOPE_PRECEDENCE[left.row.scope] - SCOPE_PRECEDENCE[right.row.scope]
        if (scopeDiff !== 0) return scopeDiff
        const specificityDiff = right.specificity - left.specificity
        if (specificityDiff !== 0) return specificityDiff
        const branchPinDiff =
          (left.row.branch_id !== null ? 0 : 1) - (right.row.branch_id !== null ? 0 : 1)
        if (branchPinDiff !== 0) return branchPinDiff
        const cwdPinDiff =
          (left.row.canonical_cwd !== null ? 0 : 1) - (right.row.canonical_cwd !== null ? 0 : 1)
        if (cwdPinDiff !== 0) return cwdPinDiff
        const updatedDiff = right.row.updated_at - left.row.updated_at
        if (updatedDiff !== 0) return updatedDiff
        return left.row.id.localeCompare(right.row.id)
      })
    }

    const winner = matched[0]
    return winner ? toApprovalGrantRecord(winner.row) : null
  }

  recordUse(grantId: string, now?: number): ApprovalGrantRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const updated = prepareCached<[number, number, string, number], ApprovalGrantRow>(
        db,
        `UPDATE approval_grants
         SET use_count = use_count + 1,
             last_used_at = ?,
             updated_at = ?
         WHERE id = ?
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
         RETURNING *`
      ).get(effectiveNow, effectiveNow, grantId, effectiveNow)
      if (!updated) return null
      const cached = this.activeIndex?.byId.get(grantId)
      if (cached) {
        cached.row = updated
      }
      return toApprovalGrantRecord(updated)
    })
  }

  listGrants(options: ListApprovalGrantsOptions = {}): ApprovalGrantRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (options.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (options.branchId !== undefined) {
      conditions.push('branch_id = ?')
      params.push(options.branchId)
    }
    if (options.projectId !== undefined) {
      conditions.push('project_id = ?')
      params.push(options.projectId)
    }
    if (options.scope !== undefined) {
      conditions.push('scope = ?')
      params.push(options.scope)
    }
    if (!options.includeRevoked) {
      conditions.push('revoked_at IS NULL')
    }
    if (!options.includeExpired) {
      const effectiveNow = options.now ?? this.deps.now()
      conditions.push('(expires_at IS NULL OR expires_at > ?)')
      params.push(effectiveNow)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = prepareCached<Array<string | number>, ApprovalGrantRow>(
      this.deps.database.connection,
      `SELECT * FROM approval_grants
       ${whereClause}
       ORDER BY created_at DESC, id ASC`
    ).all(...params)
    return rows.map(toApprovalGrantRecord)
  }

  revokeGrant(grantId: string, reason = 'user_revoked', now?: number): boolean {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], ApprovalGrantRow>(
        db,
        'SELECT * FROM approval_grants WHERE id = ? AND revoked_at IS NULL'
      ).get(grantId)
      if (!existing) return false

      const effectiveNow = now ?? this.deps.now()
      const normalizedReason = normalizeOptionalString(reason) ?? 'user_revoked'
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<[number, string, number, number, string]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = ?, updated_tx = ?, updated_at = ?
         WHERE id = ? AND revoked_at IS NULL`
      ).run(effectiveNow, normalizedReason, txId, effectiveNow, grantId)
      if (result.changes === 0) return false

      this.invalidateCache()
      this.deps.eventLog.recordAudit({
        txId,
        sessionId: existing.session_id,
        branchId: existing.branch_id,
        actor: this.deps.ownerId,
        action: 'approval_grant_revoked',
        targetKind: 'approval_grant',
        targetId: existing.id,
        details: {
          scope: existing.scope,
          matcherKind: existing.matcher_kind,
          matcherValue: existing.matcher_value,
          reason: normalizedReason
        },
        now: effectiveNow
      })
      return true
    })
  }

  revokeAllGrants(input: RevokeAllApprovalGrantsInput = {}): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const conditions: string[] = ['revoked_at IS NULL']
      const params: Array<string | number> = []

      if (input.sessionId !== undefined) {
        conditions.push('session_id = ?')
        params.push(input.sessionId)
      }
      if (input.branchId !== undefined) {
        conditions.push('branch_id = ?')
        params.push(input.branchId)
      }
      if (input.projectId !== undefined) {
        conditions.push('project_id = ?')
        params.push(input.projectId)
      }
      if (input.scope !== undefined) {
        conditions.push('scope = ?')
        params.push(input.scope)
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`
      const matching = prepareCached<Array<string | number>, ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants ${whereClause}`
      ).all(...params)
      if (matching.length === 0) return 0

      const effectiveNow = input.now ?? this.deps.now()
      const normalizedReason = normalizeOptionalString(input.reason) ?? 'user_revoked'
      const txId = beginTx(db, {
        sessionId: input.sessionId ?? null,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<Array<string | number>>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = ?, updated_tx = ?, updated_at = ?
         ${whereClause}`
      ).run(effectiveNow, normalizedReason, txId, effectiveNow, ...params)
      this.invalidateCache()

      for (const row of matching) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_revoked',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            reason: normalizedReason
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }

  revokeBySchemaDrift(
    matcherKind: ApprovalGrantMatcherKind,
    matcherValue: string,
    currentSchemaDigest: string,
    now?: number
  ): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const normalizedValue =
        matcherKind === 'network_domain'
          ? matcherValue.trim().toLowerCase()
          : matcherKind === 'file_dir'
            ? normalizeCanonicalPath(matcherValue)
            : matcherValue.trim()
      const trimmedDigest = currentSchemaDigest.trim()

      const matching = prepareCached<[string, string, string], ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants
         WHERE revoked_at IS NULL
           AND matcher_kind = ?
           AND matcher_value = ?
           AND schema_digest != ?`
      ).all(matcherKind, normalizedValue, trimmedDigest)
      if (matching.length === 0) return 0

      const effectiveNow = now ?? this.deps.now()
      const txId = beginTx(db, {
        sessionId: null,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<[number, number, number, string, string, string]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = 'schema_drift', updated_tx = ?, updated_at = ?
         WHERE revoked_at IS NULL
           AND matcher_kind = ?
           AND matcher_value = ?
           AND schema_digest != ?`
      ).run(effectiveNow, txId, effectiveNow, matcherKind, normalizedValue, trimmedDigest)
      this.invalidateCache()

      for (const row of matching) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_revoked',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            previousSchemaDigest: row.schema_digest,
            currentSchemaDigest: trimmedDigest,
            reason: 'schema_drift'
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }

  expireStale(now?: number): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const expired = prepareCached<[number], ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants
         WHERE revoked_at IS NULL
           AND expires_at IS NOT NULL
           AND expires_at <= ?`
      ).all(effectiveNow)
      if (expired.length === 0) return 0

      const txId = beginTx(db, {
        sessionId: null,
        actor: this.deps.ownerId,
        op: 'approval_grant_expired',
        now: effectiveNow
      })
      const result = prepareCached<[number, number, number, number]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = 'expired', updated_tx = ?, updated_at = ?
         WHERE revoked_at IS NULL
           AND expires_at IS NOT NULL
           AND expires_at <= ?`
      ).run(effectiveNow, txId, effectiveNow, effectiveNow)
      this.invalidateCache()

      for (const row of expired) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_expired',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            expiresAt: row.expires_at
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }
}

export type {
  ApprovalGrantRecord,
  ApprovalGrantsRepoDependencies,
  CreateApprovalGrantInput,
  FindMatchingApprovalGrantInput,
  ListApprovalGrantsOptions,
  RevokeAllApprovalGrantsInput
}
export { ApprovalGrantsRepo, tokenizeBashPrefix, toProtocolApprovalGrant }
