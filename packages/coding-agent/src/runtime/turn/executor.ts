import { StepProjection } from '../../extensions/step-projection'
import type { ChatProvider, ChatProviderMessage } from '@mico/ai-providers'
import {
  TurnSteerRequestSchema,
  type SteeringReceipt,
  type TurnSteerRequest
} from '../../contracts'
import type { TurnStartRequest, TurnStreamEvent } from '../../contracts/turn'
import type { SessionTitleStore } from '../../session/session-store'
import {
  runModelLoop,
  StepLimitError,
  TextGeneration,
  type ModelLoopInput,
  type TelemetryContext
} from '@mico/agent-core'
import {
  createLazyExtensionRunner,
  type Extension,
  type ExtensionErrorEvent,
  type ExtensionRunner
} from '../../extensions'
import { findSafeCutPoint } from '../../context/compaction/cut-point'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { getMessageText, toProviderCheckpointContext } from '../../context/provider-messages'
import { type SessionTitleUpdate, TitleGenerator, type TitleOptions } from '../title-generator'
import { resolveTransformedBoundary, type StepPrepareDiagnostics } from './context'
import { CompactionPersistenceFailed } from '../compaction/compactor'
import { DEFAULT_MAX_ASSISTANT_TEXT_CHARS } from '../../presentation/display'
import { createTurnAdmission, waitForSetup, type TurnAdmissionOptions } from './admission'
import { ActiveTurn, StepBudgetExceeded } from './settlement'

type TurnExecutorOptions = TurnAdmissionOptions & {
  getTitleOptions?: () => TitleOptions
  runtime: TurnAdmissionOptions['runtime'] & SessionTitleStore
  maxAssistantTextChars?: number
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  getExtensionRunner?: () => Promise<ExtensionRunner> | undefined
}

class TurnExecutor {
  private readonly accept: ReturnType<typeof createTurnAdmission>
  private readonly titleGenerator: TitleGenerator
  private readonly textGeneration = new TextGeneration()
  private readonly activeTurns = new Map<string, ActiveTurn>()
  private readonly activeTurnProviders = new Map<string, ChatProvider>()
  private readonly activeTurnTelemetry = new Map<string, TelemetryContext>()
  private readonly executions = new Map<Promise<void>, ActiveTurn>()
  private admissionClosed = false
  private readonly runtime: TurnExecutorOptions['runtime']
  private readonly compactor?: TurnAdmissionOptions['compactor']
  private readonly maxSteps?: number
  private readonly maxAttempts?: number
  private readonly maxAssistantTextChars: number
  private readonly retryDelayMs?: number
  private readonly getSessionState?: TurnAdmissionOptions['getSessionState']

  private readonly getExtensionRunner: () => Promise<ExtensionRunner> | undefined

  constructor({
    getTitleOptions,
    runtime,
    maxSteps,
    maxAttempts,
    maxAssistantTextChars = DEFAULT_MAX_ASSISTANT_TEXT_CHARS,
    retryDelayMs,
    extensions,
    onExtensionError,
    extensionHookTimeoutMs,
    getExtensionRunner,
    ...admissionOptions
  }: TurnExecutorOptions) {
    if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
      throw new RangeError('maxSteps must be a positive integer.')
    }
    this.runtime = runtime
    this.compactor = admissionOptions.compactor
    this.accept = createTurnAdmission({ ...admissionOptions, runtime, maxSteps })
    this.getSessionState = admissionOptions.getSessionState
    this.maxSteps = maxSteps
    this.maxAttempts = maxAttempts
    this.maxAssistantTextChars = maxAssistantTextChars
    this.retryDelayMs = retryDelayMs
    const extensionOptions =
      onExtensionError !== undefined || extensionHookTimeoutMs !== undefined
        ? {
            onError: onExtensionError,
            hookTimeoutMs: extensionHookTimeoutMs
          }
        : undefined
    this.getExtensionRunner =
      getExtensionRunner ?? createLazyExtensionRunner(extensions, extensionOptions)
    this.titleGenerator = new TitleGenerator({
      getTitleOptions,
      textGeneration: this.textGeneration,
      renameIfCurrentTitle: (sessionId, currentTitle, title) =>
        this.admissionClosed
          ? null
          : runtime.renameSessionIfCurrentTitle(sessionId, currentTitle, title)
    })
  }

  startTurn(
    { ownerId, request }: { ownerId: string; request: TurnStartRequest },
    emit: (event: TurnStreamEvent) => void,
    onTitleUpdated?: (update: SessionTitleUpdate) => void
  ): void {
    if (this.admissionClosed)
      throw new Error('The application is shutting down. New turns cannot start.')
    const previous: Promise<void>[] = []
    for (const [execution, turn] of this.executions) {
      const sameRequest = turn.ownerId === ownerId && turn.requestId === request.requestId
      if (
        turn.sessionId === request.sessionId &&
        !sameRequest &&
        this.activeTurns.get(this.getTurnKey(turn.ownerId, turn.requestId)) === turn
      )
        throw new Error(
          'Session already has an active request. Wait for it to settle before sending.'
        )
      if (sameRequest) previous.push(execution)
    }
    for (const turn of this.executions.values()) {
      if (turn.ownerId === ownerId && turn.requestId === request.requestId) turn.cancel()
    }

    const key = this.getTurnKey(ownerId, request.requestId)
    const turn = new ActiveTurn(
      ownerId,
      request.requestId,
      request.sessionId,
      emit,
      this.maxAssistantTextChars
    )
    this.activeTurns.set(key, turn)
    const execution = this.execute({ key, request, turn, onTitleUpdated, previous })
    this.executions.set(execution, turn)
    void execution.then(
      () => this.executions.delete(execution),
      (error) => {
        this.executions.delete(execution)
        console.error('Failed to settle chat turn', error)
      }
    )
  }

  isSessionExecuting(sessionId: string): boolean {
    return [...this.activeTurns.values()].some((turn) => turn.sessionId === sessionId)
  }

  hasActiveTurns(): boolean {
    return this.activeTurns.size > 0
  }

  getActiveTurnProvider(sessionId: string): ChatProvider | undefined {
    return this.activeTurnProviders.get(sessionId)
  }

  getActiveTurnTelemetry(sessionId: string): TelemetryContext | undefined {
    return this.activeTurnTelemetry.get(sessionId)
  }

  steerTurn(input: { ownerId: string; request: TurnSteerRequest }): SteeringReceipt {
    const request = TurnSteerRequestSchema.parse(input.request)
    const turn = this.activeTurns.get(this.getTurnKey(input.ownerId, request.requestId))
    if (
      !turn?.handle?.steering ||
      turn.sessionId !== request.sessionId ||
      turn.terminal ||
      turn.controller.signal.aborted ||
      this.admissionClosed
    )
      throw new Error(
        'No matching active reply can accept this update. Check the conversation and send again.'
      )
    const receipt = turn.handle.steering.receive(request)
    if (receipt.status === 'pending' && !turn.pending.has(receipt.id)) {
      turn.pending.set(receipt.id, receipt)
      turn.emit({ type: 'steering', requestId: request.requestId, receipt })
    }
    return receipt
  }

  async abortTurn({ ownerId, requestId }: { ownerId: string; requestId: string }): Promise<void> {
    const matching = [...this.executions].filter(
      ([, turn]) => turn.ownerId === ownerId && turn.requestId === requestId
    )
    for (const [, turn] of matching) turn.cancel()
    await Promise.all(matching.map(([execution]) => execution))
  }

  abortAllTurns(ownerId: string): void {
    for (const turn of this.activeTurns.values()) {
      if (turn.ownerId === ownerId) {
        turn.cancel()
      }
    }
  }

  async drain(timeoutMs = 5_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled([...this.executions.keys(), this.textGeneration.drain()]),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn('Chat shutdown drain timed out; unresolved tool outcomes remain unknown.')
            resolve()
          }, timeoutMs)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
      for (const turn of this.executions.values()) turn.canPersist = false
    }
  }

  stopAdmission(): void {
    this.admissionClosed = true
  }

  dispose(): void {
    this.stopAdmission()
    this.textGeneration.dispose()
    for (const turn of this.activeTurns.values()) {
      turn.cancel()
    }
  }

  private async execute({
    key,
    request,
    turn,
    onTitleUpdated,
    previous
  }: {
    key: string
    request: TurnStartRequest
    turn: ActiveTurn
    onTitleUpdated?: (update: SessionTitleUpdate) => void
    previous: Promise<void>[]
  }): Promise<void> {
    const { emit } = turn
    let extensionRunner: ExtensionRunner | undefined
    try {
      await Promise.all(previous)
      this.assertCanAccept(turn)
      const pendingRunner = this.getExtensionRunner()
      if (pendingRunner) {
        extensionRunner = await waitForSetup(turn.controller.signal, pendingRunner)
        turn.controller.signal.throwIfAborted()
      }
      const {
        handle,
        context,
        provider,
        policy,
        telemetry,
        getApprovalWaitMs,
        contextWindow,
        maxTokens
      } = await this.accept({
        request,
        turn,
        extensionRunner,
        assertCanAccept: () => this.assertCanAccept(turn)
      })
      this.activeTurnProviders.set(request.sessionId, provider)
      if (telemetry) this.activeTurnTelemetry.set(request.sessionId, telemetry)
      turn.controller.signal.throwIfAborted()
      const effectiveThinkingEffort = handle.profile.thinkingEffort
      if (extensionRunner) {
        await waitForSetup(
          turn.controller.signal,
          extensionRunner.runBeforeTurn({
            sessionId: request.sessionId,
            promptText: getMessageText(request.userMessage),
            cwd: handle.cwd,
            workspaceGeneration: this.getSessionState?.(request.sessionId)?.workspaceGeneration ?? 0
          })
        )
        turn.beforeTurnCompleted(extensionRunner)
        turn.controller.signal.throwIfAborted()
      }
      if (handle.shouldGenerateTitle)
        this.titleGenerator.maybeGenerate({
          sessionId: request.sessionId,
          provider,
          sourceText: getMessageText(request.userMessage),
          signal: turn.controller.signal,
          onTitleUpdated
        })
      const persist = (action: () => void): void => {
        if (turn.canPersist) action()
      }

      const projection = new StepProjection(request.sessionId)
      let transformedBoundary: number | undefined
      let midTurnCompacted = false
      const injectedContinuationPrompts = new Set<string>()
      const prepareExtensionStep = async (
        stepNumber: number,
        history: readonly ChatProviderMessage[],
        toolsAllowed: boolean
      ): Promise<void> => {
        if (!extensionRunner) return
        const messages = await projection.prepare(
          extensionRunner,
          stepNumber,
          history,
          toolsAllowed,
          provider.isAdaptiveThinking?.()
        )
        transformedBoundary = resolveTransformedBoundary(history, context.boundary, messages)
      }
      await prepareExtensionStep(1, context.history, true)
      turn.controller.signal.throwIfAborted()

      const journal: NonNullable<ModelLoopInput['journal']> = {
        recordModelStep: (step) => persist(() => handle.recordModelStep(step)),
        recordToolExecutionStarted: (execution) => {
          turn.controller.signal.throwIfAborted()
          if (!turn.canPersist) throw new Error('Tool execution cannot start after shutdown.')
          handle.recordToolExecutionStarted(execution)
        },
        recordToolExecutionSettled: (execution) =>
          persist(() => handle.recordToolExecutionSettled(execution))
      }
      if (handle.recordContinuationPrompt) {
        const recordContinuationPrompt = handle.recordContinuationPrompt
        journal.recordContinuationPrompt = (step) => persist(() => recordContinuationPrompt(step))
      }

      const loopInput: ModelLoopInput = {
        provider,
        messages: context.history,
        registry: context.registry,
        getSteering: () => {
          const journal = handle.steering
          if (!journal || !turn.pending.size) return undefined
          const batch = [...turn.pending.values()]
          return {
            texts: batch.map((item) => item.text),
            apply: () => {
              journal.apply(batch.map((item) => item.id))
              for (const item of batch) turn.pending.delete(item.id)
              for (const item of batch) {
                turn.assembler.recordSteering(item.id)
                emit({
                  type: 'steering',
                  requestId: request.requestId,
                  receipt: { ...item, status: 'applied' }
                })
              }
            }
          }
        },
        prepareStep: (history, toolsAllowed, stepContext) => {
          const effectiveElapsedMs = Math.max(
            0,
            (stepContext?.elapsedMs ?? 0) - getApprovalWaitMs()
          )
          if (policy?.maxDurationMs && effectiveElapsedMs >= policy.maxDurationMs) {
            throw new StepLimitError(
              'The turn reached its time limit. Review progress before continuing, or adjust the limit in Agents.'
            )
          }
          const { messages, thinkingEffort } = projection.take(history)
          const stepBoundary = transformedBoundary
          transformedBoundary = undefined
          const adjustedStepContext = stepContext
            ? { ...stepContext, elapsedMs: effectiveElapsedMs }
            : undefined
          const originalHistorySet = extensionRunner ? new Set(history) : undefined
          const extensionInjectedMessages =
            originalHistorySet && messages !== history
              ? new Set(messages.filter((msg) => !originalHistorySet.has(msg)))
              : undefined
          const resolvedThinkingEffort = thinkingEffort ?? effectiveThinkingEffort
          const activeExtensions = extensionRunner?.extensionNames
          const diagnostics: StepPrepareDiagnostics = {
            thinkingEffortOriginal: effectiveThinkingEffort,
            thinkingEffortOverrideReason:
              thinkingEffort !== undefined && thinkingEffort !== effectiveThinkingEffort
                ? activeExtensions?.includes('reasoning-sandwich')
                  ? `Overridden by reasoning-sandwich extension (${effectiveThinkingEffort} -> ${thinkingEffort})`
                  : `Overridden by beforeModelStep extension hook (${effectiveThinkingEffort} -> ${thinkingEffort})`
                : undefined,
            activeExtensions: activeExtensions?.length ? activeExtensions : undefined,
            extensionInjectedMessages:
              extensionInjectedMessages && extensionInjectedMessages.size > 0
                ? extensionInjectedMessages
                : undefined,
            continuationPromptTexts:
              injectedContinuationPrompts.size > 0 ? injectedContinuationPrompts : undefined
          }
          const prepared = context.prepareStep(
            messages,
            resolvedThinkingEffort,
            toolsAllowed,
            stepBoundary,
            adjustedStepContext,
            diagnostics
          )
          const { estimatedInputTokens, applicationInputBudgetTokens } = prepared.measurement
          if (
            applicationInputBudgetTokens &&
            estimatedInputTokens >= Math.floor(applicationInputBudgetTokens * 0.85)
          ) {
            context.enableMidTurnSnip()
          }
          const budgetExceeded = Boolean(
            applicationInputBudgetTokens && estimatedInputTokens > applicationInputBudgetTokens
          )
          if (!turn.controller.signal.aborted && !turn.terminal) {
            const measurement = {
              ...prepared.measurement,
              modelEntryId: handle.profile.modelEntryId
            }
            if (contextWindow !== undefined) measurement.contextWindow = contextWindow
            const outputLimit = prepared.request.maxTokens ?? maxTokens
            if (outputLimit !== undefined) measurement.maxTokens = outputLimit
            if (prepared.projection && handle.recordContextProjection) {
              const stepNumber = stepContext?.step ?? prepared.projection.stepIndex
              const snapshot = budgetExceeded
                ? {
                    ...prepared.projection,
                    measurement,
                    pipeline: {
                      ...prepared.projection.pipeline,
                      budgetExceeded: true
                    }
                  }
                : {
                    ...prepared.projection,
                    measurement
                  }
              persist(() => {
                try {
                  handle.recordContextProjection?.(stepNumber, snapshot)
                } catch {
                  // Best-effort diagnostic persistence never disrupts model execution.
                }
              })
            }
            if (!budgetExceeded) {
              emit({
                type: 'context-measurement',
                requestId: request.requestId,
                measurement
              })
            }
          }
          if (budgetExceeded) {
            throw new StepBudgetExceeded(
              `This turn needs about ${estimatedInputTokens} input tokens, above the ${applicationInputBudgetTokens}-token application input budget. Mico stopped before sending another request. Review completed actions and use /compact before continuing.`
            )
          }
          return prepared.request
        },
        maxAttempts: policy?.maxAttempts ?? this.maxAttempts,
        retryDelayMs: policy?.retryDelayMs ?? this.retryDelayMs,
        onRetry: (event) => emit({ type: 'retry', requestId: request.requestId, ...event }),
        thinkingEffort: effectiveThinkingEffort,
        signal: turn.controller.signal,
        emit: (chunk) => {
          if (turn.controller.signal.aborted) return
          const visibleChunk = turn.assembler.observeChunk(chunk)
          if (visibleChunk)
            emit({ type: 'chunk', requestId: request.requestId, chunk: visibleChunk })
        },
        journal,
        onStep: (step) => turn.recordStep(step),
        onToolResult: (trace) => turn.assembler.recordTrace(trace)
      }
      if (telemetry !== undefined) loopInput.telemetry = telemetry
      if (this.maxSteps !== undefined) loopInput.maxSteps = this.maxSteps
      if (policy?.maxSteps !== undefined)
        loopInput.maxSteps = Math.min(this.maxSteps ?? policy.maxSteps, policy.maxSteps)
      const tryMidTurnCompaction = async (
        history: readonly ChatProviderMessage[],
        toolsAllowed: boolean,
        stepBoundary: number | undefined
      ): Promise<ChatProviderMessage[] | undefined> => {
        if (
          midTurnCompacted ||
          !this.compactor?.compactMidTurn ||
          this.compactor.isAutoCompactionCircuitOpen?.(request.sessionId) ||
          this.runtime.hasUnsettledToolOutcomes?.(request.sessionId) ||
          !history.some((message) => message.role === 'tool')
        ) {
          return undefined
        }
        const budgetCheck = context.estimateMidTurnBudget(
          history,
          effectiveThinkingEffort,
          toolsAllowed,
          stepBoundary
        )
        const budget = budgetCheck.applicationInputBudgetTokens
        if (!budget || budgetCheck.estimatedInputTokens <= budget) {
          return undefined
        }
        const keepRecentTokens = Math.min(8_000, Math.max(256, Math.floor(budget * 0.25)))
        const cut = findSafeCutPoint(history, { keepRecentTokens })
        let messagesToSummarize: ChatProviderMessage[] = [...cut.toSummarize, ...cut.turnPrefix]
        let toKeep: ChatProviderMessage[] = [...cut.toKeep]

        const fitsAfterCompact = (
          summarizeCandidate: readonly ChatProviderMessage[],
          keepCandidate: readonly ChatProviderMessage[]
        ): boolean => {
          if (
            summarizeCandidate.length < 2 ||
            estimatePreparedContextTokens(summarizeCandidate).estimatedInputTokens < 256
          ) {
            return false
          }
          const keptCheck = context.estimateMidTurnBudget(
            [toProviderCheckpointContext(''), ...keepCandidate],
            effectiveThinkingEffort,
            toolsAllowed,
            1
          )
          return keptCheck.estimatedInputTokens < budget
        }

        if (!fitsAfterCompact(messagesToSummarize, toKeep)) {
          // If keeping the recent suffix still exceeds budget, fall back to summarizing all
          // settled steps while preserving any trailing user steering messages intact.
          let trailingUserStart = history.length
          while (trailingUserStart > 1 && history[trailingUserStart - 1].role === 'user') {
            trailingUserStart -= 1
          }
          messagesToSummarize = history.slice(0, trailingUserStart)
          toKeep = history.slice(trailingUserStart)
          if (!fitsAfterCompact(messagesToSummarize, toKeep)) {
            return undefined
          }
        }

        midTurnCompacted = true
        const outcome = await this.compactor.compactMidTurn(request.sessionId, {
          runId: handle.runId,
          messagesToSummarize,
          signal: turn.controller.signal
        })
        turn.controller.signal.throwIfAborted()
        if (outcome.status !== 'accepted') {
          return undefined
        }
        context.applyMidTurnCompaction(outcome.retainedObservationHandles, {
          outcome: 'compacted',
          effectiveTokens: budgetCheck.estimatedInputTokens,
          thresholdTokens: budget,
          reason: 'Mid-turn automatic compaction accepted'
        })
        return [toProviderCheckpointContext(outcome.summary), ...toKeep]
      }
      if (extensionRunner || this.compactor?.compactMidTurn) {
        loopInput.prepareNextStep = async ({ step, history, toolsAllowed }) => {
          const compacted = await tryMidTurnCompaction(history, toolsAllowed, undefined)
          const nextHistory = compacted ?? history
          if (extensionRunner) {
            await prepareExtensionStep(step, nextHistory, toolsAllowed)
          }
          return compacted
        }
      }
      // Register onAfterStep unconditionally so cache hit rate and reported input watermarks
      // always update SessionTurnState even when no extensions are attached.
      loopInput.onAfterStep = async (step, afterContext) => {
        context.recordStepUsage(afterContext.usage)
        if (!extensionRunner) return undefined
        const event: Parameters<ExtensionRunner['runAfterModelStep']>[0] = {
          sessionId: request.sessionId,
          step,
          history: afterContext.history,
          cwd: handle.cwd,
          signal: turn.controller.signal
        }
        if (afterContext.usage !== undefined) event.usage = afterContext.usage
        if (afterContext.maxSteps !== undefined) event.maxSteps = afterContext.maxSteps
        if (afterContext.remainingSteps !== undefined) {
          event.remainingSteps = afterContext.remainingSteps
        }
        if (afterContext.elapsedMs !== undefined) event.elapsedMs = afterContext.elapsedMs
        const afterDecision = await extensionRunner.runAfterModelStep(event)
        if (afterDecision?.action === 'continue' && afterDecision.continuationPrompt?.trim()) {
          injectedContinuationPrompts.add(afterDecision.continuationPrompt.trim())
        }
        return afterDecision
      }

      await runModelLoop(loopInput)

      const settledState = this.getSessionState?.(request.sessionId)
      if (settledState) settledState.consecutiveStepLimitTurns = 0

      // Publish and release in the same tick so listeners can immediately start the next turn.
      turn.emitTerminal(await turn.complete())
    } catch (error) {
      if (error instanceof StepLimitError) {
        const failedState = this.getSessionState?.(request.sessionId)
        if (failedState) failedState.consecutiveStepLimitTurns += 1
      }
      if (turn.terminal && !turn.controller.signal.aborted) throw error
      turn.emitTerminal(
        await turn.fail(error instanceof Error ? error : new Error('Unknown chat provider error'))
      )
      if (error instanceof CompactionPersistenceFailed) throw error
    } finally {
      try {
        if (turn.controller.signal.aborted) await turn.settleCancellation()
      } finally {
        if (this.activeTurns.get(key) === turn) this.activeTurns.delete(key)
        this.activeTurnProviders.delete(request.sessionId)
        this.activeTurnTelemetry.delete(request.sessionId)
      }
    }
  }

  private assertCanAccept(turn: ActiveTurn): void {
    turn.controller.signal.throwIfAborted()
    if (this.admissionClosed || !turn.canPersist)
      throw new Error('Turn setup cannot continue after shutdown.')
  }

  private getTurnKey(ownerId: string, requestId: string): string {
    return `${ownerId.length}:${ownerId}${requestId}`
  }
}

export { TurnExecutor }
export type { TurnExecutorOptions }
