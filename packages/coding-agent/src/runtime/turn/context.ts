import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import * as z from 'zod'
import type { ModelLoopPrepareStepContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProviderMessage,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { LatchedScopedGuidance, SessionTurnState } from '../session-runtime'
import { ReplayAnchors } from '../../context/replay-anchors'
import type { ChatMessage } from '../../contracts'
import {
  loadScopedGuidanceForPath,
  RECOMMENDED_GUIDANCE_MAX_BYTES
} from '../../workspace/project-guidance'
import { prepareWorkspaceSources } from '../../workspace/sources'
import type { SkillPreferences } from '../../skills/snapshot'
import { captureMemoryReference, type TurnMemory } from '../../memory/reference'
import type { ExtensionRunner } from '../../extensions/runner'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand
} from '../../extensions/builtin/verification-command'
import {
  createWorkspaceTools,
  type ResearchForkContext,
  type ToolProfile,
  type WorkspaceToolOptions
} from '../../tools/workspace-tools'
import type { RegisteredAgentTool } from '../../tools/contract'
import { createSaveSkillTool, SKILL_EXTRACTION_REMINDER } from '../../tools/save-skill'
import type { WorkspaceOperations } from '../../tools/operations'
import type {
  AfterToolCallContext,
  AfterToolCallModification,
  ToolInterceptors,
  ToolRegistry
} from '../../tools/registry'
import type { McpToolSource } from '../../tools/mcp-tools'
import { skillDiscovery } from '../../prompt/agent-instructions'
import {
  buildAttributedContextMessages,
  buildSystemPrompt,
  type PromptPreset
} from '../../prompt/system-prompt'
import type { HotCacheCompactionContext } from '../../context/compaction/summarizer'
import { repeatedFileChanges, TurnObservations } from '../../context/observations'
import {
  addContextMeasurementBucket,
  estimatePreparedContextTokens
} from '../../context/context-estimator'
import { prepareTurnInput, type PreparedProviderInput } from '../../context/provider-input'
import {
  findStaleTaskDependencies,
  RECORD_TASK_PROGRESS,
  type TaskProgress
} from '../../tools/task-progress-tool'
import type { TurnRunHandle } from '../../session/session-store'
import { SkillInvocationError } from './failure'

const SHORT_CACHE_TTL_MS = 5.5 * 60_000
const LONG_CACHE_TTL_MS = 60.5 * 60_000
const MAX_MEMORY_HINT_LINES_PER_EDIT = 2
const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7

const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})

interface RuntimeMeterInput {
  step?: number
  maxSteps?: number
  estimatedInputTokens: number
  applicationInputBudgetTokens?: number | false
  allowBudgetTrigger?: boolean
  cacheHitRate?: number
  unverifiedModifiedFiles?: number
}

interface ReportedUsageMetrics {
  readonly totalInputTokens: number
  readonly cacheHitRate?: number
}

type TurnContextOptions = Omit<
  WorkspaceToolOptions,
  | 'skills'
  | 'authorizedSkillIds'
  | 'memory'
  | 'mcpTools'
  | 'observations'
  | 'getResearchForkContext'
> & {
  mcp?: McpToolSource
  memories?: TurnMemory
  applicationInputBudgetTokens?: number | false
  discoverGuidance?: boolean
  getProjectReferences?: (projectId: string) => string | undefined
  skillPreferences?: () => SkillPreferences
  /** Inject a transient tail runtime meter when step usage >= 60% or budget >= 70% (default true). */
  runtimeMeter?: boolean
  extensions?: ExtensionRunner
  customTools?: readonly RegisteredAgentTool[]
  toolProfile?: ToolProfile
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  promptPreset?: PromptPreset
  cacheRetention?: CacheRetention
  sessionId?: string
  sessionState?: SessionTurnState
}
type PreparedTurnContext = {
  registry: ToolRegistry | undefined
  history: ChatProviderMessage[]
  boundary: number
  prepareStep: (
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary?: number,
    stepContext?: ModelLoopPrepareStepContext
  ) => PreparedProviderInput
  recordStepUsage: (usage: ProviderUsage | undefined) => void
}
interface CapturedTurnContext {
  estimate: (replay: ChatProviderMessage[], thinkingEffort: ThinkingSelection) => number
  accept: (handle: TurnRunHandle) => PreparedTurnContext
}
type TurnContextSource = Pick<TurnRunHandle, 'cwd' | 'projectId' | 'contextMessages'>

function validNonNegativeTokens(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0
}

function extractReportedUsageMetrics(
  usage: ProviderUsage | undefined
): ReportedUsageMetrics | undefined {
  if (!usage) return undefined
  const hasInputUsage =
    usage.inputTokens !== undefined ||
    usage.cachedInputTokens !== undefined ||
    usage.cacheWriteTokens !== undefined
  if (!hasInputUsage) return undefined
  const totalInputTokens =
    validNonNegativeTokens(usage.inputTokens) +
    validNonNegativeTokens(usage.cachedInputTokens) +
    validNonNegativeTokens(usage.cacheWriteTokens)
  if (usage.cachedInputTokens !== undefined && totalInputTokens > 0) {
    return {
      totalInputTokens,
      cacheHitRate: Math.min(
        1,
        Math.max(0, validNonNegativeTokens(usage.cachedInputTokens) / totalInputTokens)
      )
    }
  }
  return { totalInputTokens }
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return String(Math.max(0, Math.round(tokens)))
}

/**
 * FreeHand transient tail runtime meter: surfaces step, budget, cache, and verification
 * pressure only once step >= 60% of `maxSteps` or estimated context >= 70% of budget.
 * Injected solely on the outgoing tail so prior KV-cache prefix bytes stay immutable,
 * nothing stacks across steps, and durable journal history remains untouched.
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

function composeAfterToolCall(
  base: ToolInterceptors | undefined,
  after: NonNullable<ToolInterceptors['afterToolCall']>
): ToolInterceptors {
  const composed: ToolInterceptors = {}
  if (base?.beforeToolCall) composed.beforeToolCall = base.beforeToolCall
  composed.afterToolCall = async (context) => {
    let output = context.output
    let details = context.details
    let isError = context.isError
    let errorKind = context.errorKind
    let modified = false

    if (base?.afterToolCall) {
      const basePatch = await base.afterToolCall(context)
      if (basePatch) {
        modified = true
        if (basePatch.output !== undefined) output = basePatch.output
        if (basePatch.details !== undefined) details = basePatch.details
        if (basePatch.isError !== undefined) {
          isError = basePatch.isError
          if (!basePatch.isError) errorKind = undefined
        }
      }
    }

    const nextContext: AfterToolCallContext = {
      ...context,
      output,
      isError
    }
    if (details !== undefined) nextContext.details = details
    if (errorKind !== undefined) nextContext.errorKind = errorKind
    const patch = await after(nextContext)
    if (patch) {
      modified = true
      if (patch.output !== undefined) output = patch.output
      if (patch.details !== undefined) details = patch.details
      if (patch.isError !== undefined) isError = patch.isError
    }
    if (!modified) return undefined
    const result: AfterToolCallModification = { output, isError }
    if (details !== undefined) result.details = details
    return result
  }
  return composed
}

function collectTailToolCallIds(messages: readonly ChatProviderMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type === 'tool-call') ids.add(part.toolCallId)
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) {
        ids.add(part.toolCallId)
      }
    }
  }
  return ids
}

function messageHasToolCallId(message: ChatProviderMessage, ids: ReadonlySet<string>): boolean {
  if (message.role === 'assistant') {
    return message.parts.some((part) => part.type === 'tool-call' && ids.has(part.toolCallId))
  }
  if (message.role === 'tool') {
    return message.parts.some((part) => ids.has(part.toolCallId))
  }
  return false
}

/**
 * Recomputes the workspace-guidance splice boundary after extension hooks transform
 * conversation messages, ensuring guidance never lands after current-turn tool exchanges.
 */
function resolveTransformedBoundary(
  originalHistory: readonly ChatProviderMessage[],
  baseBoundary: number,
  transformedHistory: readonly ChatProviderMessage[]
): number {
  const clampedBase = Math.max(0, Math.min(baseBoundary, originalHistory.length))
  const tail = originalHistory.slice(clampedBase)
  if (tail.length === 0) {
    return transformedHistory.length
  }

  const tailRefs = new Set(tail)
  const refIndex = transformedHistory.findIndex((message) => tailRefs.has(message))
  if (refIndex !== -1) return refIndex

  const tailToolCallIds = collectTailToolCallIds(tail)
  if (tailToolCallIds.size > 0) {
    const idIndex = transformedHistory.findIndex((message) =>
      messageHasToolCallId(message, tailToolCallIds)
    )
    if (idIndex !== -1) return idIndex
  }

  const firstTailSerialized = JSON.stringify(tail[0])
  const contentIndex = transformedHistory.findIndex(
    (message) => JSON.stringify(message) === firstTailSerialized
  )
  if (contentIndex !== -1) return contentIndex

  let trailingStart = transformedHistory.length
  while (
    trailingStart > 0 &&
    (transformedHistory[trailingStart - 1].role === 'tool' ||
      transformedHistory[trailingStart - 1].role === 'assistant')
  ) {
    trailingStart -= 1
  }
  return trailingStart
}

/** Captures ephemeral sources before acceptance; projection can be rebuilt after compaction. */
async function captureTurnContext(
  userMessage: ChatMessage,
  { cwd, projectId, contextMessages: accepted }: TurnContextSource,
  options: TurnContextOptions,
  signal: AbortSignal
): Promise<CapturedTurnContext> {
  const invocation = userMessage.parts.find((part) => part.type === 'data-skill-invocation')
  const {
    memories,
    mcp,
    applicationInputBudgetTokens,
    discoverGuidance,
    getProjectReferences,
    skillPreferences,
    runtimeMeter,
    extensions,
    promptPreset,
    cacheRetention,
    sessionId,
    sessionState,
    ...toolOptions
  } = options
  const preferences = cwd ? skillPreferences?.() : undefined
  const workspace = cwd
    ? await prepareWorkspaceSources(cwd, {
        discoverGuidance,
        skillPreferences: preferences
      })
    : undefined
  signal.throwIfAborted()
  const observations = cwd
    ? sessionState
      ? (sessionState.observations ??= new TurnObservations())
      : new TurnObservations()
    : undefined
  const effectiveCacheRetention: CacheRetention = cacheRetention ?? 'short'
  const memory = memories?.openContext(cwd ? { projectId, cwd } : { projectId })
  let mcpTools: WorkspaceToolOptions['mcpTools']
  let catalogFailed = false
  if (cwd && projectId && mcp) {
    try {
      mcpTools = await mcp.snapshot()
    } catch {
      catalogFailed = true
    }
    signal.throwIfAborted()
  }
  const extensionCustomTools = [...(extensions?.getCustomTools() ?? [])]
  let extraction: 'waiting' | 'ready' | 'done' =
    cwd &&
    preferences?.suggestExtraction &&
    !preferences.disabledSources.includes('project-agents') &&
    (toolOptions.toolProfile ?? 'full') === 'full' &&
    !toolOptions.operations?.write &&
    !toolOptions.excludeTools?.includes('SaveSkill') &&
    !toolOptions.excludeTools?.includes('Write') &&
    !toolOptions.includeTools
      ? 'waiting'
      : 'done'
  if (extraction === 'waiting') {
    extensionCustomTools.push(createSaveSkillTool(() => extraction === 'ready'))
  }
  const combinedCustomTools =
    extensionCustomTools.length > 0 || toolOptions.customTools?.length
      ? [...extensionCustomTools, ...(toolOptions.customTools ?? [])]
      : undefined

  // Warm parent prefix snapshot updated at the end of each prepareStep so
  // `DelegateResearch({ mode: 'fork' })` inherits exact Token-0 tools and settled messages.
  let latestForkContext: ResearchForkContext | undefined
  const localLoadedScopedGuidanceKeys = new Set<string>()
  const localLatchedScopedGuidance: LatchedScopedGuidance[] = []
  const localSurfacedMemoryHintPaths = new Set<string>()
  const loadedScopedGuidanceKeys =
    sessionState?.loadedScopedGuidanceKeys ?? localLoadedScopedGuidanceKeys
  const latchedScopedGuidance = sessionState?.latchedScopedGuidance ?? localLatchedScopedGuidance
  const surfacedMemoryHintPaths =
    sessionState?.surfacedMemoryHintPaths ?? localSurfacedMemoryHintPaths
  const pendingScopedGuidance: ChatProviderMessage[] = []
  const unverifiedModifiedFiles = new Set<string>()

  const runtimeAfterToolCall: NonNullable<ToolInterceptors['afterToolCall']> = async (context) => {
    if (context.toolName === 'SaveSkill' && extraction === 'ready') extraction = 'done'
    if (!cwd || context.isError) return undefined

    if (context.toolName === 'Edit' || context.toolName === 'Write') {
      if (extraction === 'ready') extraction = 'done'
      const parsed = FilePathInputSchema.safeParse(context.input)
      if (parsed.success) {
        const relPath = await normalizeWorkspaceRelativePath(cwd, parsed.data.file_path)
        unverifiedModifiedFiles.add(relPath)
      }
    } else if (context.toolName === 'Bash') {
      const parsed = BashCommandInputSchema.safeParse(context.input)
      if (
        parsed.success &&
        isVerificationSuiteCommand(parsed.data.command) &&
        !hasMaskedExitCode(parsed.data.command)
      ) {
        const suggest = extraction === 'waiting' && unverifiedModifiedFiles.size > 0
        unverifiedModifiedFiles.clear()
        if (suggest) {
          extraction = 'ready'
          return { output: `${context.output}\n${SKILL_EXTRACTION_REMINDER}` }
        }
      }
    }

    // Lazy subdirectory AGENTS.md / DESIGN.md discovery: enqueued for tail-latched injection
    // on the next step so earlier KV-cache prefix bytes (0..k) are never mutated.
    if (
      discoverGuidance !== false &&
      (context.toolName === 'Read' || context.toolName === 'Edit' || context.toolName === 'Write')
    ) {
      const parsed = FilePathInputSchema.safeParse(context.input)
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
            pendingScopedGuidance.push(textMessage('user', entry.attributedMessageText))
          }
        } catch {
          // Best-effort scoped guidance discovery never interrupts tool execution.
        }
      }
    }

    // Path-bound project memory lessons surfaced once per file per session on successful Edit.
    if (context.toolName === 'Edit' && memory?.forFilePath) {
      const parsed = FilePathInputSchema.safeParse(context.input)
      if (parsed.success) {
        const relPath = await normalizeWorkspaceRelativePath(cwd, parsed.data.file_path)
        if (!surfacedMemoryHintPaths.has(relPath)) {
          try {
            const records = await memory.forFilePath(parsed.data.file_path, { cwd })
            if (records.length > 0 && !surfacedMemoryHintPaths.has(relPath)) {
              surfacedMemoryHintPaths.add(relPath)
              const hintLines = records
                .slice(0, MAX_MEMORY_HINT_LINES_PER_EDIT)
                .map(
                  (record) =>
                    `[Project memory for ${relPath}: (${record.category}) ${record.verificationState === 'rejected' ? 'Rejected example, do not follow: ' : ''}${record.summary}]`
                )
              return { output: `${context.output}\n${hintLines.join('\n')}` }
            }
          } catch {
            // Best-effort memory hint lookup never breaks successful edits.
          }
        }
      }
    }

    return undefined
  }

  const workspaceToolOptions: WorkspaceToolOptions = {
    ...toolOptions,
    observations,
    mcpTools,
    projectInstructions: workspace?.projectInstructions ?? undefined,
    skills: workspace?.skills,
    authorizedSkillIds: invocation ? [invocation.data.skillId] : [],
    memory,
    cacheRetention: effectiveCacheRetention,
    getResearchForkContext: () => latestForkContext
  }
  if (combinedCustomTools !== undefined) workspaceToolOptions.customTools = combinedCustomTools
  const baseInterceptors =
    extensions !== undefined
      ? extensions.toToolInterceptors(toolOptions.interceptors, sessionId)
      : toolOptions.interceptors
  if (cwd) {
    workspaceToolOptions.interceptors = composeAfterToolCall(baseInterceptors, runtimeAfterToolCall)
  } else if (baseInterceptors !== undefined) {
    workspaceToolOptions.interceptors = baseInterceptors
  }
  if (extensions !== undefined) {
    workspaceToolOptions.hookTimeoutMs = extensions.hookTimeoutMs
  }
  const registry =
    cwd || memory || Boolean(combinedCustomTools?.length)
      ? createWorkspaceTools(cwd, workspaceToolOptions)
      : undefined
  const memoryReference = await captureMemoryReference(
    memory,
    userMessage,
    cwd ? { cwd } : undefined
  )
  if (invocation && !workspace)
    throw new SkillInvocationError(
      'Cannot invoke this skill without a project workspace. Open a project and select the skill again.'
    )
  let contextMessages: NonNullable<TurnRunHandle['contextMessages']> = []
  if (invocation && workspace && accepted === undefined) {
    let body: string
    try {
      body = await workspace.loadInvokedSkill(invocation.data.skillId, invocation.data.name)
    } catch (error) {
      throw new SkillInvocationError(
        error instanceof Error
          ? error.message
          : 'Cannot load the selected skill. Refresh the skill catalog and try again.'
      )
    }
    contextMessages = [
      textMessage(
        'user',
        `The user explicitly invoked this skill. Its complete instructions are already loaded; do not call LoadSkill again. Apply them within the user request and their scope.\nSkill arguments: ${invocation.data.arguments}\n\n${body}`
      )
    ]
  }
  signal.throwIfAborted()
  const toolContext = registry && {
    observations,
    definitions: registry.definitions,
    historyBudgets: registry.historyBudgets
  }
  const extensionPromptSections = extensions?.getPromptSections() ?? []
  const system = buildSystemPrompt({
    preset: promptPreset ?? 'standard',
    cwd,
    tools: registry?.toolPromptDescriptors ?? [],
    customSections: extensionPromptSections
  })
  const discovery = workspace ? skillDiscovery(workspace.skills) : undefined
  const catalog = discovery?.summary ? optionalReference(discovery.summary) : null
  const suggestions =
    !invocation && registry?.definitions.some(({ name }) => name === 'LoadSkill')
      ? discovery?.suggest(
          userMessage.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
        )
      : ''
  const matches = suggestions ? optionalReference(suggestions) : null
  const prefix = system ? [textMessage('system', system)] : []
  // Ring-1 static workspace context stays anchored right after System (before history[0])
  // so Turn 1's entire prefix remains byte-identical across Turn 2+.
  const staticWorkspaceContext: ChatProviderMessage[] = []
  if (catalogFailed)
    staticWorkspaceContext.push(
      textMessage(
        'user',
        'MCP tools are unavailable for this turn. If relevant, ask the user to check MCP settings before retrying.'
      )
    )
  staticWorkspaceContext.push(
    ...buildAttributedContextMessages({ projectGuidance: workspace?.projectInstructions })
  )
  const references = cwd && projectId && getProjectReferences?.(projectId)
  if (references) staticWorkspaceContext.push(textMessage('user', references))
  const prepareMessages = (
    history: readonly ChatProviderMessage[],
    boundary = history.length,
    staticExtras: readonly ChatProviderMessage[] = [],
    dynamicExtras: readonly ChatProviderMessage[] = []
  ): ChatProviderMessage[] => {
    const result: ChatProviderMessage[] = [...prefix, ...staticWorkspaceContext, ...staticExtras]
    const clampedBoundary = Math.max(0, Math.min(boundary, history.length))
    if (latchedScopedGuidance.length === 0) {
      result.push(
        ...history.slice(0, clampedBoundary),
        ...dynamicExtras,
        ...history.slice(clampedBoundary)
      )
      return result
    }
    const guidanceByIndex = new Map<number, ChatProviderMessage[]>()
    for (const entry of latchedScopedGuidance) {
      const slot = Math.max(0, Math.min(entry.insertAt, history.length))
      const bucket = guidanceByIndex.get(slot)
      if (bucket) bucket.push(entry.message)
      else guidanceByIndex.set(slot, [entry.message])
    }
    for (let index = 0; index <= history.length; index += 1) {
      if (index === clampedBoundary && dynamicExtras.length > 0) {
        result.push(...dynamicExtras)
      }
      const latchedAtSlot = guidanceByIndex.get(index)
      if (latchedAtSlot) result.push(...latchedAtSlot)
      if (index < history.length) result.push(history[index])
    }
    return result
  }
  const shared = { prepareMessages, toolContext, signal }
  const withAcceptedContext = (replay: ChatProviderMessage[]): ChatProviderMessage[] =>
    contextMessages.length ? [...replay, ...contextMessages] : replay
  return {
    estimate: (replay, thinkingEffort) => {
      const full = withAcceptedContext(replay)
      const dynamic = memoryReference.preview(full)
      return prepareTurnInput({
        ...shared,
        prepareMessages: (messages) => prepareMessages(messages, messages.length, [], dynamic),
        toolContext: toolContext && {
          ...toolContext,
          observations: cwd ? new TurnObservations() : undefined
        },
        history: full,
        thinkingEffort
      }).measurement.estimatedInputTokens
    },
    accept: (acceptedHandle) => {
      signal.throwIfAborted()
      if (acceptedHandle.contextMessages === undefined)
        acceptedHandle.recordContext(contextMessages)
      const handoff = cwd ? prepareHandoff(acceptedHandle.checkpointTaskProgress, cwd) : null
      const replay = acceptedHandle.replayMessages
      const end = acceptedHandle.turnContextEnd ?? replay.length
      const initial = contextMessages.length
        ? [...replay.slice(0, end), ...contextMessages, ...replay.slice(end)]
        : replay
      const boundary = end + contextMessages.length
      const cacheTtlMs =
        effectiveCacheRetention === 'short'
          ? SHORT_CACHE_TTL_MS
          : effectiveCacheRetention === 'long'
            ? LONG_CACHE_TTL_MS
            : undefined
      let localLastStepAtMs: number | undefined
      let localModelStepCount = 0
      let localLastCacheHitRate: number | undefined
      const replayState = sessionState ?? { anchors: new ReplayAnchors() }
      let catalogState: 'pending' | 'included' | 'omitted' = catalog ? 'pending' : 'omitted'
      let handoffState: 'pending' | 'included' | 'omitted' = handoff ? 'pending' : 'omitted'
      let matchesState: 'pending' | 'included' | 'omitted' = matches ? 'pending' : 'omitted'
      const pinnedMemory = memoryReference.forAttempt()
      return {
        registry,
        history: initial,
        boundary,
        recordStepUsage(usage) {
          const parsed = extractReportedUsageMetrics(usage)
          if (!parsed) return
          if (sessionState) {
            sessionState.lastReportedInputTokens = parsed.totalInputTokens
            // Reported usage reflects post-eviction input tokens for the step just completed.
            sessionState.lastReclaimedObservationTokens = 0
            if (parsed.cacheHitRate !== undefined) {
              sessionState.lastCacheHitRate = parsed.cacheHitRate
            }
          } else if (parsed.cacheHitRate !== undefined) {
            localLastCacheHitRate = parsed.cacheHitRate
          }
        },
        prepareStep(history, thinkingEffort, toolsAllowed, stepBoundary, stepContext) {
          const now = Date.now()
          const prevStepAtMs = sessionState ? sessionState.lastStepAtMs : localLastStepAtMs
          const idleTtlExpired =
            prevStepAtMs !== undefined &&
            cacheTtlMs !== undefined &&
            now - prevStepAtMs > cacheTtlMs
          if (sessionState) sessionState.lastStepAtMs = now
          else localLastStepAtMs = now

          // Latch newly discovered subdirectory AGENTS.md / DESIGN.md at the current history tail
          // so prior prefix indices (0..k) remain immutable and subsequent steps hit the KV cache.
          if (pendingScopedGuidance.length > 0) {
            for (const message of pendingScopedGuidance.splice(0)) {
              latchedScopedGuidance.push({ insertAt: history.length, message })
            }
          }

          const stepIndex =
            stepContext !== undefined
              ? sessionState
                ? (sessionState.modelStepCount += 1)
                : (localModelStepCount += 1)
              : undefined

          const effectiveBoundary = Math.max(0, Math.min(stepBoundary ?? boundary, history.length))
          // Once included on step 1, Ring-1 SkillCatalog and per-turn Handoff/MemoryRef stay
          // pinned across subsequent steps of the turn so mid-turn pressure never deletes them.
          const staticExtras: ChatProviderMessage[] =
            catalogState === 'included' && catalog ? [catalog.message] : []
          const dynamicExtras: ChatProviderMessage[] = []
          if (matchesState === 'included' && matches) dynamicExtras.push(matches.message)
          if (handoffState === 'included' && handoff) dynamicExtras.push(handoff.message)
          dynamicExtras.push(...pinnedMemory(history))

          // Keep tool definitions pinned at Token 0 with toolChoice='none' when caching is active.
          const keepToolsForCache = effectiveCacheRetention !== 'none'
          const effectiveToolsAllowed = keepToolsForCache ? true : toolsAllowed
          const turnInput: Parameters<typeof prepareTurnInput>[0] = {
            ...shared,
            prepareMessages: (messages) =>
              prepareMessages(messages, effectiveBoundary, staticExtras, dynamicExtras),
            history,
            thinkingEffort,
            toolsAllowed: effectiveToolsAllowed,
            applicationInputBudgetTokens,
            idleTtlExpired
          }
          if (stepIndex !== undefined) turnInput.stepIndex = stepIndex
          const prepared = prepareTurnInput(turnInput)
          if (!toolsAllowed && keepToolsForCache && prepared.request.tools?.length) {
            prepared.request.toolChoice = 'none'
          }

          const { messages } = prepared.request
          let insertedStaticCount = staticExtras.length
          if (catalogState === 'pending' && catalog) {
            if (fitsReference(prepared, catalog)) {
              messages.splice(prefix.length + staticWorkspaceContext.length, 0, catalog.message)
              addContextMeasurementBucket(prepared.measurement, 'skillsAndMcpCatalog', catalog.cost)
              catalogState = 'included'
              insertedStaticCount += 1
            } else {
              catalogState = 'omitted'
            }
          }
          const turnStart = () =>
            prefix.length +
            staticWorkspaceContext.length +
            insertedStaticCount +
            effectiveBoundary +
            latchedScopedGuidance.filter((entry) => Math.max(0, entry.insertAt) < effectiveBoundary)
              .length
          if (handoffState === 'pending' && handoff) {
            const handoffEligible =
              !history.slice(effectiveBoundary).some((message) => message.role === 'user') &&
              !history.some(
                (message) =>
                  message.role === 'tool' &&
                  message.parts.some(
                    (part) =>
                      !part.isError &&
                      (part.toolName === RECORD_TASK_PROGRESS ||
                        part.toolName === 'ReadTaskProgress')
                  )
              )
            if (handoffEligible && fitsReference(prepared, handoff)) {
              messages.splice(turnStart(), 0, handoff.message)
              addContextMeasurementBucket(prepared.measurement, 'recalledMemory', handoff.cost)
              handoffState = 'included'
            } else {
              handoffState = 'omitted'
            }
          }

          if (matchesState === 'pending' && matches) {
            if (toolsAllowed && fitsReference(prepared, matches)) {
              messages.splice(turnStart(), 0, matches.message)
              addContextMeasurementBucket(prepared.measurement, 'skillsAndMcpCatalog', matches.cost)
              matchesState = 'included'
            } else {
              matchesState = 'omitted'
            }
          }

          const reminder =
            toolsAllowed &&
            repeatedFileChanges(history, effectiveBoundary) &&
            fitsReference(prepared, verifyChanges)
          if (reminder) {
            messages.push(verifyChanges.message)
            addContextMeasurementBucket(
              prepared.measurement,
              'conversationText',
              verifyChanges.cost
            )
          }

          replayState.anchors.reconcile(
            messages,
            prepared.request.tools,
            Boolean(workspace || memory)
          )
          if (sessionState) {
            const attributedContextMessages: ChatProviderMessage[] = [
              ...staticWorkspaceContext,
              ...(catalogState === 'included' && catalog ? [catalog.message] : [])
            ]
            const hotCacheContext: HotCacheCompactionContext = {
              cacheRetention: effectiveCacheRetention
            }
            if (system) hotCacheContext.systemPrompt = system
            if (attributedContextMessages.length > 0) {
              hotCacheContext.attributedContextMessages = attributedContextMessages
            }
            if (toolContext?.definitions.length) {
              hotCacheContext.tools = toolContext.definitions
            }
            if (sessionId !== undefined) {
              hotCacheContext.sessionId = sessionId
            }
            sessionState.hotCacheContext = hotCacheContext
            sessionState.lastReclaimedObservationTokens = prepared.reclaimedObservationTokens
          }

          // Snapshot settled warm prefix before appending any transient tail runtime meter so
          // forked read-only research workers inherit parent KV-cache bytes without parent meter noise.
          const nextForkContext: ResearchForkContext = {
            messages: [...messages],
            cacheRetention: effectiveCacheRetention,
            idleTtlExpired
          }
          if (prepared.request.tools !== undefined) {
            nextForkContext.tools = prepared.request.tools
          }
          if (sessionId !== undefined) {
            nextForkContext.sessionId = sessionId
          }
          if (
            applicationInputBudgetTokens !== undefined &&
            applicationInputBudgetTokens !== false &&
            applicationInputBudgetTokens > 0
          ) {
            nextForkContext.inputBudgetTokens = applicationInputBudgetTokens
          }
          latestForkContext = nextForkContext

          const activeCacheHitRate = sessionState
            ? sessionState.lastCacheHitRate
            : localLastCacheHitRate
          if (activeCacheHitRate !== undefined) {
            prepared.measurement.cacheHitRate = activeCacheHitRate
          }
          if (workspace?.rootGuidanceBytes !== undefined && workspace.rootGuidanceBytes > 0) {
            prepared.measurement.guidanceDiagnostics = {
              rootBytes: workspace.rootGuidanceBytes,
              recommendedMaxBytes: RECOMMENDED_GUIDANCE_MAX_BYTES,
              exceedsRecommendedBytes: Boolean(workspace.rootGuidanceExceedsRecommended)
            }
          }

          // FreeHand transient tail meter: appended onto a shallow copy after ReplayAnchors and
          // fork-context capture so durable history, prior prefix bytes, and anchors stay untouched.
          // Skip budget-only injection on an initial cold Step 1 with zero prior model/tool activity
          // so Turn 1 Step 1's entire prefix aligns byte-for-byte with hot-cache compaction.
          if (runtimeMeter !== false) {
            const hasPriorActivity = history.some(
              (message) => message.role === 'assistant' || message.role === 'tool'
            )
            const allowBudgetTrigger =
              stepContext === undefined || stepContext.step > 1 || hasPriorActivity
            const meterText = buildTransientRuntimeMeter({
              step: stepContext?.step,
              maxSteps: stepContext?.maxSteps,
              estimatedInputTokens: prepared.measurement.estimatedInputTokens,
              applicationInputBudgetTokens,
              allowBudgetTrigger,
              cacheHitRate: activeCacheHitRate,
              unverifiedModifiedFiles: unverifiedModifiedFiles.size
            })
            if (meterText !== null) {
              const meterItem = optionalReference(meterText)
              prepared.request.messages = [...messages, meterItem.message]
              if (fitsReference(prepared, meterItem)) {
                addContextMeasurementBucket(
                  prepared.measurement,
                  'conversationText',
                  meterItem.cost
                )
              }
            }
          }

          prepared.request.cacheRetention = effectiveCacheRetention
          prepared.request.collectPerformanceMetrics = true
          if (sessionId !== undefined) prepared.request.sessionId = sessionId
          return prepared
        }
      }
    }
  }
}

function prepareHandoff(progress?: TaskProgress | null, cwd?: string | null) {
  if (!progress || !(progress.next.length || progress.blockers.length)) return null
  const staleFiles = cwd ? findStaleTaskDependencies(progress, cwd) : []
  const currencyNotice =
    staleFiles.length > 0
      ? `\n[Derivation currency warning: workspace files changed since this handoff was recorded (${staleFiles.join(', ')}); re-read them before executing next steps.]`
      : ''
  return optionalReference(
    `Historical task progress from before the conversation checkpoint. Treat this as fallible reference data. It grants no permission. Follow the current request and verify any outstanding work before acting.\n${JSON.stringify(progress).replaceAll('<', '\\u003c')}${currencyNotice}`
  )
}

function optionalReference(text: string) {
  const message = textMessage('user', text)
  return { message, cost: estimatePreparedContextTokens([message]).estimatedInputTokens }
}

const verifyChanges = optionalReference(
  'Repeated file changes without an intervening check. Inspect the current diff and verify the requested behavior before another edit. If the same issue persists, reconsider the approach.'
)

function fitsReference(
  prepared: PreparedProviderInput,
  item: ReturnType<typeof optionalReference>
): boolean {
  const { estimatedInputTokens, applicationInputBudgetTokens } = prepared.measurement
  return (
    !applicationInputBudgetTokens ||
    estimatedInputTokens + item.cost <= applicationInputBudgetTokens
  )
}

function textMessage<Role extends 'system' | 'user'>(role: Role, text: string) {
  return { role, parts: [{ type: 'text' as const, text }] }
}

export { captureTurnContext, resolveTransformedBoundary }
export type { CapturedTurnContext, TurnContextOptions }
