import { randomUUID } from 'node:crypto'
import { createChildTelemetryContext } from '@mico/agent-core'
import type { CacheRetention, ThinkingSelection } from '@mico/ai-providers'
import {
  attenuatePermissionMode,
  canDelegateAtDepth,
  DelegateTaskInputSchema,
  formatSubagentProgress,
  hasMutatingSubagentTool,
  MAX_DELEGATION_DEPTH,
  MAX_RESUMABLE_WORKERS,
  resolveEffectiveMaxDelegationDepth,
  type PermissionMode,
  type SubagentOutputFormat,
  type SubagentStatus
} from '@mico/protocol/schemas'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { TurnObservations } from '../../context/observations'
import {
  defineAgentTool,
  emitToolOutputDelta,
  registerTool,
  ToolValidationError,
  type RegisteredAgentTool
} from '../../tools/contract'
import type { ToolInterceptors } from '../../tools/execution/interceptors'
import type { ToolRegistry } from '../../tools/registry'
import type { ProgramTaintSummary } from '../../tools/code-mode/tool-program'
import { FileLeaseRegistry } from '../isolation/file-leases'
import type { PatchTransactionResult } from '../isolation/patch-transaction'
import { runWorkerModelLoop } from './executor'
import {
  buildResultDetails,
  checkWritableRolePreconditions,
  findSubagentProfile,
  mergeProfiles,
  resolveChildAllowedTools
} from './fork-context'
import {
  prepareWorkerContext,
  runAfterDelegateHook,
  runBeforeDelegateHook,
  validateDelegateTaskInput
} from './handoff-hooks'
import { finalizeWorkerResult } from './result-finalizer'
import type {
  ChildRegistryRequest,
  DelegateTaskToolOptions,
  ResumableWorkerSnapshot,
  WritableWorkerLoopOutcome
} from './types'
import { SubagentWorkerStore } from './worker-store'
import { executeWritableWorker } from './writable-executor'

/**
 * Programmable Role-Based Child Agent tool (`DelegateTask`) supporting built-in and custom
 * profiles, hard delegation depth bounds (`MAX_DELEGATION_DEPTH = 4`), monotonic permission
 * and toolset attenuation, isolated writable worktrees with exclusive file leases and atomic
 * patch transactions, isolated vs warm-fork KV-cache routing, bounded resumable worker LRU
 * (`MAX_RESUMABLE_WORKERS = 8`), Waggle CAS `artifactHandle` spillover (> 8 KiB), outbound and
 * return handoff hooks, and validated JSON output with 1 automatic repair retry.
 */
function createDelegateTaskTool(options: DelegateTaskToolOptions) {
  const profiles = mergeProfiles(options.profiles, options.replaceBuiltInProfiles)
  const workerStore = options.workerStore ?? new SubagentWorkerStore(MAX_RESUMABLE_WORKERS)
  const fileLeases = options.fileLeases ?? new FileLeaseRegistry()
  const currentDepth = options.currentDepth ?? 0
  const effectiveMaxDepth = resolveEffectiveMaxDelegationDepth(
    options.maxDelegationDepth,
    options.callerCanDelegate
  )
  const parentPermissionMode: PermissionMode = options.parentPermissionMode ?? 'default'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const createWorkerId =
    options.createWorkerId ?? ((role: string) => `wrk_${role}_${randomUUID().slice(0, 8)}`)
  const availableRoleList = [...profiles.keys()].map((id) => `'${id}'`).join(', ')

  return defineAgentTool({
    name: 'DelegateTask',
    description: `Delegate a focused subtask to a role-specialized child subagent (available roles: ${availableRoleList}), or resume a previous worker via resumeWorkerId + followUp. Enforces strict delegation depth limits (<= 4), monotonic permission/toolset attenuation, isolated worktrees + exclusive ownedPaths leases for writable roles, isolated or warm-fork KV-cache routing, Waggle CAS spillover for outputs > 8 KiB, and optional validated JSON output.`,
    inputSchema: DelegateTaskInputSchema,
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async validateInput(input) {
      return validateDelegateTaskInput({
        input,
        profiles,
        workerStore,
        currentDepth,
        effectiveMaxDepth,
        options
      })
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
      if (!canDelegateAtDepth(currentDepth, effectiveMaxDepth, options.callerCanDelegate)) {
        throw new ToolValidationError(
          `Delegation depth limit reached (currentDepth=${currentDepth}, maxAllowedDepth=${effectiveMaxDepth}, hardCap=${MAX_DELEGATION_DEPTH}).`
        )
      }

      const resumeWorkerId = input.resumeWorkerId
      const isResume = resumeWorkerId !== undefined
      let existingSnapshot: ResumableWorkerSnapshot | undefined
      if (resumeWorkerId !== undefined) {
        if (!workerStore.acquireInFlight(resumeWorkerId)) {
          throw new ToolValidationError(
            `Worker "${resumeWorkerId}" is currently active and cannot be resumed concurrently.`
          )
        }
        existingSnapshot = workerStore.get(resumeWorkerId)
        if (!existingSnapshot) {
          workerStore.releaseInFlight(resumeWorkerId)
          throw new ToolValidationError(
            `Unknown or evicted workerId "${resumeWorkerId}". Start a new DelegateTask call.`
          )
        }
      }

      const roleId = existingSnapshot?.role ?? input.role ?? 'explorer'
      const profile = findSubagentProfile(profiles, roleId)
      if (!profile) {
        if (resumeWorkerId !== undefined) workerStore.releaseInFlight(resumeWorkerId)
        throw new ToolValidationError(`Unknown subagent role "${roleId}".`)
      }

      const workerId = existingSnapshot?.workerId ?? createWorkerId(profile.id)
      if (!isResume && !workerStore.acquireInFlight(workerId)) {
        throw new ToolValidationError(`Worker "${workerId}" is already active.`)
      }

      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        const delegationDepth = existingSnapshot?.delegationDepth ?? currentDepth + 1
        const outputFormat: SubagentOutputFormat = input.outputFormat ?? 'markdown'
        const resolvedProvider = options.resolveProvider?.(profile)
        const workerProvider = resolvedProvider?.provider ?? options.provider
        const workerModelKey = resolvedProvider?.modelKey ?? profile.modelKey
        const workerThinkingEffort: ThinkingSelection =
          resolvedProvider?.thinkingEffort ?? profile.thinkingEffort ?? 'none'

        // Monotonic permission & toolset attenuation.
        const effectivePermissionMode = attenuatePermissionMode(
          parentPermissionMode,
          profile.permissionMode
        )
        const { allowedTools, childCanDelegate } = resolveChildAllowedTools(
          options.parentRegistry,
          profile,
          delegationDepth,
          effectiveMaxDepth
        )
        if (allowedTools.length === 0) {
          throw new ToolValidationError(
            `Subagent role "${profile.id}" has no tools authorized by the parent toolset.`
          )
        }

        const isWritable = hasMutatingSubagentTool(allowedTools)
        let effectiveOwnedPaths: readonly string[] | undefined =
          input.ownedPaths ?? existingSnapshot?.ownedPaths
        const effectiveVerifyCommand = input.verifyCommand ?? existingSnapshot?.verifyCommand
        let mainCwd = options.parentRegistry.cwd

        if (isWritable) {
          const writableCheck = checkWritableRolePreconditions(
            profile.id,
            effectiveOwnedPaths,
            options
          )
          if (!writableCheck.ok) {
            throw new ToolValidationError(writableCheck.message)
          }
          effectiveOwnedPaths = writableCheck.paths
          mainCwd = writableCheck.mainCwd
        }

        // Host-side root evidence passed ONLY to handoff hooks, NEVER into worker prompt messages.
        const rootEvidence = options.getRootEvidence?.() ?? options.rootEvidence
        const initialPromptText = isResume
          ? (input.followUp ?? input.task ?? '')
          : (input.task ?? '')

        const beforeResult = await runBeforeDelegateHook({
          workerId,
          profile,
          parentToolCallId: context.toolCallId,
          promptText: initialPromptText,
          isResume,
          delegationDepth,
          allowedTools,
          permissionMode: effectivePermissionMode,
          isWritable,
          ownedPaths: effectiveOwnedPaths,
          verifyCommand: effectiveVerifyCommand,
          rootEvidence,
          signal: context.signal,
          onBeforeDelegate: options.onBeforeDelegate
        })
        const promptText = beforeResult.promptText
        effectiveOwnedPaths = beforeResult.ownedPaths

        const preparedContext = prepareWorkerContext({
          existingSnapshot,
          requestedContextMode: input.contextMode ?? profile.contextMode,
          workerModelKey,
          profile,
          allowedTools,
          outputFormat,
          promptText,
          options
        })
        const {
          effectiveContextMode,
          forkFallbackReason,
          forkPrefix,
          forkTools,
          forkSessionId,
          forkInputBudgetTokens,
          messages
        } = preparedContext
        const workerObservations = existingSnapshot?.observations ?? new TurnObservations()

        const emitProgress = (status: 'started' | 'resumed' | SubagentStatus): void => {
          if (!context.signal.aborted) {
            emitToolOutputDelta(context, {
              stream: 'preview',
              delta: formatSubagentProgress(workerId, profile.id, status)
            })
          }
        }

        timer = setTimeout(() => controller.abort(), profile.timeoutMs)
        const signal = AbortSignal.any([context.signal, controller.signal])

        const forkPrefixTokens =
          forkPrefix.length > 0
            ? estimatePreparedContextTokens(forkPrefix, []).estimatedInputTokens
            : 0
        const effectiveBudget =
          effectiveContextMode === 'fork'
            ? Math.max(profile.maxInputTokens, forkInputBudgetTokens ?? 128_000)
            : profile.maxInputTokens

        const workerTelemetry = options.telemetry
          ? createChildTelemetryContext(
              options.telemetry,
              `delegate-task:${profile.id}:${workerId}`
            )
          : undefined
        const sharedPrefixKey = `subagent-${profile.id}-${workerId}`

        const initialTaint = options.getInitialTaint?.()
        let workerPrivateDataRead = Boolean(initialTaint?.privateDataRead)
        let workerUntrustedExternal = Boolean(initialTaint?.untrustedExternalIngested)
        const getWorkerTaint = (): ProgramTaintSummary => ({
          privateDataRead: workerPrivateDataRead,
          untrustedExternalIngested: workerUntrustedExternal
        })
        const observeWorkerTaint = (summary: ProgramTaintSummary): void => {
          workerPrivateDataRead = workerPrivateDataRead || summary.privateDataRead
          workerUntrustedExternal = workerUntrustedExternal || summary.untrustedExternalIngested
          if (summary.privateDataRead || summary.untrustedExternalIngested) {
            options.onTaintObserved?.({
              privateDataRead: workerPrivateDataRead,
              untrustedExternalIngested: workerUntrustedExternal
            })
          }
        }

        const runWorkerLoop = (
          baseChildRegistry: ToolRegistry
        ): Promise<WritableWorkerLoopOutcome> =>
          runWorkerModelLoop({
            baseChildRegistry,
            profile,
            allowedTools,
            outputFormat,
            workerObservations,
            options,
            dispatcherContext: {
              profile,
              effectivePermissionMode,
              delegationDepth,
              effectiveMaxDepth,
              childCanDelegate,
              workerProvider,
              workerModelKey,
              workerTelemetry,
              workerStore,
              fileLeases,
              getWorkerTaint,
              observeWorkerTaint,
              rootEvidence,
              createNestedDelegateTaskTool: (nestedOptions) =>
                registerTool(createDelegateTaskTool(nestedOptions))
            },
            effectiveContextMode,
            forkPrefix,
            forkPrefixTokens,
            forkTools,
            forkSessionId,
            effectiveBudget,
            cacheRetention,
            sharedPrefixKey,
            messages,
            workerProvider,
            workerThinkingEffort,
            workerTelemetry,
            signal,
            parentSignal: context.signal,
            timeoutController: controller
          })

        const buildChildRegistry = (
          cwdOverride?: string,
          extraInterceptors?: ToolInterceptors,
          toolOverrides?: readonly RegisteredAgentTool[]
        ): ToolRegistry => {
          if (options.createChildRegistry) {
            const request: ChildRegistryRequest = {
              workerId,
              role: profile.id,
              parentToolCallId: context.toolCallId,
              allowedTools,
              permissionMode: effectivePermissionMode,
              profile,
              delegationDepth,
              cwd: cwdOverride,
              interceptors: extraInterceptors
            }
            return options.createChildRegistry(request)
          }
          return options.parentRegistry.createAttenuatedChild(allowedTools, {
            cwd: cwdOverride,
            permissionMode: effectivePermissionMode,
            workerId,
            role: profile.id,
            parentToolCallId: context.toolCallId,
            interceptors: extraInterceptors,
            toolOverrides,
            dontAsk: options.dontAsk
          })
        }

        emitProgress(isResume ? 'resumed' : 'started')

        let loopOutcome: WritableWorkerLoopOutcome
        let patchResult: PatchTransactionResult | undefined

        if (!isWritable) {
          loopOutcome = await runWorkerLoop(buildChildRegistry())
        } else {
          const writableOutcome = await executeWritableWorker({
            workerId,
            profile,
            parentToolCallId: context.toolCallId,
            mainCwd,
            allowedTools,
            effectivePermissionMode,
            effectiveOwnedPaths,
            effectiveVerifyCommand,
            delegationDepth,
            messages,
            options,
            fileLeases,
            signal,
            parentSignal: context.signal,
            timeoutController: controller,
            buildChildRegistry,
            runWorkerLoop
          })
          loopOutcome = writableOutcome.outcome
          patchResult = writableOutcome.patchResult
        }

        context.signal.throwIfAborted()

        const { result, rawReportForHook } = finalizeWorkerResult({
          workerId,
          roleId: profile.id,
          parentToolCallId: context.toolCallId,
          isResume,
          delegationDepth,
          effectiveContextMode,
          forkFallbackReason,
          forkPrefix,
          forkTools,
          forkSessionId,
          forkInputBudgetTokens,
          effectiveOwnedPaths,
          effectiveVerifyCommand,
          existingSnapshot,
          workerObservations,
          workerStore,
          options,
          loopOutcome,
          patchResult
        })

        await runAfterDelegateHook({
          workerId,
          profile,
          parentToolCallId: context.toolCallId,
          promptText,
          isResume,
          delegationDepth,
          allowedTools,
          isWritable,
          ownedPaths: effectiveOwnedPaths,
          result,
          rawReport: rawReportForHook,
          rootEvidence,
          signal: context.signal,
          onAfterDelegate: options.onAfterDelegate,
          emitProgress
        })

        emitProgress(result.status)
        return {
          output: JSON.stringify(result),
          details: buildResultDetails(result)
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        controller.abort()
        workerStore.releaseInFlight(workerId)
      }
    }
  })
}

export { createDelegateTaskTool }
