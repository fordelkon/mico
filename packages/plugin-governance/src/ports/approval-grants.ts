import type { ApprovalGrantMatcherKind, ApprovalGrantScope } from '@mico/protocol'

interface StoredApprovalGrant {
  readonly id: string
  readonly scope: ApprovalGrantScope
  readonly sessionId: string | null
  readonly branchId?: string | null
  readonly projectId: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest: string
  readonly label?: string | null
  readonly createdAt: number
  readonly expiresAt: number | null
  readonly lastUsedAt?: number | null
  readonly useCount?: number
  readonly revokedAt: number | null
}

interface FindApprovalGrantPortInput {
  readonly sessionId?: string | null
  readonly branchId?: string | null
  readonly projectId?: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest?: string
  readonly now?: number
}

interface CreateApprovalGrantPortInput {
  readonly id?: string
  readonly scope: ApprovalGrantScope
  readonly sessionId?: string | null
  readonly branchId?: string | null
  readonly projectId?: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest?: string | null
  readonly label?: string | null
  readonly createdBy?: string
  readonly expiresAt?: number | null
  readonly now?: number
}

interface ListApprovalGrantsPortOptions {
  readonly sessionId?: string
  readonly branchId?: string
  readonly projectId?: string
  readonly scope?: ApprovalGrantScope
  readonly includeExpired?: boolean
  readonly includeRevoked?: boolean
  readonly now?: number
}

interface RevokeAllApprovalGrantsPortInput {
  readonly sessionId?: string
  readonly branchId?: string
  readonly projectId?: string
  readonly scope?: ApprovalGrantScope
  readonly reason?: string
  readonly now?: number
}

/**
 * Durable scope-layered approval grant persistence port.
 * Implementations bind MCP grants to exact `schemaDigest` values (fail-closed on drift)
 * and enforce canonical workspace/directory boundaries.
 */
interface ApprovalGrantStorePort {
  findMatchingGrant(
    input: FindApprovalGrantPortInput
  ): StoredApprovalGrant | null | Promise<StoredApprovalGrant | null>
  createGrant(
    input: CreateApprovalGrantPortInput
  ): StoredApprovalGrant | Promise<StoredApprovalGrant>
  recordUse(
    grantId: string,
    now?: number
  ): StoredApprovalGrant | null | void | Promise<StoredApprovalGrant | null | void>
  listGrants(
    options?: ListApprovalGrantsPortOptions
  ): readonly StoredApprovalGrant[] | Promise<readonly StoredApprovalGrant[]>
  revokeGrant(grantId: string, reason?: string, now?: number): boolean | Promise<boolean>
  revokeAllGrants(input?: RevokeAllApprovalGrantsPortInput): number | Promise<number>
  revokeBySchemaDrift(
    matcherKind: ApprovalGrantMatcherKind,
    matcherValue: string,
    currentSchemaDigest: string,
    now?: number
  ): number | Promise<number>
}

export type {
  ApprovalGrantStorePort,
  CreateApprovalGrantPortInput,
  FindApprovalGrantPortInput,
  ListApprovalGrantsPortOptions,
  RevokeAllApprovalGrantsPortInput,
  StoredApprovalGrant
}
