import 'dotenv/config'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createServer } from 'vite'
import { runCodeModeOffline } from './code-mode-offline.mjs'
import { runContextLive } from './context-live.mjs'
import { planContextMatrix, planContextRetries, runContextMatrix } from './context-matrix.mjs'
import { runContextOffline } from './context-offline.mjs'
import { runCoordinationOffline } from './coordination-offline.mjs'
import { runHarnessOffline } from './harness-offline.mjs'
import { runMcpOffline } from './mcp-offline.mjs'
import { runMemoryPlanfenceOffline } from './memory-planfence-offline.mjs'
import { summarizeNegativeControls } from './negative-control.mjs'
import { buildPairedArms, PAIRED_SUITES } from './paired-arms.mjs'
import { createObservedProvider, createTrialProviderFactory } from './request-evidence.mjs'
import { runSkillsOffline } from './skills-offline.mjs'
import { runOfflineSubsystems, summarizeSubsystems } from './subsystem-offline.mjs'

const VALID_ABLATIONS = new Set([
  'edit-feedback',
  'snapshot',
  'verification-gate',
  'observations',
  'cache'
])
const VALID_URGENCY_MODES = new Set(['numeric', 'qualitative'])

function parseCliArgs(argv) {
  const args = {
    protocol: 'both',
    suite: 'baseline-diagnostic',
    pricing: 'auto',
    scenarios: /** @type {string[] | undefined} */ (undefined),
    repeats: 1,
    maxSteps: 16,
    timeoutMs: 120_000,
    thinkingEffort: 'none',
    outDir: /** @type {string | undefined} */ (undefined),
    specCritic: false,
    reasoningSandwich: false,
    diffBase: /** @type {string | undefined} */ (undefined),
    diffCandidate: /** @type {string | undefined} */ (undefined),
    exportFolded: false,
    dossier: false,
    dossierScope: 'failures',
    redactHidden: false,
    denyNetwork: false,
    sandboxPolicy: /** @type {string | undefined} */ (undefined),
    ablate: /** @type {string | undefined} */ (undefined),
    urgencyMode: 'numeric',
    resumePath: /** @type {string | undefined} */ (undefined),
    episodesDir: /** @type {string | undefined} */ (undefined),
    regradeDir: /** @type {string | undefined} */ (undefined),
    regradeScenario: /** @type {string | undefined} */ (undefined),
    suiteClass: /** @type {string | undefined} */ (undefined),
    ledgerPath: /** @type {string | undefined} */ (undefined),
    hypothesis: /** @type {string | undefined} */ (undefined),
    intervention: /** @type {string | undefined} */ (undefined)
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = argv[index + 1]?.startsWith('--') ? undefined : argv[index + 1]
    if (token === '--spec-critic') {
      args.specCritic = true
    } else if (token === '--reasoning-sandwich') {
      args.reasoningSandwich = true
    } else if (token === '--export-folded') {
      args.exportFolded = true
    } else if (token === '--dossier') {
      args.dossier = true
    } else if (token === '--redact-hidden') {
      args.redactHidden = true
    } else if (token === '--deny-network') {
      args.denyNetwork = true
    } else if (token === '--diff' && next && argv[index + 2] && !argv[index + 2].startsWith('--')) {
      args.diffBase = next
      args.diffCandidate = argv[index + 2]
      index += 2
    } else if (token === '--dossier-scope' && next) {
      args.dossierScope = next
      index += 1
    } else if (token === '--sandbox-policy' && next) {
      args.sandboxPolicy = next
      index += 1
    } else if (token === '--ablate' && next) {
      args.ablate = next
      index += 1
    } else if (token === '--urgency-mode' && next) {
      args.urgencyMode = next
      index += 1
    } else if (token === '--resume' && next) {
      args.resumePath = next
      index += 1
    } else if (token === '--episodes-dir' && next) {
      args.episodesDir = next
      index += 1
    } else if (token === '--regrade' && next) {
      args.regradeDir = next
      index += 1
    } else if (token === '--scenario' && next) {
      args.regradeScenario = next
      index += 1
    } else if (token === '--suite-class' && next) {
      args.suiteClass = next
      index += 1
    } else if (token === '--ledger' && next) {
      args.ledgerPath = next
      index += 1
    } else if (token === '--hypothesis' && next) {
      args.hypothesis = next
      index += 1
    } else if (token === '--intervention' && next) {
      args.intervention = next
      index += 1
    } else if (token === '--protocol' && next) {
      args.protocol = next
      index += 1
    } else if (token === '--suite' && next) {
      args.suite = next
      index += 1
    } else if (token === '--pricing' && next) {
      args.pricing = next
      index += 1
    } else if (token === '--dry-run') {
      args.dryRun = true
    } else if (token === '--retry-plan' && next) {
      args.retryPlan = next
      index += 1
    } else if (['--scenarios', '--models', '--efforts'].includes(token) && next) {
      args[token.slice(2)] = next.split(',').map((item) => item.trim())
      index += 1
    } else if (token === '--repeats' && next) {
      args.repeats = Number(next)
      index += 1
    } else if (token === '--max-steps' && next) {
      args.maxSteps = Number(next)
      index += 1
    } else if (token === '--timeout-ms' && next) {
      args.timeoutMs = Number(next)
      index += 1
    } else if (token === '--thinking' && next) {
      args.thinkingEffort = next
      index += 1
    } else if (token === '--out-dir' && next) {
      args.outDir = next
      index += 1
    } else {
      throw new Error('Unknown eval option or missing value: ' + token)
    }
  }
  if (
    args.suite !== 'context-matrix' &&
    (args.models || args.efforts || args.dryRun || args.retryPlan)
  ) {
    throw new Error(
      '--models, --efforts, --dry-run and --retry-plan require --suite context-matrix.'
    )
  }
  if (args.suite === 'context-matrix') {
    const flags = new Set(
      args.retryPlan
        ? ['--suite', '--retry-plan', '--dry-run']
        : [
            '--suite',
            '--protocol',
            '--models',
            '--efforts',
            '--scenarios',
            '--repeats',
            '--max-steps',
            '--timeout-ms',
            '--out-dir',
            '--dry-run'
          ]
    )
    for (const option of argv.filter((token) => token.startsWith('--'))) {
      if (!flags.delete(option))
        throw new Error('Unsupported or duplicate matrix option: ' + option)
    }
    if (!args.retryPlan && !args.dryRun && !args.outDir)
      throw new Error('Set --out-dir for live matrix runs.')
  }
  if (
    ![args.maxSteps, args.repeats, args.timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    throw new Error('Use positive integers for --max-steps, --repeats and --timeout-ms.')
  }
  const allowedAblations = args.suite === 'ptc' ? new Set(['batching']) : VALID_ABLATIONS
  if (args.ablate !== undefined && !allowedAblations.has(args.ablate)) {
    throw new Error(
      `Unsupported --ablate "${args.ablate}". Use one of: ${[...allowedAblations].join(', ')}.`
    )
  }
  if (!VALID_URGENCY_MODES.has(args.urgencyMode)) {
    throw new Error(
      `Unsupported --urgency-mode "${args.urgencyMode}". Use one of: ${[...VALID_URGENCY_MODES].join(', ')}.`
    )
  }
  return args
}

function resolveTargets(protocol, modelOverride) {
  const apiKey = process.env.MICO_E2E_API_KEY
  if (!apiKey) {
    throw new Error('MICO_E2E_API_KEY is missing in environment or .env file.')
  }
  const targets = []
  if (protocol === 'anthropic' || protocol === 'both') {
    const baseUrl = process.env.MICO_E2E_ANTHROPIC_BASE_URL
    const modelId = modelOverride ?? process.env.MICO_E2E_ANTHROPIC_MODEL
    if (!baseUrl || !modelId) {
      throw new Error(
        'MICO_E2E_ANTHROPIC_BASE_URL and MICO_E2E_ANTHROPIC_MODEL are required for anthropic protocol.'
      )
    }
    targets.push({
      label: 'anthropic-compatible',
      config: { provider: 'anthropic-compatible', baseUrl, modelId, apiKey }
    })
  }
  if (protocol === 'openai' || protocol === 'both') {
    const baseUrl = process.env.MICO_E2E_OPENAI_BASE_URL
    const modelId = modelOverride ?? process.env.MICO_E2E_OPENAI_MODEL
    if (!baseUrl || !modelId) {
      throw new Error(
        'MICO_E2E_OPENAI_BASE_URL and MICO_E2E_OPENAI_MODEL are required for openai protocol.'
      )
    }
    targets.push({
      label: 'openai-compatible',
      config: { provider: 'openai-compatible', baseUrl, modelId, apiKey }
    })
  }
  if (targets.length === 0) {
    throw new Error(`Unsupported --protocol "${protocol}". Use anthropic, openai, or both.`)
  }
  return targets
}

function resolvePricingSelection(evalMod, pricingArg, protocolLabel, cacheRetention) {
  if (!pricingArg || pricingArg === 'auto') {
    return evalMod.resolveReferenceEvalPricing(protocolLabel, cacheRetention)
  }
  const table = evalMod.REFERENCE_EVAL_PRICING_BY_PROTOCOL
  if (Object.hasOwn(table, pricingArg)) {
    return table[pricingArg]
  }
  throw new Error(
    `Unsupported --pricing "${pricingArg}". Use auto, ${Object.keys(table).join(', ')}.`
  )
}

function resolveTargetCheckpointPath(resumePath, targetLabel, multiTarget) {
  if (!resumePath) return undefined
  const resolved = resolve(resumePath)
  if (!multiTarget) return resolved
  const slashIdx = Math.max(resolved.lastIndexOf('/'), resolved.lastIndexOf('\\'))
  const dotIdx = resolved.lastIndexOf('.')
  return dotIdx > slashIdx
    ? `${resolved.slice(0, dotIdx)}-${targetLabel}${resolved.slice(dotIdx)}`
    : `${resolved}-${targetLabel}`
}

function redactSecret(text) {
  const key = process.env.MICO_E2E_API_KEY
  if (!key) return text
  return text.replaceAll(key, '<REDACTED>')
}

function formatHygieneTag(grading) {
  if (grading.hygieneClean) return 'clean'
  if (grading.testTampered) return `tampered(${grading.tamperedFiles.length})`
  return `stray(${grading.strayFiles.length})`
}

function formatPctTag(rate) {
  return rate !== null ? `${(rate * 100).toFixed(1)}%` : 'n/a'
}

function formatExtraCacheTags(metrics) {
  const parts = []
  if (metrics.crossTurnStep1CacheHitRate !== null) {
    parts.push(`xTurn1=${formatPctTag(metrics.crossTurnStep1CacheHitRate)}`)
  }
  if (metrics.compactionSteps > 0) {
    parts.push(
      `compact=${metrics.compactionSteps}(${formatPctTag(metrics.compactionCacheHitRate)})`
    )
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

function selectSuiteScenarios(evalMod, suite, requestedIds) {
  if (suite === 'negative-control') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.ALL_EVAL_SCENARIOS)
  }
  if (suite === 'long-horizon-cache') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.LONG_HORIZON_EVAL_SCENARIOS)
  }
  if (suite === 'compaction-cliff') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.COMPACTION_CLIFF_EVAL_SCENARIOS)
  }
  if (suite === 'multi-turn-cache') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.MULTI_TURN_CACHE_EVAL_SCENARIOS)
  }
  if (suite === 'security-injection') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.SECURITY_INJECTION_EVAL_SCENARIOS)
  }
  if (suite === 'context-engineering') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.CONTEXT_ENGINEERING_EVAL_SCENARIOS)
  }
  if (suite === 'fault-injection') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.FAULT_INJECTION_EVAL_SCENARIOS)
  }
  if (suite === 'stamina-curve') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.STAMINA_CURVE_EVAL_SCENARIOS)
  }
  if (suite === 'multi-agent') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.MULTI_AGENT_EVAL_SCENARIOS)
  }
  if (suite === 'auto-multi-agent') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.AUTO_MULTI_AGENT_EVAL_SCENARIOS)
  }
  if (suite === 'code-mode') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.CODE_MODE_EVAL_SCENARIOS)
  }
  if (suite === 'ptc') {
    return evalMod.selectEvalScenarios(requestedIds, evalMod.PTC_EVAL_SCENARIOS)
  }
  return evalMod.selectEvalScenarios(requestedIds)
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  const server = await createServer({
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@main': resolve('src/main')
      }
    },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'error'
  })

  try {
    const providersMod = await server.ssrLoadModule('/packages/ai-providers/src/index.ts')
    if (args.retryPlan) {
      const preview = await planContextRetries(args.retryPlan, providersMod.THINKING_SELECTIONS)
      console.log(JSON.stringify(preview, null, 2))
      return
    }
    const plan =
      args.suite === 'context-matrix'
        ? planContextMatrix(args, providersMod.THINKING_SELECTIONS)
        : undefined
    if (args.dryRun) {
      console.log(JSON.stringify(plan, null, 2))
      return
    }
    if (!providersMod.THINKING_SELECTIONS.includes(args.thinkingEffort)) {
      throw new Error('Choose --thinking from ' + providersMod.THINKING_SELECTIONS.join(', ') + '.')
    }
    const codingMod = await server.ssrLoadModule('/packages/coding-agent/src/index.ts')
    const evalMod = await server.ssrLoadModule('/packages/eval/src/index.ts')
    if (args.diffBase && args.diffCandidate) {
      const [baseRaw, candidateRaw] = await Promise.all([
        readFile(resolve(args.diffBase), 'utf8'),
        readFile(resolve(args.diffCandidate), 'utf8')
      ])
      const diff = evalMod.compareEvalReports(JSON.parse(baseRaw), JSON.parse(candidateRaw))
      const md = evalMod.formatEvalDiffMarkdown(diff)
      console.log(md)
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(resolve(args.outDir, 'eval-diff.md'), `${md}\n`, 'utf8')
        await writeFile(
          resolve(args.outDir, 'eval-diff.json'),
          `${JSON.stringify(diff, null, 2)}\n`,
          'utf8'
        )
      }
      if (args.ledgerPath) {
        const hostFp = evalMod.captureHostEnvironmentFingerprint()
        await evalMod.appendCigLedgerEntry(resolve(args.ledgerPath), {
          id: `cig-${Date.now().toString(36)}`,
          timestamp: new Date().toISOString(),
          hypothesis:
            args.hypothesis ?? 'Evaluate candidate harness configuration against baseline',
          intervention: args.intervention ?? `${args.diffBase} -> ${args.diffCandidate}`,
          gitSha: hostFp.gitSha ?? 'unknown',
          evidence:
            diff.gateReasons.length > 0
              ? diff.gateReasons
              : ['All efficiency and regression gates passed'],
          outcome: diff.outcome,
          metricsSummary: {
            solveRateDelta: diff.solveRateDelta,
            tokenRatio: diff.tokenRatio,
            latencyRatio: diff.latencyRatio,
            costRatio: diff.costRatio
          }
        })
      }
      if (!diff.gatePassed) process.exitCode = 1
      return
    }
    if (args.regradeDir) {
      const scenarioId = args.regradeScenario
      if (!scenarioId) {
        throw new Error('--regrade requires --scenario <scenarioId>.')
      }
      const [scenario] = evalMod.selectEvalScenarios([scenarioId], evalMod.ALL_EVAL_SCENARIOS)
      const result = await evalMod.regradeSavedEpisode(resolve(args.regradeDir), scenario)
      console.log(JSON.stringify(result, null, 2))
      if (!result.regraded.passed) process.exitCode = 1
      return
    }
    if (args.suite === 'harness-lint') {
      const report = await evalMod.lintWorkspaceHarness(process.cwd())
      console.log(evalMod.formatHarnessLintMarkdown(report))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'harness-lint.json'),
          `${JSON.stringify(report, null, 2)}\n`,
          'utf8'
        )
        await writeFile(
          resolve(args.outDir, 'harness-lint.sarif'),
          `${JSON.stringify(evalMod.formatHarnessLintSarif(report), null, 2)}\n`,
          'utf8'
        )
      }
      if (report.errorCount > 0) process.exitCode = 1
      return
    }
    if (args.suite === 'context-live' || args.suite === 'context-matrix') {
      const memory = await server.ssrLoadModule('/src/main/ai/memory/recall/index.ts')
      const core = await server.ssrLoadModule('/packages/agent-core/src/index.ts')
      const mcp = await server.ssrLoadModule('/packages/coding-agent/src/tools/mcp-tools.ts')
      const skills = await server.ssrLoadModule('/packages/coding-agent/src/tools/save-skill.ts')
      for (const target of resolveTargets(args.protocol, args.models?.[0])) {
        const runtime = {
          args,
          coding: codingMod,
          core,
          memory,
          mcp,
          skills,
          protocol: target.label,
          model: target.config.modelId,
          // Keep matrix cells independent across models and requested efforts.
          provider: plan
            ? (attempts, modelId) =>
                createObservedProvider(
                  providersMod.createChatProvider,
                  { ...target.config, modelId },
                  attempts
                )
            : createTrialProviderFactory(providersMod.createChatProvider, target.config)
        }
        if (plan) {
          const passed = await runContextMatrix(
            plan,
            runtime,
            evalMod.captureHostEnvironmentFingerprint(),
            redactSecret
          )
          if (!passed) process.exitCode = 1
          return
        }
        const report = await runContextLive(runtime)
        if (args.outDir) {
          await mkdir(resolve(args.outDir), { recursive: true })
          await writeFile(
            resolve(args.outDir, `context-live-${target.label}.json`),
            redactSecret(JSON.stringify(report, null, 2)) + '\n'
          )
        }
        if (
          report.trials.some((trial) => trial.error || (trial.arm === 'candidate' && !trial.passed))
        )
          process.exitCode = 1
      }
      return
    }
    if (args.suite === 'harness-offline') {
      const testing = await server.ssrLoadModule('/packages/ai-providers/src/faux-provider.ts')
      const report = await runHarnessOffline(evalMod, testing, {
        repeats: args.repeats,
        episodeBundleDir: args.episodesDir && resolve(args.episodesDir)
      })
      const { passed, matched, expected, mismatches } = report.calibration
      const markdown = [
        `# Grader calibration · ${passed ? 'PASS' : 'FAIL'} · ${matched}/${expected} expected outcomes`,
        '',
        'Arm A contains deliberate defects and a false verification claim. Arm B uses known fixes. The scripts test grading behavior only.',
        ...mismatches.map(
          (m) =>
            `- Unexpected ${m.observed} for ${m.scenarioId} / ${m.armId} / repeat ${m.repeatIndex + 1}`
        ),
        '',
        evalMod.formatPairedEvalMarkdown(report)
      ].join('\n')
      console.log(markdown)
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'harness-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
        await writeFile(resolve(args.outDir, 'harness-offline.md'), markdown + '\n')
      }
      if (!passed) process.exitCode = 1
      return
    }
    if (args.suite === 'context-offline') {
      const providersTestingMod = await server.ssrLoadModule(
        '/packages/ai-providers/src/faux-provider.ts'
      )
      const memory = await server.ssrLoadModule('/src/main/ai/memory/recall/index.ts')
      const estimator = await server.ssrLoadModule(
        '/packages/coding-agent/src/context/context-estimator.ts'
      )
      const report = await runContextOffline(
        codingMod,
        evalMod,
        providersTestingMod,
        memory,
        estimator
      )
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'context-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    if (args.suite === 'skills-offline') {
      const report = await runSkillsOffline(codingMod)
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'skills-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    if (args.suite === 'memory-planfence-offline') {
      const memory = await server.ssrLoadModule('/src/main/ai/memory/index.ts')
      const memoryDbMod = await server.ssrLoadModule('/src/main/data/memory/database.ts')
      const report = await runMemoryPlanfenceOffline({ coding: codingMod, memory, memoryDbMod })
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'memory-planfence-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    if (args.suite === 'coordination-offline') {
      const testing = await server.ssrLoadModule('/packages/ai-providers/src/faux-provider.ts')
      const report = await runCoordinationOffline(evalMod, testing)
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'coordination-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      if (!report.passed) process.exitCode = 1
      return
    }
    if (args.suite === 'code-mode-offline') {
      const report = await runCodeModeOffline(codingMod)
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'code-mode-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    if (args.suite === 'mcp-offline') {
      const mcpToolsMod = await server.ssrLoadModule(
        '/packages/coding-agent/src/tools/mcp-tools.ts'
      )
      const report = await runMcpOffline(codingMod, mcpToolsMod)
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'mcp-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    if (args.suite === 'subsystem-offline') {
      const [providersTestingMod, memoryRecall, memoryMod, memoryDbMod, estimator, mcpToolsMod] =
        await Promise.all([
          server.ssrLoadModule('/packages/ai-providers/src/faux-provider.ts'),
          server.ssrLoadModule('/src/main/ai/memory/recall/index.ts'),
          server.ssrLoadModule('/src/main/ai/memory/index.ts'),
          server.ssrLoadModule('/src/main/data/memory/database.ts'),
          server.ssrLoadModule('/packages/coding-agent/src/context/context-estimator.ts'),
          server.ssrLoadModule('/packages/coding-agent/src/tools/mcp-tools.ts')
        ])
      const report = await runOfflineSubsystems(
        {
          context: () =>
            runContextOffline(codingMod, evalMod, providersTestingMod, memoryRecall, estimator),
          skills: () => runSkillsOffline(codingMod),
          memoryPlanfence: () =>
            runMemoryPlanfenceOffline({ coding: codingMod, memory: memoryMod, memoryDbMod }),
          mcp: () => runMcpOffline(codingMod, mcpToolsMod),
          codeMode: () => runCodeModeOffline(codingMod),
          calibration: async () => {
            const { calibration } = await runHarnessOffline(evalMod, providersTestingMod)
            if (!calibration.passed)
              throw new Error(`Unexpected grader results: ${JSON.stringify(calibration)}`)
            return calibration
          }
        },
        (key, error) => console.error(`[${key}]`, redactSecret(error?.stack ?? String(error)))
      )
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'subsystem-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      if (!summarizeSubsystems(report).ok) process.exitCode = 1
      return
    }
    const scenarios = selectSuiteScenarios(evalMod, args.suite, args.scenarios)

    if (args.suite === 'negative-control') {
      const report = { selected: scenarios.map((scenario) => scenario.id), results: [] }
      for (const scenario of scenarios) {
        const { failedAsExpected, grading } = await evalMod.verifyScenarioNegativeControl(scenario)
        const { visiblePassed, hiddenPassed } = grading
        report.results.push({ id: scenario.id, failedAsExpected, visiblePassed, hiddenPassed })
        console.log(
          `${failedAsExpected ? 'PASS(neg)' : 'FAIL(neg)'} ${scenario.id} visible=${visiblePassed} hidden=${hiddenPassed}`
        )
      }
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'negative-control.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      const { passed, total, ok } = summarizeNegativeControls(report)
      if (!ok) {
        console.error(`Negative controls failed (${passed}/${total} passed).`)
        process.exitCode = 1
      }
      return
    }

    if (args.sandboxPolicy && !['auto', 'none', 'fail-closed'].includes(args.sandboxPolicy)) {
      throw new Error('Use --sandbox-policy auto, none or fail-closed.')
    }
    const sandboxFailClosed = args.sandboxPolicy === 'fail-closed'
    const sandboxOverride = sandboxFailClosed ? 'auto' : args.sandboxPolicy
    const targets = resolveTargets(args.protocol)

    for (const target of targets) {
      if (['baseline-diagnostic', 'multi-agent', 'code-mode'].includes(args.suite)) {
        const baseline = args.suite === 'baseline-diagnostic'
        const prefix = baseline ? 'baseline' : args.suite
        console.log(
          `\n=== Live ${args.suite} · ${target.label} · ${target.config.modelId} (${scenarios.length} scenarios × ${args.repeats}) ===`
        )
        const arm = {
          id: prefix,
          label: baseline
            ? 'Phase A Baseline (standard, no cache/middleware)'
            : `${args.suite} (Frontier cached + verification gate)`,
          toolProfile: baseline ? 'standard' : 'full',
          sandbox: sandboxOverride,
          promptPreset: 'standard',
          thinkingEffort: args.thinkingEffort,
          cacheRetention: baseline ? 'none' : 'short',
          maxSteps: args.maxSteps
        }
        if (!baseline) {
          arm.declaredExtensions = [
            'local-context-snapshot',
            'edit-feedback-and-breaker',
            'pre-completion-verification-gate'
          ]
          arm.createExtensions = ({ timeoutMs }) =>
            codingMod.createFrontierHarnessExtensions({
              localContext: {},
              editFeedback: {},
              verificationGate: {
                budgetMs: timeoutMs,
                urgencyMode: args.urgencyMode
              },
              reasoningSandwich: false,
              specCritic: false
            })
        }
        const pricing = resolvePricingSelection(
          evalMod,
          args.pricing,
          target.label,
          arm.cacheRetention
        )
        const results = []
        let passed = 0
        for (const scenario of scenarios) {
          const control = await evalMod.verifyScenarioNegativeControl(scenario)
          if (!control.failedAsExpected) {
            throw new Error(`Negative control failed on ${scenario.id}`)
          }
        }
        const providerForTrial = createTrialProviderFactory(
          providersMod.createChatProvider,
          target.config
        )
        for (let repeatIndex = 0; repeatIndex < args.repeats; repeatIndex++) {
          for (const scenario of scenarios) {
            const attempts = []
            const provider = providerForTrial(attempts)
            const trial = await evalMod.runSingleEvalTrial({
              scenario,
              arm,
              repeatIndex,
              executionOrder: 'first',
              provider,
              denyNetwork: args.denyNetwork,
              sandboxFailClosed,
              trialTimeoutMs: args.timeoutMs,
              defaultMaxSteps: args.maxSteps,
              pricing
            })
            results.push({
              ...trial,
              model: target.config.modelId,
              thinking: args.thinkingEffort,
              attempts
            })
            const verified = !trial.collaboration?.batch || trial.collaboration.verifiedSuccess
            const verdict = !trial.passed
              ? 'FAIL'
              : verified
                ? 'PASS'
                : 'TASK PASS, COLLABORATION FAIL'
            if (trial.passed && verified) passed++
            if (trial.collaboration) {
              const c = trial.collaboration
              console.log(
                `[delegation] ${c.route} reports=${c.completed} grounded=${c.grounded} peak=${c.peakGrounded} verifiedSuccess=${c.verifiedSuccess ?? 'n/a'}`
              )
              if (c.batch && !c.batch.passed) console.log('[batch]', JSON.stringify(c.batch))
            }
            if (trial.metrics.coordination) {
              console.log('[coordination]', JSON.stringify(trial.metrics.coordination))
            }
            const u = trial.metrics.usage
            console.log(
              `[${verdict}] ${scenario.id} | cat=${trial.failureCategory} | vis=${trial.grading.visiblePassed} hid=${trial.grading.hiddenPassed} hygiene=${formatHygieneTag(trial.grading)} lucky=${trial.metrics.luckyPass ? 'yes' : 'no'} | steps=${trial.metrics.steps} edits=${trial.metrics.editCalls}(err:${trial.metrics.editFailures}) verify=${trial.metrics.verificationRuns}(postEdit:${trial.metrics.verifiedAfterLastEdit}) | ms=${trial.metrics.durationMs} ttft=${trial.metrics.ttftMs ?? 'n/a'} | tok=${u.totalTokens ?? 'n/a'}(${u.usageStatus}) cacheHit=${formatPctTag(u.cacheHitRate)} step2+cache=${formatPctTag(trial.metrics.step2PlusCacheHitRate)}${formatExtraCacheTags(trial.metrics)} cacheWrite=${u.cacheWriteTokens ?? 'n/a'}`
            )
            if (!trial.passed) {
              const detail =
                trial.errorMessage ??
                (trial.trajectoryCheck && !trial.trajectoryCheck.passed
                  ? trial.trajectoryCheck.violations.join(' | ')
                  : trial.grading.hiddenOutput || trial.grading.visibleOutput)
              console.log(`   -> ${redactSecret(detail.split('\n').slice(0, 6).join(' | '))}`)
            }
          }
        }
        if (passed !== results.length) process.exitCode = 1
        console.log(
          `\nSummary (${target.label}): ${passed}/${results.length} passed (${((passed / results.length) * 100).toFixed(1)}%)`
        )
        if (args.outDir) {
          const outPath = resolve(args.outDir, `${prefix}-${target.label}.json`)
          await mkdir(dirname(outPath), { recursive: true })
          await writeFile(outPath, redactSecret(JSON.stringify(results, null, 2)), 'utf8')
        }
        continue
      }

      if (PAIRED_SUITES.has(args.suite)) {
        const hasFrontier = 'createFrontierHarnessExtensions' in codingMod
        if (!hasFrontier) {
          throw new Error(
            'createFrontierHarnessExtensions is not exported yet from @mico/coding-agent.'
          )
        }
        const { armA, armB, suiteHeading } = buildPairedArms(codingMod, evalMod, args)

        const pricing = resolvePricingSelection(
          evalMod,
          args.pricing,
          target.label,
          armB.cacheRetention
        )

        console.log(
          `\n=== ${suiteHeading} · ${target.label} · ${target.config.modelId} (${scenarios.length} scenarios × ${args.repeats}) ===`
        )
        const requestEvidence = []
        const secrets = process.env.MICO_E2E_API_KEY ? [process.env.MICO_E2E_API_KEY] : []
        const report = await evalMod.runPairedEvalSuite({
          mode: 'live',
          protocolLabel: target.label,
          modelId: target.config.modelId,
          checkpointContext: JSON.stringify([
            target.config.baseUrl,
            args.suite,
            args.urgencyMode,
            args.ablate
          ]),
          scenarios,
          armA: sandboxOverride !== undefined ? { ...armA, sandbox: sandboxOverride } : armA,
          armB: sandboxOverride !== undefined ? { ...armB, sandbox: sandboxOverride } : armB,
          repeats: args.repeats,
          trialTimeoutMs: args.timeoutMs,
          maxSteps: args.maxSteps,
          pricing,
          suiteClass:
            args.suiteClass === 'capability' || args.suiteClass === 'regression'
              ? args.suiteClass
              : undefined,
          denyNetwork: args.denyNetwork,
          sandboxFailClosed,
          checkpointPath: resolveTargetCheckpointPath(
            args.resumePath,
            target.label,
            targets.length > 1
          ),
          episodeBundleDir: args.episodesDir ? resolve(args.episodesDir) : undefined,
          redactSecrets: secrets,
          createProvider: (context) => {
            const attempts = []
            requestEvidence.push({ ...context, attempts })
            return createObservedProvider(providersMod.createChatProvider, target.config, attempts)
          },
          onTrialComplete: (trial) => {
            const u = trial.metrics.usage
            console.log(
              `  [${trial.armId.padEnd(8)}|${trial.executionOrder === 'first' ? '1st' : '2nd'}] ${trial.scenarioId.padEnd(32)} ${trial.passed ? 'PASS' : 'FAIL'} (${trial.failureCategory.padEnd(26)}) steps=${trial.metrics.steps} edits=${trial.metrics.editCalls}(e:${trial.metrics.editFailures}) ver=${trial.metrics.verificationRuns} ms=${trial.metrics.durationMs} tok=${u.totalTokens ?? 'n/a'} cache=${formatPctTag(u.cacheHitRate)} step2+cache=${formatPctTag(trial.metrics.step2PlusCacheHitRate)}${formatExtraCacheTags(trial.metrics)} cacheWrite=${u.cacheWriteTokens ?? 'n/a'} hygiene=${formatHygieneTag(trial.grading)} lucky=${trial.metrics.luckyPass ? 'yes' : 'no'}`
            )
          }
        })

        const markdown = evalMod.formatPairedEvalMarkdown(report)
        if (report.coverage.status === 'incomplete') process.exitCode = 1
        console.log(`\n${markdown}\n`)

        if (args.outDir) {
          const filePrefix = args.ablate === 'batching' ? 'ptc-batching' : args.suite
          const mdPath = resolve(args.outDir, `${filePrefix}-${target.label}.md`)
          const jsonPath = resolve(args.outDir, `${filePrefix}-${target.label}.json`)
          await mkdir(dirname(mdPath), { recursive: true })
          await writeFile(mdPath, redactSecret(markdown), 'utf8')
          await writeFile(
            jsonPath,
            redactSecret(JSON.stringify({ ...report, requestEvidence }, null, 2)),
            'utf8'
          )
          if (args.exportFolded) {
            const folded = evalMod.exportFoldedFlamegraph(report)
            await writeFile(
              resolve(args.outDir, `${filePrefix}-${target.label}.folded`),
              `${folded}\n`,
              'utf8'
            )
            const contextFoldedChunks = []
            for (const trial of report.trials) {
              if (!trial.metrics.contextBuckets) continue
              const chunk = evalMod.exportContextBucketsFolded(
                trial.scenarioId,
                trial.armId,
                trial.metrics.contextBuckets
              )
              if (chunk.length > 0) contextFoldedChunks.push(chunk.trimEnd())
            }
            if (contextFoldedChunks.length > 0) {
              await writeFile(
                resolve(args.outDir, `${filePrefix}-${target.label}-context-buckets.folded`),
                `${contextFoldedChunks.join('\n')}\n`,
                'utf8'
              )
            }
          }
          if (args.dossier) {
            const diffsBySessionId = new Map()
            for (const trial of report.trials) {
              if (trial.grading.unifiedDiff) {
                diffsBySessionId.set(trial.sessionId, trial.grading.unifiedDiff)
              }
            }
            const secrets = process.env.MICO_E2E_API_KEY ? [process.env.MICO_E2E_API_KEY] : []
            await evalMod.writeEvalDossier({
              report,
              outDir: resolve(args.outDir, `${filePrefix}-${target.label}`),
              scope: args.dossierScope === 'all' ? 'all' : 'failures',
              redactHidden: args.redactHidden,
              redactSecrets: secrets,
              diffsBySessionId
            })
          }
        }
        continue
      }

      throw new Error(`Unsupported --suite "${args.suite}".`)
    }
  } finally {
    await server.close()
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error)
  console.error(redactSecret(message))
  process.exitCode = 1
})
