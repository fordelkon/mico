import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { TelemetryRunSummary } from '@mico/agent-core'
import * as z from 'zod'
import type {
  EpisodeTerminalLabel,
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
  EvalTrajectoryCheckResult,
  EvalTrialMetrics,
  EvalTrialProfile,
  EvalTrialResult,
  TranscriptAuditResult,
  TrialProcessQuality
} from '../contracts'
import { gradeScenarioWorkspace } from '../grading/grader'
import {
  immutableScenarioFiles,
  materializeScenarioWorkspace,
  overlayWorkspaceFiles
} from '../grading/workspace'
import {
  assertSafeChildPath,
  compareCodeUnits,
  isMissingFileError,
  normalizeRelPath,
  sanitizeSessionDirName,
  writeFileAtomically
} from '../shared/fs'
import { sha256Buffer } from '../shared/hash'
import { redactJsonStringValues, redactPlainText } from '../shared/redact'
import { classifyEpisodeTerminalLabel } from './outcome-taxonomy'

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
    const sortedEntries = Object.entries(editableFilesSnapshot).sort(([left], [right]) =>
      compareCodeUnits(left, right)
    )
    const sortedFiles: Record<string, string> = {}
    for (const [relPath, content] of sortedEntries) {
      sortedFiles[normalizeRelPath(relPath)] = content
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

  const sortedFileNames = [...fileContents.keys()].sort(compareCodeUnits)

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
      targetPath = assertSafeChildPath(episodeDir, fileName, 'episode bundle')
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

/**
 * Recomputes SHA-256 digests for every file recorded in `integrity.sha256` to detect
 * post-hoc tampering, corruption, or missing bundle artifacts.
 */
async function verifyEpisodeIntegrity(episodeDir: string): Promise<EpisodeIntegrityResult> {
  return inspectEpisode(episodeDir)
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
      await overlayWorkspaceFiles(tempDir, snapshot.files, { label: 'episode bundle' })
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

export type {
  EpisodeIntegrityResult,
  RegradeEpisodeOptions,
  RegradeEpisodeResult,
  WriteEpisodeBundleOptions,
  WriteEpisodeBundleResult
}
export { regradeSavedEpisode, verifyEpisodeIntegrity, writeEpisodeBundle }
