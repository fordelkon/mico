import type { TelemetrySpanEnd } from '@mico/agent-core'
import { isVerificationSuiteCommand } from '@mico/coding-agent'
import type {
  EvalSemanticOpBucket,
  EvalSemanticOpCategory,
  EvalTokenAccounting,
  EvalTrialProfile,
  EvalTrialResult
} from '../contracts'
import { validNonNegative } from '../shared/math'
import { classifyModelSpan, EDIT_TOOL_NAMES, READ_EXPLORE_TOOL_NAMES } from '../shared/tools'

const ALL_SEMANTIC_OP_CATEGORIES: readonly EvalSemanticOpCategory[] = [
  'model_primary',
  'model_compaction',
  'model_critic',
  'tool_read',
  'tool_edit',
  'tool_bash_verify',
  'tool_bash_other',
  'tool_other'
]

interface ClassifiedSpan {
  readonly span: TelemetrySpanEnd
  readonly category: EvalSemanticOpCategory
  readonly phase: string
}

function phaseForCategory(category: EvalSemanticOpCategory): string {
  switch (category) {
    case 'model_primary':
      return 'reasoning'
    case 'model_compaction':
      return 'compaction'
    case 'model_critic':
      return 'verification'
    case 'tool_read':
      return 'explore'
    case 'tool_edit':
      return 'edit'
    case 'tool_bash_verify':
      return 'verify'
    case 'tool_bash_other':
      return 'execute'
    case 'tool_other':
      return 'tool'
  }
}

function spanTotalTokens(span: TelemetrySpanEnd): number | null {
  const usage = span.usage
  if (!usage) return null
  const explicitTotal = validNonNegative(usage.totalTokens)
  if (explicitTotal !== undefined) return explicitTotal
  const input = validNonNegative(usage.inputTokens)
  const cached = validNonNegative(usage.cachedInputTokens)
  const cacheWrite = validNonNegative(usage.cacheWriteTokens)
  const output = validNonNegative(usage.outputTokens)
  if (
    input === undefined &&
    cached === undefined &&
    cacheWrite === undefined &&
    output === undefined
  ) {
    return null
  }
  return (input ?? 0) + (cached ?? 0) + (cacheWrite ?? 0) + (output ?? 0)
}

function isExplicitVerifySpan(span: TelemetrySpanEnd): boolean {
  const lower = span.name.toLowerCase()
  return lower.includes('verify') || isVerificationSuiteCommand(span.name)
}

/**
 * Classifies model and tool spans into semantic categories, attributing `Bash` spans
 * between `tool_bash_verify` and `tool_bash_other` using explicit span names and
 * `trial.metrics.verificationRuns` (preferring post-edit Bash spans).
 */
function classifyTrialSpans(trial: EvalTrialResult): ClassifiedSpan[] {
  const spans = trial.telemetry.spans
  const bashIndices: number[] = []
  const explicitVerifyIndices = new Set<number>()
  let firstEditSpanIndex = -1

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span.kind !== 'tool_execution') continue
    const toolName = span.toolName ?? span.name
    if (firstEditSpanIndex === -1 && EDIT_TOOL_NAMES.has(toolName)) {
      firstEditSpanIndex = i
    }
    if (toolName === 'Bash') {
      if (isExplicitVerifySpan(span)) {
        explicitVerifyIndices.add(i)
      } else {
        bashIndices.push(i)
      }
    }
  }

  const remainingVerifyNeeded = Math.max(
    0,
    trial.metrics.verificationRuns - explicitVerifyIndices.size
  )
  const inferredVerifyIndices = new Set<number>()
  if (remainingVerifyNeeded > 0 && bashIndices.length > 0) {
    const postEditBash =
      firstEditSpanIndex >= 0
        ? bashIndices.filter((index) => index > firstEditSpanIndex)
        : bashIndices
    const preEditBash =
      firstEditSpanIndex >= 0 ? bashIndices.filter((index) => index <= firstEditSpanIndex) : []
    const priorityOrder = [...postEditBash.reverse(), ...preEditBash.reverse()]
    for (const index of priorityOrder.slice(0, remainingVerifyNeeded)) {
      inferredVerifyIndices.add(index)
    }
  }

  const classified: ClassifiedSpan[] = []
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span.kind === 'model_step') {
      const category = classifyModelSpan(span)
      classified.push({ span, category, phase: phaseForCategory(category) })
      continue
    }
    if (span.kind !== 'tool_execution') continue
    const toolName = span.toolName ?? span.name
    let category: EvalSemanticOpCategory
    if (READ_EXPLORE_TOOL_NAMES.has(toolName)) {
      category = 'tool_read'
    } else if (EDIT_TOOL_NAMES.has(toolName)) {
      category = 'tool_edit'
    } else if (toolName === 'Bash') {
      category =
        explicitVerifyIndices.has(i) || inferredVerifyIndices.has(i)
          ? 'tool_bash_verify'
          : 'tool_bash_other'
    } else {
      category = 'tool_other'
    }
    classified.push({ span, category, phase: phaseForCategory(category) })
  }

  return classified
}

function buildTokenAccounting(trial: EvalTrialResult): EvalTokenAccounting {
  const usage = trial.metrics.usage
  const uncachedInputTokens = usage.inputTokens
  const cacheWriteTokens = usage.cacheWriteTokens
  const cachedInputTokens = usage.cachedInputTokens
  const outputTokens = usage.outputTokens
  const reasoningTokens = usage.reasoningTokens
  const totalTokens = usage.totalTokens

  const freshInputTokens =
    uncachedInputTokens !== null || cacheWriteTokens !== null
      ? (uncachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)
      : null

  const totalInputAccounting =
    freshInputTokens !== null && cachedInputTokens !== null
      ? freshInputTokens + cachedInputTokens
      : null
  const freshInputRatio =
    freshInputTokens !== null && totalInputAccounting !== null && totalInputAccounting > 0
      ? freshInputTokens / totalInputAccounting
      : null

  return {
    freshInputTokens,
    uncachedInputTokens,
    cacheWriteTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    freshInputRatio,
    cacheHitRate: usage.cacheHitRate,
    usageStatus: usage.usageStatus
  }
}

interface MutableOpCounter {
  count: number
  errorCount: number
  durationMs: number
  tokensSum: number
  hasTokens: boolean
}

function createOpCounter(): MutableOpCounter {
  return { count: 0, errorCount: 0, durationMs: 0, tokensSum: 0, hasTokens: false }
}

/**
 * Profiles a single trial's telemetry spans and trajectory into semantic operation
 * buckets and fresh-vs-cached token accounting (`agentpprof` / `agentacct` model).
 */
function profileTrialTelemetry(trial: EvalTrialResult): EvalTrialProfile {
  const counters = {
    model_primary: createOpCounter(),
    model_compaction: createOpCounter(),
    model_critic: createOpCounter(),
    tool_read: createOpCounter(),
    tool_edit: createOpCounter(),
    tool_bash_verify: createOpCounter(),
    tool_bash_other: createOpCounter(),
    tool_other: createOpCounter()
  } satisfies Record<EvalSemanticOpCategory, MutableOpCounter>

  const classified = classifyTrialSpans(trial)
  let totalSpanDurationMs = 0

  for (const item of classified) {
    const bucket = counters[item.category]
    bucket.count += 1
    if (item.span.status !== 'ok') bucket.errorCount += 1
    const duration = Math.max(0, item.span.durationMs)
    bucket.durationMs += duration
    totalSpanDurationMs += duration
    const tokens = spanTotalTokens(item.span)
    if (tokens !== null) {
      bucket.tokensSum += tokens
      bucket.hasTokens = true
    }
  }

  // Fallback to trajectory call counts if a trial has no recorded tool spans at all.
  const hasToolSpans = classified.some((item) => item.span.kind === 'tool_execution')
  if (!hasToolSpans && trial.trajectory.length > 0) {
    const hasExplicitVerificationSteps = trial.trajectory.some(
      (step) => step.isVerification === true
    )
    let remainingVerify = hasExplicitVerificationSteps ? 0 : trial.metrics.verificationRuns
    const verifyTrajectoryIndices = new Set<number>()
    if (!hasExplicitVerificationSteps && remainingVerify > 0) {
      const bashTrajectoryIndices: number[] = []
      for (let i = 0; i < trial.trajectory.length; i += 1) {
        if (trial.trajectory[i].toolName === 'Bash') bashTrajectoryIndices.push(i)
      }
      for (const index of bashTrajectoryIndices.slice(
        Math.max(0, bashTrajectoryIndices.length - remainingVerify)
      )) {
        verifyTrajectoryIndices.add(index)
      }
    }

    for (let i = 0; i < trial.trajectory.length; i += 1) {
      const step = trial.trajectory[i]
      let category: EvalSemanticOpCategory
      if (step.isVerification === true) {
        category = 'tool_bash_verify'
      } else if (READ_EXPLORE_TOOL_NAMES.has(step.toolName)) {
        category = 'tool_read'
      } else if (EDIT_TOOL_NAMES.has(step.toolName)) {
        category = 'tool_edit'
      } else if (step.toolName === 'Bash') {
        if (verifyTrajectoryIndices.has(i) && remainingVerify > 0) {
          category = 'tool_bash_verify'
          remainingVerify -= 1
        } else {
          category = 'tool_bash_other'
        }
      } else {
        category = 'tool_other'
      }
      counters[category].count += 1
      if (step.isError) counters[category].errorCount += 1
    }
  }

  const toBucket = (category: EvalSemanticOpCategory): EvalSemanticOpBucket => {
    const counter = counters[category]
    return {
      category,
      count: counter.count,
      errorCount: counter.errorCount,
      durationMs: counter.durationMs,
      durationShare: totalSpanDurationMs > 0 ? counter.durationMs / totalSpanDurationMs : 0,
      tokens: counter.hasTokens ? counter.tokensSum : null
    }
  }

  const categories = {
    model_primary: toBucket('model_primary'),
    model_compaction: toBucket('model_compaction'),
    model_critic: toBucket('model_critic'),
    tool_read: toBucket('tool_read'),
    tool_edit: toBucket('tool_edit'),
    tool_bash_verify: toBucket('tool_bash_verify'),
    tool_bash_other: toBucket('tool_bash_other'),
    tool_other: toBucket('tool_other')
  } satisfies Record<EvalSemanticOpCategory, EvalSemanticOpBucket>

  const orderedBuckets = ALL_SEMANTIC_OP_CATEGORIES.map((category) => categories[category]).sort(
    (left, right) =>
      right.durationMs - left.durationMs ||
      right.count - left.count ||
      left.category.localeCompare(right.category, 'en')
  )

  const top = orderedBuckets[0]
  const dominantCategory =
    top !== undefined && (top.durationMs > 0 || top.count > 0) ? top.category : null

  return {
    sessionId: trial.sessionId,
    scenarioId: trial.scenarioId,
    armId: trial.armId,
    repeatIndex: trial.repeatIndex,
    passed: trial.passed,
    failureCategory: trial.failureCategory,
    totalSpanDurationMs,
    wallDurationMs: trial.metrics.durationMs,
    categories,
    orderedBuckets,
    tokens: buildTokenAccounting(trial),
    dominantCategory
  }
}

export {
  type ClassifiedSpan,
  classifyTrialSpans,
  type EvalSemanticOpBucket,
  type EvalSemanticOpCategory,
  type EvalTokenAccounting,
  type EvalTrialProfile,
  profileTrialTelemetry,
  spanTotalTokens
}
