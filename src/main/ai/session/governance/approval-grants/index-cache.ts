import { prepareCached } from '@main/data/sqlite-database'
import type { ApprovalGrantMatcherKind, ApprovalGrantScope } from '@mico/protocol'
import type Database from 'better-sqlite3'
import {
  isEscapingPath,
  isNormalizedPathWithinDir,
  normalizeCanonicalPath,
  tokenizeBashPrefix
} from './matcher'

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

type ActiveGrantIndexSnapshot = {
  readonly byId: Map<string, IndexedApprovalGrant>
  readonly buckets: Map<string, GrantMatcherBucket>
}

type GrantLookupParams = {
  readonly sessionId: string | null
  readonly branchId: string | null
  readonly projectId: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly normalizedCwd: string | null
  readonly schemaDigest: string
  readonly now: number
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
 * Generational in-memory bucket cache for active (unrevoked) approval grants,
 * with specificity ranking and scope precedence (`turn < session < workspace < global`).
 */
class ActiveGrantIndex {
  private snapshot: ActiveGrantIndexSnapshot | undefined

  invalidate(): void {
    this.snapshot = undefined
  }

  updateRow(row: ApprovalGrantRow): void {
    const cached = this.snapshot?.byId.get(row.id)
    if (cached) {
      cached.row = row
    }
  }

  private ensureSnapshot(db: Database.Database): ActiveGrantIndexSnapshot {
    if (this.snapshot) return this.snapshot
    const rows = prepareCached<[], ApprovalGrantRow>(
      db,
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

    this.snapshot = { byId, buckets }
    return this.snapshot
  }

  findMatchingRow(db: Database.Database, lookup: GrantLookupParams): ApprovalGrantRow | null {
    let targetBashTokens: readonly string[] | null = null
    let normalizedTargetValue = ''

    if (lookup.matcherKind === 'bash_prefix') {
      targetBashTokens = tokenizeBashPrefix(lookup.matcherValue)
      if (!targetBashTokens) return null
    } else if (lookup.matcherKind === 'file_dir') {
      normalizedTargetValue = normalizeCanonicalPath(lookup.matcherValue)
      if (!normalizedTargetValue || isEscapingPath(normalizedTargetValue)) return null
    } else if (lookup.matcherKind === 'network_domain') {
      normalizedTargetValue = lookup.matcherValue.trim().toLowerCase()
      if (!normalizedTargetValue) return null
    } else {
      normalizedTargetValue = lookup.matcherValue.trim()
      if (!normalizedTargetValue) return null
    }

    const index = this.ensureSnapshot(db)
    const bucket = index.buckets.get(`${lookup.matcherKind}\0${lookup.schemaDigest}`)
    if (!bucket) return null

    let candidates: readonly IndexedApprovalGrant[]
    if (lookup.matcherKind === 'bash_prefix') {
      if (!targetBashTokens || targetBashTokens.length === 0) return null
      candidates = bucket.bashByFirstToken.get(targetBashTokens[0]) ?? []
    } else if (lookup.matcherKind === 'file_dir') {
      candidates = bucket.fileDirs
    } else {
      candidates = bucket.exactByValue.get(normalizedTargetValue) ?? []
    }
    if (candidates.length === 0) return null

    const matched: Array<{ row: ApprovalGrantRow; specificity: number }> = []
    for (const candidate of candidates) {
      const { row } = candidate
      if (row.revoked_at !== null) continue
      if (row.expires_at !== null && row.expires_at <= lookup.now) continue
      if (
        !grantScopeMatchesLookup(
          row,
          lookup.sessionId,
          lookup.branchId,
          lookup.projectId,
          lookup.normalizedCwd
        )
      ) {
        continue
      }

      if (lookup.matcherKind === 'bash_prefix') {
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
      } else if (lookup.matcherKind === 'file_dir') {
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

    return matched[0]?.row ?? null
  }
}

export type { ApprovalGrantRow, GrantLookupParams }
export { ActiveGrantIndex }
