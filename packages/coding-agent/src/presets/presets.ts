import type { CodeModeLoadout } from '@mico/protocol'
import type { PromptPreset } from '../prompt/system-prompt'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../governance/policy'
import type { ToolProfile } from '../ports/execution-policy'

type AgentSessionApprovalPolicy =
  | 'auto-approve'
  | 'deny-all'
  | ((request: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalOutcome>)

interface AgentSessionAutoCompactionOptions {
  enabled: boolean
  budgetTokens?: number
  contextWindow?: number
  reserveTokens?: number
  keepRecentTokens?: number
  midTurn?: boolean
  maxSummaryChars?: number
}

/** Pure declarative configuration preset for `createAgentSession`. */
interface AgentSessionPreset {
  readonly toolProfile: ToolProfile
  readonly promptPreset: PromptPreset
  readonly discoverGuidance: boolean
  readonly discoverSkills: boolean
  readonly enableObservations: boolean
  readonly approval: AgentSessionApprovalPolicy
  readonly codeMode?: CodeModeLoadout
}

/**
 * Minimal coding preset: 4-tool substrate (`Read`, `Write`, `Edit`, `Bash`),
 * zero ambient disk discovery, and fail-closed `approval: 'deny-all'`.
 */
const minimalPreset: AgentSessionPreset = {
  toolProfile: 'minimal',
  promptPreset: 'minimal',
  discoverGuidance: false,
  discoverSkills: false,
  enableObservations: false,
  approval: 'deny-all'
}

/**
 * Full workspace preset: project guidance and skill discovery enabled, full toolset,
 * observation handles enabled, and fail-closed `approval: 'deny-all'`.
 */
const workspacePreset: AgentSessionPreset = {
  toolProfile: 'full',
  promptPreset: 'standard',
  discoverGuidance: true,
  discoverSkills: true,
  enableObservations: true,
  approval: 'deny-all',
  codeMode: 'hybrid'
}

export { minimalPreset, workspacePreset }
export type { AgentSessionApprovalPolicy, AgentSessionAutoCompactionOptions, AgentSessionPreset }
