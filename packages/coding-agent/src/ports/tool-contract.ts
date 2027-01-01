import type { ToolErrorKind } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type {
  CommandIntent as BashCommandIntent,
  OsSandboxBackend,
  ToolPermissionData
} from '@mico/protocol'

type ActiveBashSandbox = OsSandboxBackend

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

type BashCommandIntentResult = BashCommandClassification & {
  requiresSandboxForAutoApproval?: boolean
  /** Actionable safe alternative command or rewrite suggestion when flagged/blocked. */
  safeAlternative?: string
}

type BashNetworkDirection = 'inbound' | 'outbound' | 'both' | 'none'

type BashGitAccessSummary = {
  /** Minimum scoped write access to Git metadata required in the workspace sandbox. */
  readonly writeScope: GitWriteScope
  /** True if any part of the command contacts a remote repository. */
  readonly isRemote: boolean
  /** Recognized subcommands in execution order, lowercased. */
  readonly subcommands: readonly string[]
}

interface BashCommandAnalyzer {
  classifyIntent(command: string): BashCommandIntentResult
  isReadOnly(command: string): boolean
  analyzeGitAccess(command: string): BashGitAccessSummary
  extractNetworkDirection?(command: string): BashNetworkDirection
}

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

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
}

type ToolInput = JsonObject

/** Authorized execution privileges granted by `ToolRegistry` strictly after permission checks pass. */
type ToolExecutionGrant = {
  /** A single authorized Windows Git query, never a general metadata read grant. */
  readonly gitInspection?: 'status' | 'diff'
  readonly gitWriteAccess?: GitWriteScope
}

type FileWriteTarget = { readonly path: string; readonly allowMissing: boolean }

/** Permission effects of a call. Internal session updates can still require exclusive scheduling. */
type ToolOperation =
  | { kind: 'read-only' }
  | { kind: 'file-read'; path: string }
  | (FileWriteTarget & {
      kind: 'file-write'
      readonly additionalTargets?: readonly FileWriteTarget[]
    })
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

export { ToolPermissionDeniedError }
type BeforeToolCallContext = {
  toolCallId: string
  toolName: string
  input: ToolInput
  cwd: string
  signal: AbortSignal
}

type BeforeToolCallDecision =
  | { action: 'allow' }
  | { action: 'ask'; reason?: string }
  | { action: 'block'; reason: string }
  | { action: 'modify'; input: ToolInput; askReason?: string }

type AfterToolCallContext = {
  toolCallId: string
  toolName: string
  input: ToolInput
  output: string
  details?: JsonValue
  isError: boolean
  errorKind?: ToolErrorKind
  cwd: string
  signal: AbortSignal
}

type AfterToolCallModification = {
  output?: string
  details?: JsonValue
  isError?: boolean
}

type ToolInterceptors = {
  beforeToolCall?: (
    context: BeforeToolCallContext
  ) => Promise<BeforeToolCallDecision | void> | BeforeToolCallDecision | void
  afterToolCall?: (
    context: AfterToolCallContext
  ) => Promise<AfterToolCallModification | void> | AfterToolCallModification | void
}

export type {
  ActiveBashSandbox,
  AfterToolCallContext,
  AfterToolCallModification,
  BashCommandAnalyzer,
  BashCommandClassification,
  BashCommandIntent,
  BashCommandIntentResult,
  BashGitAccessSummary,
  BashNetworkDirection,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  CanonicalApprovalCommandKey,
  GitWriteScope,
  PrecomputedShellCommandFacts,
  ToolExecutionGrant,
  ToolInput,
  ToolInterceptors,
  ToolOperation
}
