import type { ApprovalMode, SandboxMode } from '../permissions/permissions'
import {
  SUBAGENT_KEY_PATTERN,
  type SUBAGENT_SEND_INTENTS,
  type SubagentContextMode,
  type SubagentIsolationMode,
  type SubagentMergeMode,
  type SubagentOutputFormat,
  type SubagentPremise,
  type SubagentRoleId
} from './records'

type SubagentSendIntent = (typeof SUBAGENT_SEND_INTENTS)[number]

type SpawnAgentSpec = {
  key?: string
  shareFrom?: string[]
  role?: SubagentRoleId
  title?: string
  taskNodeId?: string
  task: string
  premises?: SubagentPremise[]
  contextMode?: SubagentContextMode
  isolationMode?: SubagentIsolationMode
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  mergePolicy?: SubagentMergeMode
  outputFormat?: SubagentOutputFormat
  ownedPaths?: string[]
  verifyCommand?: string
  maxSteps?: number
  timeoutMs?: number
}

interface SpawnAgentInput extends Partial<SpawnAgentSpec> {
  agents?: SpawnAgentSpec[]
  background?: boolean
  /** Allow the parent turn to finish while this background assignment is still active. */
  detached?: boolean
}

type SendAgentInput = {
  runId: string
  message: string
  intent?: SubagentSendIntent
  /** Reject a message if this run has since started another assignment. */
  assignmentId?: string
  /** Request a correlated update when the condition in an ask is met. */
  followUp?: boolean
  /** Bind an answer to a specific outstanding worker question. */
  replyTo?: string
  wait?: boolean
  timeoutMs?: number
}

type WaitAgentsInput = {
  runIds: string[]
  mode?: 'all' | 'any'
  timeoutMs?: number
}

type StopAgentInput = {
  runId: string
  reason?: string
  discardWorktree?: boolean
}

type SubagentSharingIssue = {
  index: number
  field: 'key' | 'shareFrom'
  message: string
}

/** Resolve aliases within one batch, including forward references. */
function getSubagentSharingIssues(
  agents: readonly Pick<SpawnAgentSpec, 'key' | 'shareFrom'>[]
): SubagentSharingIssue[] {
  const issues: SubagentSharingIssue[] = []
  const keys = new Set<string>()
  for (const [index, { key }] of agents.entries()) {
    if (key === undefined) continue
    if (!SUBAGENT_KEY_PATTERN.test(key)) {
      issues.push({ index, field: 'key', message: 'Invalid worker key.' })
    } else if (keys.has(key)) {
      issues.push({ index, field: 'key', message: `Duplicate worker key "${key}".` })
    }
    keys.add(key)
  }
  for (const [index, { key, shareFrom }] of agents.entries()) {
    const seen = new Set<string>()
    for (const source of shareFrom ?? []) {
      let message: string | undefined
      if (source === key) message = 'A worker cannot share with itself.'
      else if (!keys.has(source)) message = `Unknown worker key "${source}" in this batch.`
      else if (seen.has(source)) message = `Duplicate source "${source}" in shareFrom.`
      if (message) issues.push({ index, field: 'shareFrom', message })
      seen.add(source)
    }
  }
  return issues
}

export type { SendAgentInput, SpawnAgentInput, SpawnAgentSpec, StopAgentInput, WaitAgentsInput }
export { getSubagentSharingIssues }
