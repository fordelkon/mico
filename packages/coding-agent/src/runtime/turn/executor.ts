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
import { getMessageText } from '../../context/provider-messages'
import { createLazyExtensionRunner, type ExtensionRunner } from '../../extensions/runner'
import type { Extension, ExtensionErrorEvent } from '../../extensions/types'
import { type SessionTitleUpdate, TitleGenerator, type TitleOptions } from '../title-generator'
import type { StepPrepareDiagnostics } from './context'
import { CompactionPersistenceFailed } from '../compaction/compactor'
import { DEFAULT_MAX_ASSISTANT_TEXT_CHARS } from '../../presentation/display'
import { projectAgentEventToTurnChunk } from '../../presentation/stream-projection'
import { createTurnAdmission, waitForSetup, type TurnAdmissionOptions } from './admission'
import {
  diffExtensionTransform,
  formatThinkingEffortOverrideReason,
  type ExtensionStepDiff
} from './extension-step'
import { resolveTurnLoopSettings, type TurnLoopDefaults } from './loop-settings'
import { createMidTurnCompactionController } from './mid-turn-compaction'
import { createResponseFormatValidator } from './response-validation'
import { ActiveTurn } from './settlement'
import { evaluatePreparedStepBudget } from './step-gate'

function invokeSafely<Args extends readonly unknown[]>(
  fn: ((...args: Args) => void) | undefined,
  ...args: Args
): void {
  if (!fn) return
  try {
    fn(...args)
  } catch {
    // Observer errors must never disrupt turn execution or settlement.
  }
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
  private readonly loopDefaults: TurnLoopDefaults
  private readonly maxAssistantTextChars: number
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
    this.loopDefaults = {
      maxSteps,
      maxAttempts,
      retryDelayMs,
      stepStallTimeoutMs,
      validateResponse,
      disableMidTurnCompaction
    }
    this.maxAssistantTextChars = maxAssistantTextChars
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

      const loopSettings = resolveTurnLoopSettings(this.loopDefaults, policy, hooks)
      const midTurnCompactor = createMidTurnCompactionController({
        sessionId: request.sessionId,
        runId: handle.runId,
        disabled: loopSettings.disableMidTurnCompaction,
        hasExtensions: Boolean(extensionRunner),
        effectiveThinkingEffort,
        compactor: this.compactor,
        runtime: this.runtime,
        context,
        signal: turn.controller.signal
      })
      const responseValidator = createResponseFormatValidator(loopSettings.validateResponse)
      const injectedContinuationPrompts = new Set<string>()
      const recordContextProjection = handle.recordContextProjection?.bind(handle)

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
        prepareStep: async (stepContext) => {
          const { history, toolsAllowed } = stepContext
          const compacted =
            stepContext.lastStep !== undefined
              ? await midTurnCompactor.maybeCompact(history, toolsAllowed)
              : undefined
          turn.controller.signal.throwIfAborted()
          const currentHistory = compacted ?? history

          let messages: readonly ChatProviderMessage[] = currentHistory
          let thinkingEffort: ThinkingSelection | undefined
          let thinkingEffortSource: string | undefined
          let thinkingEffortReason: string | undefined
          let stepDiff: ExtensionStepDiff = {}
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
            thinkingEffortSource = outcome.thinkingEffortSource
            thinkingEffortReason = outcome.thinkingEffortReason
            stepDiff = diffExtensionTransform(currentHistory, context.boundary, messages)
          }

          const resolvedThinkingEffort = thinkingEffort ?? effectiveThinkingEffort
          const activeExtensions = extensionRunner?.extensionNames
          const diagnostics: StepPrepareDiagnostics = {
            thinkingEffortOriginal: effectiveThinkingEffort,
            thinkingEffortOverrideReason: formatThinkingEffortOverrideReason({
              original: effectiveThinkingEffort,
              overridden: thinkingEffort,
              source: thinkingEffortSource,
              reason: thinkingEffortReason
            }),
            activeExtensions: activeExtensions?.length ? activeExtensions : undefined,
            extensionInjectedMessages: stepDiff.extensionInjectedMessages,
            extensionPrefixMessages: stepDiff.extensionPrefixMessages,
            continuationPromptTexts:
              injectedContinuationPrompts.size > 0 ? injectedContinuationPrompts : undefined,
            suppressRuntimeMeter: responseValidator.isRepairing()
          }
          const prepared = context.prepareStep(
            messages,
            resolvedThinkingEffort,
            toolsAllowed,
            stepDiff.stepBoundary,
            stepContext,
            diagnostics
          )
          midTurnCompactor.recordPrepared({
            estimatedTokens: prepared.measurement.estimatedInputTokens,
            applicationBudget: prepared.measurement.applicationInputBudgetTokens,
            historyLength: currentHistory.length,
            toolsAllowed
          })
          evaluatePreparedStepBudget({
            prepared,
            requestId: request.requestId,
            modelEntryId: handle.profile.modelEntryId,
            contextWindow,
            fallbackMaxTokens: maxTokens,
            stepNumber: stepContext.step,
            suppressed: turn.controller.signal.aborted || turn.terminal,
            onEnableMidTurnSnip: () => context.enableMidTurnSnip(),
            persist,
            recordContextProjection,
            emit
          })
          return compacted ? { ...prepared.request, replaceHistory: compacted } : prepared.request
        },
        maxAttempts: loopSettings.maxAttempts,
        retryDelayMs: loopSettings.retryDelayMs,
        stepStallTimeoutMs: loopSettings.stepStallTimeoutMs,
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
          invokeSafely(this.onAgentEvent, request.sessionId, request.requestId, event)
          invokeSafely(hooks?.onAgentEvent, event)
        },
        thinkingEffort: effectiveThinkingEffort,
        signal: turn.controller.signal,
        journal
      }
      if (telemetry !== undefined) loopInput.telemetry = telemetry
      if (loopSettings.maxSteps !== undefined) loopInput.maxSteps = loopSettings.maxSteps
      if (loopSettings.maxDurationMs !== undefined) {
        loopInput.maxDurationMs = loopSettings.maxDurationMs
      }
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
          !responseValidator.isRepairing() &&
          afterContext.pendingContinuations.length === 0 &&
          !step.toolResults.length &&
          !turn.pending.size &&
          afterContext.remainingSteps !== 0
        ) {
          const remaining = loopSettings.maxDurationMs
            ? Math.max(0, loopSettings.maxDurationMs - afterContext.elapsedMs)
            : undefined
          if (await context.awaitBackgroundNotices(remaining)) {
            turn.assembler.continueAfterWorkerUpdate()
            return { action: 'continue' }
          }
        }
        return responseValidator.evaluate(step, afterContext, afterDecision)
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
        invokeSafely(this.onTurnError, request.sessionId, request.requestId, normalizedError)
        invokeSafely(hooks?.onTurnError, normalizedError)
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
