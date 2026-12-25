import { StepProjection } from '../extensions/step-projection'
import {
  createAgentController,
  type AgentControllerOptions,
  type AgentEvent,
  type AgentHistoryPort,
  type AggregatedUsage,
  type PreparedStepInput,
  type ToolBatchRequest,
  type ToolExecution,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ProviderUsage } from '@mico/ai-providers'
import type { ContextMeasurement } from '../contracts'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import {
  appendRuntimeMeter,
  insertOptionalReference,
  optionalReference
} from '../context/optional-input'
import { TurnObservations } from '../context/observations'
import { prepareTurnInput } from '../context/provider-input'
import { FileActivity } from '../workspace/file-activity'
import { isVerificationInput } from '../extensions/builtin/verification-command'
import { createExtensionRunner, ExtensionRunner } from '../extensions/runner'
import { buildAttributedContextMessages } from '../prompt/system-prompt'
import { SessionTree } from '../session/session-tree'
import type { SkillSnapshot } from '../skills/snapshot'
import type {
  DelegateResearchToolOptions,
  ResearchForkContext
} from '../tools/delegate-research-tool'
import { createHarnessTools } from './active-tools'
import type { HotCacheCompactionContext } from '../context/compaction/summarizer'
import type {
  HarnessPromptOptions,
  HarnessTurnResult,
  MinimalHarness,
  MinimalHarnessOptions
} from './types'

const SHORT_CACHE_TTL_MS = 5.5 * 60_000
const LONG_CACHE_TTL_MS = 55 * 60_000

interface LatchedScopedGuidance {
  readonly insertAt: number
  readonly message: ChatProviderMessage
}

function validNonNegativeTokens(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0
}

interface CacheHitRateResult {
  readonly hasInputUsage: boolean
  readonly cacheHitRate?: number
}

function computeCacheHitRate(usage: ProviderUsage | undefined): CacheHitRateResult {
  if (!usage) return { hasInputUsage: false }
  const hasInputUsage =
    usage.inputTokens !== undefined ||
    usage.cachedInputTokens !== undefined ||
    usage.cacheWriteTokens !== undefined
  if (!hasInputUsage) return { hasInputUsage: false }
  const totalInput =
    validNonNegativeTokens(usage.inputTokens) +
    validNonNegativeTokens(usage.cachedInputTokens) +
    validNonNegativeTokens(usage.cacheWriteTokens)
  if (usage.cachedInputTokens !== undefined && totalInput > 0) {
    return {
      hasInputUsage: true,
      cacheHitRate: Math.min(
        1,
        Math.max(0, validNonNegativeTokens(usage.cachedInputTokens) / totalInput)
      )
    }
  }
  return { hasInputUsage: true }
}

function spliceLatchedScopedGuidance(
  messages: readonly ChatProviderMessage[],
  latched: readonly LatchedScopedGuidance[]
): ChatProviderMessage[] {
  if (latched.length === 0) return [...messages]
  const guidanceByIndex = new Map<number, ChatProviderMessage[]>()
  for (const entry of latched) {
    const slot = Math.max(0, Math.min(entry.insertAt, messages.length))
    const bucket = guidanceByIndex.get(slot)
    if (bucket) bucket.push(entry.message)
    else guidanceByIndex.set(slot, [entry.message])
  }
  const assembled: ChatProviderMessage[] = []
  for (let index = 0; index <= messages.length; index += 1) {
    const latchedAtSlot = guidanceByIndex.get(index)
    if (latchedAtSlot) assembled.push(...latchedAtSlot)
    if (index < messages.length) assembled.push(messages[index])
  }
  return assembled
}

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

interface HarnessPrepareNextStepContext {
  remainingSteps?: number
  reclaimedObservationTokens?: number
}

interface HarnessRuntimeConfig {
  options: MinimalHarnessOptions
  tree: SessionTree
  initialExtensionRunner?: ExtensionRunner
  skills?: SkillSnapshot
  skillsSummary?: string
  suggestSkills?: (request: string) => string
  projectGuidance?: string
  researchProvider?: ChatProvider
  researchLimits?: DelegateResearchToolOptions['limits']
  getResearchForkContext?: () => ResearchForkContext | undefined
  enableObservations?: boolean
  enableScopedGuidance?: boolean
  useTurnInputProjection?: boolean
  applicationInputBudgetTokens?: number | false
  appendMessage?: (message: ChatProviderMessage) => void
  flushStore?: () => Promise<void>
  onBeforePrompt?: (promptText: string, signal: AbortSignal) => Promise<void>
  onPrepareNextStep?: (
    history: readonly ChatProviderMessage[],
    signal: AbortSignal,
    stepContext?: HarnessPrepareNextStepContext
  ) => Promise<ChatProviderMessage[] | void>
  onObservationTokensReclaimed?: (tokens: number) => void
  onStepUsage?: (usage: ProviderUsage | undefined) => void
  onReset?: () => SessionTree
  assertNotDisposed?: () => void
}

interface HarnessRuntimeHandle {
  harness: MinimalHarness
  isRunning: () => boolean
  getPrefix: () => Required<HotCacheCompactionContext>
  invalidateWorkspaceState: () => void
  pruneObservations: (retainedHandles: ReadonlySet<string>) => void
  clearObservations: () => void
  clearScopedGuidance: () => void
}

function createHarnessRuntime(config: HarnessRuntimeConfig): HarnessRuntimeHandle {
  const { options } = config
  const { cwd } = options
  const thinkingEffort = options.thinkingEffort ?? 'none'
  const enableObservations = Boolean(config.enableObservations && cwd)
  const enableScopedGuidance = Boolean(config.enableScopedGuidance && cwd)
  let tree = config.tree
  const session = {
    id: options.sessionId ?? tree.header.id,
    extensions: config.initialExtensionRunner ?? ExtensionRunner.empty(),
    observations: enableObservations ? new TurnObservations() : undefined
  }
  let projection = new StepProjection(session.id)
  let latestForkContext: ResearchForkContext | undefined
  const tools = createHarnessTools(
    options,
    {
      ...config,
      getResearchForkContext: config.getResearchForkContext ?? (() => latestForkContext)
    },
    session
  )
  let extensionsInitialized =
    config.initialExtensionRunner !== undefined || !options.extensions?.length
  let workspaceGeneration = 0
  let lastStepAtMs: number | undefined
  let sessionModelStepCount = 0
  let lastCacheHitRate: number | undefined
  let lastReclaimedObservationTokens = 0
  let latestExtensionPrefix: ChatProviderMessage[] = []
  const activity = new FileActivity(enableScopedGuidance)
  const latchedScopedGuidance: LatchedScopedGuidance[] = []

  const attributedContextMessages = buildAttributedContextMessages({
    projectGuidance: config.projectGuidance,
    skillsSummary: config.skillsSummary
  })

  const observeSettledToolExecutions = async (
    executions: readonly ToolExecution[]
  ): Promise<void> => {
    if (!cwd) return
    for (const { trace } of executions) {
      if (trace.isError) continue
      if (trace.toolName === 'Bash' && isVerificationInput(trace.input)) {
        activity.clearModifications()
      } else {
        await activity.observe(cwd, trace.toolName, trace.input)
      }
    }
  }

  const executionPort: ToolExecutionPort = {
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      const executions = await tools.execution.executeBatch(request)
      await observeSettledToolExecutions(executions)
      return executions
    }
  }

  const ensureExtensions = async (): Promise<void> => {
    if (extensionsInitialized) return
    const runnerOptions =
      options.onExtensionError !== undefined || options.extensionHookTimeoutMs !== undefined
        ? {
            onError: options.onExtensionError,
            hookTimeoutMs: options.extensionHookTimeoutMs
          }
        : undefined
    session.extensions = await createExtensionRunner(options.extensions ?? [], runnerOptions)
    extensionsInitialized = true
    tools.rebuild()
  }

  const persistMessage = (message: ChatProviderMessage): void => {
    if (config.appendMessage) {
      config.appendMessage(message)
      return
    }
    tree.appendMessage(message)
  }

  const historyPort: AgentHistoryPort = {
    getMessages: () => tree.buildReplayMessages(),
    append: (messages) => {
      for (const message of messages) {
        persistMessage(message)
      }
    },
    flush: config.flushStore,
    reset: () => {
      if (config.onReset) {
        tree = config.onReset()
      } else {
        tree = new SessionTree({ cwd, id: options.sessionId })
      }
      session.id = options.sessionId ?? tree.header.id
      projection = new StepProjection(session.id)
      if (enableObservations) session.observations = new TurnObservations()
      lastStepAtMs = undefined
      sessionModelStepCount = 0
      lastCacheHitRate = undefined
      lastReclaimedObservationTokens = 0
      latestExtensionPrefix = []
      latestForkContext = undefined
      activity.clearGuidance()
      latchedScopedGuidance.length = 0
      activity.clearModifications()
      workspaceGeneration += 1
      tools.reset()
    }
  }

  let currentRunSignal: AbortSignal | undefined
  let currentPromptText = ''
  let skillHint: LatchedScopedGuidance | null | undefined
  let beforeTurnCompleted = false
  let repairingResponse = false

  const prepareExtensionStep = async (
    stepNumber: number,
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean
  ): Promise<void> => {
    if (session.extensions.extensionNames.length === 0) {
      latestExtensionPrefix = []
      return
    }
    const messages = await projection.prepare(
      session.extensions,
      stepNumber,
      history,
      toolsAllowed,
      options.provider.isAdaptiveThinking?.()
    )
    latestExtensionPrefix = extractExtensionPrefixMessages(history, messages)
  }

  const controllerOptions: AgentControllerOptions = {
    provider: options.provider,
    registry: executionPort,
    thinkingEffort,
    history: historyPort,
    steeringMode: options.steeringMode ?? 'all',
    followUpMode: options.followUpMode ?? 'one-at-a-time',
    onBeforeRun: async ({ text, signal }) => {
      currentRunSignal = signal
      currentPromptText = text ?? ''
      skillHint = undefined
      beforeTurnCompleted = false
      latestForkContext = undefined
      activity.clearModifications()
      projection.reset()
      await ensureExtensions()
      signal.throwIfAborted()
      tools.beginTurn()
      if (config.onBeforePrompt && text !== undefined) {
        await config.onBeforePrompt(text, signal)
        signal.throwIfAborted()
      }
    },
    onBeforePass: async ({ passIndex, history, signal }) => {
      repairingResponse = false
      if (passIndex === 0) {
        await session.extensions.runBeforeTurn({
          sessionId: session.id,
          promptText: currentPromptText,
          cwd,
          workspaceGeneration
        })
        beforeTurnCompleted = true
        signal.throwIfAborted()
      }
      await prepareExtensionStep(1, history, true)
      signal.throwIfAborted()
    },
    prepareStep: (history, toolsAllowed, stepContext): PreparedStepInput => {
      const active = tools.prepareStep()
      const { observations } = session
      const { messages, thinkingEffort: stepThinkingOverride } = projection.take(history)
      // Latch newly loaded subdirectory AGENTS.md / DESIGN.md at the durable history tail
      // so earlier prefix messages stay byte-identical across subsequent steps.
      for (const message of activity.takeGuidance()) {
        latchedScopedGuidance.push({ insertAt: messages.length, message })
      }
      let effectiveHistory = spliceLatchedScopedGuidance(messages, latchedScopedGuidance)
      if (skillHint) effectiveHistory = spliceLatchedScopedGuidance(effectiveHistory, [skillHint])
      if (active.notice !== null) {
        effectiveHistory = [
          ...effectiveHistory,
          { role: 'user', parts: [{ type: 'text', text: active.notice }] }
        ]
      }

      const effectiveCacheRetention = options.cacheRetention ?? 'short'
      const keepToolsForCache = effectiveCacheRetention !== 'none'
      const cacheTtlMs =
        effectiveCacheRetention === 'short'
          ? SHORT_CACHE_TTL_MS
          : effectiveCacheRetention === 'long'
            ? LONG_CACHE_TTL_MS
            : undefined
      const now = Date.now()
      const idleTtlExpired =
        lastStepAtMs !== undefined && cacheTtlMs !== undefined && now - lastStepAtMs > cacheTtlMs
      lastStepAtMs = now
      sessionModelStepCount += 1

      const { systemPrompt } = active
      const systemMessages: ChatProviderMessage[] =
        systemPrompt.length > 0
          ? [{ role: 'system', parts: [{ type: 'text', text: systemPrompt }] }]
          : []
      const assembleMessages = (msgs: readonly ChatProviderMessage[]): ChatProviderMessage[] => [
        ...systemMessages,
        ...attributedContextMessages,
        ...msgs
      ]

      const shouldProjectInput =
        observations !== undefined ||
        config.useTurnInputProjection === true ||
        config.applicationInputBudgetTokens !== undefined

      let prepared: PreparedStepInput
      let measurement: ContextMeasurement | undefined
      if (shouldProjectInput) {
        const turnInput: Parameters<typeof prepareTurnInput>[0] = {
          history: effectiveHistory,
          prepareMessages: assembleMessages,
          toolContext: {
            observations,
            definitions: active.definitions,
            historyBudgets: active.historyBudgets
          },
          toolsAllowed: keepToolsForCache ? true : toolsAllowed,
          idleTtlExpired,
          stepIndex: sessionModelStepCount,
          thinkingEffort: stepThinkingOverride ?? thinkingEffort,
          signal: currentRunSignal ?? new AbortController().signal
        }
        if (config.applicationInputBudgetTokens !== undefined) {
          turnInput.applicationInputBudgetTokens = config.applicationInputBudgetTokens
        }
        const projected = prepareTurnInput(turnInput)
        lastReclaimedObservationTokens = projected.reclaimedObservationTokens
        config.onObservationTokensReclaimed?.(projected.reclaimedObservationTokens)
        measurement = projected.measurement
        prepared = { messages: projected.request.messages }
        if (projected.request.tools !== undefined && projected.request.tools.length > 0) {
          prepared.tools = projected.request.tools
        }
      } else {
        lastReclaimedObservationTokens = 0
        prepared = { messages: assembleMessages(effectiveHistory) }
        if ((toolsAllowed || keepToolsForCache) && active.definitions.length > 0) {
          prepared.tools = active.definitions
        }
      }

      if (!toolsAllowed || active.disabled) {
        if (keepToolsForCache && prepared.tools?.length) {
          prepared.toolChoice = 'none'
        } else {
          prepared.tools = undefined
        }
      }

      if (skillHint === undefined) {
        skillHint = null
        const text =
          !active.disabled &&
          toolsAllowed &&
          tools.getActiveTools().includes('LoadSkill') &&
          config.suggestSkills?.(currentPromptText)
        if (text) {
          const hint = optionalReference(text, 'skillsAndMcpCatalog')
          if (insertOptionalReference(prepared.messages, measurement, hint)) {
            skillHint = { message: hint.message, insertAt: effectiveHistory.length }
          }
        }
      }

      // Snapshot settled warm prefix before appending any transient tail runtime meter so
      // forked read-only research workers inherit parent KV-cache bytes without parent meter noise.
      const nextForkContext: ResearchForkContext = {
        messages: [...prepared.messages],
        cacheRetention: effectiveCacheRetention,
        idleTtlExpired
      }
      if (prepared.tools !== undefined) {
        nextForkContext.tools = prepared.tools
      }
      if (session.id) {
        nextForkContext.sessionId = session.id
      }
      if (
        config.applicationInputBudgetTokens !== undefined &&
        config.applicationInputBudgetTokens !== false &&
        config.applicationInputBudgetTokens > 0
      ) {
        nextForkContext.inputBudgetTokens = config.applicationInputBudgetTokens
      }
      latestForkContext = nextForkContext

      // Keep the format instruction last on the single text-only correction.
      if (options.runtimeMeter !== false && !repairingResponse) {
        appendRuntimeMeter(prepared, measurement, {
          history,
          step: stepContext?.step,
          maxSteps: stepContext?.maxSteps ?? options.maxSteps,
          cacheHitRate: lastCacheHitRate,
          unverifiedModifiedFiles: activity.unverifiedCount
        })
      }

      if (options.onStepContextMeasurement) {
        const stepMeasurement =
          measurement ?? estimatePreparedContextTokens(prepared.messages, prepared.tools)
        try {
          options.onStepContextMeasurement(stepMeasurement, sessionModelStepCount)
        } catch {
          // Telemetry observer failures must never interrupt step execution.
        }
      }

      if (stepThinkingOverride !== undefined) {
        prepared.thinkingEffort = stepThinkingOverride
      }
      // Enable prompt caching by default unless caller explicitly opts out via 'none'.
      prepared.cacheRetention = effectiveCacheRetention
      prepared.collectPerformanceMetrics = true
      if (session.id) prepared.sessionId = session.id
      return prepared
    },
    prepareNextStep: async ({ step, history, toolsAllowed, remainingSteps }) => {
      if (config.flushStore) await config.flushStore()
      const signal = currentRunSignal ?? new AbortController().signal
      const stepContext: HarnessPrepareNextStepContext = {}
      if (remainingSteps !== undefined) stepContext.remainingSteps = remainingSteps
      if (lastReclaimedObservationTokens > 0) {
        stepContext.reclaimedObservationTokens = lastReclaimedObservationTokens
      }
      const replaced = await config.onPrepareNextStep?.(history, signal, stepContext)
      signal.throwIfAborted()
      await prepareExtensionStep(step, replaced ?? history, toolsAllowed)
      return replaced
    },
    onAfterStep: async (step, context) => {
      lastStepAtMs = Date.now()
      const usageMetrics = computeCacheHitRate(context.usage)
      if (usageMetrics.hasInputUsage) {
        // Fresh provider watermark already reflects prior observation evictions.
        lastReclaimedObservationTokens = 0
        if (usageMetrics.cacheHitRate !== undefined) {
          lastCacheHitRate = usageMetrics.cacheHitRate
        }
      }
      config.onStepUsage?.(context.usage)
      if (session.extensions.extensionNames.length === 0 && !options.validateResponse)
        return undefined
      const event: Parameters<ExtensionRunner['runAfterModelStep']>[0] = {
        sessionId: session.id,
        step,
        history: context.history,
        cwd
      }
      if (context.usage !== undefined) event.usage = context.usage
      if (currentRunSignal !== undefined) event.signal = currentRunSignal
      if (context.maxSteps !== undefined) event.maxSteps = context.maxSteps
      if (context.remainingSteps !== undefined) event.remainingSteps = context.remainingSteps
      if (context.elapsedMs !== undefined) event.elapsedMs = context.elapsedMs
      const decision = await session.extensions.runAfterModelStep(event)
      if (!options.validateResponse || step.toolResults.length) return decision
      if (step.continuationPrompt || decision?.action === 'continue') {
        if (repairingResponse)
          throw new Error('The response format repair did not finish in one step.')
        return decision
      }
      const text = step.assistant.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      if (options.validateResponse(text) === true) return decision
      if (repairingResponse || context.remainingSteps === 0 || decision?.action === 'stop') {
        throw new Error(
          'The reply failed the response format check. Review the requested format and step budget.'
        )
      }
      repairingResponse = true
      return {
        action: 'continue',
        disableTools: true,
        continuationPrompt:
          'Reformat the previous reply to match the requested response format exactly. Preserve the observed outcome. Do not call tools or add commentary.'
      }
    },
    onAfterRun: async (afterContext) => {
      currentRunSignal = undefined
      latestForkContext = undefined
      projection.reset()
      if (!beforeTurnCompleted) return
      beforeTurnCompleted = false
      const afterEvent: Parameters<ExtensionRunner['runAfterTurn']>[0] = {
        sessionId: session.id,
        assistantText: afterContext.text,
        steps: afterContext.steps.length,
        aborted: afterContext.aborted
      }
      if (afterContext.error !== undefined) {
        afterEvent.errorMessage = afterContext.error.message
      }
      await session.extensions.runAfterTurn(afterEvent)
    }
  }
  if (options.maxSteps !== undefined) controllerOptions.maxSteps = options.maxSteps
  if (options.maxAttempts !== undefined) controllerOptions.maxAttempts = options.maxAttempts
  if (options.retryDelayMs !== undefined) controllerOptions.retryDelayMs = options.retryDelayMs
  if (options.stepStallTimeoutMs !== undefined) {
    controllerOptions.stepStallTimeoutMs = options.stepStallTimeoutMs
  }
  if (options.telemetry !== undefined) controllerOptions.telemetry = options.telemetry

  const controller = createAgentController(controllerOptions)

  const harness: MinimalHarness = {
    async prompt(text: string, promptOptions?: HarnessPromptOptions): Promise<HarnessTurnResult> {
      config.assertNotDisposed?.()
      const collectedEvents: AgentEvent[] = []
      const collectedTraces: ToolExecutionTrace[] = []
      const unsubscribe = controller.subscribe((event) => {
        collectedEvents.push(event)
        if (event.type === 'tool_execution_end') {
          collectedTraces.push(event.execution.trace)
        }
      })
      try {
        const result = await controller.prompt(text, promptOptions)
        return {
          text: result.text,
          steps: result.steps,
          toolTraces: collectedTraces,
          messages: result.messages,
          usage: result.usage,
          events: collectedEvents,
          aborted: result.aborted
        }
      } finally {
        unsubscribe()
      }
    },

    steer(text: string): void {
      controller.steer(text)
    },

    followUp(text: string): void {
      controller.followUp(text)
    },

    abort(): void {
      controller.abort()
    },

    waitForIdle(): Promise<void> {
      return controller.waitForIdle()
    },

    reset(): void {
      config.assertNotDisposed?.()
      controller.reset()
    },

    subscribe(listener: (event: AgentEvent) => void): () => void {
      return controller.subscribe(listener)
    },

    setActiveTools: tools.setActiveTools,
    getActiveTools: tools.getActiveTools,

    getMessages(): readonly ChatProviderMessage[] {
      return tree.buildReplayMessages()
    },

    getTree(): SessionTree {
      return tree
    },

    getTotalUsage(): AggregatedUsage {
      return controller.getState().totalUsage
    }
  }

  return {
    harness,
    isRunning: () => controller.getState().isRunning,
    getPrefix: () => ({
      ...tools.getPrefix(),
      attributedContextMessages: [...attributedContextMessages, ...latestExtensionPrefix],
      sessionId: session.id,
      cacheRetention: options.cacheRetention ?? 'short'
    }),
    invalidateWorkspaceState: () => {
      workspaceGeneration += 1
      latestExtensionPrefix = []
    },
    pruneObservations: (retainedHandles) => {
      // QwenPaw Scroll retention: preserve `<eviction-landmarks>` handles across compaction so
      // `ReadToolResult` remains able to recover archived observations after history checkpoints.
      if (session.observations) {
        if (retainedHandles.size > 0) {
          session.observations.pruneRetaining(retainedHandles)
        } else {
          session.observations.clear()
        }
      }
      sessionModelStepCount = 0
      lastStepAtMs = undefined
      lastCacheHitRate = undefined
      lastReclaimedObservationTokens = 0
    },
    clearObservations: () => {
      session.observations?.clear()
      sessionModelStepCount = 0
      lastStepAtMs = undefined
      lastCacheHitRate = undefined
      lastReclaimedObservationTokens = 0
      latestForkContext = undefined
      activity.clearModifications()
    },
    clearScopedGuidance: () => {
      skillHint = undefined
      activity.clearGuidance()
      latchedScopedGuidance.length = 0
    }
  }
}

export { createHarnessRuntime }
