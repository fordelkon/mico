import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import * as z from 'zod'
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
import type { ChatProviderMessage, ProviderUsage } from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { TurnObservations } from '../context/observations'
import { prepareTurnInput } from '../context/provider-input'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand
} from '../extensions/builtin/verification-command'
import { createExtensionRunner, ExtensionRunner } from '../extensions/runner'
import { buildAttributedContextMessages } from '../prompt/system-prompt'
import { SessionTree } from '../session/session-tree'
import type { SkillSnapshot } from '../skills/snapshot'
import { loadScopedGuidanceForPath } from '../workspace/project-guidance'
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
const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7

const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})

interface LatchedScopedGuidance {
  readonly insertAt: number
  readonly message: ChatProviderMessage
}

interface RuntimeMeterInput {
  step?: number
  maxSteps?: number
  estimatedInputTokens: number
  applicationInputBudgetTokens?: number | false
  allowBudgetTrigger?: boolean
  cacheHitRate?: number
  unverifiedModifiedFiles?: number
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

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return String(Math.max(0, Math.round(tokens)))
}

/**
 * FreeHand transient tail runtime meter for L3 headless harnesses: fires only when
 * step >= 60% of `maxSteps` or estimated input >= 70% of budget. Appended onto a shallow
 * copy of outgoing messages so `SessionTree` and prior KV-cache prefix bytes stay untouched.
 */
function buildTransientRuntimeMeter(input: RuntimeMeterInput): string | null {
  const { step, maxSteps, estimatedInputTokens, applicationInputBudgetTokens, cacheHitRate } = input
  const hasStepCap = step !== undefined && maxSteps !== undefined && maxSteps > 0
  const stepPressure = hasStepCap && step / maxSteps >= RUNTIME_METER_STEP_RATIO
  const budgetTokens =
    applicationInputBudgetTokens !== undefined &&
    applicationInputBudgetTokens !== false &&
    applicationInputBudgetTokens > 0
      ? applicationInputBudgetTokens
      : undefined
  const budgetPressure =
    input.allowBudgetTrigger !== false &&
    budgetTokens !== undefined &&
    estimatedInputTokens / budgetTokens >= RUNTIME_METER_BUDGET_RATIO
  if (!stepPressure && !budgetPressure) return null

  const segments: string[] = []
  if (hasStepCap) {
    segments.push(`step ${step}/${maxSteps}`)
  } else if (step !== undefined && step > 0) {
    segments.push(`step ${step}`)
  }
  const cacheSuffix =
    cacheHitRate !== undefined && Number.isFinite(cacheHitRate)
      ? ` (${Math.round(Math.min(1, Math.max(0, cacheHitRate)) * 100)}% cached)`
      : ''
  if (budgetTokens !== undefined) {
    segments.push(
      `~${formatCompactTokens(estimatedInputTokens)}/${formatCompactTokens(budgetTokens)} context tokens${cacheSuffix}`
    )
  } else {
    segments.push(`~${formatCompactTokens(estimatedInputTokens)} context tokens${cacheSuffix}`)
  }
  const unverified = input.unverifiedModifiedFiles ?? 0
  if (unverified > 0) {
    segments.push(`${unverified} modified ${unverified === 1 ? 'file' : 'files'} unverified`)
  }
  return `[Runtime meter: ${segments.join(', ')}]`
}

async function normalizeWorkspaceRelativePath(cwd: string, filePath: string): Promise<string> {
  let root = resolve(cwd)
  let target = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath)
  try {
    const canonicalRoot = await realpath(root)
    const canonicalTarget = await realpath(target)
    root = canonicalRoot
    target = canonicalTarget
  } catch {
    // Fall back to lexical normalization when canonical paths are unavailable.
  }
  const rel = relative(root, target).split(sep).join('/').replace(/^\.\//, '')
  return rel || filePath.replaceAll('\\', '/').replace(/^\.\//, '')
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
  const tools = createHarnessTools(options, config, session)
  let extensionsInitialized =
    config.initialExtensionRunner !== undefined || !options.extensions?.length
  let workspaceGeneration = 0
  let lastStepAtMs: number | undefined
  let sessionModelStepCount = 0
  let lastCacheHitRate: number | undefined
  let lastReclaimedObservationTokens = 0
  let latestExtensionPrefix: ChatProviderMessage[] = []
  const loadedScopedGuidanceKeys = new Set<string>()
  const pendingScopedGuidance: ChatProviderMessage[] = []
  const latchedScopedGuidance: LatchedScopedGuidance[] = []
  const unverifiedModifiedFiles = new Set<string>()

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
      if (trace.toolName === 'Edit' || trace.toolName === 'Write') {
        const parsed = FilePathInputSchema.safeParse(trace.input)
        if (parsed.success) {
          const relPath = await normalizeWorkspaceRelativePath(cwd, parsed.data.file_path)
          unverifiedModifiedFiles.add(relPath)
        }
      } else if (trace.toolName === 'Bash') {
        const parsed = BashCommandInputSchema.safeParse(trace.input)
        if (
          parsed.success &&
          isVerificationSuiteCommand(parsed.data.command) &&
          !hasMaskedExitCode(parsed.data.command)
        ) {
          unverifiedModifiedFiles.clear()
        }
      }
      if (
        enableScopedGuidance &&
        (trace.toolName === 'Read' || trace.toolName === 'Edit' || trace.toolName === 'Write')
      ) {
        const parsed = FilePathInputSchema.safeParse(trace.input)
        if (parsed.success) {
          try {
            const entries = await loadScopedGuidanceForPath(
              cwd,
              parsed.data.file_path,
              loadedScopedGuidanceKeys
            )
            for (const entry of entries) {
              if (loadedScopedGuidanceKeys.has(entry.key)) continue
              loadedScopedGuidanceKeys.add(entry.key)
              pendingScopedGuidance.push({
                role: 'user',
                parts: [{ type: 'text', text: entry.attributedMessageText }]
              })
            }
          } catch {
            // Best-effort scoped guidance discovery never interrupts tool batches.
          }
        }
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
      loadedScopedGuidanceKeys.clear()
      pendingScopedGuidance.length = 0
      latchedScopedGuidance.length = 0
      unverifiedModifiedFiles.clear()
      workspaceGeneration += 1
      tools.reset()
    }
  }

  let currentRunSignal: AbortSignal | undefined
  let currentPromptText = ''
  let skillHint: LatchedScopedGuidance | null | undefined
  let beforeTurnCompleted = false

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
      unverifiedModifiedFiles.clear()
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
      if (pendingScopedGuidance.length > 0) {
        for (const message of pendingScopedGuidance.splice(0)) {
          latchedScopedGuidance.push({ insertAt: messages.length, message })
        }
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
      let estimatedInputTokens: number | undefined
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
        estimatedInputTokens = projected.measurement.estimatedInputTokens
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
          const message: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text }] }
          const cost = estimatePreparedContextTokens([message]).estimatedInputTokens
          const budget = config.applicationInputBudgetTokens
          if (!budget || (estimatedInputTokens ?? 0) + cost <= budget) {
            skillHint = { message, insertAt: effectiveHistory.length }
            prepared.messages = [...prepared.messages, message]
            if (estimatedInputTokens !== undefined) estimatedInputTokens += cost
          }
        }
      }
      if (options.runtimeMeter !== false) {
        const meterStep = stepContext?.step
        const meterMaxSteps = stepContext?.maxSteps ?? options.maxSteps
        const hasStepPressure =
          meterStep !== undefined &&
          meterMaxSteps !== undefined &&
          meterMaxSteps > 0 &&
          meterStep / meterMaxSteps >= RUNTIME_METER_STEP_RATIO
        const hasPriorActivity = history.some(
          (message) => message.role === 'assistant' || message.role === 'tool'
        )
        const allowBudgetTrigger =
          stepContext === undefined || stepContext.step > 1 || hasPriorActivity
        const hasBudgetCap =
          allowBudgetTrigger &&
          config.applicationInputBudgetTokens !== undefined &&
          config.applicationInputBudgetTokens !== false &&
          config.applicationInputBudgetTokens > 0
        if (hasStepPressure || hasBudgetCap) {
          const resolvedTokens =
            estimatedInputTokens ??
            estimatePreparedContextTokens(prepared.messages, prepared.tools).estimatedInputTokens
          const meterText = buildTransientRuntimeMeter({
            step: meterStep,
            maxSteps: meterMaxSteps,
            estimatedInputTokens: resolvedTokens,
            applicationInputBudgetTokens: config.applicationInputBudgetTokens,
            allowBudgetTrigger,
            cacheHitRate: lastCacheHitRate,
            unverifiedModifiedFiles: unverifiedModifiedFiles.size
          })
          if (meterText !== null) {
            prepared.messages = [
              ...prepared.messages,
              { role: 'user', parts: [{ type: 'text', text: meterText }] }
            ]
          }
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
      if (session.extensions.extensionNames.length === 0) return undefined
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
      return session.extensions.runAfterModelStep(event)
    },
    onAfterRun: async (afterContext) => {
      currentRunSignal = undefined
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
      unverifiedModifiedFiles.clear()
    },
    clearScopedGuidance: () => {
      skillHint = undefined
      loadedScopedGuidanceKeys.clear()
      pendingScopedGuidance.length = 0
      latchedScopedGuidance.length = 0
    }
  }
}

export { createHarnessRuntime }
