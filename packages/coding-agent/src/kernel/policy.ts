import type { ToolOperation } from '../ports/tool-contract'
import {
  isProtectedWorkspaceFileName,
  isTier0ProtectedRelativePath
} from '../workspace/fs/path-policy'
import type {
  ApprovalPolicyPreset,
  PolicyAuthorizationRequest,
  PolicyDecision,
  PolicyGate,
  PolicyWrapper
} from './types'

function isSafeDefaultRead(operation: ToolOperation): boolean {
  if (operation.kind === 'read-only') return true
  if (operation.kind === 'file-read') {
    return (
      !isTier0ProtectedRelativePath(operation.path) && !isProtectedWorkspaceFileName(operation.path)
    )
  }
  if (operation.kind === 'command') {
    return operation.intent === 'read_only'
  }
  return false
}

const AUTO_APPROVE_POLICY: PolicyGate = {
  async authorize(): Promise<PolicyDecision> {
    return { decision: 'allow' }
  }
}

const DENY_ALL_POLICY: PolicyGate = {
  async authorize(request: PolicyAuthorizationRequest): Promise<PolicyDecision> {
    if (request.pluginAskReason !== undefined) {
      return { decision: 'deny', reason: request.pluginAskReason }
    }
    if (isSafeDefaultRead(request.operation)) {
      return { decision: 'allow' }
    }
    return {
      decision: 'deny',
      reason: `Tool "${request.toolName}" requires approval under the active deny-all policy.`
    }
  }
}

function resolvePolicyGate(policy: ApprovalPolicyPreset = 'deny-all'): PolicyGate {
  if (policy === 'auto-approve') return AUTO_APPROVE_POLICY
  if (policy === 'deny-all') return DENY_ALL_POLICY
  return policy
}

/**
 * Composes plugin policy decorators with **monotone attenuation** (ADR-006):
 * a plugin wrapper may narrow an allowed call to `'deny'`, but can NEVER turn a
 * base host `'deny'` into `'allow'`.
 */
function composePolicyGate(base: PolicyGate, wrappers: readonly PolicyWrapper[]): PolicyGate {
  if (wrappers.length === 0) return base

  const decorated = wrappers.reduce<PolicyGate>((current, wrap) => wrap(current), base)
  return {
    async authorize(request, context): Promise<PolicyDecision> {
      const baseDecision = await base.authorize(request, context)
      if (baseDecision.decision === 'deny') {
        return baseDecision
      }
      return decorated.authorize(request, context)
    },
    async revalidate(request): Promise<void> {
      await base.revalidate?.(request)
      if (decorated !== base) {
        await decorated.revalidate?.(request)
      }
    }
  }
}

export { AUTO_APPROVE_POLICY, composePolicyGate, DENY_ALL_POLICY, resolvePolicyGate }
