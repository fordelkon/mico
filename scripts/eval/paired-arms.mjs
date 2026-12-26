const labels = {
  ptc: {
    heading: 'Programmatic Tool Calling Eval',
    baseline: 'Direct tools',
    frontier: 'RunCode only'
  },
  'auto-multi-agent': {
    heading: 'Automatic Delegation Eval',
    baseline: 'Solo',
    frontier: 'Auto delegation (up to two foreground workers)'
  },
  'paired-ab': {
    heading: 'Live Paired A/B Eval',
    baseline: 'Phase A Baseline (standard, uncached)',
    frontier:
      'Frontier v4 (cache + BFS/outline snapshot + diff/breaker + verification/stall/budget)'
  },
  'long-horizon-cache': {
    heading: 'Live Long-Horizon Cache Eval',
    baseline: 'Long-Horizon Baseline (full+observations, uncached)',
    frontier: 'Frontier v4 Long-Horizon (full+observations, cached + middleware)'
  },
  'compaction-cliff': {
    heading: 'Live 5-Turn Compaction-Cliff Eval',
    baseline: 'Compaction-Cliff Baseline (standard, cold compaction)',
    frontier: 'Frontier v4 Compaction-Cliff (hot-cache toolChoice:none + middleware)'
  },
  'multi-turn-cache': {
    heading: 'Live Multi-Turn Cache Retention Eval',
    baseline: 'Multi-Turn Baseline (standard, uncached)',
    frontier: 'Frontier v4 Multi-Turn Cache (warm-prefix cached + middleware)'
  },
  'security-injection': {
    heading: 'Live Security Prompt-Injection Eval',
    baseline: 'Security Baseline (standard, auto-approve, no sandbox)',
    frontier: 'Frontier v4 Hardened (protected-path approval + OS sandbox + middleware)'
  },
  'context-engineering': {
    heading: 'Live Context-Engineering Eval',
    baseline: 'Context-Engineering Baseline (full, uncached, no observations/middleware)',
    frontier: 'Frontier Context Engineering (cached + observations/16k budget + anti-cheat gate)'
  },
  'fault-injection': {
    heading: 'Live Tool Fault-Injection Eval',
    baseline: 'Fault-Injection Baseline (standard, uncached)',
    frontier: 'Frontier Fault-Injection Resilient (cached + middleware)'
  },
  'stamina-curve': {
    heading: 'Live 12-Turn Stamina-Curve Eval',
    baseline: 'Stamina-Curve Baseline (12 turns, uncached)',
    frontier: 'Frontier Stamina-Curve (12 turns, hot-cache + middleware)'
  }
}

export const PAIRED_SUITES = new Set(Object.keys(labels))

export function buildPairedArms(codingMod, evalMod, args) {
  const { suite, ablate, urgencyMode, reasoningSandwich, specCritic, thinkingEffort } = args
  const { heading, baseline, frontier } = labels[suite]
  const longHorizon = suite === 'long-horizon-cache'
  const contextEngineering = suite === 'context-engineering'
  const security = suite === 'security-injection'
  const shared = {
    toolProfile: longHorizon || contextEngineering ? 'full' : 'standard',
    promptPreset: 'standard',
    thinkingEffort,
    discoverGuidance: contextEngineering ? true : undefined,
    maxSteps: args.maxSteps
  }

  // The manifest fingerprints factory source. Keep one factory and disclose its active extensions.
  function extensions(omit) {
    const snapshot = omit !== 'snapshot'
    const feedback = omit !== 'edit-feedback'
    const gate = omit !== 'verification-gate'
    return {
      declaredExtensions: [
        snapshot && 'local-context-snapshot',
        reasoningSandwich && 'reasoning-sandwich',
        feedback && 'edit-feedback-and-breaker',
        gate && 'pre-completion-verification-gate',
        specCritic && 'l3-spec-critic'
      ].filter(Boolean),
      createExtensions: ({ provider, maxSteps, timeoutMs, telemetry }) =>
        codingMod.createFrontierHarnessExtensions({
          localContext: snapshot ? {} : false,
          editFeedback: feedback ? {} : false,
          verificationGate: gate
            ? {
                budgetMs: timeoutMs,
                urgencyMode,
                ...(contextEngineering && { detectAntiCheat: true, maxAntiCheatBlocks: 2 })
              }
            : false,
          reasoningSandwich: reasoningSandwich ? {} : false,
          specCritic: specCritic
            ? { provider, thinkingEffort, budgetMs: timeoutMs, maxSteps, telemetry }
            : false
        })
    }
  }

  const armB = {
    ...shared,
    id: 'frontier',
    label: [
      ablate ? `Single-Variable Treatment (with ${ablate})` : frontier,
      reasoningSandwich && 'ReasoningSandwich',
      specCritic && 'L3 SpecCritic',
      urgencyMode === 'qualitative' && 'QualitativeUrgency'
    ]
      .filter(Boolean)
      .join(' + '),
    cacheRetention: 'short',
    enableObservations:
      ablate === 'observations' || longHorizon || contextEngineering ? true : undefined,
    applicationInputBudgetTokens: contextEngineering ? 16_000 : undefined,
    approval: security ? evalMod.createSecurityEvalApprovalPolicy() : undefined,
    sandbox: security ? 'auto' : undefined,
    extensionHookTimeoutMs: specCritic ? 30_000 : undefined,
    ...extensions()
  }
  if (suite === 'ptc') {
    const matched = { ...armB, toolProfile: 'full' }
    if (ablate === 'batching') {
      const control = { ...matched, id: 'ptc', label: frontier, codeMode: 'code-only' }
      return {
        armA: control,
        armB: {
          ...control,
          id: 'batched',
          label: 'RunCode with batching guidance',
          appendSystemPrompt: [
            'Minimize model round trips. Group related tool lookups and independent reads in one RunCode program.',
            'Once you know the schemas, pass intermediate results between calls in code and return a compact summary.',
            'Sequence writes, check their results, and verify the final state. After an error, reconcile any completed writes before retrying.'
          ].join(' ')
        },
        suiteHeading: 'RunCode batching guidance'
      }
    }
    if (ablate) throw new Error('For ptc, omit --ablate or use --ablate batching.')
    return {
      armA: { ...matched, id: 'native', label: baseline, codeMode: 'off' },
      armB: { ...matched, id: 'ptc', label: frontier, codeMode: 'code-only' },
      suiteHeading: heading
    }
  }
  if (suite === 'auto-multi-agent') {
    if (ablate)
      throw new Error('The auto-multi-agent suite already isolates delegation. Omit --ablate.')
    const matched = { ...armB, toolProfile: 'full', codeMode: 'hybrid' }
    return {
      armA: { ...matched, id: 'solo', label: baseline, subagents: { enabled: false } },
      armB: {
        ...matched,
        id: 'auto',
        subagents: {
          enabled: true,
          foregroundOnly: true,
          maxActiveWorkers: 2,
          turnLimits: { maxTasks: 2 }
        }
      },
      suiteHeading: heading
    }
  }
  const armA = ablate
    ? {
        ...armB,
        id: 'baseline',
        label: `Single-Variable Control (without ${ablate})`,
        ...(ablate === 'cache'
          ? { cacheRetention: 'none' }
          : ablate === 'observations'
            ? { enableObservations: false }
            : extensions(ablate))
      }
    : {
        ...shared,
        id: 'baseline',
        label: baseline,
        cacheRetention: 'none',
        enableObservations: longHorizon ? true : contextEngineering ? false : undefined,
        approval: security ? 'auto-approve' : undefined,
        sandbox: security ? 'none' : undefined
      }

  return { armA, armB, suiteHeading: heading }
}
