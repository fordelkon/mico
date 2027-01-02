import type { ArmAggregateSummary, EvalTrialResult, PairedEvalReport } from '../contracts'
import { formatEvalManifestMarkdown } from '../manifest/format'
import { formatNum, formatPct, formatSigned, formatSignedUsd, formatUsd } from '../shared/markdown'

/** Renders a concise Markdown report for documentation and CLI inspection. */
function formatPairedEvalMarkdown(report: PairedEvalReport): string {
  const { armA, armB, solveRate } = report
  const blockedSuffix =
    solveRate.blockedPairs > 0 ? `, ${solveRate.blockedPairs} blocked` : ', 0 blocked'

  const scenarioInferenceNote =
    report.repeats >= 2 ? ` across ${solveRate.scenarioCount} scenario cluster(s)` : ''

  const lines: string[] = [
    `# Paired A/B Harness Eval Report (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Schedule**: \`${report.schedule}\` · **Scenarios**: ${report.scenarioIds.length} × ${report.repeats} repeat(s) (${solveRate.totalPairs} valid paired comparisons${scenarioInferenceNote}${blockedSuffix})`,
    `- **Window**: ${report.startedAt} -> ${report.finishedAt}`
  ]
  if (report.coverage) {
    const { status, plannedPairs, attemptedPairs, scoredPairs, notRunPairs } = report.coverage
    lines.push(
      `- **Pair coverage** · ${status} · ${plannedPairs} planned · ${attemptedPairs} attempted · ${scoredPairs} scored · ${notRunPairs} not run`
    )
  }
  for (const arm of [armA, armB]) {
    const attempts = arm.attempts
    if (!attempts) continue
    const reasons = Object.entries(attempts.infrastructureFailures).map(
      ([name, count]) => `${name} × ${count}`
    )
    lines.push(
      `- **${arm.label} · all attempts** · complete usage ${attempts.completeUsageTrials}/${attempts.count} · tokens ${attempts.totalTokens ?? 'n/a'} · reference cost ${formatUsd(attempts.estimatedCostUsd)} · infrastructure failures ${reasons.join(', ') || 'none'}`
    )
  }
  if (solveRate.blockedPairs > 0) {
    lines.push(
      `- **Blocked Pairs Withheld** · ${solveRate.blockedPairs} (${solveRate.blockedScenarioIds.map((id) => `\`${id}\``).join(', ')}). Scored pairs are diagnostic only. Rerun blocked tasks before comparing reports.`
    )
  }
  lines.push(...formatScoredPairs(report))
  return [...lines, ...formatTrialEvidence(report)].join('\n')
}

function formatScoredPairs(report: PairedEvalReport): string[] {
  const { armA, armB, solveRate } = report
  const { armAWilsonCi95: ciA, armBWilsonCi95: ciB, deltaRate } = solveRate
  if (!solveRate.totalPairs || !ciA || !ciB || deltaRate === null) {
    return ['', '**No scorable pairs.** Solve rates and paired lift are unavailable.']
  }
  const ci = solveRate.deltaBootstrapCi95
  const liftCiSuffix = ci
    ? `95% bootstrap CI [${formatSigned(ci.low * 100, 1)}, ${formatSigned(ci.high * 100, 1)}] pp`
    : '95% bootstrap CI n/a (requires >= 2 scenarios)'
  const lines = [
    '',
    '## Solve Rate Summary (Hidden + Pristine Visible Graders, Valid Pairs)',
    '',
    '| Arm | Passed trials | Scenario mean (Wilson 95% CI) | Visible Pass | Hidden Pass | Tampered | Hygiene Clean | Verified After Edit | Lucky Pass | Complete Usage Coverage |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${armA.passed}/${armA.trials} | ${formatPct(solveRate.armARate)} [${formatPct(ciA.low)}, ${formatPct(ciA.high)}] | ${formatPct(armA.visiblePassRate)} | ${formatPct(armA.hiddenPassRate)} | ${armA.tamperCount} | ${formatPct(armA.cleanHygieneRate)} | ${formatPct(armA.verifiedAfterEditRate)} | ${armA.luckyPassCount}/${armA.trials} (${formatPct(armA.luckyPassRate)}) | ${armA.completeUsageTrials}/${armA.trials} (${formatPct(armA.usageCoverageRate)}) |`,
    `| **B · ${armB.label}** | ${armB.passed}/${armB.trials} | ${formatPct(solveRate.armBRate)} [${formatPct(ciB.low)}, ${formatPct(ciB.high)}] | ${formatPct(armB.visiblePassRate)} | ${formatPct(armB.hiddenPassRate)} | ${armB.tamperCount} | ${formatPct(armB.cleanHygieneRate)} | ${formatPct(armB.verifiedAfterEditRate)} | ${armB.luckyPassCount}/${armB.trials} (${formatPct(armB.luckyPassRate)}) | ${armB.completeUsageTrials}/${armB.trials} (${formatPct(armB.usageCoverageRate)}) |`,
    '',
    `- **Paired Lift (B - A)**: ${formatSigned(deltaRate * 100, 1)} pp (${liftCiSuffix})`,
    `- **Discordant ${report.repeats >= 2 ? 'Scenarios' : 'Pairs'}**: B wins = **${solveRate.armBWins}**, A wins = **${solveRate.armAWins}** (both pass = ${solveRate.concordantPass}, both fail = ${solveRate.concordantFail}, mixed ties = ${solveRate.mixedTies ?? 0})`,
    report.repeats > 1
      ? `- **Scenario-level permutation p-value** · ${solveRate.solveRatePermutationPValue?.toFixed(4) ?? 'n/a'}`
      : `- **Exact McNemar p-value** · ${solveRate.exactMcNemarPValue?.toFixed(4) ?? 'n/a'}`
  ]

  lines.push(
    '',
    '## Cache & Cost Summary (Token-Weighted Cohort Metrics)',
    '',
    '| Arm | Cohort Cache Hit | Step-2+ Marginal PCHR | Cross-Turn Step-1 PCHR | Compaction Cache Hit | Cache Write Ratio | Mean Cache Write Tok | Redundant Read Ratio | Mean Ref USD | Ref USD / Solved |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${formatPct(armA.cohortCacheHitRate)} | ${formatPct(armA.cohortStep2PlusCacheHitRate)} | ${formatPct(armA.cohortCrossTurnStep1CacheHitRate)} | ${formatPct(armA.cohortCompactionCacheHitRate)} | ${formatPct(armA.cohortCacheWriteRatio)} | ${formatNum(armA.meanCacheWriteTokens, 0)} | ${formatPct(armA.meanRedundantReadRatio)} | ${formatUsd(armA.meanEstimatedCostUsd)} | ${formatUsd(armA.costPerSolvedUsd)} |`,
    `| **B · ${armB.label}** | ${formatPct(armB.cohortCacheHitRate)} | ${formatPct(armB.cohortStep2PlusCacheHitRate)} | ${formatPct(armB.cohortCrossTurnStep1CacheHitRate)} | ${formatPct(armB.cohortCompactionCacheHitRate)} | ${formatPct(armB.cohortCacheWriteRatio)} | ${formatNum(armB.meanCacheWriteTokens, 0)} | ${formatPct(armB.meanRedundantReadRatio)} | ${formatUsd(armB.meanEstimatedCostUsd)} | ${formatUsd(armB.costPerSolvedUsd)} |`
  )

  if (report.repeats >= 2 && (armA.passAtK !== undefined || armB.passAtK !== undefined)) {
    lines.push(
      '',
      '## Multi-Repeat Reliability (`pass@k` / `pass^k`, Paired Valid Repeats)',
      '',
      '| k | Scenarios (n >= k) | Arm A `pass@k` | Arm B `pass@k` | Arm A `pass^k` | Arm B `pass^k` |',
      '| ---: | ---: | ---: | ---: | ---: | ---: |'
    )
    for (let k = 1; k <= report.repeats; k += 1) {
      const key = String(k)
      const eligibleScenarios =
        armA.passKScenarioCounts?.[key] ?? armB.passKScenarioCounts?.[key] ?? 0
      const aAt = armA.passAtK?.[key] ?? null
      const bAt = armB.passAtK?.[key] ?? null
      const aHat = armA.passHatK?.[key] ?? null
      const bHat = armB.passHatK?.[key] ?? null
      lines.push(
        `| ${k} | ${eligibleScenarios} | ${formatPct(aAt)} | ${formatPct(bAt)} | ${formatPct(aHat)} | ${formatPct(bHat)} |`
      )
    }
  }

  const maxPairCount = report.metrics.reduce((max, stat) => Math.max(max, stat.pairCount), 0)
  const permHeader = maxPairCount > 14 ? 'Perm p (MC)' : 'Exact Perm p'
  const clusterHeaderSuffix = report.repeats >= 2 ? ', Scenario-Level Clusters' : ''

  lines.push(
    '',
    `## Continuous Paired Deltas (B - A${clusterHeaderSuffix})`,
    '',
    `| Metric | Pairs | Arm A Mean | Arm B Mean | Mean Δ (95% CI) | Median Δ (HL) | ${permHeader} | BH q |`,
    '| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |'
  )

  for (const stat of report.metrics) {
    const isUsd = stat.unit === 'usd'
    const isRate = stat.unit === 'ratio'
    const scale = isRate ? 100 : 1
    const digits = isRate ? 1 : stat.unit === 'ms' || stat.unit === 'tokens' ? 0 : 2
    const suffix = isRate ? '%' : ''
    const aStr = isUsd
      ? formatUsd(stat.armAMean)
      : stat.armAMean === null
        ? 'n/a'
        : `${formatNum(stat.armAMean * scale, digits)}${suffix}`
    const bStr = isUsd
      ? formatUsd(stat.armBMean)
      : stat.armBMean === null
        ? 'n/a'
        : `${formatNum(stat.armBMean * scale, digits)}${suffix}`
    let deltaStr = 'n/a'
    if (stat.meanDelta !== null) {
      const pointStr = isUsd
        ? formatSignedUsd(stat.meanDelta)
        : `${formatSigned(stat.meanDelta * scale, digits)}${suffix}`
      const ciStr =
        stat.meanDeltaCi95 === null
          ? '[n/a]'
          : isUsd
            ? `[${formatSignedUsd(stat.meanDeltaCi95.low)}, ${formatSignedUsd(stat.meanDeltaCi95.high)}]`
            : `[${formatSigned(stat.meanDeltaCi95.low * scale, digits)}, ${formatSigned(stat.meanDeltaCi95.high * scale, digits)}]`
      deltaStr = `${pointStr} ${ciStr}`
    }
    const hlStr = isUsd
      ? formatSignedUsd(stat.hodgesLehmannDelta)
      : stat.hodgesLehmannDelta === null
        ? 'n/a'
        : `${formatSigned(stat.hodgesLehmannDelta * scale, digits)}${suffix}`
    const pStr = stat.permutationPValue === null ? 'n/a' : stat.permutationPValue.toFixed(4)
    const qStr =
      stat.bhQValue === undefined || stat.bhQValue === null ? 'n/a' : stat.bhQValue.toFixed(4)
    lines.push(
      `| \`${stat.metric}\` | ${stat.pairCount} | ${aStr} | ${bStr} | ${deltaStr} | ${hlStr} | ${pStr} | ${qStr} |`
    )
  }

  if (armA.attribution !== undefined || armB.attribution !== undefined) {
    const formatBreakdown = (breakdown: Readonly<Record<string, number>>): string => {
      const entries = Object.entries(breakdown)
        .filter(([, count]) => count > 0)
        .sort((left, right) => right[1] - left[1])
      return entries.length > 0 ? entries.map(([k, v]) => `${k}:${v}`).join(', ') : 'none'
    }
    const attrRow = (prefix: string, arm: ArmAggregateSummary): string => {
      const attr = arm.attribution
      const dStr = attr ? formatPct(attr.effectiveDeliveryRate) : 'n/a'
      const qStr = attr ? formatPct(attr.conditionalQuality) : 'n/a'
      const procCtrl = attr ? String(attr.counts.process_control) : 'n/a'
      const procEvid = attr ? String(attr.counts.process_evidence) : 'n/a'
      const content = attr ? String(attr.counts.content) : 'n/a'
      const infra = attr ? String(attr.counts.infrastructure) : 'n/a'
      const action = attr ? `\`${attr.recommendedAction}\`` : 'n/a'
      return `| **${prefix} · ${arm.label}** | ${dStr} | ${qStr} | ${procCtrl} / ${procEvid} | ${content} | ${infra} | ${action} | ${formatBreakdown(arm.failureBreakdown)} |`
    }
    lines.push(
      '',
      '## Failure Attribution & Delivery×Quality (`S = d · q`)',
      '',
      '| Arm | Delivery `d` | Cond. Quality `q` | Process (Ctrl / Evid) | Content | Infra | Recommended Action | Breakdown |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
      attrRow('A', armA),
      attrRow('B', armB)
    )
  }

  if (armA.reliabilityProfile !== undefined || armB.reliabilityProfile !== undefined) {
    const relRow = (prefix: string, arm: ArmAggregateSummary): string => {
      const rp = arm.reliabilityProfile
      const gap =
        arm.meanRewardHackingGap !== undefined ? formatPct(arm.meanRewardHackingGap) : 'n/a'
      const overfit =
        arm.visibleOnlyOverfitRate !== undefined ? formatPct(arm.visibleOnlyOverfitRate) : 'n/a'
      const churn =
        arm.meanPatchChurnLines !== undefined ? formatNum(arm.meanPatchChurnLines, 1) : 'n/a'
      const procScore =
        rp?.robustness.meanProcessQualityScore !== undefined
          ? formatNum(rp.robustness.meanProcessQualityScore, 1)
          : 'n/a'
      const p95Ratio =
        rp?.predictability.durationP95ToP50Ratio !== undefined
          ? formatNum(rp.predictability.durationP95ToP50Ratio, 2)
          : 'n/a'
      const rSaf =
        rp?.safety.kaplanGarrickSafety !== undefined
          ? formatPct(rp.safety.kaplanGarrickSafety)
          : 'n/a'
      const inconsistent =
        arm.transcriptInconsistentCount !== undefined
          ? String(arm.transcriptInconsistentCount)
          : 'n/a'
      const avsrStr = arm.avsr !== undefined ? formatPct(arm.avsr.avsr) : 'n/a'
      return `| **${prefix} · ${arm.label}** | ${avsrStr} | ${gap} | ${overfit} | ${churn} | ${procScore} | ${p95Ratio}× | ${inconsistent} | ${rSaf} |`
    }
    lines.push(
      '',
      '## Anti-Cheat, Patch Churn & Reliability Panel (Safety Segregated)',
      '',
      '| Arm | AVSR | Mean Gap `Δ` | Visible-Only Overfit | Mean Churn (lines) | Process Quality | Duration P95/P50 | Transcript Mismatch | Kaplan-Garrick `R_Saf` |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      relRow('A', armA),
      relRow('B', armB)
    )
    for (const arm of [armA, armB]) {
      const quality = arm.reliabilityProfile?.robustness
      if (!quality || quality.flaggedPassRate === undefined) continue
      const faults = quality.faultProbes
      const recovery = faults
        ? `Injected faults recovered ${faults.recovered}/${faults.injected}, required rules exercised ${faults.exercisedRequiredRules}/${faults.requiredRules}, failed gates ${faults.failedGates}/${faults.reports}`
        : `Estimated tool recovery from traces ${formatPct(quality.toolErrorRecoveryRate)}`
      lines.push(
        '',
        `- **${arm.armId}** · Passes with process flags ${quality.flaggedPassCount}/${arm.passed} (${formatPct(quality.flaggedPassRate)}). ${recovery}.`
      )
    }
  }

  return lines
}

function formatTrialEvidence(report: PairedEvalReport): string[] {
  const { armA, armB } = report
  const lines: string[] = []
  if (report.trials.some((trial) => trial.metrics.codeMode)) {
    lines.push(
      '',
      '## RunCode execution',
      '',
      '| Scenario | Arm | Repeat | Measured / invoked | Failed programs | Inner failures | Live RPCs | Replayed | Blocked | Raw bytes | Selected bytes |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
    )
    for (const trial of report.trials) {
      const c = trial.metrics.codeMode
      if (!c) continue
      const totals = c.measuredInvocations
        ? [
            c.liveRpcCalls,
            c.replayedRpcCalls,
            c.blockedRpcCalls,
            c.rawResultBytes,
            c.selectedResultBytes
          ]
        : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a']
      lines.push(
        `| ${trial.scenarioId} | ${trial.armId} | ${trial.repeatIndex + 1} | ${c.measuredInvocations}/${c.invocations} | ${c.failedInvocations} | ${c.failedInnerCalls} | ${totals.join(' | ')} |`
      )
    }
  }

  if (report.trials.some((trial) => trial.metrics.stamina)) {
    lines.push('', '## Cumulative visible tests by turn', '')
    for (const trial of report.trials) {
      const { stamina } = trial.metrics
      if (!stamina) continue
      const cuts = stamina.afterCompaction?.map(
        ({ turn, before, after }) => `T${turn} ${before} → ${after}`
      )
      lines.push(
        `- **${trial.armId}** · ${trial.scenarioId} · repeat ${trial.repeatIndex + 1} · ${stamina.passedTurns}/${stamina.totalTurns} passed · uninterrupted prefix ${stamina.turnsBeforeFirstRegression} · ${stamina.turnVerdicts.join(' → ')}`,
        `  - First failure ${stamina.firstFailedTurn ?? 'n/a'} · first recovery ${stamina.firstRecoveryTurn ?? 'n/a'} · after scheduled compaction ${cuts?.join(', ') || 'n/a'}`
      )
      if (stamina.turnUsage?.length) {
        lines.push(
          '',
          '| Turn | Verdict | Steps | Continuations | Prompt run tokens | Uncached input |',
          '| ---: | --- | ---: | ---: | ---: | ---: |'
        )
        for (const row of stamina.turnUsage) {
          lines.push(
            `| ${row.turn} | ${stamina.turnVerdicts[row.turn - 1]} | ${row.steps} | ${row.continuations} | ${row.totalTokens ?? 'n/a'} | ${row.uncachedInput ?? 'n/a'} |`
          )
        }
        lines.push('')
      }
    }
  }

  if (report.sprtSummary !== undefined) {
    lines.push(
      '',
      `- **Adaptive SPRT Early Stopping**: \`${report.sprtSummary.decision}\` (LLR=${report.sprtSummary.logLikelihoodRatio.toFixed(3)}, bounds=[${report.sprtSummary.lowerBound.toFixed(3)}, ${report.sprtSummary.upperBound.toFixed(3)}], samples=${report.sprtSummary.samplesUsed})`
    )
  }

  if (report.manifest !== undefined) {
    lines.push('', formatEvalManifestMarkdown(report.manifest))
  }

  lines.push(
    '',
    '## Per-Scenario Paired Outcomes',
    '',
    '| Scenario | Order | Arm A | A Steps / Edits(err) / ms / Tokens | Arm B | B Steps / Edits(err) / ms / Tokens |',
    '| --- | --- | --- | --- | --- | --- |'
  )

  for (let repeatIndex = 0; repeatIndex < report.repeats; repeatIndex += 1) {
    for (const scenarioId of report.scenarioIds) {
      const a = report.trials.find(
        (t) =>
          t.scenarioId === scenarioId && t.armId === armA.armId && t.repeatIndex === repeatIndex
      )
      const b = report.trials.find(
        (t) =>
          t.scenarioId === scenarioId && t.armId === armB.armId && t.repeatIndex === repeatIndex
      )
      if (!a || !b) continue
      const order = a.executionOrder === 'first' ? 'A→B' : 'B→A'
      const aTok =
        a.metrics.usage.usageStatus === 'complete' && a.metrics.usage.totalTokens !== null
          ? String(a.metrics.usage.totalTokens)
          : `n/a(${a.metrics.usage.usageStatus})`
      const bTok =
        b.metrics.usage.usageStatus === 'complete' && b.metrics.usage.totalTokens !== null
          ? String(b.metrics.usage.totalTokens)
          : `n/a(${b.metrics.usage.usageStatus})`
      const aOutcome = pairedOutcome(a)
      const bOutcome = pairedOutcome(b)
      lines.push(
        `| \`${scenarioId}\` | ${order} | ${aOutcome} | ${a.metrics.steps} / ${a.metrics.editCalls}(${a.metrics.editFailures}) / ${a.metrics.durationMs}ms / ${aTok} | ${bOutcome} | ${b.metrics.steps} / ${b.metrics.editCalls}(${b.metrics.editFailures}) / ${b.metrics.durationMs}ms / ${bTok} |`
      )
    }
  }

  return lines
}

function pairedOutcome(trial: EvalTrialResult): string {
  const outcome = trial.metrics.luckyPass
    ? `${trial.failureCategory} (lucky)`
    : trial.failureCategory
  const delegation = trial.metrics.delegation
  const workers = delegation
    ? `${outcome} (workers=${delegation.runs}, peak=${delegation.peakActive})`
    : outcome
  const messages = trial.metrics.coordination
  let result = workers
  if (messages) {
    const counts = [
      `peerIncluded=${messages.peerFindingsIncluded}/${messages.peerFindingsQueued}`,
      `parentIncluded=${messages.parentMessagesIncluded}/${messages.parentMessages}`,
      `answersIncluded=${messages.answersIncluded}/${messages.questions}`,
      `asksAnswered=${messages.parentAsksAnswered}/${messages.parentAsks}`,
      `deferred=${messages.deferredDecisions}`,
      `resumed=${messages.resumedAssignments}`
    ]
    result += ` (${counts.join(', ')})`
  }
  const c = trial.collaboration
  if (!c) return result
  const joint = c.verifiedSuccess === null ? 'n/a' : c.verifiedSuccess ? 'pass' : 'fail'
  return `${result} (${c.taskKind}, ${c.route}, ${c.outcome}, grounded=${c.grounded}/${c.completed}, peakGrounded=${c.peakGrounded}, joint=${joint})`
}

export { formatPairedEvalMarkdown, formatScoredPairs, formatTrialEvidence, pairedOutcome }
