import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EvalFailureCategory, EvalTrialResult, PairedEvalReport } from '../contracts'
import {
  classifyFailureAttribution,
  type EvalAttributionSummary,
  type EvalAttributionTier,
  summarizeAttribution
} from '../reporting/attribution'
import { sanitizeSessionDirName } from '../shared/fs'
import { formatPct } from '../shared/markdown'
import { redactPlainText } from '../shared/redact'
import { type EvalTrialProfile, profileTrialTelemetry } from './span-profiler'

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
  const lines: string[] = [
    `# Eval Failure Dossier Summary (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Scope**: \`${scope}\` (${includedTrials.length}/${report.trials.length} trials materialized) · **Hidden Tests Redacted**: \`${redactHidden}\``,
    `- **Overall Attribution**: S=${formatPct(overallAttr.solveRate)} (d=${formatPct(overallAttr.effectiveDeliveryRate)} × q=${formatPct(overallAttr.conditionalQuality)}) · action=\`${overallAttr.recommendedAction}\``,
    `- **Arm A (\`${report.armA.armId}\`)**: S=${formatPct(armAAttr.solveRate)} (d=${formatPct(armAAttr.effectiveDeliveryRate)} × q=${formatPct(armAAttr.conditionalQuality)}) · action=\`${armAAttr.recommendedAction}\``,
    `- **Arm B (\`${report.armB.armId}\`)**: S=${formatPct(armBAttr.solveRate)} (d=${formatPct(armBAttr.effectiveDeliveryRate)} × q=${formatPct(armBAttr.conditionalQuality)}) · action=\`${armBAttr.recommendedAction}\``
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

  const redact = (text: string): string => redactPlainText(text, redactSecrets)
  const indexEntries: EvalDossierIndexEntry[] = []
  const trialDirs: string[] = []
  const profilesBySession = new Map<string, EvalTrialProfile>()

  for (const trial of includedTrials) {
    const safeDirName = sanitizeSessionDirName(trial.sessionId, 'trial')
    const trialDir = join(trialsRootDir, safeDirName)
    await mkdir(trialDir, { recursive: true })
    trialDirs.push(trialDir)

    const profile = profileTrialTelemetry(trial)
    profilesBySession.set(trial.sessionId, profile)
    const attributionTier = classifyFailureAttribution(trial.failureCategory)

    const gradingSummary = {
      passed: trial.grading.passed,
      visiblePassed: trial.grading.visiblePassed,
      hiddenPassed: trial.grading.hiddenPassed,
      testTampered: trial.grading.testTampered,
      tamperedFiles: trial.grading.tamperedFiles,
      modifiedFiles: trial.grading.modifiedFiles,
      strayFiles: trial.grading.strayFiles,
      hygieneClean: trial.grading.hygieneClean,
      durationMs: trial.grading.durationMs,
      hiddenRedacted: redactHidden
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

export {
  type EvalDossierIndex,
  type EvalDossierIndexEntry,
  type EvalDossierResult,
  type EvalDossierTrialFiles,
  type WriteEvalDossierOptions,
  writeEvalDossier
}
