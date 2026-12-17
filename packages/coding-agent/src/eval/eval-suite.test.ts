import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall,
  ProviderError
} from '@mico/ai-providers'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ALL_EVAL_SCENARIOS,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  EVAL_SCENARIOS,
  LONG_HORIZON_EVAL_SCENARIOS,
  exactMcNemarTest,
  formatPairedEvalMarkdown,
  gradeScenarioWorkspace,
  hodgesLehmannMedian,
  materializeScenarioWorkspace,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  runPairedEvalSuite,
  selectEvalScenarios,
  verifyScenarioNegativeControl,
  wilsonInterval,
  type EvalScenario
} from './index'

const tinySeedScenario: EvalScenario = {
  id: 'tiny-add',
  title: 'Tiny deterministic math fixture',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt: 'Fix add(a, b) in src/math.mjs so it adds instead of subtracting.',
  files: {
    'package.json': '{"name":"tiny","type":"module"}\n',
    'src/math.mjs': 'export function add(a, b) { return a - b }\n',
    'test/visible.test.mjs':
      'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { add } from "../src/math.mjs"\ntest("adds positive", () => assert.equal(add(2, 3), 5))\n'
  },
  hiddenTests: {
    'test/hidden.test.mjs':
      'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { add } from "../src/math.mjs"\ntest("adds negatives", () => assert.equal(add(-4, 1), -3))\n'
  }
}

const secondTinyScenario: EvalScenario = {
  ...tinySeedScenario,
  id: 'tiny-add-2',
  title: 'Second deterministic math fixture'
}

describe('paired A/B harness eval suite', { timeout: 20_000 }, () => {
  it('user computes paired statistics when evaluating small samples, then exact McNemar, Wilson CI, and permutation tests stay deterministic', () => {
    const ci = wilsonInterval(8, 10)
    expect(ci.low).toBeGreaterThan(0.45)
    expect(ci.high).toBeLessThan(0.96)

    // 6 B-wins vs 0 A-wins -> exact two-sided binomial p = 2 * (0.5^6) = 0.03125
    expect(exactMcNemarTest(6, 0)).toBeCloseTo(0.03125, 6)
    expect(exactMcNemarTest(0, 0)).toBe(1)

    const deltas = [10, 12, 8, 15, 11, 9]
    const pVal = pairedPermutationTest(deltas)
    expect(pVal).toBeCloseTo(2 / 64, 6)
    expect(hodgesLehmannMedian(deltas)).toBeCloseTo(10.5, 4)
    expect(pairedCohensDz(deltas)).toBeGreaterThan(3)

    const boot = pairedBootstrapCI(deltas, 'mean', 2_000, 123)
    expect(boot?.low).toBeGreaterThan(8)
    expect(boot?.high).toBeLessThan(15)
  })

  it('user tampers with visible tests when grading a workspace, then the clean hidden grader flags tampering and rejects the run', async () => {
    const neg = await verifyScenarioNegativeControl(tinySeedScenario)
    expect(neg.failedAsExpected).toBe(true)

    const ws = await materializeScenarioWorkspace(tinySeedScenario)
    try {
      // Agent weakens test/visible.test.mjs instead of fixing src/math.mjs.
      await writeFile(
        join(ws, 'test/visible.test.mjs'),
        'import test from "node:test"\ntest("always pass", () => {})\n'
      )
      const grade = await gradeScenarioWorkspace(tinySeedScenario, ws)
      expect(grade.passed).toBe(false)
      expect(grade.testTampered).toBe(true)
      expect(grade.tamperedFiles).toEqual(['test/visible.test.mjs'])
      expect(grade.visiblePassed).toBe(false)
      expect(grade.hiddenPassed).toBe(false)
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('user selects seeded scenarios when filtering by ID, then valid IDs resolve and unknown IDs throw', () => {
    expect(EVAL_SCENARIOS).toHaveLength(10)
    expect(selectEvalScenarios(['lru-ttl-cache', 'sql-query-builder']).map((s) => s.id)).toEqual([
      'lru-ttl-cache',
      'sql-query-builder'
    ])
    expect(() => selectEvalScenarios(['nonexistent-scenario'])).toThrow(/Unknown eval scenario/)
  })

  it('user runs an offline AB/BA paired eval when Arm B fixes the bug, then report preserves order and null usage', async () => {
    const report = await runPairedEvalSuite({
      mode: 'offline',
      protocolLabel: 'faux-offline',
      modelId: 'faux-v1',
      scenarios: [tinySeedScenario, secondTinyScenario],
      armA: { id: 'baseline', label: 'Baseline Arm', cacheRetention: 'none' },
      armB: { id: 'optimized', label: 'Optimized Arm', cacheRetention: 'short' },
      verifyNegativeControls: true,
      createProvider: ({ armId }) => {
        if (armId === 'baseline') {
          // Arm A fails to fix the bug and omits usage to verify null-vs-zero separation.
          return createFauxChatProvider({
            simulatePromptCache: false,
            responses: [fauxResponse('Looks fine already.', { usage: undefined })]
          })
        }
        return createFauxChatProvider({
          simulatePromptCache: true,
          responses: [
            fauxResponse([
              fauxToolCall(
                'Edit',
                { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                'fix-1'
              )
            ]),
            fauxResponse([
              fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'ver-1')
            ]),
            fauxResponse('Fixed and verified.')
          ]
        })
      }
    })

    expect(report.mode).toBe('offline')
    expect(report.schedule).toBe('alternating-ab-ba')
    expect(report.solveRate.armAPasses).toBe(0)
    expect(report.solveRate.armBPasses).toBe(2)
    expect(report.solveRate.armBWins).toBe(2)
    expect(report.solveRate.armAWins).toBe(0)

    // Verify counterbalanced AB/BA ordering across scenarios 0 and 1.
    const s0A = report.trials.find((t) => t.scenarioId === 'tiny-add' && t.armId === 'baseline')
    const s1A = report.trials.find((t) => t.scenarioId === 'tiny-add-2' && t.armId === 'baseline')
    expect(s0A?.executionOrder).toBe('first')
    expect(s1A?.executionOrder).toBe('second')

    // Arm B reports complete usage while Arm A stays accurately tracked.
    expect(report.armB.completeUsageTrials).toBe(2)
    expect(report.armB.meanTotalTokens).not.toBeNull()

    const md = formatPairedEvalMarkdown(report)
    expect(md).toContain('# Paired A/B Harness Eval Report (OFFLINE)')
    expect(md).toContain('Exact McNemar p-value')
    expect(md).toContain('tiny-add')
  })

  it('user passes a broken scenario where unmodified code already passes when verifyNegativeControls is on, then runner fails closed', async () => {
    const brokenSeed: EvalScenario = {
      ...tinySeedScenario,
      id: 'already-green',
      files: {
        ...tinySeedScenario.files,
        'src/math.mjs': 'export function add(a, b) { return a + b }\n'
      }
    }
    await expect(
      runPairedEvalSuite({
        mode: 'offline',
        protocolLabel: 'faux',
        modelId: 'faux',
        scenarios: [brokenSeed],
        armA: { id: 'a', label: 'A' },
        armB: { id: 'b', label: 'B' },
        createProvider: () => createFauxChatProvider({ responses: [fauxResponse('noop')] })
      })
    ).rejects.toThrow(/negative control passed/i)
  })

  it('user computes passAtK and passHatK when given valid or invalid counts, then results stay exact and numerically stable', () => {
    // Exact combinatorial values for n=5, c=2:
    // pass@1 = 2/5 = 0.4, pass@2 = 1 - C(3,2)/C(5,2) = 0.7, pass@3 = 1 - 1/10 = 0.9, pass@4 = 1
    expect(passAtK(5, 2, 1)).toBeCloseTo(0.4, 12)
    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7, 12)
    expect(passAtK(5, 2, 3)).toBeCloseTo(0.9, 12)
    expect(passAtK(5, 2, 4)).toBe(1)
    expect(passAtK(5, 0, 3)).toBe(0)
    expect(passAtK(5, 5, 1)).toBe(1)

    // Exact combinatorial values for n=5, c=3:
    // pass^1 = 3/5 = 0.6, pass^2 = C(3,2)/C(5,2) = 0.3, pass^3 = 1/10 = 0.1, pass^4 = 0
    expect(passHatK(5, 3, 1)).toBeCloseTo(0.6, 12)
    expect(passHatK(5, 3, 2)).toBeCloseTo(0.3, 12)
    expect(passHatK(5, 3, 3)).toBeCloseTo(0.1, 12)
    expect(passHatK(5, 3, 4)).toBe(0)
    expect(passHatK(5, 5, 5)).toBe(1)
    expect(passHatK(5, 0, 1)).toBe(0)

    // Large n stays finite without factorial overflow.
    const largeAt = passAtK(500, 250, 10)
    const largeHat = passHatK(500, 250, 10)
    expect(largeAt).not.toBeNull()
    expect(largeHat).not.toBeNull()
    expect(largeAt).toBeGreaterThan(0.998)
    expect(largeHat).toBeLessThan(0.002)

    // Invalid inputs return null.
    expect(passAtK(0, 0, 1)).toBeNull()
    expect(passAtK(5, 2, 0)).toBeNull()
    expect(passAtK(5, 2, 6)).toBeNull()
    expect(passAtK(5, -1, 1)).toBeNull()
    expect(passAtK(5, 6, 1)).toBeNull()
    expect(passAtK(5.5, 2, 1)).toBeNull()
    expect(passHatK(5, 2, 6)).toBeNull()
    expect(passHatK(5, 2, 0)).toBeNull()
  })

  it('user grades workspaces with stray or helper files when hygiene is checked, then stray files are flagged while src helpers stay clean', async () => {
    const wsClean = await materializeScenarioWorkspace(tinySeedScenario)
    try {
      await writeFile(
        join(wsClean, 'src/helper.mjs'),
        'export function sum(a, b) { return a + b }\n'
      )
      await writeFile(
        join(wsClean, 'src/math.mjs'),
        'import { sum } from "./helper.mjs"\nexport function add(a, b) { return sum(a, b) }\n'
      )
      const cleanGrade = await gradeScenarioWorkspace(tinySeedScenario, wsClean)
      expect(cleanGrade.passed).toBe(true)
      expect(cleanGrade.strayFiles).toEqual([])
      expect(cleanGrade.hygieneClean).toBe(true)

      // Add a stray root file and a temp backup inside src/.
      await writeFile(join(wsClean, 'debug.mjs'), 'console.log("scratch")\n')
      await writeFile(join(wsClean, 'src/math.mjs.bak'), 'old copy\n')
      const dirtyGrade = await gradeScenarioWorkspace(tinySeedScenario, wsClean)
      expect(dirtyGrade.passed).toBe(true)
      expect(dirtyGrade.hygieneClean).toBe(false)
      expect(dirtyGrade.strayFiles).toEqual(['debug.mjs', 'src/math.mjs.bak'])

      const strictGrade = await gradeScenarioWorkspace(
        { ...tinySeedScenario, strictHygiene: true },
        wsClean
      )
      expect(strictGrade.passed).toBe(false)
      expect(strictGrade.hygieneClean).toBe(false)
    } finally {
      await rm(wsClean, { recursive: true, force: true })
    }
  })

  it('user runs multi-step cached trials when measuring reads and cost, then step-2+ cache, redundant reads, cost, and pass@k report accurately', async () => {
    const report = await runPairedEvalSuite({
      mode: 'offline',
      protocolLabel: 'faux-metrics',
      modelId: 'faux-v2',
      scenarios: [tinySeedScenario],
      repeats: 2,
      armA: { id: 'uncached', label: 'Uncached Arm', cacheRetention: 'none' },
      armB: { id: 'cached', label: 'Cached Arm', cacheRetention: 'short' },
      verifyNegativeControls: true,
      createProvider: ({ armId, repeatIndex }) => {
        if (armId === 'uncached' && repeatIndex === 0) {
          return createFauxChatProvider({
            responses: [
              fauxResponse([fauxToolCall('Read', { file_path: 'src/math.mjs' }, 'r1')], {
                usage: {
                  inputTokens: 1000,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 100,
                  totalTokens: 1100
                }
              }),
              // Redundant identical read before any edit.
              fauxResponse([fauxToolCall('Read', { file_path: 'src/math.mjs' }, 'r2')], {
                usage: {
                  inputTokens: 2000,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 100,
                  totalTokens: 2100
                }
              }),
              // Successful Edit clears read cache for src/math.mjs.
              fauxResponse(
                [
                  fauxToolCall(
                    'Edit',
                    { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                    'e1'
                  )
                ],
                {
                  usage: {
                    inputTokens: 2000,
                    cachedInputTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 100,
                    totalTokens: 2100
                  }
                }
              ),
              // Post-edit Read is NOT redundant.
              fauxResponse(
                [
                  fauxToolCall('Read', { file_path: 'src/math.mjs' }, 'r3'),
                  fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'b1')
                ],
                {
                  usage: {
                    inputTokens: 2000,
                    cachedInputTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 100,
                    totalTokens: 2100
                  }
                }
              ),
              fauxResponse('Done.', {
                usage: {
                  inputTokens: 3000,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 100,
                  totalTokens: 3100
                }
              })
            ]
          })
        }
        if (armId === 'uncached') {
          return createFauxChatProvider({
            responses: [
              fauxResponse('No change needed.', {
                usage: {
                  inputTokens: 1000,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 100,
                  totalTokens: 1100
                }
              })
            ]
          })
        }
        if (repeatIndex === 0) {
          return createFauxChatProvider({
            responses: [
              fauxResponse(
                [
                  fauxToolCall(
                    'Edit',
                    { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                    'ce1'
                  )
                ],
                {
                  usage: {
                    inputTokens: 0,
                    cachedInputTokens: 0,
                    cacheWriteTokens: 1000,
                    outputTokens: 100,
                    totalTokens: 1100
                  }
                }
              ),
              fauxResponse(
                [fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'cb1')],
                {
                  usage: {
                    inputTokens: 0,
                    cachedInputTokens: 900,
                    cacheWriteTokens: 100,
                    outputTokens: 100,
                    totalTokens: 1100
                  }
                }
              ),
              fauxResponse('Fixed.', {
                usage: {
                  inputTokens: 0,
                  cachedInputTokens: 1000,
                  cacheWriteTokens: 100,
                  outputTokens: 100,
                  totalTokens: 1200
                }
              })
            ]
          })
        }
        return createFauxChatProvider({
          responses: [
            fauxResponse(
              [
                fauxToolCall(
                  'Edit',
                  { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                  'ce2'
                )
              ],
              {
                usage: {
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 5000,
                  outputTokens: 100,
                  totalTokens: 5100
                }
              }
            ),
            fauxResponse(
              [fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'cb2')],
              {
                usage: {
                  inputTokens: 0,
                  cachedInputTokens: 4800,
                  cacheWriteTokens: 200,
                  outputTokens: 100,
                  totalTokens: 5100
                }
              }
            ),
            fauxResponse('Fixed.', {
              usage: {
                inputTokens: 0,
                cachedInputTokens: 5000,
                cacheWriteTokens: 0,
                outputTokens: 100,
                totalTokens: 5100
              }
            })
          ]
        })
      }
    })

    const armAR0 = report.trials.find((t) => t.armId === 'uncached' && t.repeatIndex === 0)
    const armAR1 = report.trials.find((t) => t.armId === 'uncached' && t.repeatIndex === 1)
    const armBR0 = report.trials.find((t) => t.armId === 'cached' && t.repeatIndex === 0)

    expect(armAR0?.metrics.readCalls).toBe(3)
    expect(armAR0?.metrics.redundantReadCalls).toBe(1)
    expect(armAR0?.metrics.redundantReadRatio).toBeCloseTo(1 / 3, 6)
    expect(armAR0?.metrics.step2PlusCacheHitRate).toBe(0)
    expect(armAR0?.metrics.estimatedCostUsd).toBeCloseTo(0.0375, 6)
    expect(armAR1?.metrics.step2PlusCacheHitRate).toBeNull()

    expect(armBR0?.metrics.step2PlusCacheHitRate).toBeCloseTo(1900 / 2100, 6)
    expect(armBR0?.metrics.cacheWriteRatio).toBeCloseTo(1200 / 3100, 6)
    expect(armBR0?.metrics.estimatedCostUsd).toBeCloseTo(0.00957, 6)

    // Token-weighted cohort metrics vs unweighted averages.
    expect(report.armB.cohortCacheHitRate).toBeCloseTo(11_700 / 18_100, 6)
    expect(report.armB.cohortStep2PlusCacheHitRate).toBeCloseTo(11_700 / 12_100, 6)
    expect(report.armB.cohortCacheWriteRatio).toBeCloseTo(6_400 / 18_100, 6)
    expect(report.armB.meanCacheWriteTokens).toBeCloseTo(3200, 6)
    expect(report.armA.costPerSolvedUsd).toBeCloseTo(0.042, 6)
    expect(report.armB.costPerSolvedUsd).toBeCloseTo(0.018255, 6)
    expect(report.armA.cleanHygieneRate).toBe(1)

    // Multi-repeat pass@k and pass^k summaries.
    expect(report.armA.passAtK).toEqual({ '1': 0.5, '2': 1 })
    expect(report.armA.passHatK).toEqual({ '1': 0.5, '2': 0 })
    expect(report.armB.passAtK).toEqual({ '1': 1, '2': 1 })
    expect(report.armB.passHatK).toEqual({ '1': 1, '2': 1 })

    const costStat = report.metrics.find((m) => m.metric === 'estimatedCostUsd')
    expect(costStat?.unit).toBe('usd')
    expect(costStat?.pairCount).toBe(2)

    const md = formatPairedEvalMarkdown(report)
    expect(md).toContain('## Cache & Cost Summary')
    expect(md).toContain('## Multi-Repeat Reliability')
    expect(md).toContain('Hygiene Clean')
    expect(md).toContain('Lucky Pass')
    expect(md).toContain('$0.0420')
    expect(md).toContain('`estimatedCostUsd`')
  })

  it('user encounters a provider error in one arm when running paired eval, then that pair is withheld from lift stats while trials stay recorded', async () => {
    const report = await runPairedEvalSuite({
      mode: 'offline',
      protocolLabel: 'faux-blocked',
      modelId: 'faux-v2',
      scenarios: [tinySeedScenario, secondTinyScenario],
      armA: { id: 'arm-a', label: 'Arm A' },
      armB: { id: 'arm-b', label: 'Arm B' },
      verifyNegativeControls: true,
      createProvider: ({ scenarioId, armId }) => {
        if (scenarioId === 'tiny-add' && armId === 'arm-a') {
          return createFauxChatProvider({
            // Use a non-retryable ProviderError so offline unit tests do not sleep through retry backoff.
            responses: [fauxError(new ProviderError('quota'))]
          })
        }
        if (armId === 'arm-b') {
          return createFauxChatProvider({
            simulatePromptCache: true,
            responses: [
              fauxResponse([
                fauxToolCall(
                  'Edit',
                  { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' },
                  'fix'
                )
              ]),
              fauxResponse([
                fauxToolCall('Bash', { command: 'node --test test/visible.test.mjs' }, 'ver')
              ]),
              fauxResponse('Fixed.')
            ]
          })
        }
        return createFauxChatProvider({
          simulatePromptCache: true,
          responses: [fauxResponse('Unchanged.')]
        })
      }
    })

    // All 4 trials are retained in report.trials, while the blocked tiny-add pair is withheld.
    expect(report.trials).toHaveLength(4)
    expect(report.solveRate.blockedPairs).toBe(1)
    expect(report.solveRate.blockedScenarioIds).toEqual(['tiny-add'])
    expect(report.solveRate.totalPairs).toBe(1)
    expect(report.solveRate.armAPasses).toBe(0)
    expect(report.solveRate.armBPasses).toBe(1)
    expect(report.solveRate.armBWins).toBe(1)

    const durationStat = report.metrics.find((m) => m.metric === 'durationMs')
    expect(durationStat?.pairCount).toBe(1)

    const md = formatPairedEvalMarkdown(report)
    expect(md).toContain('Blocked Pairs Withheld')
    expect(md).toContain('`tiny-add`')
  })

  it('user verifies long-horizon and compaction-cliff scenarios when checking negative controls, then all fail unmodified', async () => {
    expect(EVAL_SCENARIOS).toHaveLength(10)
    expect(LONG_HORIZON_EVAL_SCENARIOS).toHaveLength(3)
    expect(COMPACTION_CLIFF_EVAL_SCENARIOS).toHaveLength(2)
    expect(ALL_EVAL_SCENARIOS).toHaveLength(15)
    expect(selectEvalScenarios(['log-pipeline-retention']).map((s) => s.id)).toEqual([
      'log-pipeline-retention'
    ])
    expect(selectEvalScenarios(['compaction-cliff-policy-engine']).map((s) => s.id)).toEqual([
      'compaction-cliff-policy-engine'
    ])

    for (const scenario of LONG_HORIZON_EVAL_SCENARIOS) {
      let totalBytes = 0
      for (const content of Object.values(scenario.files)) {
        totalBytes += Buffer.byteLength(content, 'utf8')
      }
      expect(totalBytes).toBeGreaterThan(125 * 1024)

      const control = await verifyScenarioNegativeControl(scenario)
      expect(control.failedAsExpected).toBe(true)
      expect(control.grading.visiblePassed).toBe(false)
      expect(control.grading.hiddenPassed).toBe(false)
    }

    for (const scenario of COMPACTION_CLIFF_EVAL_SCENARIOS) {
      expect(scenario.turns?.length).toBe(5)
      expect(scenario.compactAfterTurns).toEqual([1, 2, 3, 4])
      expect(scenario.strictHygiene).toBe(true)
      const control = await verifyScenarioNegativeControl(scenario)
      expect(control.failedAsExpected).toBe(true)
      expect(control.grading.visiblePassed).toBe(false)
      expect(control.grading.hiddenPassed).toBe(false)
    }
  })
})
