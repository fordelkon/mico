import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { NullableUsageSummary } from '@mico/agent-core'
import * as z from 'zod'
import type { EvalTrialResult } from '../contracts'
import { isMissingFileError, writeFileAtomically } from '../shared/fs'
import { hasConsistentOutcome, trialPairKey } from '../shared/trial-invariants'

const CounterSchema = z.number().int().nonnegative()
const NullableAmountSchema = z.number().nonnegative().nullable()
const RatioSchema = z.number().min(0).max(1)

const CheckpointUsageSchema: z.ZodType<NullableUsageSummary> = z.object({
  usageStatus: z.enum(['complete', 'partial', 'missing']),
  inputTokens: NullableAmountSchema,
  outputTokens: NullableAmountSchema,
  cachedInputTokens: NullableAmountSchema,
  cacheWriteTokens: NullableAmountSchema,
  reasoningTokens: NullableAmountSchema,
  totalInputTokens: NullableAmountSchema,
  totalTokens: NullableAmountSchema,
  cacheHitRate: RatioSchema.nullable(),
  stepsTotal: CounterSchema,
  stepsWithUsage: CounterSchema,
  stepsReportingCacheRead: CounterSchema,
  stepsReportingCacheWrite: CounterSchema,
  stepsReportingReasoning: CounterSchema
})

const CheckpointTrialSchema = z.object({
  scenarioId: z.string().min(1),
  armId: z.string().min(1),
  repeatIndex: CounterSchema,
  executionOrder: z.enum(['first', 'second']),
  sessionId: z.string().min(1),
  passed: z.boolean(),
  failureCategory: z.string().min(1),
  grading: z.object({
    passed: z.boolean(),
    verdict: z.enum(['PASS', 'FAIL', 'UNMEASURABLE']).optional(),
    visiblePassed: z.boolean(),
    hiddenPassed: z.boolean(),
    testTampered: z.boolean(),
    hygieneClean: z.boolean()
  }),
  metrics: z.object({
    durationMs: z.number().nonnegative(),
    ttftMs: NullableAmountSchema,
    steps: CounterSchema,
    compactionSteps: CounterSchema,
    toolCalls: CounterSchema,
    toolFailures: CounterSchema,
    nonVerificationToolFailures: CounterSchema,
    readCalls: CounterSchema,
    redundantReadCalls: CounterSchema,
    editCalls: CounterSchema,
    editFailures: CounterSchema,
    bashCalls: CounterSchema,
    verificationRuns: CounterSchema,
    retries: CounterSchema,
    redundantReadRatio: RatioSchema,
    compactionCacheHitRate: RatioSchema.nullable(),
    step2PlusCacheHitRate: RatioSchema.nullable(),
    crossTurnStep1CacheHitRate: RatioSchema.nullable(),
    cacheWriteRatio: RatioSchema.nullable(),
    estimatedCostUsd: NullableAmountSchema,
    usage: CheckpointUsageSchema,
    verifiedAfterLastEdit: z.boolean(),
    luckyPass: z.boolean()
  }),
  trajectoryCheck: z.object({ passed: z.boolean() }).optional(),
  faultProbeReport: z.object({ gatePassed: z.boolean() }).optional(),
  trajectory: z.array(
    z.object({
      turn: z.number(),
      step: z.number(),
      toolName: z.string(),
      isError: z.boolean()
    })
  ),
  telemetry: z.object({
    traceId: z.string(),
    usage: CheckpointUsageSchema,
    spans: z.array(z.object({ spanId: z.string() }))
  })
})

/** Returns a deterministic, collision-free checkpoint key for `(scenarioId, armId, repeatIndex)`. */
function trialCheckpointKey(scenarioId: string, armId: string, repeatIndex: number): string {
  return `${trialPairKey(scenarioId, repeatIndex)}::${encodeURIComponent(armId)}`
}

/** Appends one completed trial record as a single JSONL line to the checkpoint file. */
async function appendCheckpointTrial(
  checkpointPath: string,
  trial: EvalTrialResult,
  checkpointHash?: string
): Promise<void> {
  await mkdir(dirname(checkpointPath), { recursive: true })
  const line = `${JSON.stringify({ ...trial, checkpointHash })}\n`
  await appendFile(checkpointPath, line, { encoding: 'utf8', flag: 'a' })
}

function parseCheckpointTrialLine(
  line: string
): (EvalTrialResult & { checkpointHash?: string }) | null | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  const validated = CheckpointTrialSchema.safeParse(parsed)
  if (!validated.success) return null
  const { usage } = validated.data.metrics
  if (usage.stepsWithUsage > usage.stepsTotal) return null
  if ((usage.usageStatus === 'missing') !== (usage.stepsWithUsage === 0)) return null
  if (
    usage.usageStatus === 'complete' &&
    (usage.inputTokens === null ||
      usage.outputTokens === null ||
      usage.totalInputTokens === null ||
      usage.stepsWithUsage !== usage.stepsTotal)
  ) {
    return null
  }

  // SAFETY: The schema checks the fields needed for scoring. Keep the original JSON so
  // optional evidence outside the schema survives inspection and resume.
  const record = parsed as EvalTrialResult & { checkpointHash?: string }
  return hasConsistentOutcome(record) ? record : null
}

/**
 * Loads completed trial records from a resumable JSONL checkpoint file.
 * Returns `[]` when the file does not exist, deduplicates by `(scenarioId, armId, repeatIndex)`
 * keeping the last complete valid record, and tolerates truncated trailing partial lines.
 */
async function loadCheckpointTrials(
  checkpointPath: string,
  expectedHash?: string
): Promise<EvalTrialResult[]> {
  let raw: string
  try {
    raw = await readFile(checkpointPath, 'utf8')
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return []
    throw error
  }

  const byKey = new Map<string, EvalTrialResult>()
  const lines = raw.split('\n')
  let partialTail = false
  for (const [index, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    const record = parseCheckpointTrialLine(trimmed)
    if (!record) {
      if (expectedHash === undefined) continue
      if (
        record === undefined &&
        index === lines.length - 1 &&
        trimmed.startsWith('{"scenarioId":')
      ) {
        partialTail = true
        break
      }
      throw new Error(
        `Invalid checkpoint record on line ${index + 1}. Restore the checkpoint or use a new path.`
      )
    }
    const { checkpointHash, ...trial } = record
    if (expectedHash !== undefined && checkpointHash !== expectedHash) {
      throw new Error(
        `Incompatible checkpoint at "${checkpointPath}" (line ${index + 1}). Use the original run configuration or a new checkpoint path.`
      )
    }
    const key = trialCheckpointKey(trial.scenarioId, trial.armId, trial.repeatIndex)
    byKey.set(key, trial)
  }

  // Only a validated runner resume may repair a torn final append. Inspection stays read-only.
  if (expectedHash !== undefined && raw.length && !raw.endsWith('\n')) {
    if (partialTail)
      await writeFileAtomically(checkpointPath, raw.slice(0, raw.lastIndexOf('\n') + 1))
    else await appendFile(checkpointPath, '\n', 'utf8')
  }
  return [...byKey.values()]
}

export {
  appendCheckpointTrial,
  CheckpointTrialSchema,
  CheckpointUsageSchema,
  loadCheckpointTrials,
  trialCheckpointKey
}
