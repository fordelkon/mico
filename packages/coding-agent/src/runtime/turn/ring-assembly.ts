import type { ChatProviderMessage } from '@mico/ai-providers'
import { ATTRIBUTED_PREFIXES, type ContextProjectionPromptSection } from '@mico/protocol'
import type { LatchedScopedGuidance, SessionTurnState } from '../session-runtime'
import { correctedIdentifier } from '../../context/compaction/identifier-corrections'
import {
  formatSessionConstraintsBlock,
  parseSessionConstraintsSection
} from '../../context/compaction/section-parsers'
import { estimateInputTokens, estimateTextTokens } from '../../context/budget/estimator'
import { deduplicateCheckpointConstraints } from '../../context/assembly/provider-messages'
import type { PromptSection } from '../../extensions/types'
import {
  buildAttributedContextMessages,
  buildSystemPromptSections,
  type BuildSystemPromptOptions,
  type PromptPreset,
  type SystemPromptCodeModeContext
} from '../../prompt/system-prompt'
import { ContextBuilder } from '../../context/assembly/context-builder'
import {
  classifyHistoryEntry,
  type ClassifyHistoryEntryOptions
} from '../../context/assembly/history-classifier'
import {
  optionalReference,
  type OptionalReferenceItem
} from '../../context/assembly/optional-input'
import {
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry
} from '../../context/assembly/ring-taggers'
import type { ProjectionTraceCollector } from '../../context/diagnostics/trace-collector'
import type { ActiveContextFold } from '../../context/pipeline/folding'
import type { MemoryTaskPhase } from '../../memory/schema'
import type { McpTool } from '../../ports/mcp'
import type { SkillPreferences } from '../../skills/snapshot'
import { buildL0McpServerMap } from '../../tools/mcp/mcp-tools'
import type { StoredSessionConstraint } from '../../ports'
import { skillDiscovery } from '../../prompt/agent-instructions'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'

interface ScopedConstraint extends StoredSessionConstraint {
  readonly scope?: string
  readonly branchId?: string
  readonly priority?: number
  readonly createdTx?: number
}

function textMessage<Role extends 'system' | 'user'>(role: Role, text: string) {
  return { role, parts: [{ type: 'text' as const, text }] }
}

function buildInitialDynamicExtras(
  catalogFailed: boolean,
  sessionState: SessionTurnState
): ChatProviderMessage[] {
  const extras: ChatProviderMessage[] = catalogFailed
    ? [
        textMessage(
          'user',
          `${ATTRIBUTED_PREFIXES.mcpToolsUnavailable} for this turn. If relevant, ask the user to check MCP settings before retrying.`
        )
      ]
    : []
  if (sessionState.consecutiveStepLimitTurns >= 2) {
    extras.push(
      textMessage(
        'user',
        `${ATTRIBUTED_PREFIXES.convergenceWarning} the previous ${sessionState.consecutiveStepLimitTurns} turns reached their step/time limit without converging. Summarize root cause and blockers via RecordTaskProgress, verify assumptions, or ask the user to narrow the scope before making broad edits.]`
      )
    )
  }
  return extras
}

function latchTailNotices(input: {
  readonly history: readonly ChatProviderMessage[]
  readonly guidance: readonly ChatProviderMessage[]
  readonly asyncNotice: string | undefined
  readonly activeToolNotice: string | null | undefined
  readonly backgroundSubagentNotices?: readonly string[]
  readonly latchedScopedGuidance: LatchedScopedGuidance[]
  readonly latchedTailNotices: LatchedScopedGuidance[]
}): void {
  const safeTail = resolveSafeGuidanceSlot(input.history, input.history.length)
  for (const message of input.guidance) {
    input.latchedScopedGuidance.push({ insertAt: safeTail, message })
  }
  if (input.asyncNotice) {
    input.latchedTailNotices.push({
      insertAt: safeTail,
      message: textMessage('user', input.asyncNotice)
    })
  }
  if (input.activeToolNotice) {
    input.latchedTailNotices.push({
      insertAt: safeTail,
      message: textMessage('user', input.activeToolNotice)
    })
  }
  if (input.backgroundSubagentNotices && input.backgroundSubagentNotices.length > 0) {
    for (const notice of input.backgroundSubagentNotices) {
      const trimmed = notice.trim()
      if (!trimmed) continue
      input.latchedTailNotices.push({
        insertAt: safeTail,
        message: textMessage('user', trimmed),
        label: 'Subagent notification',
        detail: 'Worker message or completion report'
      })
    }
  }
}

function classifyTaskPhase(requestText: string, hasModifiedFiles: boolean): MemoryTaskPhase {
  const trimmed = requestText.trim()
  if (
    /\b(?:test|verify|lint|typecheck|build|failing|assertion|stack trace|error)\b|测试|验证|报错|失败/i.test(
      trimmed
    )
  ) {
    return 'verification'
  }
  if (
    hasModifiedFiles ||
    /\b(?:edit|fix|patch|refactor|rename|update|implement|modify)\b|修复|修改|重构|改动/i.test(
      trimmed
    )
  ) {
    return 'focused_execution'
  }
  return 'planning_or_qa'
}

function collectFoldedCallIds(folds: readonly ActiveContextFold[]): Set<string> {
  const ids = new Set<string>()
  for (const fold of folds) {
    if (!fold.coveredToolCallIds) continue
    for (const id of fold.coveredToolCallIds) ids.add(id)
  }
  return ids
}

/** SQLite orders equal timestamps by ID. Prefer transaction order if the store supplies it. */
function currentSessionConstraints(
  records: readonly ScopedConstraint[]
): readonly StoredSessionConstraint[] {
  const latest = new Map<string, ScopedConstraint>()
  const superseded = new Set<ScopedConstraint>()
  for (const record of records) {
    if (record.kind !== 'constraint') continue
    const correction = correctedIdentifier(record.content)
    if (!correction) continue
    const key = JSON.stringify([record.branchId, record.scope, record.priority, correction.field])
    const prior = latest.get(key)
    if (
      prior &&
      prior.createdTx !== undefined &&
      record.createdTx !== undefined &&
      prior.createdTx > record.createdTx
    ) {
      superseded.add(record)
    } else {
      if (prior) superseded.add(prior)
      latest.set(key, record)
    }
  }
  return superseded.size ? records.filter((record) => !superseded.has(record)) : records
}

/**
 * Ensures a latched `role: 'user'` guidance slot never lands between an
 * `assistant` message carrying tool calls and its paired `tool` result message.
 */
function resolveSafeGuidanceSlot(
  history: readonly ChatProviderMessage[],
  requestedSlot: number
): number {
  let slot = Math.max(0, Math.min(requestedSlot, history.length))
  while (slot > 0 && slot < history.length && history[slot].role === 'tool') {
    slot += 1
  }
  if (
    slot > 0 &&
    slot < history.length &&
    history[slot - 1].role === 'assistant' &&
    history[slot - 1].parts.some((part) => part.type === 'tool-call')
  ) {
    while (slot < history.length && history[slot].role === 'tool') {
      slot += 1
    }
  }
  return slot
}

function groupBySafeSlot<T extends { readonly insertAt: number }>(
  entries: readonly T[],
  history: readonly ChatProviderMessage[]
): Map<number, T[]> {
  const bySlot = new Map<number, T[]>()
  for (const entry of entries) {
    const slot = resolveSafeGuidanceSlot(history, entry.insertAt)
    const bucket = bySlot.get(slot)
    if (bucket) bucket.push(entry)
    else bySlot.set(slot, [entry])
  }
  return bySlot
}

interface PrepareRing1PrefixInput {
  readonly cwd: string | null
  readonly projectId: string | null
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly automaticSkills: boolean
  readonly preferences: SkillPreferences | undefined
  readonly hasInvocation: boolean
  readonly canLoadSkill: boolean
  readonly userRequestText: string
  readonly mcpTools: readonly McpTool[] | undefined
  readonly getProjectReferences: ((projectId: string) => string | undefined) | undefined
  readonly persistedConstraints: readonly StoredSessionConstraint[]
  readonly effectivePreset: PromptPreset
  readonly toolPromptDescriptors: NonNullable<BuildSystemPromptOptions['tools']>
  readonly codeMode?: SystemPromptCodeModeContext
  readonly extensionPromptSections: readonly PromptSection[]
  readonly appendSystemPrompt: string | undefined
  readonly overrideSystemPrompt: string | undefined
}

interface Ring1PrefixBundle {
  readonly system: string
  readonly systemSectionAnatomy: readonly ContextProjectionPromptSection[]
  readonly prefix: readonly ChatProviderMessage[]
  readonly staticWorkspaceContext: readonly ChatProviderMessage[]
  readonly quarantinedConstraints: ChatProviderMessage | undefined
  readonly quarantinedConstraintTexts?: readonly string[]
  readonly catalog: OptionalReferenceItem | null
  readonly matches: OptionalReferenceItem | null
  readonly rootGuidanceTokens: number
  readonly mcpMapTokens: number
  readonly projectRefTokens: number
  readonly constraintsTokens: number
}

function prepareRing1Prefix(input: PrepareRing1PrefixInput): Ring1PrefixBundle {
  const promptOptions: BuildSystemPromptOptions = {
    preset: input.effectivePreset,
    cwd: input.cwd,
    tools: input.toolPromptDescriptors,
    codeMode: input.codeMode,
    customSections: input.extensionPromptSections
  }
  const trimmedAppend = input.appendSystemPrompt?.trim()
  if (trimmedAppend) promptOptions.appendText = trimmedAppend
  const trimmedOverride = input.overrideSystemPrompt?.trim()
  if (trimmedOverride) promptOptions.overrideSystemPrompt = trimmedOverride
  const rawSystemSections = buildSystemPromptSections(promptOptions)
  const renderedSystemSections = rawSystemSections.map((section) => {
    const heading = section.heading?.trim()
    const rendered = heading ? `# ${heading}\n${section.content}` : section.content
    return {
      id: section.id,
      title: heading || section.id,
      rendered,
      tokens: estimateTextTokens(rendered)
    }
  })
  const system = renderedSystemSections.map((section) => section.rendered).join('\n\n')
  const systemSectionAnatomy: readonly ContextProjectionPromptSection[] =
    renderedSystemSections.map(({ id, title, tokens }) => ({ id, title, tokens }))
  const discovery =
    input.workspace?.skills && input.automaticSkills
      ? skillDiscovery(input.workspace.skills, input.preferences)
      : undefined
  const catalog = discovery?.summary
    ? optionalReference(discovery.summary, 'skillsAndMcpCatalog')
    : null
  const suggestions =
    !input.hasInvocation && input.canLoadSkill ? discovery?.suggest(input.userRequestText) : ''
  const matches = suggestions ? optionalReference(suggestions, 'skillsAndMcpCatalog') : null
  const prefix = system ? [textMessage('system', system)] : []
  const mcpServerMap = input.mcpTools?.length ? buildL0McpServerMap(input.mcpTools).text : undefined
  // Ring-1 static workspace context stays anchored right after System (before history[0])
  // so Turn 1's entire prefix remains byte-identical across Turn 2+.
  // Transient catalog failures stay out of Ring-1 so they never bust the cached prefix.
  const staticWorkspaceContext: ChatProviderMessage[] = [
    ...buildAttributedContextMessages({
      projectGuidance: input.workspace?.projectInstructions,
      mcpServerMap
    })
  ]
  const references = input.cwd && input.projectId && input.getProjectReferences?.(input.projectId)
  if (references) staticWorkspaceContext.push(textMessage('user', references))
  const persistedConstraintTexts = input.persistedConstraints.map((item) => item.content)
  const formattedConstraints = formatSessionConstraintsBlock(persistedConstraintTexts, {
    includePreamble: false
  })
  const quarantinedConstraints = formattedConstraints
    ? textMessage('user', formattedConstraints)
    : undefined
  const quarantinedConstraintTexts = quarantinedConstraints ? persistedConstraintTexts : undefined
  // Hoist immutable Ring-1 token counts once per turn so prepareStep() stays fast on steps 2..N.
  const rootGuidanceTokens = input.workspace?.projectInstructions?.trim()
    ? estimateTextTokens(input.workspace.projectInstructions)
    : 0
  const mcpMapTokens = mcpServerMap ? estimateTextTokens(mcpServerMap) : 0
  const projectRefTokens = references ? estimateTextTokens(references) : 0
  const constraintsTokens = quarantinedConstraints
    ? estimateInputTokens([quarantinedConstraints])
    : 0

  return {
    system,
    systemSectionAnatomy,
    prefix,
    staticWorkspaceContext,
    quarantinedConstraints,
    quarantinedConstraintTexts,
    catalog,
    matches,
    rootGuidanceTokens,
    mcpMapTokens,
    projectRefTokens,
    constraintsTokens
  }
}

interface TurnRings {
  readonly ring1: Ring1PrefixBundle
  readonly effectivePreset: PromptPreset
  readonly extensionSectionCount: number
  readonly persistedConstraintCount: number
  readonly latchedScopedGuidance: LatchedScopedGuidance[]
}

interface StepRings {
  readonly history: readonly ChatProviderMessage[]
  readonly boundary: number
  readonly staticExtras?: readonly ChatProviderMessage[]
  readonly dynamicExtras: readonly ChatProviderMessage[]
  readonly classifyOptions?: ClassifyHistoryEntryOptions
  readonly tailNotices?: readonly LatchedScopedGuidance[]
  readonly trace?: ProjectionTraceCollector
}

function assembleRingContext(
  {
    ring1,
    effectivePreset,
    extensionSectionCount,
    persistedConstraintCount,
    latchedScopedGuidance
  }: TurnRings,
  {
    history,
    boundary,
    staticExtras = [],
    dynamicExtras,
    classifyOptions,
    tailNotices = [],
    trace
  }: StepRings
) {
  const builder = new ContextBuilder({ trace })
  for (const msg of ring1.prefix) {
    builder.add({
      message: msg,
      ring: 'ring1_system',
      source: 'system_prompt',
      bucket: 'systemAndTools',
      label: `System prompt (${effectivePreset})`,
      detail:
        extensionSectionCount > 0
          ? `${extensionSectionCount} extension ${extensionSectionCount === 1 ? 'section' : 'sections'}`
          : undefined,
      sections: ring1.systemSectionAnatomy.length > 0 ? ring1.systemSectionAnatomy : undefined
    })
  }
  for (const msg of ring1.staticWorkspaceContext) {
    builder.add(createTaggedStaticEntry(msg))
  }
  for (const msg of staticExtras) {
    builder.add(createTaggedStaticEntry(msg))
  }
  if (ring1.quarantinedConstraints) {
    builder.add({
      message: ring1.quarantinedConstraints,
      ring: 'quarantine',
      source: 'session_constraints',
      bucket: 'conversationText',
      label: 'Quarantined session constraints',
      detail: `${persistedConstraintCount} durable ${persistedConstraintCount === 1 ? 'rule' : 'rules'} outside checkpoint wrapper`
    })
  }
  const coveredConstraintTexts =
    ring1.quarantinedConstraintTexts ??
    (ring1.quarantinedConstraints
      ? parseSessionConstraintsSection(
          ring1.quarantinedConstraints.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
        )
      : undefined)
  const resolveHistoryMessage = (msg: ChatProviderMessage): ChatProviderMessage =>
    coveredConstraintTexts?.length
      ? deduplicateCheckpointConstraints(msg, coveredConstraintTexts)
      : msg

  const clampedBoundary = Math.max(0, Math.min(boundary, history.length))
  const counters = { userTurns: 0, assistantTurns: 0 }
  if (latchedScopedGuidance.length === 0 && tailNotices.length === 0) {
    for (let i = 0; i < clampedBoundary; i += 1) {
      builder.add(
        classifyHistoryEntry(
          resolveHistoryMessage(history[i]),
          i,
          clampedBoundary,
          counters,
          classifyOptions
        )
      )
    }
    builder.markDynamicInsertIndex()
    for (const msg of dynamicExtras) {
      builder.add(createTaggedDynamicEntry(msg))
    }
    for (let i = clampedBoundary; i < history.length; i += 1) {
      builder.add(
        classifyHistoryEntry(
          resolveHistoryMessage(history[i]),
          i,
          clampedBoundary,
          counters,
          classifyOptions
        )
      )
    }
    return { builder, history, boundary: clampedBoundary }
  }
  const guidanceByIndex = groupBySafeSlot(latchedScopedGuidance, history)
  const noticesByIndex = groupBySafeSlot(tailNotices, history)
  for (let index = 0; index <= history.length; index += 1) {
    if (index === clampedBoundary) {
      builder.markDynamicInsertIndex()
      for (const msg of dynamicExtras) {
        builder.add(createTaggedDynamicEntry(msg))
      }
    }
    const latchedAtSlot = guidanceByIndex.get(index)
    if (latchedAtSlot) {
      for (const entry of latchedAtSlot) {
        builder.add(createTaggedScopedGuidanceEntry(entry.message))
      }
    }
    const noticesAtSlot = noticesByIndex.get(index)
    if (noticesAtSlot) {
      for (const entry of noticesAtSlot) {
        builder.add({
          message: entry.message,
          ring: 'tail',
          source: 'runtime_warning',
          bucket: 'conversationText',
          label: entry.label ?? 'PlanFence currency warning',
          detail: entry.detail ?? 'Tail-latched derivation currency notice'
        })
      }
    }
    if (index < history.length) {
      builder.add(
        classifyHistoryEntry(
          resolveHistoryMessage(history[index]),
          index,
          clampedBoundary,
          counters,
          classifyOptions
        )
      )
    }
  }
  return { builder, history, boundary: clampedBoundary }
}

export {
  assembleRingContext,
  buildInitialDynamicExtras,
  classifyTaskPhase,
  collectFoldedCallIds,
  currentSessionConstraints,
  latchTailNotices,
  prepareRing1Prefix,
  textMessage
}
export type { Ring1PrefixBundle, TurnRings }
