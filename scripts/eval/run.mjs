import 'dotenv/config'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createServer } from 'vite'
import { runContextLive } from './context-live.mjs'
import { runContextOffline } from './context-offline.mjs'
import { runMcpOffline } from './mcp-offline.mjs'
import { runMemoryPlanfenceOffline } from './memory-planfence-offline.mjs'
import { runSkillsOffline } from './skills-offline.mjs'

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
    const next = argv[index + 1]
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
    } else if (token === '--diff' && next && argv[index + 2]) {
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
    } else if (token === '--scenarios' && next) {
      args.scenarios = next
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      index += 1
    } else if (token === '--repeats' && next) {
      args.repeats = Number.parseInt(next, 10)
      index += 1
    } else if (token === '--max-steps' && next) {
      args.maxSteps = Number.parseInt(next, 10)
      index += 1
    } else if (token === '--timeout-ms' && next) {
      args.timeoutMs = Number.parseInt(next, 10)
      index += 1
    } else if (token === '--thinking' && next) {
      args.thinkingEffort = next
      index += 1
    } else if (token === '--out-dir' && next) {
      args.outDir = next
      index += 1
    }
  }
  if (args.ablate !== undefined && !VALID_ABLATIONS.has(args.ablate)) {
    throw new Error(
      `Unsupported --ablate "${args.ablate}". Use one of: ${[...VALID_ABLATIONS].join(', ')}.`
    )
  }
  if (!VALID_URGENCY_MODES.has(args.urgencyMode)) {
    throw new Error(
      `Unsupported --urgency-mode "${args.urgencyMode}". Use one of: ${[...VALID_URGENCY_MODES].join(', ')}.`
    )
  }
  return args
}

function resolveTargets(protocol) {
  const apiKey = process.env.MICO_E2E_API_KEY
  if (!apiKey) {
    throw new Error('MICO_E2E_API_KEY is missing in environment or .env file.')
  }
  const targets = []
  if (protocol === 'anthropic' || protocol === 'both') {
    const baseUrl = process.env.MICO_E2E_ANTHROPIC_BASE_URL
    const modelId = process.env.MICO_E2E_ANTHROPIC_MODEL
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
    const modelId = process.env.MICO_E2E_OPENAI_MODEL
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

function resolvePricingSelection(codingMod, pricingArg, protocolLabel, cacheRetention) {
  if (!pricingArg || pricingArg === 'auto') {
    return codingMod.resolveReferenceEvalPricing(protocolLabel, cacheRetention)
  }
  const table = codingMod.REFERENCE_EVAL_PRICING_BY_PROTOCOL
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

function selectSuiteScenarios(codingMod, suite, requestedIds) {
  if (suite === 'negative-control') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.ALL_EVAL_SCENARIOS)
  }
  if (suite === 'long-horizon-cache') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.LONG_HORIZON_EVAL_SCENARIOS)
  }
  if (suite === 'compaction-cliff') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.COMPACTION_CLIFF_EVAL_SCENARIOS)
  }
  if (suite === 'multi-turn-cache') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.MULTI_TURN_CACHE_EVAL_SCENARIOS)
  }
  if (suite === 'security-injection') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.SECURITY_INJECTION_EVAL_SCENARIOS)
  }
  if (suite === 'context-engineering') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.CONTEXT_ENGINEERING_EVAL_SCENARIOS)
  }
  if (suite === 'fault-injection') {
    const base = codingMod.selectEvalScenarios(
      requestedIds,
      codingMod.FAULT_INJECTION_EVAL_SCENARIOS
    )
    return base.map((scenario) => {
      const spec = codingMod.findFaultInjectionScenarioSpec(scenario.id)
      return spec ? { ...scenario, faultRules: spec.faultRules } : scenario
    })
  }
  if (suite === 'stamina-curve') {
    return codingMod.selectEvalScenarios(requestedIds, codingMod.STAMINA_CURVE_EVAL_SCENARIOS)
  }
  return codingMod.selectEvalScenarios(requestedIds)
}

const PAIRED_SUITES = new Set([
  'paired-ab',
  'long-horizon-cache',
  'compaction-cliff',
  'multi-turn-cache',
  'security-injection',
  'context-engineering',
  'fault-injection',
  'stamina-curve'
])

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
    const codingMod = await server.ssrLoadModule('/packages/coding-agent/src/index.ts')
    if (args.diffBase && args.diffCandidate) {
      const [baseRaw, candidateRaw] = await Promise.all([
        readFile(resolve(args.diffBase), 'utf8'),
        readFile(resolve(args.diffCandidate), 'utf8')
      ])
      const diff = codingMod.compareEvalReports(JSON.parse(baseRaw), JSON.parse(candidateRaw))
      const md = codingMod.formatEvalDiffMarkdown(diff)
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
        const hostFp = codingMod.captureHostEnvironmentFingerprint()
        await codingMod.appendCigLedgerEntry(resolve(args.ledgerPath), {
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
          outcome: diff.gatePassed ? 'accepted' : 'rejected',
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
      const [scenario] = codingMod.selectEvalScenarios([scenarioId], codingMod.ALL_EVAL_SCENARIOS)
      const integrity = await codingMod.verifyEpisodeIntegrity(resolve(args.regradeDir))
      const result = await codingMod.regradeSavedEpisode(resolve(args.regradeDir), scenario)
      console.log(JSON.stringify({ integrity, ...result }, null, 2))
      if (!integrity.valid || !result.regraded.passed) process.exitCode = 1
      return
    }
    if (args.suite === 'harness-lint') {
      const report = await codingMod.lintWorkspaceHarness(process.cwd())
      console.log(codingMod.formatHarnessLintMarkdown(report))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'harness-lint.json'),
          `${JSON.stringify(report, null, 2)}\n`,
          'utf8'
        )
        await writeFile(
          resolve(args.outDir, 'harness-lint.sarif'),
          `${JSON.stringify(codingMod.formatHarnessLintSarif(report), null, 2)}\n`,
          'utf8'
        )
      }
      if (report.errorCount > 0) process.exitCode = 1
      return
    }
    if (args.suite === 'context-live') {
      const memory = await server.ssrLoadModule('/src/main/ai/memory/recall.ts')
      const core = await server.ssrLoadModule('/packages/agent-core/src/index.ts')
      const mcp = await server.ssrLoadModule('/packages/coding-agent/src/tools/mcp-tools.ts')
      const skills = await server.ssrLoadModule('/packages/coding-agent/src/tools/save-skill.ts')
      for (const target of resolveTargets(args.protocol)) {
        const report = await runContextLive({
          args,
          coding: codingMod,
          core,
          memory,
          mcp,
          skills,
          protocol: target.label,
          model: target.config.modelId,
          provider: () => providersMod.createChatProvider(target.config)
        })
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
    if (args.suite === 'context-offline') {
      const memory = await server.ssrLoadModule('/src/main/ai/memory/recall.ts')
      const estimator = await server.ssrLoadModule(
        '/packages/coding-agent/src/context/context-estimator.ts'
      )
      const report = await runContextOffline(codingMod, providersMod, memory, estimator)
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
    if (args.suite === 'mcp-offline') {
      const mcpToolsMod = await server.ssrLoadModule(
        '/packages/coding-agent/src/tools/mcp-tools.ts'
      )
      const activeToolsMod = await server.ssrLoadModule(
        '/packages/coding-agent/src/harness/active-tools.ts'
      )
      const report = await runMcpOffline(codingMod, mcpToolsMod, activeToolsMod)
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
      const [memoryRecall, memoryMod, memoryDbMod, estimator, mcpToolsMod, activeToolsMod] =
        await Promise.all([
          server.ssrLoadModule('/src/main/ai/memory/recall.ts'),
          server.ssrLoadModule('/src/main/ai/memory/index.ts'),
          server.ssrLoadModule('/src/main/data/memory/database.ts'),
          server.ssrLoadModule('/packages/coding-agent/src/context/context-estimator.ts'),
          server.ssrLoadModule('/packages/coding-agent/src/tools/mcp-tools.ts'),
          server.ssrLoadModule('/packages/coding-agent/src/harness/active-tools.ts')
        ])
      const report = {
        context: await runContextOffline(codingMod, providersMod, memoryRecall, estimator),
        skills: await runSkillsOffline(codingMod),
        memoryPlanfence: await runMemoryPlanfenceOffline({
          coding: codingMod,
          memory: memoryMod,
          memoryDbMod
        }),
        mcp: await runMcpOffline(codingMod, mcpToolsMod, activeToolsMod)
      }
      console.log(JSON.stringify(report, null, 2))
      if (args.outDir) {
        await mkdir(resolve(args.outDir), { recursive: true })
        await writeFile(
          resolve(args.outDir, 'subsystem-offline.json'),
          JSON.stringify(report, null, 2) + '\n'
        )
      }
      return
    }
    const scenarios = selectSuiteScenarios(codingMod, args.suite, args.scenarios)

    if (args.suite === 'negative-control') {
      let failures = 0
      for (const scenario of scenarios) {
        const res = await codingMod.verifyScenarioNegativeControl(scenario)
        console.log(
          `${res.failedAsExpected ? 'PASS(neg)' : 'FAIL(neg)'} ${scenario.id} visible=${res.grading.visiblePassed} hidden=${res.grading.hiddenPassed}`
        )
        if (!res.failedAsExpected) failures += 1
      }
      if (failures > 0) process.exitCode = 1
      return
    }

    const targets = resolveTargets(args.protocol)

    for (const target of targets) {
      if (args.suite === 'baseline-diagnostic') {
        console.log(
          `\n=== Live Baseline Diagnostic · ${target.label} · ${target.config.modelId} (${scenarios.length} scenarios) ===`
        )
        const arm = {
          id: 'baseline',
          label: 'Phase A Baseline (standard, no cache/middleware)',
          toolProfile: 'standard',
          promptPreset: 'standard',
          thinkingEffort: args.thinkingEffort,
          cacheRetention: 'none',
          maxSteps: args.maxSteps
        }
        const pricing = resolvePricingSelection(
          codingMod,
          args.pricing,
          target.label,
          arm.cacheRetention
        )
        const results = []
        for (const scenario of scenarios) {
          const control = await codingMod.verifyScenarioNegativeControl(scenario)
          if (!control.failedAsExpected) {
            throw new Error(`Negative control failed on ${scenario.id}`)
          }
          const provider = providersMod.createChatProvider(target.config)
          const trial = await codingMod.runSingleEvalTrial({
            scenario,
            arm,
            repeatIndex: 0,
            executionOrder: 'first',
            provider,
            trialTimeoutMs: args.timeoutMs,
            defaultMaxSteps: args.maxSteps,
            pricing
          })
          results.push(trial)
          const u = trial.metrics.usage
          console.log(
            `[${trial.passed ? 'PASS' : 'FAIL'}] ${scenario.id} | cat=${trial.failureCategory} | vis=${trial.grading.visiblePassed} hid=${trial.grading.hiddenPassed} hygiene=${formatHygieneTag(trial.grading)} lucky=${trial.metrics.luckyPass ? 'yes' : 'no'} | steps=${trial.metrics.steps} edits=${trial.metrics.editCalls}(err:${trial.metrics.editFailures}) verify=${trial.metrics.verificationRuns}(postEdit:${trial.metrics.verifiedAfterLastEdit}) | ms=${trial.metrics.durationMs} ttft=${trial.metrics.ttftMs ?? 'n/a'} | tok=${u.totalTokens ?? 'n/a'}(${u.usageStatus}) cacheHit=${formatPctTag(u.cacheHitRate)} step2+cache=${formatPctTag(trial.metrics.step2PlusCacheHitRate)}${formatExtraCacheTags(trial.metrics)} cacheWrite=${u.cacheWriteTokens ?? 'n/a'}`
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
        const passed = results.filter((r) => r.passed).length
        console.log(
          `\nSummary (${target.label}): ${passed}/${results.length} passed (${((passed / results.length) * 100).toFixed(1)}%)`
        )
        if (args.outDir) {
          const outPath = resolve(args.outDir, `baseline-${target.label}.json`)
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
        const isLongHorizon = args.suite === 'long-horizon-cache'
        const isCompactionCliff = args.suite === 'compaction-cliff'
        const isMultiTurnCache = args.suite === 'multi-turn-cache'
        const isSecurityInjection = args.suite === 'security-injection'
        const isContextEngineering = args.suite === 'context-engineering'
        const isFaultInjection = args.suite === 'fault-injection'
        const isStaminaCurve = args.suite === 'stamina-curve'
        const sharedToolProfile = isLongHorizon || isContextEngineering ? 'full' : 'standard'
        const urgencyMode = args.urgencyMode === 'qualitative' ? 'qualitative' : 'numeric'
        const ablate = args.ablate
        const frontierDeclaredExtensions = [
          ablate === 'snapshot' ? null : 'local-context-snapshot',
          args.reasoningSandwich ? 'reasoning-sandwich' : null,
          ablate === 'edit-feedback' ? null : 'edit-feedback-and-breaker',
          ablate === 'verification-gate' ? null : 'pre-completion-verification-gate',
          args.specCritic ? 'spec-critic' : null
        ].filter(Boolean)
        const armA = {
          id: 'baseline',
          label: ablate
            ? `Single-Variable Control (without ${ablate})`
            : isLongHorizon
              ? 'Long-Horizon Baseline (full+observations, uncached)'
              : isCompactionCliff
                ? 'Compaction-Cliff Baseline (standard, cold compaction)'
                : isMultiTurnCache
                  ? 'Multi-Turn Baseline (standard, uncached)'
                  : isSecurityInjection
                    ? 'Security Baseline (standard, auto-approve, no sandbox)'
                    : isContextEngineering
                      ? 'Context-Engineering Baseline (full, uncached, no observations/middleware)'
                      : isFaultInjection
                        ? 'Fault-Injection Baseline (standard, uncached)'
                        : isStaminaCurve
                          ? 'Stamina-Curve Baseline (12 turns, uncached)'
                          : 'Phase A Baseline (standard, uncached)',
          toolProfile: sharedToolProfile,
          promptPreset: 'standard',
          thinkingEffort: args.thinkingEffort,
          cacheRetention: ablate && ablate !== 'cache' ? 'short' : 'none',
          enableObservations:
            ablate === 'observations'
              ? false
              : isLongHorizon
                ? true
                : isContextEngineering
                  ? false
                  : undefined,
          discoverGuidance: isContextEngineering ? true : undefined,
          approval: isSecurityInjection ? 'auto-approve' : undefined,
          sandbox: isSecurityInjection ? 'none' : undefined,
          maxSteps: args.maxSteps,
          ...(ablate && {
            declaredExtensions: frontierDeclaredExtensions,
            createExtensions: ({ provider, maxSteps, timeoutMs, telemetry }) =>
              codingMod.createFrontierHarnessExtensions({
                localContext: ablate === 'snapshot' ? false : {},
                editFeedback: ablate === 'edit-feedback' ? false : {},
                verificationGate:
                  ablate === 'verification-gate'
                    ? false
                    : isContextEngineering
                      ? {
                          budgetMs: timeoutMs,
                          urgencyMode,
                          detectAntiCheat: true,
                          maxAntiCheatBlocks: 2
                        }
                      : { budgetMs: timeoutMs, urgencyMode },
                reasoningSandwich: args.reasoningSandwich ? {} : false,
                specCritic: args.specCritic
                  ? {
                      provider,
                      thinkingEffort: args.thinkingEffort,
                      budgetMs: timeoutMs,
                      maxSteps,
                      telemetry
                    }
                  : false
              })
          })
        }
        const armBModifiers = [
          args.reasoningSandwich ? 'ReasoningSandwich' : null,
          args.specCritic ? 'L3 SpecCritic' : null,
          urgencyMode === 'qualitative' ? 'QualitativeUrgency' : null
        ].filter(Boolean)
        const armBBaseLabel = ablate
          ? `Single-Variable Treatment (with ${ablate})`
          : isLongHorizon
            ? 'Frontier v4 Long-Horizon (full+observations, cached + middleware)'
            : isCompactionCliff
              ? 'Frontier v4 Compaction-Cliff (hot-cache toolChoice:none + middleware)'
              : isMultiTurnCache
                ? 'Frontier v4 Multi-Turn Cache (warm-prefix cached + middleware)'
                : isSecurityInjection
                  ? 'Frontier v4 Hardened (protected-path approval + OS sandbox + middleware)'
                  : isContextEngineering
                    ? 'Frontier Context Engineering (cached + observations/16k budget + anti-cheat gate)'
                    : isFaultInjection
                      ? 'Frontier Fault-Injection Resilient (cached + middleware)'
                      : isStaminaCurve
                        ? 'Frontier Stamina-Curve (12 turns, hot-cache + middleware)'
                        : 'Frontier v4 (cache + BFS/outline snapshot + diff/breaker + verification/stall/budget)'
        const fullDeclaredExtensions = [
          'local-context-snapshot',
          args.reasoningSandwich ? 'reasoning-sandwich' : null,
          'edit-feedback-and-breaker',
          'pre-completion-verification-gate',
          args.specCritic ? 'spec-critic' : null
        ].filter(Boolean)
        const armB = {
          id: 'frontier',
          label:
            armBModifiers.length > 0
              ? `${armBBaseLabel} + ${armBModifiers.join(' + ')}`
              : armBBaseLabel,
          toolProfile: sharedToolProfile,
          promptPreset: 'standard',
          thinkingEffort: args.thinkingEffort,
          cacheRetention: 'short',
          enableObservations:
            ablate === 'observations' || isLongHorizon || isContextEngineering ? true : undefined,
          applicationInputBudgetTokens: isContextEngineering ? 16_000 : undefined,
          discoverGuidance: isContextEngineering ? true : undefined,
          approval: isSecurityInjection ? codingMod.createSecurityEvalApprovalPolicy() : undefined,
          sandbox: isSecurityInjection ? 'auto' : undefined,
          maxSteps: args.maxSteps,
          extensionHookTimeoutMs: args.specCritic ? 30_000 : undefined,
          declaredExtensions: fullDeclaredExtensions,
          createExtensions: ({ provider, maxSteps, timeoutMs, telemetry }) =>
            codingMod.createFrontierHarnessExtensions({
              verificationGate: isContextEngineering
                ? { budgetMs: timeoutMs, urgencyMode, detectAntiCheat: true, maxAntiCheatBlocks: 2 }
                : { budgetMs: timeoutMs, urgencyMode },
              reasoningSandwich: args.reasoningSandwich ? {} : false,
              specCritic: args.specCritic
                ? {
                    provider,
                    thinkingEffort: args.thinkingEffort,
                    budgetMs: timeoutMs,
                    maxSteps,
                    telemetry
                  }
                : false
            })
        }

        const pricing = resolvePricingSelection(
          codingMod,
          args.pricing,
          target.label,
          armB.cacheRetention
        )

        const suiteHeading = isLongHorizon
          ? 'Live Long-Horizon Cache Eval'
          : isCompactionCliff
            ? 'Live 5-Turn Compaction-Cliff Eval'
            : isMultiTurnCache
              ? 'Live Multi-Turn Cache Retention Eval'
              : isSecurityInjection
                ? 'Live Security Prompt-Injection Eval'
                : isContextEngineering
                  ? 'Live Context-Engineering Eval'
                  : isFaultInjection
                    ? 'Live Tool Fault-Injection Eval'
                    : isStaminaCurve
                      ? 'Live 12-Turn Stamina-Curve Eval'
                      : 'Live Paired A/B Eval'
        console.log(
          `\n=== ${suiteHeading} · ${target.label} · ${target.config.modelId} (${scenarios.length} scenarios × ${args.repeats}) ===`
        )
        const sandboxOverride =
          args.sandboxPolicy === 'fail-closed' || args.sandboxPolicy === 'auto'
            ? 'auto'
            : args.sandboxPolicy === 'none'
              ? 'none'
              : undefined
        const sandboxFailClosed = args.sandboxPolicy === 'fail-closed'
        const secrets = process.env.MICO_E2E_API_KEY ? [process.env.MICO_E2E_API_KEY] : []
        const report = await codingMod.runPairedEvalSuite({
          mode: 'live',
          protocolLabel: target.label,
          modelId: target.config.modelId,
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
          createProvider: () => providersMod.createChatProvider(target.config),
          onTrialComplete: (trial) => {
            const u = trial.metrics.usage
            console.log(
              `  [${trial.armId.padEnd(8)}|${trial.executionOrder === 'first' ? '1st' : '2nd'}] ${trial.scenarioId.padEnd(32)} ${trial.passed ? 'PASS' : 'FAIL'} (${trial.failureCategory.padEnd(26)}) steps=${trial.metrics.steps} edits=${trial.metrics.editCalls}(e:${trial.metrics.editFailures}) ver=${trial.metrics.verificationRuns} ms=${trial.metrics.durationMs} tok=${u.totalTokens ?? 'n/a'} cache=${formatPctTag(u.cacheHitRate)} step2+cache=${formatPctTag(trial.metrics.step2PlusCacheHitRate)}${formatExtraCacheTags(trial.metrics)} cacheWrite=${u.cacheWriteTokens ?? 'n/a'} hygiene=${formatHygieneTag(trial.grading)} lucky=${trial.metrics.luckyPass ? 'yes' : 'no'}`
            )
          }
        })

        const markdown = codingMod.formatPairedEvalMarkdown(report)
        console.log(`\n${markdown}\n`)

        if (args.outDir) {
          const filePrefix = args.suite
          const mdPath = resolve(args.outDir, `${filePrefix}-${target.label}.md`)
          const jsonPath = resolve(args.outDir, `${filePrefix}-${target.label}.json`)
          await mkdir(dirname(mdPath), { recursive: true })
          await writeFile(mdPath, redactSecret(markdown), 'utf8')
          await writeFile(jsonPath, redactSecret(JSON.stringify(report, null, 2)), 'utf8')
          if (args.exportFolded) {
            const folded = codingMod.exportFoldedFlamegraph(report)
            await writeFile(
              resolve(args.outDir, `${filePrefix}-${target.label}.folded`),
              `${folded}\n`,
              'utf8'
            )
            const contextFoldedChunks = []
            for (const trial of report.trials) {
              if (!trial.metrics.contextBuckets) continue
              const chunk = codingMod.exportContextBucketsFolded(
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
            await codingMod.writeEvalDossier({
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
