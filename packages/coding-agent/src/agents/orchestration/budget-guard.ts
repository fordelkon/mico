import type { AgentStep } from '@mico/agent-core'
import type { ProviderUsage } from '@mico/ai-providers'
import { createPausableBudgetTimer, type PausableBudgetTimer } from '@mico/code-mode'
import {
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_SPILL_BYTES,
  type SubagentBudgetSnapshot,
  type SubagentRunState
} from '@mico/protocol'
import { splitsPair } from '../../context/compaction/text-utils'
import type { TurnObservations } from '../../context/observations/observations'
import { ToolValidationError } from '../../tools/contract'
import {
  type ActiveWorkerSemaphore,
  DEFAULT_SOFT_WARNING_RATIO,
  HANDLE_PATTERN,
  type SubagentBudgetConfig,
  type SubagentCoordinatorOptions
} from './types'

type WrapUpTriggerReason =
  'step_limit' | 'tool_call_limit' | 'output_token_limit' | 'time_limit' | 'stop_wrap_up'

interface SpilledTextResult {
  readonly text: string
  readonly artifactHandle?: string
  readonly spilled: boolean
  readonly byteLength: number
}

interface SpillToCasOptions {
  readonly observations?: TurnObservations
  readonly secondaryObservations?: TurnObservations
  readonly customSpill?: (content: string, byteLength: number) => string | undefined
  readonly toolName: string
  readonly toolCallId?: string
  readonly runId?: string
  readonly kind: string
  readonly label?: string
}

interface SubagentBudgetGuardOptions {
  readonly config: SubagentBudgetConfig
  readonly onTimeout: () => void
  readonly canStartTimer?: () => boolean
  readonly onUsage?: (usage: ProviderUsage) => void
}

/** One root turn owns these counters. The session semaphore outlives the turn. */
class SubagentTurnBudget {
  readonly #limits: NonNullable<SubagentCoordinatorOptions['turnLimits']>
  #tasks = 0
  #tokens = 0
  #failures = 0

  constructor(limits: SubagentCoordinatorOptions['turnLimits']) {
    this.#limits = limits ?? {}
  }

  assertAvailable(requested: number, semaphore: ActiveWorkerSemaphore): void {
    const { maxTasks, maxTotalWorkerTokens, maxConsecutiveFailures } = this.#limits
    if (maxTotalWorkerTokens && this.#tokens >= maxTotalWorkerTokens) {
      throw new ToolValidationError(
        `Turn worker token limit reached (${this.#tokens}/${maxTotalWorkerTokens}). 0 worker starts remain this turn. Finish directly.`
      )
    }
    if (maxConsecutiveFailures && this.#failures >= maxConsecutiveFailures) {
      throw new ToolValidationError(
        `Delegation stopped after ${this.#failures} consecutive failures this turn. 0 worker starts remain. Finish directly.`
      )
    }

    const active = semaphore.activeCount()
    const slots = semaphore.maxActive - active
    const remaining = maxTasks ? maxTasks - this.#tasks : Infinity
    const available = Math.max(0, Math.min(slots, remaining))
    if (requested <= available) return
    const turnLimited = remaining <= slots
    const reason = turnLimited
      ? `Turn worker limit exceeded (${this.#tasks}/${maxTasks} used).`
      : `Global active subagent limit reached (${active}/${semaphore.maxActive}).`
    const next = turnLimited ? 'Finish directly.' : 'Wait for active workers to settle.'
    const capacity =
      available > 0
        ? `Reduce the batch to at most ${available}.`
        : `0 workers can start now. ${next}`
    throw new ToolValidationError(`${reason} ${capacity}`)
  }

  reserve(runIds: readonly string[], semaphore: ActiveWorkerSemaphore): void {
    // Async preparation can race other launches. Recheck and reserve without yielding.
    this.assertAvailable(runIds.length, semaphore)
    for (const [index, runId] of runIds.entries()) {
      if (semaphore.tryAcquire(runId)) continue
      for (const id of runIds.slice(0, index)) semaphore.release(id)
      throw new ToolValidationError(
        `Subagent run "${runId}" is already reserved. Wait for it to settle before resuming.`
      )
    }
    this.#tasks += runIds.length
  }

  cancelReservation(runId: string, semaphore: ActiveWorkerSemaphore): void {
    this.#tasks -= 1
    semaphore.release(runId)
  }

  recordUsage(usage: ProviderUsage): void {
    // Step deltas exclude the history restored on resume. Output includes reasoning.
    const count = (value?: number) =>
      value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
    this.#tokens +=
      count(usage.totalTokens) ||
      count(usage.inputTokens) +
        count(usage.cachedInputTokens) +
        count(usage.cacheWriteTokens) +
        count(usage.outputTokens ?? usage.reasoningTokens)
  }

  recordSettlement(state: SubagentRunState): void {
    // Count in settlement order. A late success cannot reopen a stopped turn.
    const cap = this.#limits.maxConsecutiveFailures
    if (!cap || this.#failures >= cap) return
    if (state === 'failed' || state === 'timeout') this.#failures += 1
    else if (state === 'completed' || state === 'merged' || state === 'waiting_merge')
      this.#failures = 0
  }
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0 && splitsPair(text, end)) end -= 1
  return text.slice(0, end)
}

/**
 * Layer 1 CAS Spillover: moves oversized child tool outputs or worker reports (> 8 KiB)
 * out of inline context into the observation CAS store and returns a UTF-16-safe preview
 * with the deterministic 24-hex handle for lossless retrieval via `ReadToolResult`.
 */
function spillOversizedTextToCas(content: string, options: SpillToCasOptions): SpilledTextResult {
  const byteLength = Buffer.byteLength(content, 'utf8')
  if (byteLength <= SUBAGENT_SPILL_BYTES) {
    return { text: content, spilled: false, byteLength }
  }

  let handle: string | undefined
  if (options.customSpill) {
    const candidate = options.customSpill(content, byteLength)
    if (candidate !== undefined && HANDLE_PATTERN.test(candidate)) {
      handle = candidate
    }
  }
  const meta = {
    toolName: options.toolName,
    kind: options.kind,
    toolCallId: options.toolCallId,
    runId: options.runId
  }
  if (handle === undefined && options.observations) {
    handle = options.observations.storeExternal(content, meta)
  }
  if (options.secondaryObservations) {
    const secondaryHandle = options.secondaryObservations.storeExternal(content, meta)
    if (handle === undefined) {
      handle = secondaryHandle
    }
  }

  const preview = truncateUtf16Safe(content, SUBAGENT_PREVIEW_CHARS).trimEnd()
  const label = options.label ?? 'output'
  if (handle !== undefined && HANDLE_PATTERN.test(handle)) {
    return {
      text: `${preview}\n\n[Full ${label} (${byteLength} bytes) spilled to CAS; call ReadToolResult with handle "${handle}" to inspect.]`,
      artifactHandle: handle,
      spilled: true,
      byteLength
    }
  }
  return {
    text: `${preview}\n\n[${label} truncated from ${byteLength} bytes.]`,
    spilled: true,
    byteLength
  }
}

function estimateAssistantOutputTokens(step: AgentStep): number {
  let chars = 0
  for (const part of step.assistant.parts) {
    if (part.type === 'text' || part.type === 'reasoning') {
      chars += part.text.length
    } else if (part.type === 'tool-call') {
      chars += part.argumentsJson.length
    }
  }
  return Math.ceil(chars / 4)
}

/**
 * 4-Layer Soft Budget Wrap-Up Guard (with ZERO `JSON.stringify(part)` stream byte killer):
 * - Layer 1: Tracks real output tokens (usage + char/4 fallback), steps, tool calls, and
 *   active wall-clock elapsed time excluding approval pauses via `PausableBudgetTimer`.
 * - Layer 2: Refreshes remaining allowances near a limit for each tool-enabled request.
 * - Layer 3: At >=100% (or explicit `StopAgent({ mode: 'wrap_up' })`), transitions into
 *   exactly one tool-free (`toolChoice: 'none'`) cache-preserving synthesis turn.
 * - Layer 4: Exposes structured `SubagentBudgetSnapshot` for durable persistence across all
 *   terminal states.
 */
class SubagentBudgetGuard {
  readonly #config: SubagentBudgetConfig
  readonly #onUsage?: SubagentBudgetGuardOptions['onUsage']
  readonly #softWarningRatio: number
  readonly #timer?: PausableBudgetTimer

  #stepsUsed = 0
  #toolCallsUsed = 0
  #inputTokensUsed = 0
  #outputTokensUsed = 0
  #pauseDepth = 0
  #externalWrapUpReason: string | undefined
  #timeLimitReached = false
  #wrapUpReason: WrapUpTriggerReason | undefined
  #wrapUpStarted = false
  #wrapUpCompleted = false
  #stepStreamChars = 0

  constructor(options: SubagentBudgetGuardOptions) {
    this.#config = options.config
    this.#onUsage = options.onUsage
    this.#softWarningRatio = options.config.softWarningRatio ?? DEFAULT_SOFT_WARNING_RATIO
    if (options.config.timeoutMs > 0) {
      this.#timer = createPausableBudgetTimer({
        timeoutMs: options.config.timeoutMs,
        canStart: options.canStartTimer,
        onTimeout: options.onTimeout
      })
    }
  }

  startClock(): void {
    if (this.#pauseDepth === 0) {
      this.#timer?.start()
    }
  }

  /**
   * Pauses the active wall-clock timer (ref-counted for nested/concurrent child approvals)
   * and returns an idempotent resume callback.
   */
  pauseClock(): () => void {
    let resumed = false
    this.#pauseDepth += 1
    if (this.#pauseDepth === 1) {
      this.#timer?.pause()
    }
    return () => {
      if (resumed) return
      resumed = true
      if (this.#pauseDepth <= 0) return
      this.#pauseDepth -= 1
      if (this.#pauseDepth === 0 && !this.#wrapUpCompleted) {
        this.#timer?.start()
      }
    }
  }

  dispose(): void {
    this.#timer?.dispose()
  }

  isTimedOut(): boolean {
    return this.#timer?.isTimedOut() ?? false
  }

  getActiveElapsedMs(loopElapsedMs?: number): number {
    const timerElapsed = this.#timer
      ? Math.max(0, Math.round(this.#config.timeoutMs - this.#timer.getRemainingMs()))
      : 0
    if (loopElapsedMs !== undefined && Number.isFinite(loopElapsedMs) && loopElapsedMs >= 0) {
      return Math.max(timerElapsed, Math.round(loopElapsedMs))
    }
    return timerElapsed
  }

  observeStreamDeltaChars(chars: number): void {
    if (chars > 0) this.#stepStreamChars += chars
  }

  recordToolCalls(count: number): void {
    if (count > 0) this.#toolCallsUsed += count
  }

  recordStepEnd(
    step: AgentStep,
    usage: ProviderUsage | undefined,
    estimatedInputTokens?: number
  ): void {
    this.#stepsUsed += 1
    if (usage) this.#onUsage?.(usage)
    if (
      usage?.inputTokens !== undefined &&
      Number.isFinite(usage.inputTokens) &&
      usage.inputTokens > 0
    ) {
      this.#inputTokensUsed = Math.max(this.#inputTokensUsed, Math.round(usage.inputTokens))
    } else if (estimatedInputTokens !== undefined && Number.isFinite(estimatedInputTokens)) {
      this.#inputTokensUsed = Math.max(this.#inputTokensUsed, Math.round(estimatedInputTokens))
    }

    // Provider output totals already include reasoning. Use the detail only as a fallback.
    const reportedOutput = usage?.outputTokens ?? usage?.reasoningTokens

    if (reportedOutput !== undefined && Number.isFinite(reportedOutput) && reportedOutput > 0) {
      this.#outputTokensUsed += Math.round(reportedOutput)
    } else {
      const fallbackChars = Math.max(this.#stepStreamChars, 0)
      const fallbackFromStep = estimateAssistantOutputTokens(step)
      this.#outputTokensUsed += Math.max(Math.ceil(fallbackChars / 4), fallbackFromStep)
    }
    this.#stepStreamChars = 0
  }

  requestExternalWrapUp(reason?: string): void {
    this.#externalWrapUpReason = reason?.trim() || 'StopAgent wrap_up requested by coordinator.'
    if (this.#wrapUpReason === undefined) {
      this.#wrapUpReason = 'stop_wrap_up'
    }
  }

  hasRequestedExternalWrapUp(): boolean {
    return this.#externalWrapUpReason !== undefined
  }

  markTimeLimitReached(): void {
    this.#timeLimitReached = true
    if (this.#wrapUpReason === undefined) {
      this.#wrapUpReason = 'time_limit'
    }
  }

  hasReachedTimeLimit(): boolean {
    // A long synchronous response can finish before the expired timer's callback runs.
    return this.#timeLimitReached || this.#timer?.getRemainingMs() === 0
  }

  toolAdmissionBlock(): string | undefined {
    if (this.hasRequestedExternalWrapUp()) {
      return 'Tool skipped because the coordinator requested wrap-up.'
    }
    if (this.hasReachedTimeLimit()) {
      return 'Tool skipped because the worker reached its active time limit.'
    }
    return undefined
  }

  getRemainingToolCalls(): number {
    if (this.#config.maxToolCalls === 0) return Infinity
    return Math.max(0, this.#config.maxToolCalls - this.#toolCallsUsed)
  }

  getStepsUsed(): number {
    return this.#stepsUsed
  }

  getToolCallsUsed(): number {
    return this.#toolCallsUsed
  }

  getOutputTokensUsed(): number {
    return this.#outputTokensUsed
  }

  hasStartedWrapUp(): boolean {
    return this.#wrapUpStarted
  }

  isWrapUpCompleted(): boolean {
    return this.#wrapUpCompleted
  }

  wasWrapUpTriggered(): boolean {
    return this.#wrapUpStarted || this.#wrapUpReason !== undefined
  }

  markWrapUpStarted(reason?: WrapUpTriggerReason): void {
    if (reason !== undefined && this.#wrapUpReason === undefined) {
      this.#wrapUpReason = reason
    }
    // The extra step can summarize work, but remains subject to the active-time ceiling.
    this.#wrapUpStarted = true
  }

  markWrapUpCompleted(): void {
    this.#wrapUpCompleted = true
    this.#timer?.pause()
  }

  softWarningPrompt(loopElapsedMs?: number): string | undefined {
    if (this.wasWrapUpTriggered()) return undefined
    const { maxSteps, maxToolCalls, maxOutputTokens = 0, timeoutMs } = this.#config
    const reasons: string[] = []
    const ratio = this.#softWarningRatio
    // Small assignments can reach the last usable step before the warning threshold.
    if (maxSteps > 0 && (this.#stepsUsed / maxSteps >= ratio || maxSteps - this.#stepsUsed === 1)) {
      reasons.push(`steps ${this.#stepsUsed}/${maxSteps}`)
    }
    if (
      maxToolCalls > 0 &&
      (this.#toolCallsUsed / maxToolCalls >= ratio || this.getRemainingToolCalls() === 1)
    ) {
      reasons.push(`tool calls ${this.#toolCallsUsed}/${maxToolCalls}`)
    }
    if (maxOutputTokens > 0 && this.#outputTokensUsed / maxOutputTokens >= ratio) {
      reasons.push(`output tokens ${this.#outputTokensUsed}/${maxOutputTokens}`)
    }
    const elapsedMs = this.getActiveElapsedMs(loopElapsedMs)
    if (this.#timer && elapsedMs / timeoutMs >= ratio) {
      reasons.push(`active time ${elapsedMs}ms/${timeoutMs}ms`)
    }
    if (reasons.length === 0) return undefined
    const remaining: string[] = []
    if (maxSteps > 0) remaining.push(`${Math.max(0, maxSteps - this.#stepsUsed)} step(s)`)
    if (maxToolCalls > 0) remaining.push(`${this.getRemainingToolCalls()} tool call(s)`)
    if (maxOutputTokens > 0)
      remaining.push(`${Math.max(0, maxOutputTokens - this.#outputTokensUsed)} output tokens`)
    if (this.#timer) remaining.push(`${Math.max(0, timeoutMs - elapsedMs)}ms of active time`)
    return `[Budget warning (${reasons.join(', ')})] ${remaining.join(', ')} remaining, including this step. Verify existing work now. Avoid changes you cannot check. The final report cannot use tools.`
  }

  /**
   * Detects whether any non-step budget ceiling has reached 100% or external `wrap_up`
   * was requested, requiring an immediate 1-shot tool-free synthesis turn.
   */
  detectForcedWrapUpReason(loopElapsedMs?: number): WrapUpTriggerReason | undefined {
    if (this.#wrapUpStarted) return undefined
    if (this.#externalWrapUpReason !== undefined) return 'stop_wrap_up'
    if (this.hasReachedTimeLimit()) return 'time_limit'
    if (this.getRemainingToolCalls() === 0) return 'tool_call_limit'
    if (
      this.#config.maxOutputTokens !== undefined &&
      this.#config.maxOutputTokens > 0 &&
      this.#outputTokensUsed >= this.#config.maxOutputTokens
    ) {
      return 'output_token_limit'
    }
    const elapsedMs = this.getActiveElapsedMs(loopElapsedMs)
    if (this.#timer && elapsedMs >= this.#config.timeoutMs) return 'time_limit'
    return undefined
  }

  // The report can consume one extra step. Describe the triggering ceiling, not cumulative usage.
  wrapUpCause(reason: WrapUpTriggerReason = this.#wrapUpReason ?? 'step_limit'): string {
    switch (reason) {
      case 'step_limit':
        return `Worker reached its step limit (${this.#config.maxSteps}).`
      case 'tool_call_limit':
        return `Worker reached its tool call limit (${this.#config.maxToolCalls}).`
      case 'output_token_limit':
        return `Worker reached its output token limit (${this.#config.maxOutputTokens}).`
      case 'time_limit':
        return `Worker reached its active time limit (${this.#config.timeoutMs}ms).`
      case 'stop_wrap_up':
        return 'The coordinator requested wrap-up.'
    }
  }

  buildWrapUpPrompt(reason: WrapUpTriggerReason = this.#wrapUpReason ?? 'step_limit'): string {
    const cause = reason === 'stop_wrap_up' ? this.#externalWrapUpReason : undefined
    return `[Final wrap-up — tools disabled] ${cause ?? this.wrapUpCause(reason)} Report verified findings with evidence, modified files, checks run after the last edit, and the next unfinished action. Distinguish failed or skipped checks from passing checks.`
  }

  snapshot(loopElapsedMs?: number): SubagentBudgetSnapshot {
    return {
      stepsUsed: this.#stepsUsed,
      maxSteps: this.#config.maxSteps,
      toolCallsUsed: this.#toolCallsUsed,
      maxToolCalls: this.#config.maxToolCalls,
      inputTokensUsed: this.#inputTokensUsed,
      maxInputTokens: this.#config.maxInputTokens,
      elapsedMs: this.getActiveElapsedMs(loopElapsedMs),
      timeoutMs: this.#config.timeoutMs
    }
  }
}

export {
  SubagentBudgetGuard,
  SubagentTurnBudget,
  spillOversizedTextToCas,
  truncateUtf16Safe,
  type SpillToCasOptions,
  type SpilledTextResult,
  type SubagentBudgetGuardOptions,
  type WrapUpTriggerReason
}
