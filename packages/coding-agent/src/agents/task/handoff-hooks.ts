import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import {
  canDelegateAtDepth,
  hasMutatingSubagentTool,
  MAX_DELEGATION_DEPTH,
  type DelegateTaskInput,
  type DelegateTaskResult,
  type PermissionMode,
  type SubagentContextMode,
  type SubagentForkFallbackReason,
  type SubagentOutputFormat,
  type SubagentProfile,
  type SubagentStatus
} from '@mico/protocol/schemas'
import { ToolInterceptorBlockedError } from '../../tools/registry'
import {
  buildForkTaskPrefix,
  buildSettledForkPrefix,
  buildSubagentSystemPrompt,
  checkWritableRolePreconditions,
  findSubagentProfile,
  resolveChildAllowedTools,
  resolveForkContext,
  validateOwnedPathsList
} from './fork-context'
import type {
  DelegateTaskToolOptions,
  ResumableWorkerSnapshot,
  SubagentAfterDelegateContext,
  SubagentAfterDelegateDecision,
  SubagentBeforeDelegateContext,
  SubagentBeforeDelegateDecision,
  SubagentRootEvidence
} from './types'
import type { SubagentWorkerStore } from './worker-store'

interface ValidateTaskInputConfig {
  readonly input: DelegateTaskInput
  readonly profiles: ReadonlyMap<string, SubagentProfile>
  readonly workerStore: SubagentWorkerStore
  readonly currentDepth: number
  readonly effectiveMaxDepth: number
  readonly options: DelegateTaskToolOptions
}

function validateDelegateTaskInput(config: ValidateTaskInputConfig): { message: string } | null {
  const { input, profiles, workerStore, currentDepth, effectiveMaxDepth, options } = config
  if (!canDelegateAtDepth(currentDepth, effectiveMaxDepth, options.callerCanDelegate)) {
    return {
      message: `Delegation depth limit reached (currentDepth=${currentDepth}, maxAllowedDepth=${effectiveMaxDepth}, hardCap=${MAX_DELEGATION_DEPTH}). Complete the remaining work directly instead of delegating further.`
    }
  }

  if (input.resumeWorkerId !== undefined) {
    const prompt = input.followUp ?? input.task
    if (!prompt) {
      return {
        message: 'When resumeWorkerId is provided, include followUp (or task) with instructions.'
      }
    }
    if (workerStore.isInFlight(input.resumeWorkerId)) {
      return {
        message: `Worker "${input.resumeWorkerId}" is currently active and cannot be resumed concurrently.`
      }
    }
    const existing = workerStore.get(input.resumeWorkerId)
    if (!existing) {
      return {
        message: `Unknown or evicted workerId "${input.resumeWorkerId}". Start a new DelegateTask call with role and task instead.`
      }
    }
    if (input.role !== undefined) {
      const matchedRole = findSubagentProfile(profiles, input.role)
      if (!matchedRole || matchedRole.id !== existing.role) {
        return {
          message: `Cannot resume worker "${input.resumeWorkerId}" (role "${existing.role}") with mismatched role "${input.role}".`
        }
      }
    }
    const resumeProfile = findSubagentProfile(profiles, existing.role)
    if (!resumeProfile) {
      return {
        message: `Unknown subagent role "${existing.role}" for worker "${input.resumeWorkerId}".`
      }
    }
    const { allowedTools } = resolveChildAllowedTools(
      options.parentRegistry,
      resumeProfile,
      existing.delegationDepth,
      effectiveMaxDepth
    )
    if (allowedTools.length === 0) {
      return {
        message: `Subagent role "${resumeProfile.id}" has no tools authorized by the parent toolset.`
      }
    }
    if (hasMutatingSubagentTool(allowedTools)) {
      const writableCheck = checkWritableRolePreconditions(
        resumeProfile.id,
        input.ownedPaths ?? existing.ownedPaths,
        options
      )
      if (!writableCheck.ok) {
        return { message: writableCheck.message }
      }
    }
    return null
  }

  if (!input.task) {
    return {
      message: 'Provide task when starting a new subagent, or provide resumeWorkerId and followUp.'
    }
  }

  const requestedRole = input.role ?? 'explorer'
  const profile = findSubagentProfile(profiles, requestedRole)
  if (!profile) {
    const available = [...profiles.keys()].join(', ')
    return {
      message: `Unknown subagent role "${requestedRole}". Available roles: ${available}.`
    }
  }

  const { allowedTools } = resolveChildAllowedTools(
    options.parentRegistry,
    profile,
    currentDepth + 1,
    effectiveMaxDepth
  )
  if (allowedTools.length === 0) {
    return {
      message: `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
    }
  }

  if (hasMutatingSubagentTool(allowedTools)) {
    const writableCheck = checkWritableRolePreconditions(profile.id, input.ownedPaths, options)
    if (!writableCheck.ok) {
      return { message: writableCheck.message }
    }
  }

  return null
}

interface BeforeDelegateHookInput {
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly promptText: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
  readonly onBeforeDelegate?: DelegateTaskToolOptions['onBeforeDelegate']
}

async function runBeforeDelegateHook(input: BeforeDelegateHookInput): Promise<{
  readonly promptText: string
  readonly ownedPaths?: readonly string[]
}> {
  let promptText = input.promptText
  let ownedPaths = input.ownedPaths
  if (!input.onBeforeDelegate) {
    return { promptText, ownedPaths }
  }

  const beforeContext: SubagentBeforeDelegateContext = {
    workerId: input.workerId,
    role: input.profile.id,
    profile: input.profile,
    parentToolCallId: input.parentToolCallId,
    task: promptText,
    isResume: input.isResume,
    delegationDepth: input.delegationDepth,
    allowedTools: input.allowedTools,
    permissionMode: input.permissionMode,
    isWritable: input.isWritable,
    ownedPaths,
    verifyCommand: input.verifyCommand,
    rootEvidence: input.rootEvidence,
    signal: input.signal
  }
  let beforeDecision: SubagentBeforeDelegateDecision | void
  try {
    beforeDecision = await input.onBeforeDelegate(beforeContext)
  } catch (error) {
    if (input.signal.aborted) throw error
    throw new ToolInterceptorBlockedError(
      error instanceof Error
        ? `Delegation blocked by onBeforeDelegate hook: ${error.message}`
        : 'Delegation blocked by onBeforeDelegate hook.'
    )
  }
  input.signal.throwIfAborted()
  if (beforeDecision?.action === 'block') {
    throw new ToolInterceptorBlockedError(
      beforeDecision.reason || 'Delegation blocked by onBeforeDelegate hook.'
    )
  }
  if (beforeDecision?.action === 'modify') {
    if (beforeDecision.task !== undefined) {
      const trimmedTask = beforeDecision.task.trim()
      if (trimmedTask) promptText = trimmedTask
    }
    if (beforeDecision.ownedPaths !== undefined) {
      const rechecked = validateOwnedPathsList(beforeDecision.ownedPaths, input.profile.id)
      if (!rechecked.ok) {
        throw new ToolInterceptorBlockedError(rechecked.message)
      }
      ownedPaths = rechecked.paths
    }
  }
  return { promptText, ownedPaths }
}

interface AfterDelegateHookInput {
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly promptText: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly result: DelegateTaskResult
  readonly rawReport?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
  readonly onAfterDelegate?: DelegateTaskToolOptions['onAfterDelegate']
  readonly emitProgress: (status: 'started' | 'resumed' | SubagentStatus) => void
}

async function runAfterDelegateHook(input: AfterDelegateHookInput): Promise<void> {
  if (!input.onAfterDelegate) return

  const afterContext: SubagentAfterDelegateContext = {
    workerId: input.workerId,
    role: input.profile.id,
    profile: input.profile,
    parentToolCallId: input.parentToolCallId,
    task: input.promptText,
    isResume: input.isResume,
    delegationDepth: input.delegationDepth,
    allowedTools: input.allowedTools,
    isWritable: input.isWritable,
    ownedPaths: input.ownedPaths,
    result: input.result,
    rawReport: input.rawReport,
    rootEvidence: input.rootEvidence,
    signal: input.signal
  }
  let afterDecision: SubagentAfterDelegateDecision | void
  try {
    afterDecision = await input.onAfterDelegate(afterContext)
  } catch (error) {
    if (input.signal.aborted) throw error
    throw new ToolInterceptorBlockedError(
      error instanceof Error
        ? `Subagent return blocked by onAfterDelegate hook: ${error.message}`
        : 'Subagent return blocked by onAfterDelegate hook.'
    )
  }
  input.signal.throwIfAborted()
  if (afterDecision?.action === 'block') {
    input.emitProgress('failed')
    throw new ToolInterceptorBlockedError(
      afterDecision.reason || 'Subagent return blocked by onAfterDelegate hook.'
    )
  }
  if (afterDecision?.action === 'redact') {
    input.result.summary = afterDecision.summary
    delete input.result.artifactHandle
    delete input.result.structuredOutput
  }
}

interface PreparedWorkerContext {
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly forkPrefix: ChatProviderMessage[]
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly messages: ChatProviderMessage[]
}

function prepareWorkerContext(config: {
  readonly existingSnapshot?: ResumableWorkerSnapshot
  readonly requestedContextMode: SubagentContextMode
  readonly workerModelKey?: string
  readonly profile: SubagentProfile
  readonly allowedTools: readonly string[]
  readonly outputFormat: SubagentOutputFormat
  readonly promptText: string
  readonly options: DelegateTaskToolOptions
}): PreparedWorkerContext {
  const {
    existingSnapshot,
    requestedContextMode,
    workerModelKey,
    profile,
    allowedTools,
    outputFormat,
    promptText,
    options
  } = config

  let effectiveContextMode: SubagentContextMode
  let forkFallbackReason: SubagentForkFallbackReason | undefined
  let forkPrefix: ChatProviderMessage[]
  let forkTools: readonly ChatProviderTool[] | undefined
  let forkSessionId: string | undefined
  let forkInputBudgetTokens: number | undefined

  if (existingSnapshot) {
    effectiveContextMode = existingSnapshot.effectiveContextMode
    forkPrefix = structuredClone([...existingSnapshot.forkPrefix])
    forkTools = existingSnapshot.forkTools
    forkSessionId = existingSnapshot.forkSessionId
    forkInputBudgetTokens = existingSnapshot.forkInputBudgetTokens
  } else {
    const forkResolution = resolveForkContext(requestedContextMode, workerModelKey, options)
    forkFallbackReason = forkResolution.fallbackReason
    if (forkResolution.forkContext) {
      effectiveContextMode = 'fork'
      forkPrefix = buildSettledForkPrefix(forkResolution.forkContext.messages)
      forkTools = forkResolution.forkContext.tools
      forkSessionId = forkResolution.forkContext.sessionId
      forkInputBudgetTokens = forkResolution.forkContext.inputBudgetTokens
    } else {
      effectiveContextMode = 'isolated'
      forkPrefix = []
    }
  }

  let messages: ChatProviderMessage[]
  if (existingSnapshot) {
    messages = [
      ...structuredClone([...existingSnapshot.messages]),
      { role: 'user', parts: [{ type: 'text', text: promptText }] }
    ]
  } else if (effectiveContextMode === 'fork') {
    messages = [
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: `${buildForkTaskPrefix(profile, allowedTools, outputFormat)}${promptText}`
          }
        ]
      }
    ]
  } else {
    messages = [
      {
        role: 'system',
        parts: [{ type: 'text', text: buildSubagentSystemPrompt(profile, outputFormat) }]
      }
    ]
    if (options.projectInstructions) {
      messages.push({
        role: 'user',
        parts: [{ type: 'text', text: options.projectInstructions }]
      })
    }
    messages.push({ role: 'user', parts: [{ type: 'text', text: promptText }] })
  }

  return {
    effectiveContextMode,
    forkFallbackReason,
    forkPrefix,
    forkTools,
    forkSessionId,
    forkInputBudgetTokens,
    messages
  }
}

export {
  prepareWorkerContext,
  runAfterDelegateHook,
  runBeforeDelegateHook,
  validateDelegateTaskInput
}
