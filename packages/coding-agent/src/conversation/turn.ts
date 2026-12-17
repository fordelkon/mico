import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  TurnSteerRequestSchema,
  type SteeringReceipt,
  type ToolPermissionData,
  type TurnSteerRequest
} from '../contracts'
import type { TurnStartRequest, TurnStreamEvent, TurnTerminalEvent } from '../contracts/turn'
import type { SessionStore, TurnRunHandle } from './session-store'
import { runModelLoop, TextGeneration, type ModelLoopInput } from '@mico/agent-core'
import {
  createLazyExtensionRunner,
  type Extension,
  type ExtensionErrorEvent,
  type ExtensionRunner
} from '../extensions'
import type { PromptPreset } from '../prompt/system-prompt'
import type { RegisteredAgentTool } from '../tools/contract'
import type { ToolApprovalRequest } from '../tools/permissions'
import type { McpToolSource } from '../tools/mcp-tools'
import type { WorkspaceOperations } from '../tools/operations'
import type { ToolProfile } from '../tools/workspace-tools'
import type { TurnMemory } from './turn-context'
import { getMessageText } from '../context/provider-messages'
import { resolveEffectiveThinkingEffort, SessionModelProfile } from './model-profile'
import { type SessionTitleUpdate, TitleGenerator } from './title-generator'
import {
  captureTurnContext,
  resolveTransformedBoundary,
  type CapturedTurnContext,
  type SessionTurnState,
  type TurnContextOptions
} from './turn-context'
import { CompactionPersistenceFailed, type SessionCompactor } from './compaction'
import { compactPendingContext, validateApplicationInputBudget } from './auto-compaction'
import { DEFAULT_MAX_ASSISTANT_TEXT_CHARS, TurnDisplayAssembler } from './display'
import { ContextAdmissionError, toTurnFailure } from './turn-failure'

class StepBudgetExceeded extends ContextAdmissionError {}

/** Read-only setup may use a host lookup without cancellation support.
 * Never detach journal writes, tool executions or compaction this way. */
async function waitForSetup<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

type ActiveTurn = {
  assembler: TurnDisplayAssembler
  controller: AbortController
  emit: (event: TurnStreamEvent) => void
  handle: TurnRunHandle | null
  ownerId: string
  requestId: string
  sessionId: string
  pending: Map<string, SteeringReceipt>
  terminal: boolean
  canPersist: boolean
}

type RequestApproval = (
  request: ToolApprovalRequest & { ownerId: string; sessionId: string; requestId: string },
  signal: AbortSignal,
  emit: (data: ToolPermissionData) => void
) => Promise<boolean>

type TurnExecutorOptions = {
  requestApproval: RequestApproval
  profiles: SessionModelProfile
  runtime: Pick<
    SessionStore,
    | 'beginTurn'
    | 'renameSessionIfCurrentTitle'
    | 'getRetryProfile'
    | 'previewTurn'
    | 'readTaskProgress'
    | 'getCompactionSource'
    | 'getLatestCheckpointCoverage'
  >
  compactor?: Pick<SessionCompactor, 'compact'>
  applicationInputBudgetTokens?: number | false
  memories?: TurnMemory
  mcp?: McpToolSource
  maxAssistantTextChars?: number
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  getExtensionRunner?: () => Promise<ExtensionRunner> | undefined
  customTools?: readonly RegisteredAgentTool[]
  toolProfile?: ToolProfile
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  promptPreset?: PromptPreset
  cacheRetention?: CacheRetention
  getSessionState?: (sessionId: string) => SessionTurnState
}

class TurnExecutor {
  private readonly requestApproval: RequestApproval
  private readonly titleGenerator: TitleGenerator
  private readonly textGeneration = new TextGeneration()
  private readonly activeTurns = new Map<string, ActiveTurn>()
  private readonly executions = new Map<Promise<void>, ActiveTurn>()
  private admissionClosed = false
  private readonly maxSteps?: number
  private readonly maxAttempts?: number
  private readonly maxAssistantTextChars: number
  private readonly retryDelayMs?: number

  private readonly profiles: SessionModelProfile
  private readonly runtime: TurnExecutorOptions['runtime']
  private readonly memories: TurnMemory | undefined
  private readonly mcp?: McpToolSource
  private readonly compactor: TurnExecutorOptions['compactor']
  private readonly applicationInputBudgetTokens: number | false
  private readonly getExtensionRunner: () => Promise<ExtensionRunner> | undefined
  private readonly customTools?: readonly RegisteredAgentTool[]
  private readonly toolProfile?: ToolProfile
  private readonly excludeTools?: readonly string[]
  private readonly operations?: WorkspaceOperations
  private readonly promptPreset?: PromptPreset
  private readonly cacheRetention?: CacheRetention
  private readonly getSessionState?: (sessionId: string) => SessionTurnState

  constructor({
    requestApproval,
    profiles,
    runtime,
    compactor,
    applicationInputBudgetTokens = false,
    memories,
    mcp,
    maxSteps,
    maxAttempts,
    maxAssistantTextChars = DEFAULT_MAX_ASSISTANT_TEXT_CHARS,
    retryDelayMs,
    extensions,
    onExtensionError,
    extensionHookTimeoutMs,
    getExtensionRunner,
    customTools,
    toolProfile,
    excludeTools,
    operations,
    promptPreset,
    cacheRetention,
    getSessionState
  }: TurnExecutorOptions) {
    if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
      throw new RangeError('maxSteps must be a positive integer.')
    }
    this.requestApproval = requestApproval
    this.profiles = profiles
    this.runtime = runtime
    this.compactor = compactor
    this.applicationInputBudgetTokens = validateApplicationInputBudget(applicationInputBudgetTokens)
    this.memories = memories
    this.mcp = mcp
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
    this.customTools = customTools
    this.toolProfile = toolProfile
    this.excludeTools = excludeTools
    this.operations = operations
    this.promptPreset = promptPreset
    this.cacheRetention = cacheRetention
    this.getSessionState = getSessionState
    this.titleGenerator = new TitleGenerator({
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
      if (turn.ownerId === ownerId && turn.requestId === request.requestId) this.cancelTurn(turn)
    }

    const key = this.getTurnKey(ownerId, request.requestId)
    const turn = {
      assembler: new TurnDisplayAssembler(this.maxAssistantTextChars),
      controller: new AbortController(),
      emit,
      handle: null,
      ownerId,
      requestId: request.requestId,
      sessionId: request.sessionId,
      pending: new Map<string, SteeringReceipt>(),
      terminal: false,
      canPersist: true
    }
    this.activeTurns.set(key, turn)
    const execution = this.execute({ key, request, turn, emit, onTitleUpdated, previous })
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
    for (const [, turn] of matching) this.cancelTurn(turn)
    await Promise.all(matching.map(([execution]) => execution))
  }

  abortAllTurns(ownerId: string): void {
    for (const turn of this.activeTurns.values()) {
      if (turn.ownerId === ownerId) {
        this.cancelTurn(turn)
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
      this.cancelTurn(turn)
    }
  }

  private async execute({
    key,
    request,
    turn,
    emit,
    onTitleUpdated,
    previous
  }: {
    key: string
    request: TurnStartRequest
    turn: ActiveTurn
    emit: (event: TurnStreamEvent) => void
    onTitleUpdated?: (update: SessionTitleUpdate) => void
    previous: Promise<void>[]
  }): Promise<void> {
    let extensionRunner: ExtensionRunner | undefined
    let stepCount = 0
    let beforeTurnCompleted = false
    let afterTurnEmitted = false
    const emitAfterTurn = async (
      aborted: boolean,
      assistantText: string,
      errorMessage?: string
    ): Promise<void> => {
      if (!extensionRunner || !beforeTurnCompleted || afterTurnEmitted) return
      afterTurnEmitted = true
      const event: Parameters<ExtensionRunner['runAfterTurn']>[0] = {
        sessionId: request.sessionId,
        assistantText,
        steps: stepCount,
        aborted
      }
      if (errorMessage !== undefined) event.errorMessage = errorMessage
      await extensionRunner.runAfterTurn(event)
    }

    try {
      await Promise.all(previous)
      this.assertCanAccept(turn)
      const pendingRunner = this.getExtensionRunner()
      if (pendingRunner) {
        extensionRunner = await waitForSetup(turn.controller.signal, pendingRunner)
        turn.controller.signal.throwIfAborted()
      }
      const isRetry = request.retry === true || request.retryRunId !== undefined
      const preview = isRetry
        ? undefined
        : this.runtime.previewTurn(request.sessionId, request.requestId, request.userMessage)
      const retryProfile = isRetry
        ? this.runtime.getRetryProfile(request.sessionId, request.retryRunId)
        : preview?.profile
      const selection = retryProfile
        ? this.profiles.resolveForProfile(retryProfile)
        : this.profiles.resolveForSession(request.sessionId)
      const provider = selection.provider
      const originalDefaultProfile = this.profiles.getStoredProfile(request.sessionId)

      const requestedThinkingEffort =
        retryProfile?.thinkingEffort ?? request.thinkingEffort ?? 'default'
      let effectiveThinkingEffort = requestedThinkingEffort
      const { configuration, modelEntryId } = selection
      if (!isRetry && !preview?.existing) {
        effectiveThinkingEffort = await waitForSetup(
          turn.controller.signal,
          resolveEffectiveThinkingEffort(provider, requestedThinkingEffort)
        )
        turn.controller.signal.throwIfAborted()
        if (!turn.canPersist) throw new Error('Turn setup cannot continue after shutdown.')
      }
      const preparationOptions: TurnContextOptions = {
        applicationInputBudgetTokens: this.applicationInputBudgetTokens,
        researchProvider: provider,
        memories: this.memories,
        mcp: this.mcp,
        readTaskProgress: this.runtime.readTaskProgress?.bind(this.runtime, request.sessionId),
        permissionMode: request.permissionMode ?? 'default',
        sessionId: request.sessionId,
        requestApproval: (call, signal) =>
          this.requestApproval(
            {
              ...call,
              ownerId: turn.ownerId,
              sessionId: request.sessionId,
              requestId: request.requestId
            },
            signal,
            (data) =>
              emit({
                type: 'chunk',
                requestId: request.requestId,
                chunk: { type: 'data-tool-permission', id: data.approvalId, data }
              })
          )
      }
      if (extensionRunner !== undefined) preparationOptions.extensions = extensionRunner
      if (this.customTools !== undefined) preparationOptions.customTools = this.customTools
      if (this.toolProfile !== undefined) preparationOptions.toolProfile = this.toolProfile
      if (this.excludeTools !== undefined) preparationOptions.excludeTools = this.excludeTools
      if (this.operations !== undefined) preparationOptions.operations = this.operations
      if (this.promptPreset !== undefined) preparationOptions.promptPreset = this.promptPreset
      if (this.cacheRetention !== undefined) preparationOptions.cacheRetention = this.cacheRetention
      if (this.getSessionState !== undefined) {
        preparationOptions.sessionState = this.getSessionState(request.sessionId)
      }

      const capture = (source: Parameters<typeof captureTurnContext>[1]) =>
        waitForSetup(
          turn.controller.signal,
          captureTurnContext(
            request.userMessage,
            source,
            preparationOptions,
            turn.controller.signal
          )
        )
      let captured: CapturedTurnContext | undefined
      if (preview && !preview.existing) {
        captured = await capture(preview)
        this.assertCanAccept(turn)
        await compactPendingContext({
          sessionId: request.sessionId,
          budget: this.applicationInputBudgetTokens,
          captured,
          replay: () =>
            this.runtime.previewTurn(request.sessionId, request.requestId, request.userMessage)
              .replayMessages,
          runtime: this.runtime,
          compactor: this.compactor,
          thinkingEffort: effectiveThinkingEffort,
          signal: turn.controller.signal
        })
        this.assertCanAccept(turn)
        this.profiles.resolveForProfile(
          this.profiles.toProfile(configuration, modelEntryId, effectiveThinkingEffort)
        )
      }
      this.assertCanAccept(turn)
      const handle = this.runtime.beginTurn({
        sessionId: request.sessionId,
        requestId: request.requestId,
        userMessage: request.userMessage,
        profile: this.profiles.toProfile(configuration, modelEntryId, effectiveThinkingEffort),
        retry: isRetry,
        retryRunId: request.retryRunId
      })
      turn.handle = handle
      if (!isRetry && !preview?.existing)
        this.profiles.acceptSessionProfile(
          request.sessionId,
          originalDefaultProfile,
          this.profiles.toProfile(configuration, modelEntryId, requestedThinkingEffort)
        )
      effectiveThinkingEffort = handle.profile.thinkingEffort

      captured ??= await capture(handle)
      const context = captured.accept(handle)
      turn.controller.signal.throwIfAborted()
      if (extensionRunner) {
        await waitForSetup(
          turn.controller.signal,
          extensionRunner.runBeforeTurn({
            sessionId: request.sessionId,
            promptText: getMessageText(request.userMessage),
            cwd: handle.cwd
          })
        )
        beforeTurnCompleted = true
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

      let stepMessagesOverride:
        | {
            baseLength: number
            boundary: number
            messages: ChatProviderMessage[]
            thinkingEffort?: ThinkingSelection
          }
        | undefined
      const prepareExtensionStep = async (
        stepNumber: number,
        history: readonly ChatProviderMessage[],
        toolsAllowed: boolean
      ): Promise<void> => {
        if (!extensionRunner) return
        const transformed = await extensionRunner.runTransformContext(history, request.sessionId)
        const outcome = await extensionRunner.runBeforeModelStep({
          sessionId: request.sessionId,
          step: stepNumber,
          messages: transformed,
          toolsAllowed
        })
        type TurnStepMessagesOverride = {
          baseLength: number
          boundary: number
          messages: ChatProviderMessage[]
          thinkingEffort?: ThinkingSelection
        }
        const nextOverride: TurnStepMessagesOverride = {
          baseLength: history.length,
          boundary: resolveTransformedBoundary(history, context.boundary, outcome.messages),
          messages: outcome.messages
        }
        if (outcome.thinkingEffort !== undefined) {
          nextOverride.thinkingEffort = outcome.thinkingEffort
        }
        stepMessagesOverride = nextOverride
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
        prepareStep: (history, toolsAllowed) => {
          let stepHistory = history
          let stepBoundary: number | undefined
          let stepThinkingOverride: ThinkingSelection | undefined
          if (stepMessagesOverride) {
            const extraTail = history.slice(stepMessagesOverride.baseLength)
            stepHistory =
              extraTail.length > 0
                ? [...stepMessagesOverride.messages, ...extraTail]
                : stepMessagesOverride.messages
            stepBoundary = stepMessagesOverride.boundary
            stepThinkingOverride = stepMessagesOverride.thinkingEffort
            stepMessagesOverride = undefined
          }
          const prepared = context.prepareStep(
            stepHistory,
            stepThinkingOverride ?? effectiveThinkingEffort,
            toolsAllowed,
            stepBoundary
          )
          const { estimatedInputTokens, applicationInputBudgetTokens } = prepared.measurement
          if (applicationInputBudgetTokens && estimatedInputTokens > applicationInputBudgetTokens)
            throw new StepBudgetExceeded(
              `This turn needs about ${estimatedInputTokens} input tokens, above the ${applicationInputBudgetTokens}-token application input budget. Mico stopped before sending another request. Review completed actions and use /compact before continuing.`
            )
          if (!turn.controller.signal.aborted && !turn.terminal)
            emit({
              type: 'context-measurement',
              requestId: request.requestId,
              measurement: prepared.measurement
            })
          return prepared.request
        },
        maxAttempts: this.maxAttempts,
        retryDelayMs: this.retryDelayMs,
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
        onStep: (step) => {
          stepCount += 1
          persist(() => handle.recordStep(step))
        },
        onToolResult: (trace) => turn.assembler.recordTrace(trace)
      }
      if (this.maxSteps !== undefined) loopInput.maxSteps = this.maxSteps
      if (extensionRunner) {
        const runner = extensionRunner
        loopInput.prepareNextStep = async ({ step, history, toolsAllowed }) => {
          await prepareExtensionStep(step, history, toolsAllowed)
        }
        loopInput.onAfterStep = async (step, afterContext) => {
          const event: Parameters<ExtensionRunner['runAfterModelStep']>[0] = {
            sessionId: request.sessionId,
            step,
            history: afterContext.history,
            cwd: handle.cwd
          }
          if (afterContext.usage !== undefined) event.usage = afterContext.usage
          return runner.runAfterModelStep(event)
        }
      }

      await runModelLoop(loopInput)

      if (!turn.controller.signal.aborted) {
        const assistant = turn.assembler.buildMessage('complete')
        if (assistant) handle.complete(assistant)
        await emitAfterTurn(false, assistant ? getMessageText(assistant) : '')
        // A completed turn is durable before its UI gains completion-only actions.
        emit({
          type: 'chunk',
          requestId: request.requestId,
          chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
        })
        this.emitTerminal(turn, { type: 'finish', requestId: request.requestId })
      }
    } catch (error) {
      if (!turn.controller.signal.aborted) {
        const failure = toTurnFailure(
          error instanceof Error ? error : new Error('Unknown chat provider error')
        )
        const stopped = turn.assembler.buildMessage('stopped')
        if (turn.canPersist && turn.handle) {
          // This guard runs between fully settled steps. Close that prefix for replay and
          // compaction, but signal an error so the client pauses pending follow-ups.
          if (error instanceof StepBudgetExceeded && stopped) turn.handle.complete(stopped)
          else turn.handle.fail(failure, stopped)
        }
        await emitAfterTurn(false, stopped ? getMessageText(stopped) : '', failure.message)
        this.emitTerminal(turn, {
          type: 'error',
          requestId: request.requestId,
          message: failure.message
        })
      }
      if (error instanceof CompactionPersistenceFailed) throw error
    } finally {
      if (turn.controller.signal.aborted && turn.canPersist) this.cancelPersistedRun(turn)
      if (turn.controller.signal.aborted) {
        const stopped = turn.assembler.buildMessage('stopped')
        await emitAfterTurn(true, stopped ? getMessageText(stopped) : '')
      }
      if (this.activeTurns.get(key) === turn) this.activeTurns.delete(key)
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

  private cancelPersistedRun(turn: ActiveTurn): void {
    const handle = turn.handle
    if (!handle) return
    handle.cancel(turn.assembler.buildMessage('stopped'))
  }

  private cancelTurn(turn: ActiveTurn): void {
    if (turn.terminal) return
    turn.controller.abort()
    this.emitTerminal(turn, { type: 'cancelled', requestId: turn.requestId })
  }

  private emitTerminal(turn: ActiveTurn, event: TurnTerminalEvent): void {
    if (turn.terminal) return
    turn.terminal = true
    for (const item of turn.pending.values())
      turn.emit({
        type: 'steering',
        requestId: turn.requestId,
        receipt: { ...item, status: 'expired' }
      })
    turn.emit(event)
  }
}

export { TurnExecutor }
export type { TurnExecutorOptions }
