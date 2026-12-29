import type { JsonObject } from '@mico/ai-providers'
import type { OsSandboxBackend, ToolPermissionData } from '@mico/protocol'

type ActiveBashSandbox = OsSandboxBackend

type BashCommandIntent = 'read_only' | 'workspace_verify' | 'standard' | 'dangerous'

/**
 * Scoped Git repository write access required by an approved pure-Git command
 * inside a `workspace-write` OS sandbox:
 * - `'none'`: `.git` stays completely read-only inside the sandbox.
 * - `'metadata'`: allows writing repository Git metadata (`.git/index`, `objects`, `refs`,
 *   `HEAD`, `logs`) while keeping `.git/hooks`, `.git/config`, and all other Tier-0 paths locked.
 * - `'config'`: additionally allows writing `.git/config` (and initializing `.git`) while
 *   keeping `.git/hooks` and all other Tier-0 paths locked.
 */
type GitWriteScope = 'none' | 'metadata' | 'config'

type BashCommandClassification = {
  intent: BashCommandIntent
  riskNotice?: string
  matchedRule?: string
}

type ToolInput = JsonObject

/** Authorized execution privileges granted by `ToolRegistry` strictly after permission checks pass. */
type ToolExecutionGrant = {
  readonly gitWriteAccess?: GitWriteScope
}

/** Effects derived from schema-validated input, independent of provider tool names. */
type ToolOperation =
  | { kind: 'read-only' }
  | { kind: 'file-read'; path: string }
  | { kind: 'file-write'; path: string; allowMissing: boolean }
  | {
      kind: 'command'
      intent?: BashCommandIntent
      riskNotice?: string
      requiresSandboxForAutoApproval?: boolean
      gitWriteScope?: GitWriteScope
      gitRemote?: boolean
    }
  | { kind: 'mcp'; server: NonNullable<ToolPermissionData['mcp']>; schemaDigest?: string }
  | { kind: 'memory-write'; scope: 'user' | 'project' }
  | { kind: 'delegate-writable'; role: string; ownedPaths: readonly string[] }
  | { kind: 'unknown' }

export type {
  ActiveBashSandbox,
  BashCommandClassification,
  BashCommandIntent,
  GitWriteScope,
  ToolExecutionGrant,
  ToolInput,
  ToolOperation
}
