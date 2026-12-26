import {
  type AggregatedUsage,
  addProviderUsage,
  createChildTelemetryContext,
  emptyAggregatedUsage,
  type TelemetryContext
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  JsonObject,
  ThinkingSelection
} from '@mico/ai-providers'
import {
  formatResearchProgress,
  type ResearchForkFallbackReason,
  ResearchInputSchema,
  type ResearchMode,
  type ResearchOutputFormat,
  type ResearchResult
} from '@mico/protocol/schemas'
import { defineAgentTool, emitToolOutputDelta, ToolValidationError } from '../../tools/contract'
import type { ToolRegistry } from '../../tools/registry'
import { investigate, ResearchWorkerError } from './executor'
import {
  effectiveUsageTokens,
  findResearchRole,
  mergeAggregatedUsage,
  resolveTaskForkContext
} from './fork-context'
import {
  extractRequiredMemoryPremises,
  formatStructuredPremises,
  validateResearchPremises
} from './premise-guard'
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  MAX_MODEL_STEPS,
  MAX_TASKS_PER_TURN,
  TASK_TIMEOUT_MS,
  type DelegateResearchToolOptions,
  type ForkContextResolution,
  type ResolvedResearchProvider
} from './types'

/** A fresh registry owns the delegation budget for one admitted parent turn. */
function createDelegateResearchTool(
  provider: ChatProvider,
  readRegistry: (parentToolCallId: string, workerId?: string) => ToolRegistry,
  projectInstructions?: string,
  options?: DelegateResearchToolOptions
) {
  const limits = options?.limits
  const steps = Math.min(limits?.maxSteps ?? MAX_MODEL_STEPS, MAX_MODEL_STEPS)
  const timeout = Math.min(limits?.timeoutMs ?? TASK_TIMEOUT_MS, TASK_TIMEOUT_MS)
  let tasksLeft = Math.min(limits?.maxTasks ?? MAX_TASKS_PER_TURN, MAX_TASKS_PER_TURN)
  const cacheRetention: CacheRetention = options?.cacheRetention ?? 'short'
  const maxTotalWorkerTokens =
    options?.maxTotalWorkerTokens !== undefined &&
    Number.isFinite(options.maxTotalWorkerTokens) &&
    options.maxTotalWorkerTokens > 0
      ? Math.floor(options.maxTotalWorkerTokens)
      : undefined
  const maxConsecutiveFailures =
    options?.maxConsecutiveFailures !== undefined &&
    Number.isFinite(options.maxConsecutiveFailures) &&
    options.maxConsecutiveFailures > 0
      ? Math.floor(options.maxConsecutiveFailures)
      : DEFAULT_MAX_CONSECUTIVE_FAILURES
  let cumulativeWorkerTokens = 0
  let lastFailureSignature: string | null = null
  let consecutiveIdenticalFailures = 0
  let circuitOpenReason: string | null = null

  const recordWorkerOutcome = (status: 'completed' | 'failed', failureSignature?: string): void => {
    if (status === 'completed') {
      lastFailureSignature = null
      consecutiveIdenticalFailures = 0
      return
    }
    if (!failureSignature) return
    if (failureSignature === lastFailureSignature) {
      consecutiveIdenticalFailures += 1
    } else {
      lastFailureSignature = failureSignature
      consecutiveIdenticalFailures = 1
    }
    if (consecutiveIdenticalFailures >= maxConsecutiveFailures && circuitOpenReason === null) {
      circuitOpenReason = `Research circuit breaker opened after ${consecutiveIdenticalFailures} consecutive identical worker failures. Inspect the workspace directly.`
    }
  }

  return defineAgentTool({
    name: 'DelegateResearch',
    // Carpool delegation-tax discipline + LangChain Forked vs Isolated routing + deterministic Premise-Guard.
    description:
      "Delegate up to three independent workspace questions in parallel to read-only research workers (up to six workers per turn). Workers have read-only access to Read, Glob, Grep, ReadToolResult, and RunToolProgram. Avoid delegating single-file or <=3-step lookups — run parallel Read/Grep directly in the main loop to avoid the 1.5-3.3x multi-agent delegation tax. Choose mode 'isolated' (default) for clean-room parallel searches or unbiased audits, or mode 'fork' to continue a deep investigation over heavy already-loaded parent context with a warm KV cache (falls back to 'isolated' when cache is cold or worker model differs). Optionally pick named roles via role/taskRoles or structured JSON via outputFormat/taskOutputFormats. Premise-Guard: tag Fact:/Memory: assertions with [checked: path:line], [memory: scope/key], or [hypothesis], or supply structured premises; when [memory] premises are present, Premise Verdicts are mechanically verified. Returns ordered findings or failures.",
    inputSchema: ResearchInputSchema,
    // Independent workers run together inside the call. Separate delegations and mutations stay ordered.
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async validateInput({ tasks, premises, role, taskRoles, taskOutputFormats }) {
      const error = validateResearchPremises(tasks, premises)
      if (error !== null) return { message: error }
      if (taskRoles && taskRoles.length > tasks.length) {
        return {
          message: `taskRoles length (${taskRoles.length}) cannot exceed tasks length (${tasks.length}).`
        }
      }
      if (taskOutputFormats && taskOutputFormats.length > tasks.length) {
        return {
          message: `taskOutputFormats length (${taskOutputFormats.length}) cannot exceed tasks length (${tasks.length}).`
        }
      }
      if (options?.roles?.length && !options.resolveProvider) {
        const requestedRoles = new Set<string>()
        if (role !== undefined) requestedRoles.add(role)
        for (const taskRole of taskRoles ?? []) requestedRoles.add(taskRole)
        for (const candidate of requestedRoles) {
          if (!findResearchRole(options.roles, candidate)) {
            const validRoles = options.roles.map((entry) => entry.id).join(', ')
            return {
              message: `Unknown research role "${candidate}". Available roles: ${validRoles}.`
            }
          }
        }
      }
      return null
    },
    async execute(
      { tasks, mode, role, taskRoles, outputFormat, taskOutputFormats, premises },
      context
    ) {
      const premiseError = validateResearchPremises(tasks, premises)
      if (premiseError !== null) {
        throw new ToolValidationError(premiseError)
      }
      if (circuitOpenReason !== null) {
        throw new Error(circuitOpenReason)
      }
      if (maxTotalWorkerTokens !== undefined && cumulativeWorkerTokens >= maxTotalWorkerTokens) {
        throw new Error(
          `The research token budget for this turn (${cumulativeWorkerTokens}/${maxTotalWorkerTokens} tokens) was reached. Inspect the workspace directly.`
        )
      }
      if (tasks.length > tasksLeft)
        throw new Error(
          `Only ${tasksLeft} research worker(s) remain for this turn. Inspect the workspace directly or submit fewer tasks.`
        )
      tasksLeft -= tasks.length
      const sharedBaseReads = tasks.length === 1 ? readRegistry(context.toolCallId) : undefined
      const sharedPrefixKey = `research-${context.toolCallId}`
      const formattedPremises =
        premises && premises.length > 0 ? formatStructuredPremises(premises) : ''

      interface SettledTaskRecord {
        readonly result: ResearchResult
        readonly effectiveMode: ResearchMode
        readonly roleUsed?: string
        readonly forkFallbackReason?: ResearchForkFallbackReason
        readonly unverifiedPremises: readonly string[]
        readonly usage: AggregatedUsage
      }

      const settledRecords = await Promise.all(
        tasks.map(async (task, index): Promise<SettledTaskRecord> => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), timeout)
          const signal = AbortSignal.any([context.signal, controller.signal])
          const progress = (status: 'started' | ResearchResult['status']): void => {
            if (!context.signal.aborted)
              emitToolOutputDelta(context, {
                stream: 'preview',
                delta: formatResearchProgress(index, status)
              })
          }

          const requestedRole = taskRoles?.[index] ?? role
          const matchedRole = findResearchRole(options?.roles, requestedRole)
          let roleUsed = matchedRole?.id
          const explicitOutputFormat = taskOutputFormats?.[index] ?? outputFormat
          const taskOutputFormat: ResearchOutputFormat = explicitOutputFormat ?? 'markdown'
          const taskRequestedMode: ResearchMode = mode ?? matchedRole?.defaultMode ?? 'isolated'
          let forkResolution: ForkContextResolution = {}
          let effectiveMode: ResearchMode = 'isolated'
          let taskUsage = emptyAggregatedUsage()

          progress('started')
          try {
            let resolvedProvider: ResolvedResearchProvider | undefined
            try {
              resolvedProvider = options?.resolveProvider?.(matchedRole?.id ?? requestedRole)
            } catch {
              throw new ResearchWorkerError(
                'The research profile or its model is unavailable. Check the profile in Agents settings.'
              )
            }
            if (resolvedProvider) roleUsed ??= requestedRole
            const workerProvider = resolvedProvider?.provider ?? provider
            const workerModelKey = resolvedProvider?.modelKey ?? matchedRole?.modelKey
            const workerThinkingEffort: ThinkingSelection =
              resolvedProvider?.thinkingEffort ?? matchedRole?.thinkingEffort ?? 'none'
            forkResolution = resolveTaskForkContext(taskRequestedMode, workerModelKey, options)
            effectiveMode = forkResolution.forkContext ? 'fork' : 'isolated'
            if (circuitOpenReason !== null) {
              throw new ResearchWorkerError(circuitOpenReason)
            }
            if (
              maxTotalWorkerTokens !== undefined &&
              cumulativeWorkerTokens >= maxTotalWorkerTokens
            ) {
              throw new ResearchWorkerError(
                'The research token budget for this turn was reached. Narrow the assignment.'
              )
            }
            const requiredMemoryPremises = extractRequiredMemoryPremises(task, premises)
            const requirePremiseVerdicts =
              Boolean(formattedPremises) || requiredMemoryPremises.length > 0
            const taskBody = formattedPremises ? `${formattedPremises}\n\n${task}` : task
            const profileSections: string[] = []
            if (limits?.instructions && !matchedRole) {
              profileSections.push(`Research profile from the user:\n${limits.instructions}`)
            }
            if (matchedRole?.instructions) {
              profileSections.push(
                `Research role (${matchedRole.name}):\n${matchedRole.instructions}`
              )
            }
            const assignedTask =
              profileSections.length > 0
                ? `${profileSections.join('\n\n')}\n\nAssignment:\n${taskBody}`
                : taskBody
            const child = options?.telemetry
              ? createChildTelemetryContext(
                  options.telemetry,
                  `delegate-research:${context.toolCallId}:${index}`
                )
              : undefined
            const workerTelemetry: TelemetryContext | undefined =
              child && resolvedProvider
                ? {
                    ...child,
                    sink: {
                      ...child.sink,
                      onSpanEnd: (span) =>
                        child.sink.onSpanEnd?.({
                          ...span,
                          providerId: resolvedProvider.providerId ?? workerProvider.provider,
                          modelId: resolvedProvider.modelId ?? workerProvider.modelId
                        })
                    }
                  }
                : child

            const taskBaseReads =
              sharedBaseReads ?? readRegistry(context.toolCallId, `research-${index}`)

            const outcome = await investigate({
              provider: workerProvider,
              baseReads: taskBaseReads,
              task: assignedTask,
              signal,
              sharedPrefixKey,
              cacheRetention,
              steps,
              thinkingEffort: workerThinkingEffort,
              outputFormat: taskOutputFormat,
              projectInstructions,
              forkContext: forkResolution.forkContext,
              requirePremiseVerdicts,
              requiredMemoryPremises,
              telemetry: workerTelemetry,
              getInitialTaint: options?.getInitialTaint,
              onTaintObserved: options?.onTaintObserved,
              onUsage: (stepUsage) => {
                const prevTokens = effectiveUsageTokens(taskUsage)
                taskUsage = addProviderUsage(taskUsage, stepUsage)
                const delta = Math.max(0, effectiveUsageTokens(taskUsage) - prevTokens)
                if (delta > 0) cumulativeWorkerTokens += delta
              },
              getMidRunStopReason: (step) => {
                if (circuitOpenReason !== null) return circuitOpenReason
                if (
                  step > 1 &&
                  maxTotalWorkerTokens !== undefined &&
                  cumulativeWorkerTokens >= maxTotalWorkerTokens
                ) {
                  return 'The research token budget for this turn was reached. Narrow the assignment.'
                }
                return null
              }
            })

            recordWorkerOutcome('completed')
            progress('completed')
            const result: Extract<ResearchResult, { status: 'completed' }> = {
              task,
              status: 'completed',
              report: outcome.report
            }
            if (roleUsed !== undefined) result.roleUsed = roleUsed
            if (explicitOutputFormat !== undefined) result.outputFormat = explicitOutputFormat
            if (outcome.unverifiedPremises.length > 0) {
              result.unverifiedPremises = [...outcome.unverifiedPremises]
            }
            if (forkResolution.fallbackReason !== undefined) {
              result.forkFallbackReason = forkResolution.fallbackReason
            }
            return {
              result,
              effectiveMode,
              roleUsed,
              forkFallbackReason: forkResolution.fallbackReason,
              unverifiedPremises: outcome.unverifiedPremises,
              usage: taskUsage
            }
          } catch (error) {
            progress('failed')
            const parentAborted = context.signal.aborted
            const workerTimedOut = !parentAborted && controller.signal.aborted
            const reason = signal.aborted
              ? 'The research worker was interrupted or timed out.'
              : error instanceof ResearchWorkerError
                ? error.message
                : 'The research worker could not complete the provider request. Inspect the workspace directly.'
            if (!parentAborted) {
              const failureSignature = workerTimedOut
                ? 'timeout'
                : error instanceof ResearchWorkerError
                  ? `worker:${error.message}`
                  : `provider:${error instanceof Error ? error.message.trim().slice(0, 120) : 'unknown'}`
              recordWorkerOutcome('failed', failureSignature)
            }
            const result: Extract<ResearchResult, { status: 'failed' }> = {
              task,
              status: 'failed',
              error: reason
            }
            if (roleUsed !== undefined) result.roleUsed = roleUsed
            if (forkResolution.fallbackReason !== undefined) {
              result.forkFallbackReason = forkResolution.fallbackReason
            }
            return {
              result,
              effectiveMode,
              roleUsed,
              forkFallbackReason: forkResolution.fallbackReason,
              unverifiedPremises: [],
              usage: taskUsage
            }
          } finally {
            clearTimeout(timer)
            controller.abort()
          }
        })
      )

      // All workers retain ownership of their requests until settled, even on cancellation.
      context.signal.throwIfAborted()
      const results = settledRecords.map((record) => record.result)
      const output = JSON.stringify(results)
      if (results.every((result) => result.status === 'failed')) throw new Error(output)

      let aggregatedWorkerUsage = emptyAggregatedUsage()
      const allForked = settledRecords.every((record) => record.effectiveMode === 'fork')
      const anyForked = settledRecords.some((record) => record.effectiveMode === 'fork')
      const aggregateMode = allForked ? 'fork' : anyForked ? 'mixed' : 'isolated'
      const unverifiedSet = new Set<string>()
      let firstFallbackReason: ResearchForkFallbackReason | undefined
      const taskDetails: JsonObject[] = []

      for (let index = 0; index < settledRecords.length; index += 1) {
        const record = settledRecords[index]
        aggregatedWorkerUsage = mergeAggregatedUsage(aggregatedWorkerUsage, record.usage)
        if (firstFallbackReason === undefined && record.forkFallbackReason !== undefined) {
          firstFallbackReason = record.forkFallbackReason
        }
        for (const premise of record.unverifiedPremises) {
          unverifiedSet.add(premise)
        }
        const taskDetail: JsonObject = {
          taskIndex: index,
          status: record.result.status,
          mode: record.effectiveMode
        }
        if (record.roleUsed !== undefined) taskDetail.roleUsed = record.roleUsed
        if (record.forkFallbackReason !== undefined) {
          taskDetail.forkFallbackReason = record.forkFallbackReason
        }
        if (record.unverifiedPremises.length > 0) {
          taskDetail.unverifiedPremises = [...record.unverifiedPremises]
        }
        if (record.usage.stepsWithUsage > 0) {
          taskDetail.workerUsage = { ...record.usage }
        }
        taskDetails.push(taskDetail)
      }

      const details: JsonObject = {
        mode: aggregateMode,
        completedTasks: results.filter((result) => result.status === 'completed').length,
        failedTasks: results.filter((result) => result.status === 'failed').length,
        taskDetails
      }
      if (firstFallbackReason !== undefined) {
        details.forkFallbackReason = firstFallbackReason
      }
      if (unverifiedSet.size > 0) {
        details.unverifiedPremises = [...unverifiedSet]
      }
      if (aggregatedWorkerUsage.stepsWithUsage > 0) {
        details.workerUsage = { ...aggregatedWorkerUsage }
      }
      if (cumulativeWorkerTokens > 0) {
        details.totalTurnWorkerTokens = cumulativeWorkerTokens
      }
      if (circuitOpenReason !== null) {
        details.circuitBreakerTripped = true
      }
      return { output, details }
    }
  })
}

export { createDelegateResearchTool }
