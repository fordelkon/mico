import type { JsonObject } from '@mico/ai-providers'
import type { OsSandboxBackend, ToolPermissionData } from '@mico/protocol'

type ActiveBashSandbox = OsSandboxBackend

type BashCommandIntent = 'read_only' | 'workspace_verify' | 'standard' | 'dangerous'

/**
 * Scoped Git repository write access required by an approved pure-Git command
 * inside a `workspace-write` OS sandbox:
 * - `'none'`: blocks writes. MXC checks read access separately.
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

type BashNetworkDirection = 'inbound' | 'outbound' | 'both' | 'none'

type CanonicalApprovalCommandKey =
  | { readonly kind: 'argv'; readonly executable: string; readonly argv: readonly string[] }
  | { readonly kind: 'script'; readonly shellMode: string; readonly script: string }

type PrecomputedShellCommandFacts = {
  readonly raw: string
  readonly trimmed: string
  readonly isReadOnly: boolean
  readonly isDestructive: boolean
  readonly isZeroLocalRead: boolean
  readonly hasMaskedExitCode: boolean
  readonly isVerificationSuite: boolean
  readonly networkDirection: BashNetworkDirection
  readonly simpleTokens: readonly string[] | null
  readonly strictSimpleTokens: readonly string[] | null
  readonly normalizedGrantPrefix: string | null
  readonly canonicalApprovalKey: CanonicalApprovalCommandKey
  readonly gitSubcommands: readonly string[]
  readonly isPureGitCommand: boolean
  readonly gitHasPathOverride: boolean
}

type ToolInput = JsonObject

/** Authorized execution privileges granted by `ToolRegistry` strictly after permission checks pass. */
type ToolExecutionGrant = {
  /** A single authorized Windows Git query, never a general metadata read grant. */
  readonly gitInspection?: 'status' | 'diff'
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
      gitInspection?: ToolExecutionGrant['gitInspection']
      gitWriteScope?: GitWriteScope
      gitRemote?: boolean
      analyzed?: PrecomputedShellCommandFacts
    }
  | { kind: 'mcp'; server: NonNullable<ToolPermissionData['mcp']>; schemaDigest?: string }
  | { kind: 'memory-write'; scope: 'user' | 'project' }
  | { kind: 'delegate-writable'; role: string; ownedPaths: readonly string[] }
  | { kind: 'unknown' }

export type {
  ActiveBashSandbox,
  BashCommandClassification,
  BashCommandIntent,
  BashNetworkDirection,
  CanonicalApprovalCommandKey,
  GitWriteScope,
  PrecomputedShellCommandFacts,
  ToolExecutionGrant,
  ToolInput,
  ToolOperation
}
