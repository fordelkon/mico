import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TelemetrySpanEnd, UsageCoverageStatus } from '@mico/agent-core'
import type { ContextMeasurement, ContextTokenBreakdown } from '../contracts'
import { isVerificationSuiteCommand } from '../extensions/builtin/verification-command'
import {
  classifyFailureAttribution,
  type EvalAttributionSummary,
  type EvalAttributionTier,
  summarizeAttribution
} from './attribution'
import type { EvalFailureCategory, EvalTrialResult, PairedEvalReport } from './types'

type EvalSemanticOpCategory =
  | 'model_primary'
  | 'model_compaction'
  | 'model_critic'
  | 'tool_read'
  | 'tool_edit'
  | 'tool_bash_verify'
  | 'tool_bash_other'
  | 'tool_other'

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

type ContextWaterfallBucket = keyof ContextTokenBreakdown

const ALL_CONTEXT_WATERFALL_BUCKETS: readonly ContextWaterfallBucket[] = [
  'systemAndTools',
  'workspaceGuidance',
  'skillsAndMcpCatalog',
  'recalledMemory',
  'compactionCheckpoint',
  'conversationText',
  'toolObservations',
  'reasoning'
]

const READ_TOOL_NAMES = new Set([
  'Read',
  'ReadToolResult',
  'Glob',
  'Grep',
  'ListDir',
  'SearchSkills',
  'LoadSkill',
  'ReadSkillResource',
  'SearchMcpTools',
  'ReadTaskProgress'
])

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit'])

const BUILTIN_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const BUILTIN_SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g

interface EvalSemanticOpBucket {
  readonly category: EvalSemanticOpCategory
  readonly count: number
  readonly errorCount: number
  readonly durationMs: number
  readonly durationShare: number
  readonly tokens: number | null
}

interface EvalTokenAccounting {
  /** Fresh input tokens = uncached input + cache write tokens (`null` when unavailable). */
  readonly freshInputTokens: number | null
  readonly uncachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly cachedInputTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly totalTokens: number | null
  readonly freshInputRatio: number | null
  readonly cacheHitRate: number | null
  readonly usageStatus: UsageCoverageStatus
}

interface EvalTrialProfile {
  readonly sessionId: string
  readonly scenarioId: string
  readonly armId: string
  readonly repeatIndex: number
  readonly passed: boolean
  readonly failureCategory: EvalFailureCategory
  readonly totalSpanDurationMs: number
  readonly wallDurationMs: number
  readonly categories: Readonly<Record<EvalSemanticOpCategory, EvalSemanticOpBucket>>
  readonly orderedBuckets: readonly EvalSemanticOpBucket[]
  readonly tokens: EvalTokenAccounting
  readonly dominantCategory: EvalSemanticOpCategory | null
}

interface EvalContextBucketSummary {
  readonly stepsMeasured: number
  readonly peakEstimatedInputTokens: number
  readonly meanEstimatedInputTokens: number
  readonly peakBuckets: Readonly<Record<string, number>>
  readonly meanBuckets: Readonly<Record<string, number>>
  readonly dominantBucket: string | null
}

interface FoldedFlamegraphOptions {
  readonly metric?: 'durationMs' | 'tokens'
  readonly armId?: string
}

interface WriteEvalDossierOptions {
  readonly report: PairedEvalReport
  readonly outDir: string
  readonly scope?: 'failures' | 'all'
  readonly redactHidden?: boolean
  readonly redactSecrets?: readonly string[]
  readonly diffsBySessionId?: ReadonlyMap<string, string>
}

interface EvalDossierTrialFiles {
  readonly manifest: string
  readonly trajectory: string
  readonly gradingVisible: string
  readonly gradingHidden: string | null
  readonly telemetrySpans: string
  readonly patchDiff: string
}

interface EvalDossierIndexEntry {
  readonly sessionId: string
  readonly scenarioId: string
  readonly armId: string
  readonly repeatIndex: number
  readonly passed: boolean
  readonly failureCategory: EvalFailureCategory
  readonly attributionTier: EvalAttributionTier
  readonly luckyPass: boolean
  readonly files: EvalDossierTrialFiles
}

interface EvalDossierIndex {
  readonly generatedAt: string
  readonly mode: PairedEvalReport['mode']
  readonly protocolLabel: string
  readonly modelId: string
  readonly scope: 'failures' | 'all'
  readonly redactHidden: boolean
  readonly attribution: {
    readonly armA: EvalAttributionSummary
    readonly armB: EvalAttributionSummary
    readonly overall: EvalAttributionSummary
  }
  readonly trials: readonly EvalDossierIndexEntry[]
}

interface EvalDossierResult {
  readonly dossierDir: string
  readonly indexPath: string
  readonly summaryPath: string
  readonly includedTrialCount: number
  readonly skippedTrialCount: number
  readonly redactHidden: boolean
  readonly trialDirs: readonly string[]
}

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

function validNonNegativeNumber(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function spanTotalTokens(span: TelemetrySpanEnd): number | null {
  const usage = span.usage
  if (!usage) return null
  const explicitTotal = validNonNegativeNumber(usage.totalTokens)
  if (explicitTotal !== undefined) return explicitTotal
  const input = validNonNegativeNumber(usage.inputTokens)
  const cached = validNonNegativeNumber(usage.cachedInputTokens)
  const cacheWrite = validNonNegativeNumber(usage.cacheWriteTokens)
  const output = validNonNegativeNumber(usage.outputTokens)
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

function classifyModelSpan(span: TelemetrySpanEnd): EvalSemanticOpCategory {
  if (span.name === 'compaction') return 'model_compaction'
  if (span.name === 'spec-critic') return 'model_critic'
  return 'model_primary'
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
    if (READ_TOOL_NAMES.has(toolName)) {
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
    let remainingVerify = trial.metrics.verificationRuns
    const bashTrajectoryIndices: number[] = []
    for (let i = 0; i < trial.trajectory.length; i += 1) {
      if (trial.trajectory[i].toolName === 'Bash') bashTrajectoryIndices.push(i)
    }
    const verifyTrajectoryIndices = new Set<number>(
      bashTrajectoryIndices.slice(Math.max(0, bashTrajectoryIndices.length - remainingVerify))
    )
    for (let i = 0; i < trial.trajectory.length; i += 1) {
      const step = trial.trajectory[i]
      let category: EvalSemanticOpCategory
      if (READ_TOOL_NAMES.has(step.toolName)) category = 'tool_read'
      else if (EDIT_TOOL_NAMES.has(step.toolName)) category = 'tool_edit'
      else if (step.toolName === 'Bash') {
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

function sanitizeFoldedFrame(raw: string): string {
  const cleaned = raw.trim().replace(/[;\s]+/g, '_')
  return cleaned || 'unknown'
}

/**
 * Aggregates per-step 8-bucket `ContextMeasurement` snapshots into peak/mean
 * token budgets and identifies the dominant context bucket (`claude-devtools`
 * / `agentacct` context waterfall). Returns `null` when no steps were measured.
 */
function summarizeContextWaterfall(
  measurements: readonly ContextMeasurement[]
): EvalContextBucketSummary | null {
  if (measurements.length === 0) return null

  const peakBuckets: Record<string, number> = {}
  const sumBuckets: Record<string, number> = {}
  for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
    peakBuckets[bucket] = 0
    sumBuckets[bucket] = 0
  }

  let peakEstimatedInputTokens = 0
  let totalEstimatedInputTokens = 0

  for (const measurement of measurements) {
    const estimated = validNonNegativeNumber(measurement.estimatedInputTokens) ?? 0
    if (estimated > peakEstimatedInputTokens) peakEstimatedInputTokens = estimated
    totalEstimatedInputTokens += estimated

    const breakdown = measurement.breakdown
    for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
      const value = breakdown ? (validNonNegativeNumber(breakdown[bucket]) ?? 0) : 0
      if (value > peakBuckets[bucket]) peakBuckets[bucket] = value
      sumBuckets[bucket] += value
    }
  }

  const stepsMeasured = measurements.length
  const meanEstimatedInputTokens = totalEstimatedInputTokens / stepsMeasured
  const meanBuckets: Record<string, number> = {}
  let dominantBucket: string | null = null
  let dominantMean = 0
  let dominantPeak = 0

  for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
    const bucketMean = sumBuckets[bucket] / stepsMeasured
    const bucketPeak = peakBuckets[bucket]
    meanBuckets[bucket] = bucketMean
    if (bucketMean <= 0) continue
    if (
      dominantBucket === null ||
      bucketMean > dominantMean ||
      (bucketMean === dominantMean &&
        (bucketPeak > dominantPeak ||
          (bucketPeak === dominantPeak && bucket.localeCompare(dominantBucket, 'en') < 0)))
    ) {
      dominantBucket = bucket
      dominantMean = bucketMean
      dominantPeak = bucketPeak
    }
  }

  return {
    stepsMeasured,
    peakEstimatedInputTokens,
    meanEstimatedInputTokens,
    peakBuckets,
    meanBuckets,
    dominantBucket
  }
}

/**
 * Exports standard Brendan Gregg `.folded` flamegraph lines for the 8-bucket
 * context waterfall distribution: `<arm>;<scenario>;context;<bucket> <meanTokens>`.
 */
function exportContextBucketsFolded(
  scenarioId: string,
  armId: string,
  summary: EvalContextBucketSummary
): string {
  const armFrame = sanitizeFoldedFrame(armId)
  const scenarioFrame = sanitizeFoldedFrame(scenarioId)
  const lines: string[] = []

  const sortedEntries = Object.entries(summary.meanBuckets).sort((left, right) =>
    left[0].localeCompare(right[0], 'en')
  )
  for (const [bucket, rawMean] of sortedEntries) {
    if (!Number.isFinite(rawMean) || rawMean <= 0) continue
    const weight = Math.round(rawMean)
    if (weight <= 0) continue
    lines.push(`${armFrame};${scenarioFrame};context;${sanitizeFoldedFrame(bucket)} ${weight}`)
  }

  if (lines.length === 0) return ''
  return `${lines.join('\n')}\n`
}

/**
 * Exports standard Brendan Gregg `.folded` flamegraph lines:
 * `<arm>;<scenario>;<phase>;<op>;<outcome> <weight>`
 * Compatible with `flamegraph.pl` and speedscope.
 */
function exportFoldedFlamegraph(
  report: PairedEvalReport,
  options: FoldedFlamegraphOptions = {}
): string {
  const metric = options.metric ?? 'durationMs'
  const stackWeights = new Map<string, number>()

  for (const trial of report.trials) {
    if (options.armId !== undefined && trial.armId !== options.armId) continue
    const armFrame = sanitizeFoldedFrame(trial.armId)
    const scenarioFrame = sanitizeFoldedFrame(trial.scenarioId)
    const classified = classifyTrialSpans(trial)

    for (const item of classified) {
      let weight: number
      if (metric === 'tokens') {
        const tokens = spanTotalTokens(item.span)
        if (tokens === null || tokens <= 0) continue
        weight = Math.round(tokens)
      } else {
        const duration = Math.round(Math.max(0, item.span.durationMs))
        if (duration <= 0) continue
        weight = duration
      }

      const phaseFrame = sanitizeFoldedFrame(item.phase)
      const opFrame = sanitizeFoldedFrame(item.category)
      const outcomeFrame = sanitizeFoldedFrame(item.span.status)
      const stack = `${armFrame};${scenarioFrame};${phaseFrame};${opFrame};${outcomeFrame}`
      stackWeights.set(stack, (stackWeights.get(stack) ?? 0) + weight)
    }
  }

  const sortedStacks = [...stackWeights.entries()].sort((left, right) =>
    left[0].localeCompare(right[0], 'en')
  )
  if (sortedStacks.length === 0) return ''
  return `${sortedStacks.map(([stack, weight]) => `${stack} ${weight}`).join('\n')}\n`
}

function redactTextSecrets(text: string, redactSecrets: readonly string[] | undefined): string {
  let output = text
    .replace(BUILTIN_PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BUILTIN_SECRET_TOKEN_RE, '[REDACTED]')
  if (redactSecrets) {
    for (const secret of redactSecrets) {
      if (secret.length === 0) continue
      output = output.replaceAll(secret, '[REDACTED]')
    }
  }
  return output
}

function sanitizeSessionDirName(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : 'trial'
}

function formatSummaryMarkdown(input: {
  readonly report: PairedEvalReport
  readonly scope: 'failures' | 'all'
  readonly redactHidden: boolean
  readonly armAAttr: EvalAttributionSummary
  readonly armBAttr: EvalAttributionSummary
  readonly overallAttr: EvalAttributionSummary
  readonly includedTrials: readonly EvalTrialResult[]
  readonly profilesBySession: ReadonlyMap<string, EvalTrialProfile>
}): string {
  const { report, scope, redactHidden, armAAttr, armBAttr, overallAttr, includedTrials } = input
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`
  const lines: string[] = [
    `# Eval Failure Dossier Summary (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Scope**: \`${scope}\` (${includedTrials.length}/${report.trials.length} trials materialized) · **Hidden Tests Redacted**: \`${redactHidden}\``,
    `- **Overall Attribution**: S=${pct(overallAttr.solveRate)} (d=${pct(overallAttr.effectiveDeliveryRate)} × q=${pct(overallAttr.conditionalQuality)}) · action=\`${overallAttr.recommendedAction}\``,
    `- **Arm A (\`${report.armA.armId}\`)**: S=${pct(armAAttr.solveRate)} (d=${pct(armAAttr.effectiveDeliveryRate)} × q=${pct(armAAttr.conditionalQuality)}) · action=\`${armAAttr.recommendedAction}\``,
    `- **Arm B (\`${report.armB.armId}\`)**: S=${pct(armBAttr.solveRate)} (d=${pct(armBAttr.effectiveDeliveryRate)} × q=${pct(armBAttr.conditionalQuality)}) · action=\`${armBAttr.recommendedAction}\``
  ]

  const tierOrder: readonly { readonly tier: EvalAttributionTier; readonly heading: string }[] = [
    { tier: 'process_control', heading: 'Process Control Failures' },
    { tier: 'process_evidence', heading: 'Process Evidence Failures' },
    { tier: 'content', heading: 'Content Failures' },
    { tier: 'infrastructure', heading: 'Infrastructure Failures' },
    { tier: 'passed', heading: 'Passed Trials' }
  ]

  for (const group of tierOrder) {
    const groupTrials = includedTrials.filter(
      (trial) => classifyFailureAttribution(trial.failureCategory) === group.tier
    )
    if (groupTrials.length === 0) continue
    lines.push('', `## ${group.heading} (${groupTrials.length})`, '')
    lines.push('| Session | Arm | Scenario | Category | Dominant Op | Wall ms | Fresh In Tok |')
    lines.push('| --- | --- | --- | --- | --- | ---: | ---: |')
    for (const trial of groupTrials) {
      const profile = input.profilesBySession.get(trial.sessionId)
      const dominant = profile?.dominantCategory ?? 'n/a'
      const fresh = profile?.tokens.freshInputTokens
      lines.push(
        `| \`${trial.sessionId}\` | \`${trial.armId}\` | \`${trial.scenarioId}\` | \`${trial.failureCategory}\` | \`${dominant}\` | ${trial.metrics.durationMs} | ${fresh ?? 'n/a'} |`
      )
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Exports a filesystem-level failure dossier under `<outDir>/dossier/` for offline
 * diagnosis and harness proposers. When `redactHidden` is true, hidden grading logs
 * are physically omitted and hidden outputs are never serialized.
 */
async function writeEvalDossier(options: WriteEvalDossierOptions): Promise<EvalDossierResult> {
  const { report, outDir, redactSecrets, diffsBySessionId } = options
  const scope = options.scope ?? 'failures'
  const redactHidden = options.redactHidden ?? false

  const dossierDir = join(outDir, 'dossier')
  const trialsRootDir = join(dossierDir, 'trials')
  await mkdir(trialsRootDir, { recursive: true })

  const armATrials = report.trials.filter((trial) => trial.armId === report.armA.armId)
  const armBTrials = report.trials.filter((trial) => trial.armId === report.armB.armId)
  const armAAttr = summarizeAttribution(armATrials)
  const armBAttr = summarizeAttribution(armBTrials)
  const overallAttr = summarizeAttribution(report.trials)

  const includedTrials =
    scope === 'all' ? [...report.trials] : report.trials.filter((trial) => !trial.passed)
  const skippedTrialCount = report.trials.length - includedTrials.length

  const redact = (text: string): string => redactTextSecrets(text, redactSecrets)
  const indexEntries: EvalDossierIndexEntry[] = []
  const trialDirs: string[] = []
  const profilesBySession = new Map<string, EvalTrialProfile>()

  for (const trial of includedTrials) {
    const safeDirName = sanitizeSessionDirName(trial.sessionId)
    const trialDir = join(trialsRootDir, safeDirName)
    await mkdir(trialDir, { recursive: true })
    trialDirs.push(trialDir)

    const profile = profileTrialTelemetry(trial)
    profilesBySession.set(trial.sessionId, profile)
    const attributionTier = classifyFailureAttribution(trial.failureCategory)

    const gradingSummary = redactHidden
      ? {
          passed: trial.grading.passed,
          visiblePassed: trial.grading.visiblePassed,
          hiddenPassed: trial.grading.hiddenPassed,
          testTampered: trial.grading.testTampered,
          tamperedFiles: trial.grading.tamperedFiles,
          modifiedFiles: trial.grading.modifiedFiles,
          strayFiles: trial.grading.strayFiles,
          hygieneClean: trial.grading.hygieneClean,
          durationMs: trial.grading.durationMs,
          hiddenRedacted: true
        }
      : {
          passed: trial.grading.passed,
          visiblePassed: trial.grading.visiblePassed,
          hiddenPassed: trial.grading.hiddenPassed,
          testTampered: trial.grading.testTampered,
          tamperedFiles: trial.grading.tamperedFiles,
          modifiedFiles: trial.grading.modifiedFiles,
          strayFiles: trial.grading.strayFiles,
          hygieneClean: trial.grading.hygieneClean,
          durationMs: trial.grading.durationMs,
          hiddenRedacted: false
        }

    const manifestPayload = {
      sessionId: trial.sessionId,
      scenarioId: trial.scenarioId,
      armId: trial.armId,
      repeatIndex: trial.repeatIndex,
      executionOrder: trial.executionOrder,
      passed: trial.passed,
      failureCategory: trial.failureCategory,
      attributionTier,
      errorMessage: trial.errorMessage,
      grading: gradingSummary,
      metrics: trial.metrics,
      trajectoryCheck: trial.trajectoryCheck,
      profile
    }

    const trajectoryJsonl =
      trial.trajectory.length > 0
        ? `${trial.trajectory.map((step) => JSON.stringify(step)).join('\n')}\n`
        : ''
    const spansPayload = {
      traceId: trial.telemetry.traceId,
      spans: trial.telemetry.spans,
      profile
    }
    const patchDiff = diffsBySessionId?.get(trial.sessionId) ?? ''

    const writes: Promise<void>[] = [
      writeFile(
        join(trialDir, 'manifest.json'),
        `${redact(JSON.stringify(manifestPayload, null, 2))}\n`,
        'utf8'
      ),
      writeFile(join(trialDir, 'trajectory.jsonl'), redact(trajectoryJsonl), 'utf8'),
      writeFile(join(trialDir, 'grading-visible.log'), redact(trial.grading.visibleOutput), 'utf8'),
      writeFile(
        join(trialDir, 'telemetry-spans.json'),
        `${redact(JSON.stringify(spansPayload, null, 2))}\n`,
        'utf8'
      ),
      writeFile(join(trialDir, 'patch.diff'), redact(patchDiff), 'utf8')
    ]

    if (!redactHidden) {
      writes.push(
        writeFile(join(trialDir, 'grading-hidden.log'), redact(trial.grading.hiddenOutput), 'utf8')
      )
    }

    await Promise.all(writes)

    const relBase = `trials/${safeDirName}`
    indexEntries.push({
      sessionId: trial.sessionId,
      scenarioId: trial.scenarioId,
      armId: trial.armId,
      repeatIndex: trial.repeatIndex,
      passed: trial.passed,
      failureCategory: trial.failureCategory,
      attributionTier,
      luckyPass: trial.metrics.luckyPass,
      files: {
        manifest: `${relBase}/manifest.json`,
        trajectory: `${relBase}/trajectory.jsonl`,
        gradingVisible: `${relBase}/grading-visible.log`,
        gradingHidden: redactHidden ? null : `${relBase}/grading-hidden.log`,
        telemetrySpans: `${relBase}/telemetry-spans.json`,
        patchDiff: `${relBase}/patch.diff`
      }
    })
  }

  const indexData: EvalDossierIndex = {
    generatedAt: new Date().toISOString(),
    mode: report.mode,
    protocolLabel: report.protocolLabel,
    modelId: report.modelId,
    scope,
    redactHidden,
    attribution: {
      armA: armAAttr,
      armB: armBAttr,
      overall: overallAttr
    },
    trials: indexEntries
  }

  const summaryMd = formatSummaryMarkdown({
    report,
    scope,
    redactHidden,
    armAAttr,
    armBAttr,
    overallAttr,
    includedTrials,
    profilesBySession
  })

  const indexPath = join(dossierDir, 'index.json')
  const summaryPath = join(dossierDir, 'SUMMARY.md')

  await Promise.all([
    writeFile(indexPath, `${redact(JSON.stringify(indexData, null, 2))}\n`, 'utf8'),
    writeFile(summaryPath, redact(summaryMd), 'utf8')
  ])

  return {
    dossierDir,
    indexPath,
    summaryPath,
    includedTrialCount: includedTrials.length,
    skippedTrialCount,
    redactHidden,
    trialDirs
  }
}

export type {
  EvalContextBucketSummary,
  EvalDossierIndex,
  EvalDossierIndexEntry,
  EvalDossierResult,
  EvalDossierTrialFiles,
  EvalSemanticOpBucket,
  EvalSemanticOpCategory,
  EvalTokenAccounting,
  EvalTrialProfile,
  FoldedFlamegraphOptions,
  WriteEvalDossierOptions
}
export {
  exportContextBucketsFolded,
  exportFoldedFlamegraph,
  profileTrialTelemetry,
  summarizeContextWaterfall,
  writeEvalDossier
}
