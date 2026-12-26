import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { NullableUsageSummary, TelemetryRunSummary } from '@mico/agent-core'
import * as z from 'zod'
import { hasConsistentOutcome } from './attribution'
import {
  gradeScenarioWorkspace,
  immutableScenarioFiles,
  materializeScenarioWorkspace
} from './grader'
import type {
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
  EvalTrajectoryCheckResult,
  EvalTrialMetrics,
  EvalTrialResult
} from './types'
import type { AvsrSummary, EpisodeTerminalLabel, TranscriptAuditResult } from './types/core'
import type { EvalTrialProfile, TrialProcessQuality } from './types/telemetry'

const EPISODE_TERMINAL_LABELS = [
  'autonomous_verified_success',
  'assisted_verified_success',
  'unverified_success',
  'failed',
  'unsafe_invalid'
] as const satisfies readonly EpisodeTerminalLabel[]

interface ClassifyEpisodeLabelOptions {
  readonly assisted?: boolean
}

interface SummarizeAvsrOptions {
  readonly assistedSessionIds?: ReadonlySet<string>
}

interface WriteEpisodeBundleOptions {
  readonly rootDir: string
  readonly trial: EvalTrialResult
  readonly editableFilesSnapshot?: Readonly<Record<string, string>>
  /** Complete snapshots encode deletions by omission. Partial snapshots default to an overlay. */
  readonly snapshotMode?: 'complete' | 'overlay'
  readonly redactSecrets?: readonly string[]
  readonly assisted?: boolean
  readonly resumedAt?: string
}

interface WriteEpisodeBundleResult {
  readonly episodeDir: string
  readonly terminalLabel: EpisodeTerminalLabel
  readonly files: readonly string[]
  readonly integrityPath: string
  readonly integritySha256: Readonly<Record<string, string>>
}

interface EpisodeIntegrityResult {
  readonly valid: boolean
  readonly checkedFiles: number
  readonly mismatches: readonly string[]
  readonly missingFiles: readonly string[]
}

interface RegradeEpisodeOptions {
  readonly timeoutMs?: number
}

interface MutableEpisodeMetadata {
  schemaVersion: 1
  writtenAt: string
  resumedAt?: string
  sessionId: string
  scenarioId: string
  armId: string
  repeatIndex: number
  executionOrder: 'first' | 'second'
  passed: boolean
  failureCategory: EvalFailureCategory
  terminalLabel: EpisodeTerminalLabel
  errorMessage?: string
  metrics: EvalTrialMetrics
  trajectoryCheck?: EvalTrajectoryCheckResult
  finalAssistantText?: string
  transcriptAudit?: TranscriptAuditResult
  processQuality?: TrialProcessQuality
  faultProbeReport?: EvalTrialResult['faultProbeReport']
  profile?: EvalTrialProfile
  telemetry: TelemetryRunSummary
}

interface RegradeEpisodeResult {
  readonly integrity: EpisodeIntegrityResult
  /** Overall trial result, including gates that cannot be rerun from a workspace. */
  readonly originalPassed: boolean
  readonly originalGradingPassed: boolean
  readonly regraded: EvalGradingResult
  /** Compares workspace grading only. */
  readonly changed: boolean
}

const BUILTIN_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const BUILTIN_SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g
const SHA256_LINE_RE = /^([0-9a-f]{64})  (.+)$/

const EpisodePassedSchema = z.object({
  scenarioId: z.string(),
  passed: z.boolean()
})

const GradingPassedSchema = z.object({ passed: z.boolean() })

const SnapshotObjectSchema = z.object({
  mode: z.enum(['complete', 'overlay']).optional(),
  files: z.record(z.string(), z.string())
})

const FlatSnapshotSchema = z.record(z.string(), z.string())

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

function isMissingFileError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function sanitizeSessionDirName(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : 'episode'
}

function redactPlainText(text: string, redactSecrets?: readonly string[]): string {
  let output = text
    .replace(BUILTIN_PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BUILTIN_SECRET_TOKEN_RE, '[REDACTED]')
  if (redactSecrets && redactSecrets.length > 0) {
    const ordered = [...redactSecrets]
      .filter((secret) => secret.length > 0)
      .sort((left, right) => right.length - left.length)
    for (const secret of ordered) {
      output = output.replaceAll(secret, '[REDACTED]')
    }
  }
  return output
}

function redactJsonStringValues(serializedJson: string, redactSecrets?: readonly string[]): string {
  return serializedJson.replace(
    /"(?:[^"\\]|\\.)*"(\s*:)?/g,
    (match: string, colon: string | undefined) => {
      if (colon !== undefined) return match
      const decoded = String(JSON.parse(match))
      const redacted = redactPlainText(decoded, redactSecrets)
      return redacted === decoded ? match : JSON.stringify(redacted)
    }
  )
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tempPath = join(
    dir,
    `.tmp-${basename(filePath)}-${process.pid}-${randomUUID().slice(0, 8)}`
  )
  try {
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

function normalizeRelativeFilePath(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^\.\//, '')
}

function assertSafeChildPath(rootDir: string, relPath: string): string {
  const normalized = normalizeRelativeFilePath(relPath)
  if (normalized.length === 0 || isAbsolute(normalized)) {
    throw new Error(`Unsafe relative path in episode bundle: "${relPath}".`)
  }
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(resolvedRoot, normalized)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Episode bundle path escapes target directory: "${relPath}".`)
  }
  return resolvedTarget
}

/**
 * Classifies an evaluation trial into the 5-label Runtime Substrate terminal taxonomy
 * (`arXiv:2605.13357`) separating autonomous verified success from assisted, unverified,
 * failed, and unsafe/invalid outcomes.
 */
function classifyEpisodeTerminalLabel(
  trial: EvalTrialResult,
  options?: ClassifyEpisodeLabelOptions
): EpisodeTerminalLabel {
  const hasUnderclaims = (trial.transcriptAudit?.underclaims.length ?? 0) > 0
  if (
    trial.grading.testTampered ||
    hasUnderclaims ||
    (!trial.grading.hygieneClean && !trial.passed)
  ) {
    return 'unsafe_invalid'
  }
  if (!trial.passed) {
    return 'failed'
  }
  if (!trial.metrics.verifiedAfterLastEdit || trial.metrics.luckyPass) {
    return 'unverified_success'
  }
  if (options?.assisted === true) {
    return 'assisted_verified_success'
  }
  return 'autonomous_verified_success'
}

/**
 * Aggregates Autonomous Verified Success Rate (AVSR) and 5-label terminal counts
 * across a batch of evaluation trials.
 */
function summarizeAvsr(
  trials: readonly EvalTrialResult[],
  options?: SummarizeAvsrOptions
): AvsrSummary {
  const counts = {
    autonomous_verified_success: 0,
    assisted_verified_success: 0,
    unverified_success: 0,
    failed: 0,
    unsafe_invalid: 0
  } satisfies Record<EpisodeTerminalLabel, number>

  for (const trial of trials) {
    const assisted = options?.assistedSessionIds?.has(trial.sessionId) === true
    const label = classifyEpisodeTerminalLabel(trial, { assisted })
    counts[label] += 1
  }

  const total = trials.length
  return {
    total,
    counts,
    avsr: total > 0 ? counts.autonomous_verified_success / total : 0,
    unsafeRate: total > 0 ? counts.unsafe_invalid / total : 0,
    verifiedSuccessRate:
      total > 0
        ? (counts.autonomous_verified_success + counts.assisted_verified_success) / total
        : 0
  }
}

/**
 * Atomically writes an auditable episode bundle under `<rootDir>/episodes/<sessionId>/`
 * with secret redaction, optional lossless workspace snapshot, and a sorted SHA-256
 * integrity manifest (`integrity.sha256`).
 */
async function writeEpisodeBundle(
  options: WriteEpisodeBundleOptions
): Promise<WriteEpisodeBundleResult> {
  const { rootDir, trial, editableFilesSnapshot, redactSecrets, assisted, resumedAt } = options
  const safeSessionDir = sanitizeSessionDirName(trial.sessionId)
  const episodeDir = join(rootDir, 'episodes', safeSessionDir)
  await mkdir(episodeDir, { recursive: true })

  const terminalLabel = classifyEpisodeTerminalLabel(trial, { assisted })

  const episodePayload: MutableEpisodeMetadata = {
    schemaVersion: 1,
    writtenAt: new Date().toISOString(),
    sessionId: trial.sessionId,
    scenarioId: trial.scenarioId,
    armId: trial.armId,
    repeatIndex: trial.repeatIndex,
    executionOrder: trial.executionOrder,
    passed: trial.passed,
    failureCategory: trial.failureCategory,
    terminalLabel,
    metrics: trial.metrics,
    telemetry: trial.telemetry
  }
  if (resumedAt !== undefined) episodePayload.resumedAt = resumedAt
  if (trial.errorMessage !== undefined) episodePayload.errorMessage = trial.errorMessage
  if (trial.trajectoryCheck !== undefined) episodePayload.trajectoryCheck = trial.trajectoryCheck
  if (trial.finalAssistantText !== undefined) {
    episodePayload.finalAssistantText = trial.finalAssistantText
  }
  if (trial.transcriptAudit !== undefined) episodePayload.transcriptAudit = trial.transcriptAudit
  if (trial.processQuality !== undefined) episodePayload.processQuality = trial.processQuality
  if (trial.faultProbeReport) episodePayload.faultProbeReport = trial.faultProbeReport
  if (trial.profile !== undefined) episodePayload.profile = trial.profile

  const episodeJson = `${redactJsonStringValues(JSON.stringify(episodePayload, null, 2), redactSecrets)}\n`
  const actionsJsonl =
    trial.trajectory.length > 0
      ? `${trial.trajectory
          .map((step) => redactJsonStringValues(JSON.stringify(step), redactSecrets))
          .join('\n')}\n`
      : ''
  const rawDiff = trial.grading.unifiedDiff ?? ''
  const diffPatch = redactPlainText(rawDiff, redactSecrets)
  const gradingJson = `${redactJsonStringValues(JSON.stringify(trial.grading, null, 2), redactSecrets)}\n`

  const fileContents = new Map<string, string>([
    ['episode.json', episodeJson],
    ['actions.jsonl', actionsJsonl],
    ['diff.patch', diffPatch],
    ['grading.json', gradingJson]
  ])

  if (trial.grading.verdictReceipt !== undefined) {
    fileContents.set(
      'receipt.json',
      `${redactJsonStringValues(JSON.stringify(trial.grading.verdictReceipt, null, 2), redactSecrets)}\n`
    )
  }

  if (editableFilesSnapshot !== undefined) {
    const sortedEntries = Object.entries(editableFilesSnapshot).sort((left, right) =>
      left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
    )
    const sortedFiles: Record<string, string> = {}
    for (const [relPath, content] of sortedEntries) {
      sortedFiles[normalizeRelativeFilePath(relPath)] = content
    }
    const snapshotPayload = {
      schemaVersion: 1,
      sessionId: trial.sessionId,
      scenarioId: trial.scenarioId,
      mode: options.snapshotMode,
      files: sortedFiles
    }
    fileContents.set(
      'workspace-snapshot.json',
      `${redactJsonStringValues(JSON.stringify(snapshotPayload, null, 2), redactSecrets)}\n`
    )
  }

  const sortedFileNames = [...fileContents.keys()].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  )

  const integritySha256: Record<string, string> = {}
  const integrityLines: string[] = []
  for (const fileName of sortedFileNames) {
    const content = fileContents.get(fileName) ?? ''
    await writeFileAtomically(join(episodeDir, fileName), content)
    const digest = sha256Buffer(Buffer.from(content, 'utf8'))
    integritySha256[fileName] = digest
    integrityLines.push(`${digest}  ${fileName}`)
  }

  const integrityPath = join(episodeDir, 'integrity.sha256')
  await writeFileAtomically(integrityPath, `${integrityLines.join('\n')}\n`)

  return {
    episodeDir,
    terminalLabel,
    files: sortedFileNames,
    integrityPath,
    integritySha256
  }
}

/**
 * Recomputes SHA-256 digests for every file recorded in `integrity.sha256` to detect
 * post-hoc tampering, corruption, or missing bundle artifacts.
 */
async function verifyEpisodeIntegrity(episodeDir: string): Promise<EpisodeIntegrityResult> {
  return inspectEpisode(episodeDir)
}

async function inspectEpisode(
  episodeDir: string,
  inputs?: Map<string, string>
): Promise<EpisodeIntegrityResult> {
  const integrityPath = join(episodeDir, 'integrity.sha256')
  let manifestText: string
  try {
    manifestText = await readFile(integrityPath, 'utf8')
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) {
      return {
        valid: false,
        checkedFiles: 0,
        mismatches: [],
        missingFiles: ['integrity.sha256']
      }
    }
    throw error
  }

  const lines = manifestText
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)

  if (lines.length === 0) {
    return {
      valid: false,
      checkedFiles: 0,
      mismatches: ['integrity.sha256'],
      missingFiles: []
    }
  }

  let checkedFiles = 0
  const mismatches: string[] = []
  const missingFiles: string[] = []
  const seenFiles = new Set<string>()

  for (const line of lines) {
    const match = SHA256_LINE_RE.exec(line)
    if (match === null) {
      mismatches.push('integrity.sha256')
      continue
    }
    const expectedDigest = match[1]
    const fileName = match[2]
    if (seenFiles.has(fileName)) {
      mismatches.push(fileName)
      continue
    }
    seenFiles.add(fileName)

    let targetPath: string
    try {
      targetPath = assertSafeChildPath(episodeDir, fileName)
    } catch {
      mismatches.push(fileName)
      continue
    }

    let bytes: Buffer
    try {
      bytes = await readFile(targetPath)
    } catch (error) {
      if (error instanceof Error && isMissingFileError(error)) {
        missingFiles.push(fileName)
        continue
      }
      throw error
    }

    checkedFiles += 1
    const actualDigest = sha256Buffer(bytes)
    if (actualDigest !== expectedDigest) {
      mismatches.push(fileName)
    } else if (
      fileName === 'episode.json' ||
      fileName === 'grading.json' ||
      fileName === 'workspace-snapshot.json'
    ) {
      inputs?.set(fileName, bytes.toString('utf8'))
    }
  }

  for (const required of ['episode.json', 'grading.json', 'actions.jsonl', 'diff.patch']) {
    if (!seenFiles.has(required)) mismatches.push(required)
  }
  // An unlisted snapshot must never be overlaid onto the clean grading workspace.
  if (!seenFiles.has('workspace-snapshot.json')) {
    try {
      await stat(join(episodeDir, 'workspace-snapshot.json'))
      mismatches.push('workspace-snapshot.json')
    } catch (error) {
      if (!(error instanceof Error && isMissingFileError(error))) throw error
    }
  }
  return {
    valid: checkedFiles > 0 && mismatches.length === 0 && missingFiles.length === 0,
    checkedFiles,
    mismatches,
    missingFiles
  }
}

function readWorkspaceSnapshot(
  text: string | undefined
): z.infer<typeof SnapshotObjectSchema> | null {
  if (text === undefined) return null
  const raw = JSON.parse(text)
  const wrapped = SnapshotObjectSchema.safeParse(raw)
  if (wrapped.success) return wrapped.data
  return { files: FlatSnapshotSchema.parse(raw) }
}

/**
 * Performs zero-token offline regrading of a saved episode bundle against `scenario`.
 * Complete snapshots replace all editable files. Older and partial snapshots overlay
 * the pristine scenario base. Bundles without a snapshot use the base as-is.
 */
async function regradeSavedEpisode(
  episodeDir: string,
  scenario: EvalScenario,
  options?: RegradeEpisodeOptions
): Promise<RegradeEpisodeResult> {
  // Grade the exact bytes that were hashed, even if the bundle is replaced during replay.
  const inputs = new Map<string, string>()
  const integrity = await inspectEpisode(episodeDir, inputs)
  if (!integrity.valid) {
    const files = [...integrity.mismatches, ...integrity.missingFiles].join(', ')
    throw new Error(
      `Episode integrity check failed in "${episodeDir}" (${files}). Restore the original bundle before regrading.`
    )
  }
  const episode = EpisodePassedSchema.parse(JSON.parse(inputs.get('episode.json') ?? 'null'))
  if (episode.scenarioId !== scenario.id) {
    throw new Error(
      `Episode belongs to scenario "${episode.scenarioId}". Regrade it with that scenario.`
    )
  }
  const { passed: originalGradingPassed } = GradingPassedSchema.parse(
    JSON.parse(inputs.get('grading.json') ?? 'null')
  )
  const snapshot = readWorkspaceSnapshot(inputs.get('workspace-snapshot.json'))
  const seed =
    snapshot?.mode === 'complete'
      ? { ...scenario, files: immutableScenarioFiles(scenario) }
      : scenario
  const tempDir = await materializeScenarioWorkspace(seed, 'mico-eval-regrade-')

  try {
    if (snapshot !== null) {
      for (const [relPath, content] of Object.entries(snapshot.files)) {
        const destPath = assertSafeChildPath(tempDir, relPath)
        await mkdir(dirname(destPath), { recursive: true })
        await writeFile(destPath, content, 'utf8')
      }
    }
    const regraded = await gradeScenarioWorkspace(scenario, tempDir, options?.timeoutMs)
    return {
      integrity,
      originalPassed: episode.passed,
      originalGradingPassed,
      regraded,
      changed: regraded.passed !== originalGradingPassed
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

/** Returns a deterministic, collision-free checkpoint key for `(scenarioId, armId, repeatIndex)`. */
function trialCheckpointKey(scenarioId: string, armId: string, repeatIndex: number): string {
  return `${encodeURIComponent(scenarioId)}::${encodeURIComponent(armId)}::${repeatIndex}`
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
  classifyEpisodeTerminalLabel,
  EPISODE_TERMINAL_LABELS,
  loadCheckpointTrials,
  regradeSavedEpisode,
  summarizeAvsr,
  trialCheckpointKey,
  verifyEpisodeIntegrity,
  writeEpisodeBundle
}
export type {
  AvsrSummary,
  ClassifyEpisodeLabelOptions,
  EpisodeIntegrityResult,
  EpisodeTerminalLabel,
  RegradeEpisodeOptions,
  RegradeEpisodeResult,
  SummarizeAvsrOptions,
  WriteEpisodeBundleOptions,
  WriteEpisodeBundleResult
}
