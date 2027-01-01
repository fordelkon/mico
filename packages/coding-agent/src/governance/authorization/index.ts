export * from './classifier'
export type { CachedClassifierVerdict, ClassifierVerdictCache } from './classifier/gate'
export {
  authorizeTool,
  buildToolApprovalRequest,
  matchToolPolicy,
  resolveToolTarget,
  reviewToolPermission,
  rememberDenials,
  validateModifiedToolOperation
} from './evaluator'
export { canAutoApprove, resolveApprovalMode } from './permission-policy'
export { createAttenuatedSessionRules, SessionApprovalRules } from './grants/session-rules'
export { createReadOnlyGrantView } from './grants/attenuation'
export { suggestSessionRule } from './grants/suggestions'
export {
  type AuthorizationDecisionKind,
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from './types'
