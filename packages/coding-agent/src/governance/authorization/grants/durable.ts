import { isAbsolute, relative } from 'node:path'

import type { ToolCall } from '@mico/agent-core'
import type { ApprovalGrantRequest, PermissionSessionRule } from '@mico/protocol'

import type { StoredApprovalGrant } from '../../ports/approval-grants'
import type { ToolOperation } from '../../../ports/tool-contract'
import type { WorkspacePath } from '../../../workspace/fs/path-policy'
import { analyzeShellCommand } from '../../shell'
import type { ToolPermissionOptions } from '../types'
import { isReadOnlyGrantView } from './attenuation'
import { resolveCanonicalDirectory } from './directory'
import { getMcpSchemaDigest, isAllowedBashPrefix, resolveGrantCandidate } from './matcher'

function toSessionRuleFromGrant(grant: StoredApprovalGrant): PermissionSessionRule | undefined {
  if (
    grant.matcherKind === 'bash_prefix' ||
    grant.matcherKind === 'file_dir' ||
    grant.matcherKind === 'mcp_tool'
  ) {
    return { scope: grant.matcherKind, value: grant.matcherValue }
  }
  return undefined
}

async function findMatchingDurableGrant(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: ToolPermissionOptions
): Promise<StoredApprovalGrant | null> {
  const store = options.approvalGrants
  if (!store) return null

  const candidate = resolveGrantCandidate(call, operation, target)
  if (!candidate) return null
  const canonicalCwd = candidate.kind === 'mcp_tool' ? null : await resolveCanonicalDirectory(cwd)
  const schemaDigest = candidate.kind === 'mcp_tool' ? (candidate.schemaDigest ?? '') : ''
  let matcherValue: string
  if (candidate.kind === 'bash_prefix') {
    if (!candidate.analyzed.normalizedGrantPrefix) return null
    matcherValue = candidate.analyzed.normalizedGrantPrefix
  } else if (candidate.kind === 'file_dir') {
    if (!canonicalCwd) return null
    matcherValue = relative(canonicalCwd, candidate.target.canonical).replaceAll('\\', '/')
    if (!matcherValue || matcherValue.startsWith('..') || isAbsolute(matcherValue)) return null
  } else {
    matcherValue = candidate.key
  }
  const matched = await store.findMatchingGrant({
    sessionId: options.grantContext?.sessionId ?? null,
    branchId: options.grantContext?.branchId ?? null,
    projectId: options.grantContext?.projectId ?? null,
    matcherKind: candidate.kind,
    matcherValue,
    canonicalCwd,
    schemaDigest
  })
  if (schemaDigest && matched?.schemaDigest !== schemaDigest) return null
  return matched
}

async function persistApprovedGrant(
  grant: ApprovalGrantRequest,
  cwd: string,
  operation: ToolOperation,
  options: ToolPermissionOptions
): Promise<StoredApprovalGrant | undefined> {
  const store = options.approvalGrants
  if (!store || isReadOnlyGrantView(store)) return undefined

  if (
    grant.matcherKind === 'bash_prefix' &&
    !isAllowedBashPrefix(analyzeShellCommand(grant.matcherValue))
  ) {
    return undefined
  }

  const context = options.grantContext
  const sessionScoped = grant.scope === 'turn' || grant.scope === 'session'
  if (sessionScoped && !context?.sessionId) return undefined
  if (grant.scope === 'workspace' && !context?.projectId) return undefined

  const canonicalCwd =
    grant.matcherKind === 'bash_prefix' || grant.matcherKind === 'file_dir'
      ? await resolveCanonicalDirectory(cwd)
      : null
  const schemaDigest =
    grant.schemaDigest?.trim() ??
    (grant.matcherKind === 'mcp_tool' ? getMcpSchemaDigest(operation) : undefined) ??
    ''

  return store.createGrant({
    scope: grant.scope,
    sessionId: sessionScoped ? (context?.sessionId ?? null) : null,
    branchId: sessionScoped ? (context?.branchId ?? null) : null,
    projectId: grant.scope === 'workspace' ? (context?.projectId ?? null) : null,
    matcherKind: grant.matcherKind,
    matcherValue: grant.matcherValue,
    canonicalCwd,
    schemaDigest,
    createdBy: 'user',
    expiresAt: grant.expiresAt ?? null
  })
}

export { findMatchingDurableGrant, persistApprovedGrant, toSessionRuleFromGrant }
