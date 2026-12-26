import { randomUUID } from 'node:crypto'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  runModelLoop,
  StepLimitError,
  TextGeneration,
  type AgentEvent,
  type TelemetryContext
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  JsonObject,
  JsonValue,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  SubagentContextMode,
  SubagentEventKind,
  SubagentEventRecord,
  SubagentForkFallbackReason,
  SubagentOutputFormat,
  SubagentProfile,
  SubagentRunRecord,
  SubagentRunState,
  SubagentUsage,
  SubagentWorktreeInfo
} from '@mico/protocol'
import * as z from 'zod'
import type { TurnObservations } from '../../context/observations'
import { prepareTurnInput } from '../../context/provider-input'
import type { SubagentEventSink } from '../../ports/subagent-events'
import type {
  SubagentRunStorePort,
  SubagentWorkerHistorySnapshot
} from '../../ports/subagent-run-store'
import {
  SubagentBudgetGuard,
  spillOversizedTextToCas,
  type WrapUpTriggerReason
} from './budget-guard'
import type { ChildDispatcherHandle } from './child-dispatch'
import { maybeCompactSubagentHistory } from './compaction'
import {
  findMissingPremiseVerdicts,
  mergePremiseVerdictsFollowUp,
  stripOptionalJsonFence,
  type RequiredMemoryPremise
} from './premise-guard'
import {
  addSubagentUsage,
  DEFAULT_MAX_RETRY_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  emptySubagentUsage,
  toSubagentUsage,
  type SteeringMessageItem,
  type SubagentBudgetConfig,
  type SubagentOutputValidator,
  type SubagentRunOutcome
} from './types'

const JsonValueSchema = z.json()

function tryParseJsonValue(text: string): JsonValue | undefined {
  const unwrapped = stripOptionalJsonFence(text)
  if (!unwrapped) return undefined
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(unwrapped))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function createZodOutputValidator(
  schema: z.ZodType<JsonValue>,
  description?: string
): SubagentOutputValidator {
  return {
    description,
    validate(value: JsonValue) {
      const parsed = schema.safeParse(value)
      if (parsed.success) {
        return { ok: true, value: parsed.data }
      }
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ')
      return { ok: false, error: issues || 'Output did not match schema.' }
    }
  }
}

interface SubagentRunnerInput {
  readonly runId: string
  readonly sessionId: string
  readonly workerId: string
  readonly profile: SubagentProfile
  readonly delegationDepth: number
  readonly resumed: boolean
  readonly outputFormat: SubagentOutputFormat
  readonly outputValidator?: SubagentOutputValidator
  readonly requiredMemoryPremises: readonly RequiredMemoryPremise[]
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkPrefixTokens: number
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly initialMessages: readonly ChatProviderMessage[]
  readonly priorUsage?: SubagentUsage
  readonly priorStepsUsed?: number
  readonly budget: SubagentBudgetConfig
  readonly budgetGuard: SubagentBudgetGuard
  readonly provider: ChatProvider
  readonly thinkingEffort: ThinkingSelection
  readonly cacheRetention: CacheRetention
  readonly sharedPrefixKey: string
  readonly childDispatcher: ChildDispatcherHandle
  readonly workerObservations: TurnObservations
  readonly parentObservations?: TurnObservations
  readonly onSpillArtifact?: (
    content: string,
    meta: { runId: string; workerId: string; role: string; byteLength: number }
  ) => string | undefined
  readonly runStore: SubagentRunStorePort
  readonly eventSink?: SubagentEventSink
  readonly signal: AbortSignal
  readonly timeoutController: AbortController
  readonly steeringQueue: SteeringMessageItem[]
  readonly telemetry?: TelemetryContext
  readonly textGeneration?: TextGeneration
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly worktreeInfo?: SubagentWorktreeInfo
  readonly deferSettlement?: boolean
  readonly onFirstStepSettled?: () => void
  readonly onRecordUpdated?: (record: SubagentRunRecord) => void
  readonly now?: () => number
}

function emitSafe(
  sink: SubagentEventSink | undefined,
  event: Parameters<SubagentEventSink['emit']>[0]
): void {
  if (!sink) return
  try {
    sink.emit(event)
  } catch {
    // Live observers are best-effort and must never disrupt subagent execution.
  }
}

/**
 * Unified `SubagentRunner` built directly on `@mico/agent-core` `runModelLoop`:
 * - Streams `output_delta`, `event`, and `run_snapshot` to `SubagentEventSink` + `SubagentRunStorePort`.
 * - Enforces 4-layer soft budget wrap-up (no 512 KiB stream killer): 80% tail warning in
 *   `prepareNextStep`, 100% or `StopAgent({ mode: 'wrap_up' })` 1-shot `toolChoice: 'none'`
 *   wrap-up via `onStepLimit` / `getSteering.disableTools` / `onAfterStep`.
 * - Performs independent mid-run subagent auto-compaction inside `prepareNextStep` (>85% tokens, >=3 steps).
 * - Supports mid-run steering via `getSteering`, 1-shot JSON / `outputSchema` repair turn and
 *   Premise Verdicts follow-up inside `onAfterStep`, transient retries (`maxAttempts: 2`), and
 *   `stepStallTimeoutMs`.
 * - Persists full worker history on EVERY terminal state (`completed`, `partial_budget`, `failed`,
 *   `timeout`, `aborted`) so zero work is lost and any worker can be resumed.
 */
async function runUnifiedSubagent(input: SubagentRunnerInput): Promise<SubagentRunOutcome> {
  const now = input.now ?? (() => Date.now())
  const textGeneration = input.textGeneration ?? new TextGeneration()
  const priorUsage = input.priorUsage ?? emptySubagentUsage()
  const priorStepsUsed = input.priorStepsUsed ?? 0
  const effectiveInputBudget =
    input.effectiveContextMode === 'fork' && input.forkInputBudgetTokens !== undefined
      ? Math.max(input.budget.maxInputTokens, input.forkInputBudgetTokens)
      : input.budget.maxInputTokens

  // Schema-filtered tools in isolated mode; verbatim parent tools in fork mode while
  // runtime child dispatch strictly enforces `allowedTools` and `mcpGate`.
  const activeDefinitions =
    input.effectiveContextMode === 'fork' && input.forkTools !== undefined
      ? input.forkTools
      : input.childDispatcher.definitions

  const toolContext = {
    observations: input.workerObservations,
    definitions: activeDefinitions,
    historyBudgets: input.childDispatcher.historyBudgets
  }

  let currentState: SubagentRunState = 'running'
  let invocationUsage = emptyAggregatedUsage()
  let invocationSteps = 0
  let latestHistory: ChatProviderMessage[] = structuredClone([...input.initialMessages])
  let rawReport = ''
  let pendingBaseReportForVerdicts: string | undefined
  let jsonRepairUsed = false
  let jsonRepairPendingPrompt: string | undefined
  let premiseRepairUsed = false
  let firstStepNotified = false
  let lastThinkingStep = 0
  let compactionsPerformed = 0
  let consecutiveCompactionFailures = 0
  let activeLoopElapsedMs = 0
  let lastEstimatedInputTokens = 0
  let pauseResumeFromLoopEvent: (() => void) | undefined

  const notifyFirstStepOnce = (): void => {
    if (firstStepNotified) return
    firstStepNotified = true
    input.onFirstStepSettled?.()
  }

  const persistEvent = (
    kind: SubagentEventKind,
    fields: {
      state?: SubagentRunState
      message?: string
      toolCallId?: string
      toolName?: string
      payload?: JsonObject
    } = {}
  ): void => {
    const record: SubagentEventRecord = {
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: input.runId,
      sessionId: input.sessionId,
      workerId: input.workerId,
      role: input.profile.id,
      kind,
      timestamp: now()
    }
    if (fields.state !== undefined) record.state = fields.state
    if (fields.message !== undefined) record.message = fields.message
    if (fields.toolCallId !== undefined) record.toolCallId = fields.toolCallId
    if (fields.toolName !== undefined) record.toolName = fields.toolName
    if (fields.payload !== undefined) record.payload = fields.payload

    void Promise.resolve(input.runStore.appendEvent(record)).catch(() => {})
    emitSafe(input.eventSink, { type: 'event', event: record })
  }

  const buildHistorySnapshot = (timestamp: number): SubagentWorkerHistorySnapshot => {
    const snapshot: SubagentWorkerHistorySnapshot = {
      runId: input.runId,
      workerId: input.workerId,
      role: input.profile.id,
      effectiveContextMode: input.effectiveContextMode,
      forkPrefix: structuredClone([...input.forkPrefix]),
      messages: structuredClone(latestHistory),
      updatedAt: timestamp
    }
    if (input.forkTools !== undefined) {
      return {
        ...snapshot,
        forkTools: input.forkTools,
        forkSessionId: input.forkSessionId,
        forkInputBudgetTokens: input.forkInputBudgetTokens,
        ownedPaths: input.ownedPaths ? [...input.ownedPaths] : undefined,
        verifyCommand: input.verifyCommand
      }
    }
    if (
      input.forkSessionId !== undefined ||
      input.forkInputBudgetTokens !== undefined ||
      input.ownedPaths !== undefined ||
      input.verifyCommand !== undefined
    ) {
      return {
        ...snapshot,
        forkSessionId: input.forkSessionId,
        forkInputBudgetTokens: input.forkInputBudgetTokens,
        ownedPaths: input.ownedPaths ? [...input.ownedPaths] : undefined,
        verifyCommand: input.verifyCommand
      }
    }
    return snapshot
  }

  const pushProgress = (
    nextState: SubagentRunState,
    extra: { startedAt?: number; summary?: string; checkpoint?: boolean } = {}
  ): Promise<void> => {
    currentState = nextState
    const ts = now()
    const cumulativeUsage = addSubagentUsage(priorUsage, toSubagentUsage(invocationUsage))
    const budgetSnapshot = input.budgetGuard.snapshot(activeLoopElapsedMs)
    const updated = input.runStore.updateRunProgress(input.runId, {
      state: nextState,
      effectiveContextMode: input.effectiveContextMode,
      forkFallbackReason: input.forkFallbackReason,
      budget: budgetSnapshot,
      usage: cumulativeUsage,
      history: extra.checkpoint ? buildHistorySnapshot(ts) : undefined,
      worktree: input.worktreeInfo,
      startedAt: extra.startedAt,
      summary: extra.summary,
      updatedAt: ts
    })
    return Promise.resolve(updated)
      .then((rec) => {
        if (rec) {
          input.onRecordUpdated?.(rec)
          emitSafe(input.eventSink, { type: 'run_snapshot', run: rec })
        }
      })
      .catch((error: Error) => {
        if (extra.checkpoint) throw error
      })
  }

  const transitionToWrapUp = (reason: WrapUpTriggerReason): string => {
    input.budgetGuard.markWrapUpStarted(reason)
    // Remove any wrap-up markers already queued so we never double-inject the wrap-up prompt.
    for (let i = input.steeringQueue.length - 1; i >= 0; i -= 1) {
      if (input.steeringQueue[i].disableTools === true) {
        input.steeringQueue.splice(i, 1)
      }
    }
    const prompt = input.budgetGuard.buildWrapUpPrompt(reason)
    void pushProgress('wrapping_up')
    persistEvent('state_changed', {
      state: 'wrapping_up',
      payload: { reason },
      message: 'Transitioning to final tool-free wrap-up synthesis turn.'
    })
    return prompt
  }

  const loopSignal = AbortSignal.any([input.signal, input.timeoutController.signal])

  const buildPreparedStep = (history: readonly ChatProviderMessage[], toolsAllowed: boolean) => {
    const workerBudget = Math.max(1_024, effectiveInputBudget - input.forkPrefixTokens)
    const { request, measurement } = prepareTurnInput({
      history,
      toolContext,
      applicationInputBudgetTokens: workerBudget,
      toolsAllowed: true,
      thinkingEffort: input.thinkingEffort,
      signal: loopSignal,
      prepareMessages: (projected) => [...projected]
    })
    lastEstimatedInputTokens = input.forkPrefixTokens + measurement.estimatedInputTokens
    if (input.forkPrefix.length > 0) {
      request.messages = [...input.forkPrefix, ...request.messages]
    }
    request.cacheRetention = input.cacheRetention
    request.sessionId =
      input.effectiveContextMode === 'fork' ? input.forkSessionId : input.sharedPrefixKey
    request.collectPerformanceMetrics = true
    if (!toolsAllowed) {
      if (Boolean(request.tools?.length) && input.cacheRetention !== 'none') {
        request.toolChoice = 'none'
      } else {
        request.tools = undefined
        if (request.toolChoice !== undefined) request.toolChoice = undefined
      }
    }
    return request
  }

  const validateStructuredReport = (
    reportText: string
  ):
    | {
        readonly ok: true
        readonly structuredOutput?: JsonValue
        readonly normalizedReport: string
      }
    | { readonly ok: false; readonly error: string } => {
    if (input.outputFormat !== 'json' && input.outputValidator === undefined) {
      return { ok: true, normalizedReport: reportText }
    }
    const parsed = tryParseJsonValue(reportText)
    if (parsed === undefined) {
      return { ok: false, error: 'Response was not valid JSON.' }
    }
    if (input.outputValidator) {
      const checked = input.outputValidator.validate(parsed)
      if (!checked.ok) {
        return { ok: false, error: checked.error }
      }
      return {
        ok: true,
        structuredOutput: checked.value,
        normalizedReport: JSON.stringify(checked.value)
      }
    }
    return {
      ok: true,
      structuredOutput: parsed,
      normalizedReport: JSON.stringify(parsed)
    }
  }

  let terminalState: SubagentRunState
  let terminalError: string | undefined
  let finalReport: string
  let structuredOutput: JsonValue | undefined

  input.budgetGuard.startClock()

  try {
    const loopInput: Parameters<typeof runModelLoop>[0] = {
      provider: input.provider,
      messages: input.initialMessages,
      registry: input.childDispatcher.port,
      thinkingEffort: input.thinkingEffort,
      signal: loopSignal,
      maxSteps: input.budget.maxSteps,
      maxAttempts: input.maxAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS,
      retryDelayMs: input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      stepStallTimeoutMs: input.budget.stepStallTimeoutMs,
      telemetry: input.telemetry,
      getSteering() {
        if (input.steeringQueue.length === 0) return undefined
        const snapshotItems = [...input.steeringQueue]
        const disableTools = snapshotItems.some((item) => item.disableTools === true)
        return {
          texts: snapshotItems.map((item) => item.message),
          disableTools,
          apply: () => {
            input.steeringQueue.splice(0, snapshotItems.length)
            void Promise.resolve(input.runStore.consumePendingSteering(input.runId)).catch(() => {})
            if (disableTools && !input.budgetGuard.hasStartedWrapUp()) {
              transitionToWrapUp('stop_wrap_up')
            }
          }
        }
      },
      async prepareNextStep(context) {
        activeLoopElapsedMs = context.elapsedMs ?? activeLoopElapsedMs
        if (input.budgetGuard.hasStartedWrapUp()) return undefined

        let workingHistory: ChatProviderMessage[] = [...context.history]
        let changed = false

        // Independent mid-run subagent auto-compaction (>85% of maxInputTokens & remainingSteps >= 3).
        const remainingSteps =
          context.remainingSteps ?? Math.max(0, input.budget.maxSteps - invocationSteps)
        const compaction = await maybeCompactSubagentHistory({
          history: workingHistory,
          tools: activeDefinitions,
          maxInputTokens: Math.max(1_024, effectiveInputBudget - input.forkPrefixTokens),
          remainingSteps,
          provider: input.provider,
          textGeneration,
          signal: loopSignal,
          thresholdRatio: input.budget.compactionThresholdRatio,
          minRemainingSteps: input.budget.compactionMinRemainingSteps,
          consecutiveFailures: consecutiveCompactionFailures,
          telemetry: input.telemetry
        })
        if (compaction.compacted) {
          workingHistory = compaction.messages
          compactionsPerformed += 1
          consecutiveCompactionFailures = 0
          changed = true
          persistEvent('progress', {
            message: `Compacted subagent history from ${compaction.tokensBefore} to ${compaction.tokensAfter} estimated tokens.`,
            payload: {
              compacted: true,
              tokensBefore: compaction.tokensBefore,
              tokensAfter: compaction.tokensAfter
            }
          })
        } else if (compaction.failed) {
          consecutiveCompactionFailures += 1
        }

        // Layer 2: >= 80% soft budget warning appended at tail (preserving earlier KV prefix).
        const warningText = input.budgetGuard.consumeSoftWarningPrompt(activeLoopElapsedMs)
        if (warningText !== undefined) {
          workingHistory = [
            ...workingHistory,
            { role: 'user', parts: [{ type: 'text', text: warningText }] }
          ]
          changed = true
          persistEvent('budget_warning', {
            message: warningText
          })
        }

        if (changed) {
          latestHistory = [...workingHistory]
          return workingHistory
        }
        return undefined
      },
      prepareStep(history, toolsAllowed, context) {
        activeLoopElapsedMs = context.elapsedMs ?? activeLoopElapsedMs
        latestHistory = [...history]
        return buildPreparedStep(history, toolsAllowed)
      },
      onStepLimit(context) {
        activeLoopElapsedMs = context.elapsedMs
        if (jsonRepairPendingPrompt !== undefined) {
          const repairPrompt = jsonRepairPendingPrompt
          jsonRepairPendingPrompt = undefined
          return { action: 'wrap_up', prompt: repairPrompt }
        }
        if (!input.budgetGuard.hasStartedWrapUp()) {
          const reason = input.budgetGuard.hasRequestedExternalWrapUp()
            ? 'stop_wrap_up'
            : 'step_limit'
          const prompt = transitionToWrapUp(reason)
          return { action: 'wrap_up', prompt }
        }
        return { action: 'throw' }
      },
      onEvent(event: AgentEvent) {
        if (event.type === 'agent_start') {
          const startedAt = now()
          void pushProgress('running', { startedAt })
          persistEvent('state_changed', { state: 'running', message: 'Subagent loop started.' })
          return
        }
        if (event.type === 'text_delta') {
          input.budgetGuard.observeStreamDeltaChars(event.delta.length)
          emitSafe(input.eventSink, {
            type: 'output_delta',
            runId: input.runId,
            workerId: input.workerId,
            delta: event.delta,
            timestamp: now()
          })
          return
        }
        if (event.type === 'thinking_delta') {
          input.budgetGuard.observeStreamDeltaChars(event.delta.length)
          // Redaction metadata can arrive at the end of the block. Publish only activity.
          if (lastThinkingStep !== event.step) {
            lastThinkingStep = event.step
            persistEvent('progress', {
              message: 'Thinking',
              payload: { phase: 'thinking', step: event.step }
            })
          }
          return
        }
        if (event.type === 'tool_execution_start') {
          persistEvent('tool_call', {
            toolCallId: event.call.toolCallId,
            toolName: event.call.toolName,
            payload: { phase: 'start', step: event.step }
          })
          return
        }
        if (event.type === 'tool_execution_end') {
          persistEvent('tool_call', {
            toolCallId: event.execution.trace.toolCallId,
            toolName: event.execution.trace.toolName,
            payload: {
              phase: 'end',
              step: event.step,
              isError: event.execution.result.isError,
              durationMs: event.execution.trace.durationMs ?? 0
            }
          })
          return
        }
        if (event.type === 'loop_paused') {
          if (!pauseResumeFromLoopEvent) {
            pauseResumeFromLoopEvent = input.budgetGuard.pauseClock()
          }
          void pushProgress('waiting_approval')
          persistEvent('approval_requested', {
            state: 'waiting_approval',
            message: `Subagent paused: ${event.reason}`
          })
          return
        }
        if (event.type === 'loop_resumed') {
          pauseResumeFromLoopEvent?.()
          pauseResumeFromLoopEvent = undefined
          const resumedState: SubagentRunState = input.budgetGuard.hasStartedWrapUp()
            ? 'wrapping_up'
            : 'running'
          void pushProgress(resumedState)
          persistEvent('approval_resolved', {
            state: resumedState,
            message: `Subagent resumed after ${event.pausedMs}ms pause.`
          })
          return
        }
        if (event.type === 'steering_applied') {
          // User sends are recorded on admission. This batch can include internal prompts.
          persistEvent('progress', {
            message: 'Applied pending instructions.',
            payload: { step: event.step, steeringCount: event.texts.length }
          })
          return
        }
        if (event.type === 'step_end') {
          invocationUsage = addProviderUsage(invocationUsage, event.usage)
          input.budgetGuard.recordStepEnd(event.step, event.usage, lastEstimatedInputTokens)
          notifyFirstStepOnce()
          persistEvent('progress', {
            message: `Completed step ${event.step.index}.`,
            payload: {
              step: event.step.index,
              toolCalls: event.step.toolResults.length
            }
          })
        }
      },
      onStep(step) {
        invocationSteps += 1
        latestHistory = [...latestHistory, step.assistant]
        if (step.toolResults.length > 0) {
          latestHistory = [...latestHistory, { role: 'tool', parts: step.toolResults }]
          rawReport = ''
          return
        }
        let stepText = ''
        for (const part of step.assistant.parts) {
          if (part.type === 'text') stepText += part.text
        }
        if (pendingBaseReportForVerdicts !== undefined) {
          rawReport = mergePremiseVerdictsFollowUp(
            pendingBaseReportForVerdicts,
            stepText,
            input.outputFormat
          )
          pendingBaseReportForVerdicts = undefined
        } else {
          rawReport = stepText
        }
      },
      async onAfterStep(step, context) {
        activeLoopElapsedMs = context.elapsedMs ?? activeLoopElapsedMs
        // onStep has paired the assistant call with its results. Persist both before another request.
        await pushProgress(currentState, { checkpoint: step.toolResults.length > 0 })

        // If we just executed the single wrap-up synthesis step, stop cleanly now.
        if (input.budgetGuard.hasStartedWrapUp()) {
          input.budgetGuard.markWrapUpCompleted()
          return { action: 'stop' }
        }

        // If the step ran tools and a non-step budget ceiling or StopAgent wrap_up fired
        // before maxSteps, immediately trigger the 1-shot toolChoice:'none' synthesis step.
        const remainingSteps =
          context.remainingSteps ?? Math.max(0, input.budget.maxSteps - invocationSteps)
        if (step.toolResults.length > 0 && remainingSteps > 0) {
          const forcedReason = input.budgetGuard.detectForcedWrapUpReason(activeLoopElapsedMs)
          if (forcedReason !== undefined) {
            const prompt = transitionToWrapUp(forcedReason)
            return {
              action: 'continue',
              disableTools: true,
              continuationPrompt: prompt
            }
          }
          return undefined
        }

        // Model produced a text-only response (no tool calls).
        if (step.toolResults.length === 0) {
          if (input.budgetGuard.hasRequestedExternalWrapUp()) {
            transitionToWrapUp('stop_wrap_up')
            input.budgetGuard.markWrapUpCompleted()
            return { action: 'stop' }
          }

          const candidateReport = rawReport.trim()

          // 1-shot outputFormat / outputSchema JSON repair turn (runs before Premise Verdicts
          // so malformed JSON is repaired first rather than patched as markdown).
          if (
            (input.outputFormat === 'json' || input.outputValidator !== undefined) &&
            !jsonRepairUsed
          ) {
            const validation = validateStructuredReport(candidateReport)
            if (!validation.ok) {
              jsonRepairUsed = true
              const schemaNote = input.outputValidator?.description
                ? ` Expected schema: ${input.outputValidator.description}.`
                : ''
              const premiseNote =
                input.requiredMemoryPremises.length > 0
                  ? ` Include "premiseVerdicts" for: ${input.requiredMemoryPremises.map((item) => item.label).join(', ')}.`
                  : ''
              const repairPrompt = `Your previous response failed JSON validation (${validation.error}).${schemaNote}${premiseNote} Reformat ONLY your previous findings into strictly valid JSON with no markdown fences or surrounding prose. Do not call any tools.`
              if (remainingSteps <= 0) {
                jsonRepairPendingPrompt = repairPrompt
              }
              return {
                action: 'continue',
                disableTools: true,
                continuationPrompt: repairPrompt
              }
            }
          }

          // 1-shot Premise Verdicts follow-up if required [memory: ...] entries were omitted.
          if (
            candidateReport.length > 0 &&
            input.requiredMemoryPremises.length > 0 &&
            !premiseRepairUsed
          ) {
            const missing = findMissingPremiseVerdicts(
              candidateReport,
              input.requiredMemoryPremises,
              input.outputFormat
            )
            if (missing.length > 0) {
              premiseRepairUsed = true
              pendingBaseReportForVerdicts = candidateReport
              const labels = missing.map((item) => item.label).join(', ')
              const verdictPrompt =
                input.outputFormat === 'json'
                  ? `Your previous JSON report omitted required premiseVerdicts for: ${labels}. Return ONLY a valid JSON object {"premiseVerdicts": {...}} mapping each key to "confirmed", "contradicted (evidence)", or "not checked". Do not call any tools.`
                  : `Your previous report omitted required Premise Verdicts for: ${labels}. Reply ONLY with a "Premise Verdicts:" section classifying each item as "confirmed", "contradicted (evidence)", or "not checked". Do not call any tools.`
              return {
                action: 'continue',
                disableTools: true,
                continuationPrompt: verdictPrompt
              }
            }
          }
        }

        return undefined
      }
    }

    await runModelLoop(loopInput)

    const trimmedReport = rawReport.trim()
    if (input.budgetGuard.wasWrapUpTriggered()) {
      terminalState = 'partial_budget'
      finalReport =
        trimmedReport ||
        `Subagent "${input.profile.id}" reached its budget limit after ${invocationSteps} step(s). Resume via SendAgent to continue.`
      if (trimmedReport && (input.outputFormat === 'json' || input.outputValidator !== undefined)) {
        const parsed = validateStructuredReport(trimmedReport)
        if (parsed.ok) {
          structuredOutput = parsed.structuredOutput
          finalReport = parsed.normalizedReport
        }
      }
    } else if (!trimmedReport) {
      terminalState = 'failed'
      terminalError = 'The subagent returned an empty response.'
      finalReport = terminalError
    } else {
      const validation = validateStructuredReport(trimmedReport)
      if (!validation.ok) {
        terminalState = 'failed'
        terminalError = `Invalid structured JSON output after repair retry: ${validation.error}`
        finalReport = terminalError
      } else {
        terminalState = 'completed'
        finalReport = validation.normalizedReport
        structuredOutput = validation.structuredOutput
      }
    }
  } catch (error) {
    if (input.signal.aborted) {
      terminalState = 'aborted'
      terminalError =
        input.signal.reason instanceof Error
          ? input.signal.reason.message
          : 'Subagent run was aborted.'
      finalReport = rawReport.trim() || terminalError
    } else if (input.timeoutController.signal.aborted || input.budgetGuard.isTimedOut()) {
      terminalState = 'timeout'
      terminalError = `Subagent "${input.profile.id}" timed out after ${input.budget.timeoutMs}ms of active execution.`
      finalReport = rawReport.trim() || terminalError
    } else if (error instanceof StepLimitError) {
      terminalState = 'partial_budget'
      terminalError = `Subagent "${input.profile.id}" reached its step limit (${input.budget.maxSteps}).`
      finalReport = rawReport.trim() || terminalError
    } else {
      terminalState = 'failed'
      terminalError = error instanceof Error ? error.message : 'Subagent failed unexpectedly.'
      finalReport = rawReport.trim() || terminalError
    }
  } finally {
    pauseResumeFromLoopEvent?.()
    pauseResumeFromLoopEvent = undefined
    notifyFirstStepOnce()
    input.budgetGuard.dispose()
  }

  // Layer 1 + Layer 4: CAS spillover for reports > 8 KiB + full state persistence on EVERY terminal state.
  const spilled = spillOversizedTextToCas(finalReport, {
    observations: input.parentObservations ?? input.workerObservations,
    secondaryObservations: input.parentObservations ? input.workerObservations : undefined,
    customSpill: input.onSpillArtifact
      ? (content, byteLength) =>
          input.onSpillArtifact?.(content, {
            runId: input.runId,
            workerId: input.workerId,
            role: input.profile.id,
            byteLength
          })
      : undefined,
    toolName: 'SpawnAgent',
    runId: input.runId,
    kind: 'subagent_report',
    label: 'subagent report'
  })

  const cumulativeUsage = addSubagentUsage(priorUsage, toSubagentUsage(invocationUsage))
  const cumulativeBudget = input.budgetGuard.snapshot(activeLoopElapsedMs)
  const finalBudget: typeof cumulativeBudget = {
    ...cumulativeBudget,
    stepsUsed: priorStepsUsed + invocationSteps
  }
  const finishedAt = now()
  const historySnapshot = buildHistorySnapshot(finishedAt)

  if (!input.deferSettlement) {
    const settledRecord = await input.runStore.settleRun(input.runId, {
      state: terminalState,
      effectiveContextMode: input.effectiveContextMode,
      forkFallbackReason: input.forkFallbackReason,
      budget: finalBudget,
      usage: cumulativeUsage,
      worktree: input.worktreeInfo,
      summary: spilled.text,
      artifactHandle: spilled.artifactHandle,
      structuredOutput,
      error: terminalError,
      finishedAt,
      updatedAt: finishedAt,
      history: historySnapshot
    })
    if (settledRecord) {
      input.onRecordUpdated?.(settledRecord)
      emitSafe(input.eventSink, { type: 'run_snapshot', run: settledRecord })
    }
    const terminalEventKind: SubagentEventKind =
      terminalState === 'completed' || terminalState === 'partial_budget'
        ? 'completed'
        : terminalState === 'aborted'
          ? 'aborted'
          : 'failed'
    persistEvent(terminalEventKind, {
      state: terminalState,
      message: terminalError ?? spilled.text.slice(0, 512)
    })
  }

  return {
    runId: input.runId,
    workerId: input.workerId,
    role: input.profile.id,
    state: terminalState,
    summary: spilled.text,
    rawReport: finalReport,
    artifactHandle: spilled.artifactHandle,
    structuredOutput,
    error: terminalError,
    usage: cumulativeUsage,
    budget: finalBudget,
    delegationDepth: input.delegationDepth,
    effectiveContextMode: input.effectiveContextMode,
    forkFallbackReason: input.forkFallbackReason,
    resumed: input.resumed,
    worktree: input.worktreeInfo,
    history: latestHistory,
    wrapUpTriggered: input.budgetGuard.wasWrapUpTriggered(),
    compactionsPerformed
  }
}

export { createZodOutputValidator, runUnifiedSubagent, tryParseJsonValue, type SubagentRunnerInput }
