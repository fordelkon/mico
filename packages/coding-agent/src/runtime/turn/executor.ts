import type { ChatProvider, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  type SteeringReceipt,
  type TurnStartRequest,
  type TurnSteerRequest,
  TurnSteerRequestSchema,
  type TurnStreamEvent
} from '@mico/protocol/schemas'
import type { SessionTitleStore } from '../../ports'
import {
  runModelLoop,
  StepLimitError,
  TextGeneration,
  type AgentEvent,
  type ModelLoopInput,
  type TelemetryContext
} from '@mico/agent-core'
import { findSafeCutPoint } from '../../context/compaction/cut-point'
import {
  estimatePreparedContextTokens,
  TOKEN_CALIBRATION_MAX_FACTOR
} from '../../context/context-estimator'
import { getMessageText, toProviderCheckpointContext } from '../../context/provider-messages'
import { createLazyExtensionRunner, type ExtensionRunner } from '../../extensions/runner'
import type { Extension, ExtensionErrorEvent } from '../../extensions/types'
import { type SessionTitleUpdate, TitleGenerator, type TitleOptions } from '../title-generator'
import { resolveTransformedBoundary, type StepPrepareDiagnostics } from './context'
import { CompactionPersistenceFailed } from '../compaction/compactor'
import { DEFAULT_MAX_ASSISTANT_TEXT_CHARS } from '../../presentation/display'
import { projectAgentEventToTurnChunk } from '../../presentation/stream-projection'
import { createTurnAdmission, waitForSetup, type TurnAdmissionOptions } from './admission'
import { ResponseValidationError } from './failure'
import { ActiveTurn, StepBudgetExceeded } from './settlement'

function extractExtensionPrefixMessages(
  originalHistory: readonly ChatProviderMessage[],
  transformedHistory: readonly ChatProviderMessage[]
): ChatProviderMessage[] {
  if (originalHistory.length === 0 || transformedHistory.length <= originalHistory.length) {
    return []
  }
  const firstOriginal = originalHistory[0]
  const firstOriginalJson = JSON.stringify(firstOriginal)
  const candidatePrefixLen = transformedHistory.length - originalHistory.length
  const candidateMsg = transformedHistory[candidatePrefixLen]
  if (candidateMsg === firstOriginal || JSON.stringify(candidateMsg) === firstOriginalJson) {
    return structuredClone(transformedHistory.slice(0, candidatePrefixLen))
  }
  const matchIndex = transformedHistory.findIndex(
    (msg) => msg === firstOriginal || JSON.stringify(msg) === firstOriginalJson
  )
  if (matchIndex > 0) {
    return structuredClone(transformedHistory.slice(0, matchIndex))
  }
  return []
}

interface TurnExecutionHooks {
  readonly onAgentEvent?: (event: AgentEvent) => void
  readonly onTurnError?: (error: Error) => void
  readonly validateResponse?: (text: string) => string | null
}

type TurnExecutorOptions = TurnAdmissionOptions & {
  getTitleOptions?: () => TitleOptions
  runtime: TurnAdmissionOptions['runtime'] & SessionTitleStore
  maxAssistantTextChars?: number
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  validateResponse?: (text: string) => string | null
  disableMidTurnCompaction?: boolean
  onAgentEvent?: (sessionId: string, requestId: string, event: AgentEvent) => void
  onTurnError?: (sessionId: string, requestId: string, error: Error) => void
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
  private readonly stepStallTimeoutMs?: number
  private readonly validateResponse?: (text: string) => string | null
  private readonly disableMidTurnCompaction?: boolean
  private readonly onAgentEvent?: (sessionId: string, requestId: string, event: AgentEvent) => void
  private readonly onTurnError?: (sessionId: string, requestId: string, error: Error) => void
  private readonly getSessionState?: TurnAdmissionOptions['getSessionState']

  private readonly getExtensionRunner: () => Promise<ExtensionRunner> | undefined

  constructor({
    getTitleOptions,
    runtime,
    maxSteps,
    maxAttempts,
    maxAssistantTextChars = DEFAULT_MAX_ASSISTANT_TEXT_CHARS,
    retryDelayMs,
    stepStallTimeoutMs,
    validateResponse,
    disableMidTurnCompaction,
    onAgentEvent,
    onTurnError,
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
    this.stepStallTimeoutMs = stepStallTimeoutMs
    this.validateResponse = validateResponse
    this.disableMidTurnCompaction = disableMidTurnCompaction
    this.onAgentEvent = onAgentEvent
    this.onTurnError = onTurnError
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
    onTitleUpdated?: (update: SessionTitleUpdate) => void,
    hooks?: TurnExecutionHooks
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
    const execution = this.execute({ key, request, turn, onTitleUpdated, hooks, previous })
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
      turn.onSteeringChange?.(true)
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
    hooks,
    previous
  }: {
    key: string
    request: TurnStartRequest
    turn: ActiveTurn
    onTitleUpdated?: (update: SessionTitleUpdate) => void
    hooks?: TurnExecutionHooks
    previous: Promise<void>[]
  }): Promise<void> {
    const { emit } = turn
    let extensionRunner: ExtensionRunner | undefined
    let detachSubagentStream: (() => void) | undefined
    let closeParentTurn: (() => void) | undefined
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
        detachSubagentStream: detachStream,
        contextWindow,
        maxTokens
      } = await this.accept({
        request,
        turn,
        extensionRunner,
        assertCanAccept: () => this.assertCanAccept(turn)
      })
      detachSubagentStream = detachStream
      closeParentTurn = context.closeParentTurn
      const coordinator = this.getSessionState?.(request.sessionId)?.subagentCoordinator
      if (coordinator) {
        turn.onSteeringChange = (pending) => coordinator.setParentSteeringPending(pending)
        if (turn.pending.size) turn.onSteeringChange(true)
      }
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

      let midTurnCompacted = false
      let repairingResponse = false
      let lastPreparedEstimatedTokens: number | undefined
      let lastPreparedApplicationBudget: number | undefined
      let lastPreparedHistoryLength = 0
      let lastPreparedToolsAllowed: boolean | undefined
      const effectiveValidateResponse =
        hooks?.validateResponse ?? policy?.validateResponse ?? this.validateResponse
      const injectedContinuationPrompts = new Set<string>()
      const tryMidTurnCompaction = async (
        history: readonly ChatProviderMessage[],
        toolsAllowed: boolean,
        stepBoundary: number | undefined
      ): Promise<ChatProviderMessage[] | undefined> => {
        if (
          midTurnCompacted ||
          this.disableMidTurnCompaction ||
          policy?.disableMidTurnCompaction ||
          policy?.disableCompaction ||
          !this.compactor?.compactMidTurn ||
          this.compactor.isAutoCompactionCircuitOpen?.(request.sessionId) ||
          this.runtime.hasUnsettledToolOutcomes?.(request.sessionId) ||
          !history.some((message) => message.role === 'tool')
        ) {
          return undefined
        }
        if (
          !extensionRunner &&
          stepBoundary === undefined &&
          lastPreparedApplicationBudget !== undefined &&
          lastPreparedApplicationBudget > 0 &&
          lastPreparedEstimatedTokens !== undefined &&
          lastPreparedToolsAllowed === toolsAllowed &&
          history.length >= lastPreparedHistoryLength
        ) {
          const addedMessages = history.slice(lastPreparedHistoryLength)
          const addedRawTokens =
            addedMessages.length > 0
              ? estimatePreparedContextTokens(addedMessages).estimatedInputTokens
              : 0
          const upperBoundTokens =
            lastPreparedEstimatedTokens +
            Math.ceil(addedRawTokens * TOKEN_CALIBRATION_MAX_FACTOR) +
            2_048
          if (upperBoundTokens <= Math.floor(lastPreparedApplicationBudget * 0.8)) {
            return undefined
          }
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

      const journal: NonNullable<ModelLoopInput['journal']> = {
        recordModelStep: (step) =>
          persist(() => {
            handle.recordModelStep(step)
            context.acknowledgeBackgroundNotices()
          }),
        recordToolExecutionStarted: (execution) => {
          turn.controller.signal.throwIfAborted()
          if (!turn.canPersist) throw new Error('Tool execution cannot start after shutdown.')
          handle.recordToolExecutionStarted(execution)
        },
        recordToolExecutionSettled: (execution) =>
          persist(() => {
            handle.recordToolExecutionSettled(execution)
            if (execution.result.toolName === 'WaitAgents' && !execution.result.isError) {
              context.acknowledgeWaitedSubagents(execution.trace.details)
            }
          })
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
              turn.onSteeringChange?.(turn.pending.size > 0)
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
        prepareStep: async (history, toolsAllowed, stepContext) => {
          // The loop already excludes overlapping approval waits from elapsedMs.
          if (policy?.maxDurationMs && stepContext.elapsedMs >= policy.maxDurationMs) {
            throw new StepLimitError(
              'The turn reached its time limit. Review progress before continuing, or adjust the limit in Agents.'
            )
          }
          const compacted =
            stepContext.lastStep !== undefined
              ? await tryMidTurnCompaction(history, toolsAllowed, undefined)
              : undefined
          turn.controller.signal.throwIfAborted()
          const currentHistory = compacted ?? history

          let messages: readonly ChatProviderMessage[] = currentHistory
          let thinkingEffort: ThinkingSelection | undefined
          let stepBoundary: number | undefined
          let extensionPrefixMessages: ChatProviderMessage[] = []
          if (extensionRunner) {
            const transformed = await extensionRunner.runTransformContext(
              currentHistory,
              request.sessionId
            )
            turn.controller.signal.throwIfAborted()
            const beforeEvent: Parameters<ExtensionRunner['runBeforeModelStep']>[0] = {
              sessionId: request.sessionId,
              step: stepContext.step,
              messages: transformed,
              toolsAllowed
            }
            const adaptiveThinking = provider.isAdaptiveThinking?.()
            if (adaptiveThinking !== undefined) beforeEvent.adaptiveThinking = adaptiveThinking
            const outcome = await extensionRunner.runBeforeModelStep(beforeEvent)
            turn.controller.signal.throwIfAborted()
            messages = outcome.messages
            thinkingEffort = outcome.thinkingEffort
            stepBoundary = resolveTransformedBoundary(currentHistory, context.boundary, messages)
            extensionPrefixMessages = extractExtensionPrefixMessages(currentHistory, messages)
          }

          const originalHistorySet = extensionRunner ? new Set(currentHistory) : undefined
          const extensionInjectedMessages =
            originalHistorySet && messages !== currentHistory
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
            extensionPrefixMessages:
              extensionPrefixMessages.length > 0 ? extensionPrefixMessages : undefined,
            continuationPromptTexts:
              injectedContinuationPrompts.size > 0 ? injectedContinuationPrompts : undefined,
            suppressRuntimeMeter: repairingResponse
          }
          const prepared = context.prepareStep(
            messages,
            resolvedThinkingEffort,
            toolsAllowed,
            stepBoundary,
            stepContext,
            diagnostics
          )
          const { estimatedInputTokens, applicationInputBudgetTokens } = prepared.measurement
          lastPreparedEstimatedTokens = estimatedInputTokens
          lastPreparedApplicationBudget = applicationInputBudgetTokens
          lastPreparedHistoryLength = currentHistory.length
          lastPreparedToolsAllowed = toolsAllowed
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
          return compacted ? { ...prepared.request, replaceHistory: compacted } : prepared.request
        },
        maxAttempts: policy?.maxAttempts ?? this.maxAttempts,
        retryDelayMs: policy?.retryDelayMs ?? this.retryDelayMs,
        stepStallTimeoutMs: policy?.stepStallTimeoutMs ?? this.stepStallTimeoutMs,
        onEvent: (event) => {
          if (event.type === 'retry') {
            emit({
              type: 'retry',
              requestId: request.requestId,
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              retryDelayMs: event.retryDelayMs
            })
          } else if (event.type === 'tool_execution_end') {
            turn.assembler.recordTrace(event.execution.trace)
          } else if (event.type === 'continuation_injected') {
            injectedContinuationPrompts.add(event.text)
          } else if (event.type === 'step_end') {
            turn.recordStep()
          }
          if (!turn.controller.signal.aborted) {
            const chunk = projectAgentEventToTurnChunk(event)
            if (chunk) {
              const visibleChunk = turn.assembler.observeChunk(chunk)
              if (visibleChunk) {
                emit({ type: 'chunk', requestId: request.requestId, chunk: visibleChunk })
              }
            }
          }
          if (this.onAgentEvent) {
            try {
              this.onAgentEvent(request.sessionId, request.requestId, event)
            } catch {
              // Observer errors must never disrupt turn execution.
            }
          }
          if (hooks?.onAgentEvent) {
            try {
              hooks.onAgentEvent(event)
            } catch {
              // Observer errors must never disrupt turn execution.
            }
          }
        },
        thinkingEffort: effectiveThinkingEffort,
        signal: turn.controller.signal,
        journal
      }
      if (telemetry !== undefined) loopInput.telemetry = telemetry
      if (this.maxSteps !== undefined) loopInput.maxSteps = this.maxSteps
      if (policy?.maxSteps !== undefined)
        loopInput.maxSteps = Math.min(this.maxSteps ?? policy.maxSteps, policy.maxSteps)
      // Register onAfterStep unconditionally so cache hit rate and reported input watermarks
      // always update SessionTurnState even when no extensions are attached.
      loopInput.onAfterStep = async (step, afterContext) => {
        context.recordStepUsage(afterContext.usage)
        let afterDecision: Awaited<ReturnType<ExtensionRunner['runAfterModelStep']>>
        if (extensionRunner) {
          const event: Parameters<ExtensionRunner['runAfterModelStep']>[0] = {
            sessionId: request.sessionId,
            step,
            history: afterContext.history,
            cwd: handle.cwd,
            signal: turn.controller.signal,
            elapsedMs: afterContext.elapsedMs
          }
          if (afterContext.usage !== undefined) event.usage = afterContext.usage
          if (afterContext.maxSteps !== undefined) event.maxSteps = afterContext.maxSteps
          if (afterContext.remainingSteps !== undefined) {
            event.remainingSteps = afterContext.remainingSteps
          }
          afterDecision = await extensionRunner.runAfterModelStep(event)
        }
        // Keep this turn open for its workers. Only new evidence warrants another
        // model request. User steering and cancellation interrupt the same wait.
        if (
          !afterDecision &&
          !repairingResponse &&
          !afterContext.pendingContinuation &&
          !step.toolResults.length &&
          !turn.pending.size &&
          afterContext.remainingSteps !== 0
        ) {
          const remaining = policy?.maxDurationMs
            ? Math.max(0, policy.maxDurationMs - afterContext.elapsedMs)
            : undefined
          if (await context.awaitBackgroundNotices(remaining)) {
            turn.assembler.continueAfterWorkerUpdate()
            return { action: 'continue' }
          }
        }
        if (!effectiveValidateResponse || step.toolResults.length > 0) {
          return afterDecision
        }
        if (afterContext.pendingContinuation || afterDecision?.action === 'continue') {
          if (repairingResponse) {
            throw new ResponseValidationError(
              'The response format repair did not finish in one step.'
            )
          }
          return afterDecision
        }
        const assistantText = step.assistant.parts
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
        const validationError = effectiveValidateResponse(assistantText)
        if (validationError === null) {
          return afterDecision
        }
        if (
          repairingResponse ||
          afterContext.remainingSteps === 0 ||
          afterDecision?.action === 'stop'
        ) {
          const detail = validationError.trim()
          throw new ResponseValidationError(
            detail
              ? `The reply failed the response format check: ${detail}`
              : 'The reply failed the response format check. Review the requested format and step budget.'
          )
        }
        repairingResponse = true
        const detail = validationError.trim()
        const repairPrompt = detail
          ? `Reformat the previous reply to match the requested response format exactly. Issue: ${detail}. Preserve the observed outcome. Do not call tools or add commentary.`
          : 'Reformat the previous reply to match the requested response format exactly. Preserve the observed outcome. Do not call tools or add commentary.'
        return {
          action: 'continue',
          disableTools: true,
          continuationPrompt: repairPrompt
        }
      }

      await runModelLoop(loopInput)

      const settledState = this.getSessionState?.(request.sessionId)
      if (settledState) settledState.consecutiveStepLimitTurns = 0

      // Publish and release in the same tick so listeners can immediately start the next turn.
      turn.emitTerminal(await turn.complete())
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error('Unknown chat provider error')
      if (error instanceof StepLimitError) {
        const failedState = this.getSessionState?.(request.sessionId)
        if (failedState) failedState.consecutiveStepLimitTurns += 1
      }
      if (!turn.controller.signal.aborted) {
        if (this.onTurnError) {
          try {
            this.onTurnError(request.sessionId, request.requestId, normalizedError)
          } catch {
            // Observer errors must never mask turn settlement.
          }
        }
        if (hooks?.onTurnError) {
          try {
            hooks.onTurnError(normalizedError)
          } catch {
            // Observer errors must never mask turn settlement.
          }
        }
      }
      if (turn.terminal && !turn.controller.signal.aborted) throw error
      turn.emitTerminal(await turn.fail(normalizedError))
      if (error instanceof CompactionPersistenceFailed) throw error
    } finally {
      try {
        if (turn.controller.signal.aborted) await turn.settleCancellation()
      } finally {
        turn.onSteeringChange?.(false)
        closeParentTurn?.()
        detachSubagentStream?.()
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
export type { TurnExecutionHooks, TurnExecutorOptions }
