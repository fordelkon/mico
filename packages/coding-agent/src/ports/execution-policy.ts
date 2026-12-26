import type { PermissionMode } from '@mico/protocol'

type ToolProfile = 'minimal' | 'read-only' | 'standard' | 'full'

/**
 * Explicit host-resolved execution policy constraints for a single turn attempt.
 * Hosts express authorization, read-only restrictions, tool profile overrides, and
 * compaction suppression directly instead of relying on implicit owner-ID conventions.
 */
interface TurnExecutionPolicy {
  /** When false, disables permission auto-classification regardless of any supplied classifier. */
  allowAutoApprovalClassifier?: boolean
  /** When true, marks this turn as strictly read-only. */
  readOnly?: boolean
  /** Optional tool profile override for this turn. */
  allowedToolProfile?: ToolProfile
  /** Optional permission mode override applied even when the request specifies a mode. */
  permissionModeOverride?: PermissionMode
  /** When true, disables automatic pre-turn and mid-turn compaction for this turn. */
  disableCompaction?: boolean
}

export type { ToolProfile, TurnExecutionPolicy }
