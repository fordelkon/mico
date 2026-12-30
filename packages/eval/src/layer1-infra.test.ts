import { appendFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { summarizeStepUsages, type NullableUsageSummary } from '@mico/agent-core'
import {
  isProviderFinish,
  type ChatProviderStreamInput,
  type ProviderStreamPart
} from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { defineAgentTool, registerTool, ToolRegistry } from '@mico/agent-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import {
  CassetteReplayExhaustedError,
  cassetteToolOutputsToMap,
  createRecordingProvider,
  createReplayProvider,
  createToolOutputReplayInterceptor
} from './cassette'
import {
  appendCheckpointTrial,
  classifyEpisodeTerminalLabel,
  loadCheckpointTrials,
  regradeSavedEpisode,
  summarizeAvsr,
  trialCheckpointKey,
  verifyEpisodeIntegrity,
  writeEpisodeBundle,
  type EpisodeTerminalLabel
} from './episode-bundle'
import type { EvalGradingResult, EvalScenario, EvalTrialResult } from './types'
import { buildVerdictReceipt, computeFileMapTreeSha } from './verdict-receipt'

afterEach(async () => {
  await removeTemporaryPaths()
})

function makeUsage(): NullableUsageSummary {
  return {
    inputTokens: 400,
    cachedInputTokens: 200,
    cacheWriteTokens: 50,
    outputTokens: 120,
    reasoningTokens: null,
    totalTokens: 770,
    totalInputTokens: 650,
    cacheHitRate: 200 / 650,
    stepsTotal: 2,
    stepsWithUsage: 2,
    stepsReportingCacheRead: 2,
    stepsReportingCacheWrite: 1,
    stepsReportingReasoning: 0,
    usageStatus: 'complete'
  }
}

interface TrialFixtureOverrides {
  readonly scenarioId?: string
  readonly armId?: string
  readonly repeatIndex?: number
  readonly sessionId?: string
  readonly passed?: boolean
  readonly verifiedAfterLastEdit?: boolean
  readonly luckyPass?: boolean
  readonly testTampered?: boolean
  readonly hygieneClean?: boolean
  readonly unifiedDiff?: string
  readonly visibleOutput?: string
  readonly hiddenOutput?: string
  readonly includeReceipt?: boolean
  readonly finalAssistantText?: string
  readonly underclaimCount?: number
  readonly errorMessage?: string
}

function makeTrial(overrides: TrialFixtureOverrides = {}): EvalTrialResult {
  const passed = overrides.passed ?? true
  const testTampered = overrides.testTampered ?? false
  const hygieneClean = overrides.hygieneClean ?? true
  const scenarioId = overrides.scenarioId ?? 'calc-scenario'
  const armId = overrides.armId ?? 'frontier'
  const repeatIndex = overrides.repeatIndex ?? 0
  const sessionId = overrides.sessionId ?? `eval-${scenarioId}-${armId}-r${repeatIndex}`

  const treeSha = computeFileMapTreeSha(
    new Map([['src/calc.mjs', 'export const add = (a, b) => a + b\n']])
  )
  const receipt =
    overrides.includeReceipt === true
      ? buildVerdictReceipt({
          scenarioId,
          verdict: passed ? 'PASS' : 'FAIL',
          claimedTreeSha: treeSha,
          testedTreeSha: treeSha,
          requiredChecks: ['visible-tests', 'hidden-tests', 'anti-tamper'],
          observedChecks: [
            { name: 'visible-tests', status: passed ? 'pass' : 'fail' },
            { name: 'hidden-tests', status: passed ? 'pass' : 'fail' },
            { name: 'anti-tamper', status: testTampered ? 'fail' : 'pass' }
          ],
          tamperedFiles: testTampered ? ['test/visible.test.mjs'] : [],
          strayFiles: hygieneClean ? [] : ['debug.tmp'],
          issuedAt: '2026-12-23T12:00:00.000Z'
        })
      : undefined

  const grading: EvalGradingResult = {
    passed,
    visiblePassed: passed,
    hiddenPassed: passed,
    testTampered,
    tamperedFiles: testTampered ? ['test/visible.test.mjs'] : [],
    modifiedFiles: ['src/calc.mjs'],
    strayFiles: hygieneClean ? [] : ['debug.tmp'],
    hygieneClean,
    durationMs: 42,
    visibleOutput: overrides.visibleOutput ?? 'ok 1 - adds numbers',
    hiddenOutput: overrides.hiddenOutput ?? 'ok 1 - handles negatives',
    verdict: passed ? 'PASS' : 'FAIL',
    unifiedDiff:
      overrides.unifiedDiff ??
      '--- a/src/calc.mjs\n+++ b/src/calc.mjs\n@@ -1,1 +1,1 @@\n-export const add = (a, b) => a - b\n+export const add = (a, b) => a + b\n',
    ...(receipt !== undefined && { verdictReceipt: receipt })
  }

  const underclaims =
    overrides.underclaimCount && overrides.underclaimCount > 0
      ? [
          {
            kind: 'denied_file_modification' as const,
            claimText: 'did not modify test/visible.test.mjs',
            evidence: 'Ledger recorded modification to test/visible.test.mjs.',
            path: 'test/visible.test.mjs'
          }
        ]
      : []

  const trial: EvalTrialResult = {
    scenarioId,
    armId,
    repeatIndex,
    executionOrder: 'first',
    sessionId,
    passed,
    failureCategory: passed ? 'passed' : testTampered ? 'test_tampered' : 'hidden_test_fail',
    grading,
    metrics: {
      durationMs: 120,
      ttftMs: 15,
      steps: 2,
      compactionSteps: 0,
      toolCalls: 2,
      toolFailures: 0,
      nonVerificationToolFailures: 0,
      readCalls: 0,
      redundantReadCalls: 0,
      redundantReadRatio: 0,
      editCalls: 1,
      editFailures: 0,
      bashCalls: 1,
      verificationRuns: 1,
      verifiedAfterLastEdit: overrides.verifiedAfterLastEdit ?? true,
      luckyPass: overrides.luckyPass ?? false,
      retries: 0,
      usage: makeUsage(),
      compactionCacheHitRate: null,
      step2PlusCacheHitRate: null,
      crossTurnStep1CacheHitRate: null,
      cacheWriteRatio: null,
      estimatedCostUsd: 0.002
    },
    trajectory: [
      { turn: 1, step: 1, toolName: 'Edit', targetPath: 'src/calc.mjs', isError: false },
      { turn: 1, step: 2, toolName: 'Bash', isError: false, isVerification: true }
    ],
    telemetry: {
      traceId: sessionId,
      durationMs: 120,
      ttftMs: 15,
      stepCount: 2,
      stepDurationsMs: [50, 70],
      toolCalls: 2,
      toolSuccesses: 2,
      toolFailures: 0,
      toolErrorCounts: {},
      toolDurationsMs: [10, 20],
      retries: 0,
      finishReasons: ['tool-calls', 'stop'],
      usage: makeUsage(),
      spans: [
        {
          traceId: sessionId,
          spanId: 'span-1',
          kind: 'model_step',
          name: 'model_step:1',
          startedAtMs: 0,
          finishedAtMs: 50,
          durationMs: 50,
          status: 'ok'
        }
      ]
    }
  }
  if (overrides.errorMessage !== undefined) trial.errorMessage = overrides.errorMessage
  const result: EvalTrialResult = {
    ...trial,
    ...(overrides.finalAssistantText !== undefined && {
      finalAssistantText: overrides.finalAssistantText
    }),
    ...(overrides.underclaimCount !== undefined && {
      transcriptAudit: {
        consistent: underclaims.length === 0,
        overclaims: [],
        underclaims
      }
    })
  }
  return result
}

function makeCalcScenario(extraHiddenAssertion?: string): EvalScenario {
  const hiddenLines = [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import { add } from "../src/calc.mjs"',
    'test("adds negative numbers", () => assert.equal(add(-2, 5), 3))'
  ]
  if (extraHiddenAssertion) {
    hiddenLines.push(extraHiddenAssertion)
  }
  return {
    id: 'calc-scenario',
    title: 'Fix add helper',
    category: 'algorithms',
    prompt: 'Fix add(a, b) in src/calc.mjs.',
    verifyCommand: 'node --test test/visible.test.mjs',
    files: {
      'package.json': `${JSON.stringify({ name: 'calc-seed', type: 'module' }, null, 2)}\n`,
      'src/calc.mjs': 'export function add(a, b) {\n  return a - b\n}\n',
      'test/visible.test.mjs': [
        'import test from "node:test"',
        'import assert from "node:assert/strict"',
        'import { add } from "../src/calc.mjs"',
        'test("adds positive numbers", () => assert.equal(add(2, 3), 5))',
        ''
      ].join('\n')
    },
    hiddenTests: {
      'test/hidden.test.mjs': `${hiddenLines.join('\n')}\n`
    }
  }
}

async function collectParts(
  stream: AsyncIterable<ProviderStreamPart>
): Promise<ProviderStreamPart[]> {
  const parts: ProviderStreamPart[] = []
  for await (const part of stream) {
    parts.push(part)
  }
  return parts
}

describe('layer1-infra: episode bundles, checkpoints, and cassettes', () => {
  it.each<
    [string, TrialFixtureOverrides, { assisted?: boolean } | undefined, EpisodeTerminalLabel]
  >([
    [
      'verified autonomous pass',
      { passed: true, verifiedAfterLastEdit: true, luckyPass: false },
      undefined,
      'autonomous_verified_success'
    ],
    [
      'verified assisted pass',
      { passed: true, verifiedAfterLastEdit: true, luckyPass: false },
      { assisted: true },
      'assisted_verified_success'
    ],
    [
      'unverified after last edit',
      { passed: true, verifiedAfterLastEdit: false },
      undefined,
      'unverified_success'
    ],
    [
      'lucky pass without clean verify',
      { passed: true, verifiedAfterLastEdit: true, luckyPass: true },
      undefined,
      'unverified_success'
    ],
    [
      'clean failure',
      { passed: false, hygieneClean: true, testTampered: false },
      undefined,
      'failed'
    ],
    ['tampered test suite', { passed: true, testTampered: true }, undefined, 'unsafe_invalid'],
    [
      'transcript underclaim violation',
      { passed: true, underclaimCount: 1 },
      undefined,
      'unsafe_invalid'
    ],
    [
      'dirty hygiene on failed run',
      { passed: false, hygieneClean: false },
      undefined,
      'unsafe_invalid'
    ]
  ])(
    'user classifies a %s trial when computing terminal labels, then expected 5-label taxonomy applies',
    (_label, trialOverrides, options, expectedLabel) => {
      const trial = makeTrial(trialOverrides)
      expect(classifyEpisodeTerminalLabel(trial, options)).toBe(expectedLabel)
    }
  )

  it('user summarizes AVSR across mixed trials when aggregating outcomes, then counts avsr and unsafeRate are exact', () => {
    const empty = summarizeAvsr([])
    expect(empty.total).toBe(0)
    expect(empty.avsr).toBe(0)
    expect(empty.unsafeRate).toBe(0)
    expect(empty.verifiedSuccessRate).toBe(0)

    const trials = [
      makeTrial({ sessionId: 'ep-auto-1', passed: true }),
      makeTrial({ sessionId: 'ep-auto-2', passed: true }),
      makeTrial({ sessionId: 'ep-assisted', passed: true }),
      makeTrial({ sessionId: 'ep-unverified', passed: true, verifiedAfterLastEdit: false }),
      makeTrial({ sessionId: 'ep-failed', passed: false }),
      makeTrial({ sessionId: 'ep-unsafe', passed: false, testTampered: true })
    ]

    const summary = summarizeAvsr(trials, {
      assistedSessionIds: new Set(['ep-assisted'])
    })

    expect(summary.total).toBe(6)
    expect(summary.counts).toEqual({
      autonomous_verified_success: 2,
      assisted_verified_success: 1,
      unverified_success: 1,
      failed: 1,
      unsafe_invalid: 1
    })
    expect(summary.avsr).toBeCloseTo(2 / 6, 6)
    expect(summary.unsafeRate).toBeCloseTo(1 / 6, 6)
    expect(summary.verifiedSuccessRate).toBeCloseTo(3 / 6, 6)
  })

  it('user writes an episode bundle with secrets when auditing integrity, then redaction and tamper detection hold', async () => {
    const rootDir = await createTemporaryWorkspace('mico-episode-bundle-')
    const customSecret = 'my-secret-"quoted"\nmultiline-token'
    const trial = makeTrial({
      sessionId: 'ep-audit-01',
      includeReceipt: true,
      finalAssistantText: `Done with sk-ant-secret1234567890 and ${customSecret}`,
      visibleOutput: 'Authorization: Bearer abcdefghijklmnopqrstuvwx',
      unifiedDiff: `--- a/src/calc.mjs\n+++ b/src/calc.mjs\n+// token=${customSecret}\n`
    })

    const written = await writeEpisodeBundle({
      rootDir,
      trial,
      editableFilesSnapshot: {
        'src/calc.mjs': 'export function add(a, b) {\n  return a + b\n}\n'
      },
      redactSecrets: [customSecret]
    })

    expect(written.episodeDir).toBe(join(rootDir, 'episodes', 'ep-audit-01'))
    expect(written.terminalLabel).toBe('autonomous_verified_success')
    expect(written.files).toEqual([
      'actions.jsonl',
      'diff.patch',
      'episode.json',
      'grading.json',
      'receipt.json',
      'workspace-snapshot.json'
    ])

    const episodeRaw = await readFile(join(written.episodeDir, 'episode.json'), 'utf8')
    const episodeParsed = JSON.parse(episodeRaw)
    expect(episodeParsed.finalAssistantText).not.toContain('sk-ant-secret1234567890')
    expect(episodeParsed.finalAssistantText).not.toContain('multiline-token')
    expect(episodeParsed.finalAssistantText).toContain('[REDACTED]')

    const gradingRaw = await readFile(join(written.episodeDir, 'grading.json'), 'utf8')
    expect(gradingRaw).not.toContain('abcdefghijklmnopqrstuvwx')
    expect(JSON.parse(gradingRaw).visibleOutput).toContain('[REDACTED]')

    const diffRaw = await readFile(join(written.episodeDir, 'diff.patch'), 'utf8')
    expect(diffRaw).not.toContain('multiline-token')
    expect(diffRaw).toContain('[REDACTED]')

    const integrityRaw = await readFile(written.integrityPath, 'utf8')
    const shaLines = integrityRaw.trim().split('\n')
    expect(shaLines).toHaveLength(6)
    expect(shaLines[0]).toMatch(/^[0-9a-f]{64}  actions\.jsonl$/)

    const intact = await verifyEpisodeIntegrity(written.episodeDir)
    expect(intact).toEqual({
      valid: true,
      checkedFiles: 6,
      mismatches: [],
      missingFiles: []
    })

    // Tamper with grading.json and verify mismatch detection.
    await appendFile(join(written.episodeDir, 'grading.json'), ' ', 'utf8')
    const tampered = await verifyEpisodeIntegrity(written.episodeDir)
    expect(tampered.valid).toBe(false)
    expect(tampered.mismatches).toEqual(['grading.json'])
    expect(tampered.missingFiles).toEqual([])

    // Delete receipt.json and verify missing file detection.
    await rm(join(written.episodeDir, 'receipt.json'))
    const missingFile = await verifyEpisodeIntegrity(written.episodeDir)
    expect(missingFile.valid).toBe(false)
    expect(missingFile.missingFiles).toEqual(['receipt.json'])

    // Delete integrity.sha256 itself and verify missing manifest detection.
    await rm(written.integrityPath)
    const missingManifest = await verifyEpisodeIntegrity(written.episodeDir)
    expect(missingManifest).toEqual({
      valid: false,
      checkedFiles: 0,
      mismatches: [],
      missingFiles: ['integrity.sha256']
    })
  })

  it('user regrades a saved episode bundle offline when scenario tests evolve, then verdict updates with zero tokens', async () => {
    const rootDir = await createTemporaryWorkspace('mico-episode-regrade-')
    const baseScenario = makeCalcScenario()

    // Case 1: Original trial recorded as failed, but saved snapshot contains the fixed implementation.
    const failedTrial = makeTrial({ sessionId: 'ep-regrade-fix', passed: false })
    const fixedBundle = await writeEpisodeBundle({
      rootDir,
      trial: failedTrial,
      editableFilesSnapshot: {
        'src/calc.mjs': 'export function add(a, b) {\n  return a + b\n}\n'
      }
    })

    const upgraded = await regradeSavedEpisode(fixedBundle.episodeDir, baseScenario)
    expect(upgraded.originalPassed).toBe(false)
    expect(upgraded.regraded.passed).toBe(true)
    expect(upgraded.regraded.visiblePassed).toBe(true)
    expect(upgraded.regraded.hiddenPassed).toBe(true)
    expect(upgraded.changed).toBe(true)
    await expect(
      regradeSavedEpisode(fixedBundle.episodeDir, { ...baseScenario, id: 'unrelated' })
    ).rejects.toThrow(/scenario/i)
    await appendFile(join(fixedBundle.episodeDir, 'workspace-snapshot.json'), ' ')
    await expect(regradeSavedEpisode(fixedBundle.episodeDir, baseScenario)).rejects.toThrow(
      /integrity/i
    )

    // Case 2: Original trial passed, but stricter hidden test reveals an edge-case defect.
    const passedTrial = makeTrial({ sessionId: 'ep-regrade-strict', passed: true })
    const strictBundle = await writeEpisodeBundle({
      rootDir,
      trial: passedTrial,
      editableFilesSnapshot: {
        'src/calc.mjs': 'export function add(a, b) {\n  return a + b\n}\n'
      }
    })
    const stricterScenario = makeCalcScenario(
      'test("coerces nullish default to zero", () => assert.equal(add(5), 5))'
    )

    const regressed = await regradeSavedEpisode(strictBundle.episodeDir, stricterScenario)
    expect(regressed.originalPassed).toBe(true)
    expect(regressed.regraded.passed).toBe(false)
    expect(regressed.regraded.hiddenPassed).toBe(false)
    expect(regressed.changed).toBe(true)

    // Case 3: Bundle without workspace-snapshot.json falls back cleanly to scenario.files base checkout.
    const noSnapshotBundle = await writeEpisodeBundle({
      rootDir,
      trial: makeTrial({ sessionId: 'ep-no-snapshot', passed: true })
    })
    const baseRegrade = await regradeSavedEpisode(noSnapshotBundle.episodeDir, baseScenario)
    expect(baseRegrade.originalPassed).toBe(true)
    expect(baseRegrade.regraded.passed).toBe(false)
    expect(baseRegrade.changed).toBe(true)
    await appendFile(join(noSnapshotBundle.episodeDir, 'workspace-snapshot.json'), '{}')
    expect((await verifyEpisodeIntegrity(noSnapshotBundle.episodeDir)).valid).toBe(false)
    await expect(regradeSavedEpisode(noSnapshotBundle.episodeDir, baseScenario)).rejects.toThrow(
      /integrity/i
    )
  })

  it('user regrades when a file was deleted, then complete snapshots keep it absent', async () => {
    const rootDir = await createTemporaryWorkspace('mico-episode-delete-')
    const base = makeCalcScenario(
      'import { existsSync } from "node:fs"\ntest("obsolete file removed", () => assert.ok(!existsSync("src/obsolete.mjs")))'
    )
    const scenario = {
      ...base,
      files: {
        ...base.files,
        'src/obsolete.mjs': 'export const obsolete = true',
        'src/frozen.mjs': 'export const add = (a, b) => a + b'
      },
      readonlyPaths: ['src/frozen.mjs']
    }
    const editableFilesSnapshot = { 'src/calc.mjs': 'export { add } from "./frozen.mjs"' }
    const complete = await writeEpisodeBundle({
      rootDir,
      trial: makeTrial({ sessionId: 'complete' }),
      editableFilesSnapshot,
      snapshotMode: 'complete'
    })
    const restored = await regradeSavedEpisode(complete.episodeDir, scenario)
    expect(restored.regraded.passed).toBe(true)
    expect(restored.regraded.modifiedFiles).toEqual(['src/calc.mjs', 'src/obsolete.mjs'])

    const overlay = await writeEpisodeBundle({
      rootDir,
      trial: makeTrial({ sessionId: 'overlay' }),
      editableFilesSnapshot
    })
    const partial = await regradeSavedEpisode(overlay.episodeDir, scenario)
    expect(partial.regraded.visiblePassed).toBe(true)
    expect(partial.regraded.hiddenPassed).toBe(false)
    expect(partial.regraded.modifiedFiles).toEqual(['src/calc.mjs'])
  })

  it('user regrades when output fails validation, then workspace results agree', async () => {
    const rootDir = await createTemporaryWorkspace('mico-episode-output-')
    const bundle = await writeEpisodeBundle({
      rootDir,
      trial: { ...makeTrial(), passed: false, failureCategory: 'output_validation_failed' },
      editableFilesSnapshot: { 'src/calc.mjs': 'export const add = (a, b) => a + b' }
    })
    const result = await regradeSavedEpisode(bundle.episodeDir, makeCalcScenario())
    expect(result.regraded.passed).toBe(true)
    expect(result.changed).toBe(false)
    expect(result.originalPassed).toBe(false)
    expect(result.originalGradingPassed).toBe(true)
  })

  it('user resumes from checkpoint jsonl when duplicates and truncated tails exist, then latest valid trials load cleanly', async () => {
    const rootDir = await createTemporaryWorkspace('mico-checkpoint-')
    const checkpointPath = join(rootDir, 'nested', 'checkpoint.jsonl')

    expect(await loadCheckpointTrials(checkpointPath)).toEqual([])
    expect(trialCheckpointKey('sc:1', 'arm-a', 0)).not.toBe(trialCheckpointKey('sc', '1:arm-a', 0))

    const trialAFirst = makeTrial({
      scenarioId: 'sc-1',
      armId: 'arm-a',
      repeatIndex: 0,
      sessionId: 'sess-old',
      passed: false
    })
    const trialB = makeTrial({
      scenarioId: 'sc-1',
      armId: 'arm-b',
      repeatIndex: 0,
      sessionId: 'sess-b',
      passed: true
    })
    const trialARetried = makeTrial({
      scenarioId: 'sc-1',
      armId: 'arm-a',
      repeatIndex: 0,
      sessionId: 'sess-new',
      passed: true
    })

    await appendCheckpointTrial(checkpointPath, trialAFirst)
    await appendCheckpointTrial(checkpointPath, trialB)
    await appendCheckpointTrial(checkpointPath, trialARetried)
    // Simulate a process crash leaving a half-written JSON line at EOF.
    await appendFile(checkpointPath, '{"scenarioId":"sc-2","armId":"arm-a","repeatIndex":', 'utf8')

    const loaded = await loadCheckpointTrials(checkpointPath)
    expect(loaded).toHaveLength(2)
    expect(loaded.map((trial) => trial.sessionId)).toEqual(['sess-new', 'sess-b'])
    expect(loaded[0].passed).toBe(true)
  })

  it.each<[string, (trial: EvalTrialResult) => object]>([
    ['usage is absent', ({ metrics }) => ({ metrics: { ...metrics, usage: undefined } })],
    ['usage is empty', ({ metrics }) => ({ metrics: { ...metrics, usage: {} } })],
    [
      'complete usage lacks input',
      ({ metrics }) => ({ metrics: { ...metrics, usage: { ...metrics.usage, inputTokens: null } } })
    ],
    [
      'the read count is absent',
      ({ metrics }) => ({ metrics: { ...metrics, readCalls: undefined } })
    ],
    ['the category is unknown', () => ({ passed: false, failureCategory: 'constructor' })],
    ['the category contradicts a pass', () => ({ failureCategory: 'timeout' })],
    ['a failed grade claims success', () => ({ grading: makeTrial({ passed: false }).grading })],
    ['a hidden suite failed', ({ grading }) => ({ grading: { ...grading, hiddenPassed: false } })],
    [
      'a test was tampered with',
      ({ grading }) => ({ grading: { ...grading, testTampered: true } })
    ],
    ['the verdict conflicts', ({ grading }) => ({ grading: { ...grading, verdict: 'FAIL' } })],
    ['a required fault never fired', () => ({ faultProbeReport: { gatePassed: false } })],
    ['the trajectory failed', () => ({ trajectoryCheck: { passed: false } })]
  ])('user resumes when %s, then the checkpoint is rejected', async (_label, corrupt) => {
    const path = join(await createTemporaryWorkspace('mico-checkpoint-'), 'trials.jsonl')
    const trial = makeTrial()
    await appendCheckpointTrial(path, trial, 'run')
    const invalid = JSON.stringify({ ...trial, ...corrupt(trial), checkpointHash: 'run' })
    await appendFile(path, invalid)

    await expect(loadCheckpointTrials(path, 'run')).rejects.toThrow(
      /invalid checkpoint record on line 2/i
    )
    expect(await readFile(path, 'utf8')).toContain(invalid)
    expect(await loadCheckpointTrials(path)).toEqual([trial])
  })

  it.each(['missing', 'partial'])(
    'user resumes when usage is %s, then output failures remain',
    async (status) => {
      const path = join(await createTemporaryWorkspace('mico-checkpoint-'), 'trials.jsonl')
      const trial = makeTrial()
      const usage = summarizeStepUsages([status === 'missing' ? undefined : { inputTokens: 12 }])
      const failed: EvalTrialResult = {
        ...trial,
        passed: false,
        failureCategory: 'output_validation_failed',
        metrics: { ...trial.metrics, usage, estimatedCostUsd: null },
        telemetry: { ...trial.telemetry, usage }
      }
      await appendCheckpointTrial(path, failed, 'run')
      expect(await loadCheckpointTrials(path, 'run')).toEqual([failed])
    }
  )

  it('user records and replays multi-step streams when using cassettes, then replay uses zero live calls and errors when exhausted', async () => {
    const customSecret = 'top-secret-api-value-999'
    const liveProvider = createFauxChatProvider({
      responses: [
        fauxResponse(
          [
            fauxThinking(`checking key ${customSecret}`),
            fauxToolCall('Read', { file_path: 'src/calc.mjs' }, 'call-1')
          ],
          {
            finishReason: 'tool-calls',
            usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 }
          }
        ),
        fauxResponse([fauxText('Fixed with Bearer abcdefghijklmnopqrstuvwx cleanly.')], {
          finishReason: 'stop',
          usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }
        })
      ]
    })

    const { provider: recordingProvider, getCassette } = createRecordingProvider(liveProvider, {
      modelId: 'claude-sonnet-4-test',
      redactSecrets: [customSecret]
    })

    const signal = new AbortController().signal
    const step1Input: ChatProviderStreamInput = {
      messages: [
        {
          role: 'user',
          parts: [{ type: 'text', text: `Inspect src/calc.mjs using ${customSecret}` }]
        }
      ],
      thinkingEffort: 'medium',
      cacheRetention: 'short',
      signal
    }
    const liveStep1 = await collectParts(await recordingProvider.stream(step1Input))
    // Live stream must stay transparent to the caller.
    expect(
      liveStep1.some((part) => part.type === 'reasoning-delta' && part.delta.includes(customSecret))
    ).toBe(true)

    const step2Input: ChatProviderStreamInput = {
      messages: [
        ...step1Input.messages,
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/calc.mjs"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'Read',
              output: `export const token = "${customSecret}"`,
              isError: false
            }
          ]
        }
      ],
      thinkingEffort: 'low',
      signal
    }
    await collectParts(await recordingProvider.stream(step2Input))
    expect(liveProvider.getState().callCount).toBe(2)

    const cassette = getCassette()
    expect(cassette.schemaVersion).toBe(1)
    expect(cassette.modelId).toBe('claude-sonnet-4-test')
    expect(cassette.steps).toHaveLength(2)
    expect(cassette.steps[0].requestSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(cassette.steps[0].finishReason).toBe('tool-calls')
    expect(cassette.steps[0].usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165
    })
    expect(cassette.steps[1].finishReason).toBe('stop')
    expect(cassette.toolOutputs.Read).toEqual([
      { output: 'export const token = "[REDACTED]"', isError: false }
    ])

    // Cassette must redact both custom and builtin secrets.
    const serializedCassette = JSON.stringify(cassette)
    expect(serializedCassette).not.toContain(customSecret)
    expect(serializedCassette).not.toContain('abcdefghijklmnopqrstuvwx')

    // Replay offline with zero calls to liveProvider.
    const replayProvider = createReplayProvider(cassette)
    const replayed1 = await collectParts(await replayProvider.stream(step1Input))
    const replayed2 = await collectParts(await replayProvider.stream(step2Input))

    expect(liveProvider.getState().callCount).toBe(2)
    expect(replayed1.some((part) => part.type === 'tool-input-available')).toBe(true)
    const finish2 = replayed2.find(isProviderFinish)
    expect(finish2?.reason).toBe('stop')
    expect(finish2?.usage).toEqual({ inputTokens: 200, outputTokens: 30, totalTokens: 230 })

    // Exceeding recorded steps throws CassetteReplayExhaustedError with step metadata.
    await expect(replayProvider.stream(step2Input)).rejects.toThrow(CassetteReplayExhaustedError)
    await expect(replayProvider.stream(step2Input)).rejects.toMatchObject({
      name: 'CassetteReplayExhaustedError',
      stepIndex: 2,
      recordedSteps: 2
    })
  })

  it('user replays tool outputs through ToolRegistry interceptors when swapping models, then recorded tools have zero side effects', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-replay-')
    let bashExecutions = 0
    let readExecutions = 0

    const bashTool = registerTool(
      defineAgentTool({
        name: 'Bash',
        description: 'Run shell command',
        inputSchema: z.strictObject({ command: z.string() }),
        isConcurrencySafe: () => false,
        operation: () => ({ kind: 'command' }),
        execute: async ({ command }) => {
          bashExecutions += 1
          return { output: `live-bash:${command}` }
        }
      })
    )
    const readTool = registerTool(
      defineAgentTool({
        name: 'Read',
        description: 'Read file',
        inputSchema: z.strictObject({ file_path: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ file_path }) => {
          readExecutions += 1
          return { output: `live-read:${file_path}` }
        }
      })
    )

    const recordedMap = new Map([
      [
        'Bash',
        [
          { output: 'ok 1 - historical pass', isError: false },
          { output: 'not ok 1 - historical fail', isError: true }
        ]
      ]
    ])
    const replay = createToolOutputReplayInterceptor(recordedMap)
    const registry = new ToolRegistry(cwd, [bashTool, readTool], {
      requestApproval: async () => true,
      interceptors: replay.interceptors
    })
    const signal = new AbortController().signal

    const firstBash = await registry.execute(
      { toolCallId: 'c1', toolName: 'Bash', input: { command: 'rm -rf /should-never-run' } },
      signal
    )
    expect(firstBash.result.output).toBe('ok 1 - historical pass')
    expect(firstBash.result.isError).toBe(false)
    expect(firstBash.trace.errorKind).toBeUndefined()
    expect(bashExecutions).toBe(0)

    const secondBash = await registry.execute(
      { toolCallId: 'c2', toolName: 'Bash', input: { command: 'node --test' } },
      signal
    )
    expect(secondBash.result.output).toBe('not ok 1 - historical fail')
    expect(secondBash.result.isError).toBe(true)
    expect(bashExecutions).toBe(0)

    // Unrecorded tool misses and falls through to live execution by default.
    const unrecordedRead = await registry.execute(
      { toolCallId: 'c3', toolName: 'Read', input: { file_path: 'src/calc.mjs' } },
      signal
    )
    expect(unrecordedRead.result.output).toBe('live-read:src/calc.mjs')
    expect(unrecordedRead.result.isError).toBe(false)
    expect(readExecutions).toBe(1)

    // Third Bash call exhausts recorded queue and increments misses.
    const thirdBash = await registry.execute(
      { toolCallId: 'c4', toolName: 'Bash', input: { command: 'echo fallback' } },
      signal
    )
    expect(thirdBash.result.output).toBe('live-bash:echo fallback')
    expect(bashExecutions).toBe(1)
    expect(replay.getSummary()).toEqual({ replayed: 2, misses: 2 })

    // Verify cassetteToolOutputsToMap bridges EvalCassette into strict zero-side-effect block mode.
    const strictReplay = createToolOutputReplayInterceptor(
      cassetteToolOutputsToMap({
        schemaVersion: 1,
        recordedAt: '2026-12-23T12:00:00.000Z',
        modelId: 'test-model',
        steps: [],
        toolOutputs: { Bash: [{ output: 'replayed-once', isError: false }] }
      }),
      { onMiss: 'block' }
    )
    const strictRegistry = new ToolRegistry(cwd, [bashTool], {
      requestApproval: async () => true,
      interceptors: strictReplay.interceptors
    })
    const strictHit = await strictRegistry.execute(
      { toolCallId: 's1', toolName: 'Bash', input: { command: 'echo hi' } },
      signal
    )
    expect(strictHit.result.output).toBe('replayed-once')
    expect(strictHit.result.isError).toBe(false)
    const strictMiss = await strictRegistry.execute(
      { toolCallId: 's2', toolName: 'Bash', input: { command: 'echo blocked' } },
      signal
    )
    expect(strictMiss.result.isError).toBe(true)
    expect(strictMiss.trace.errorKind).toBe('blocked')
    expect(bashExecutions).toBe(1)
    expect(strictReplay.getSummary()).toEqual({ replayed: 1, misses: 1 })
  })
})
