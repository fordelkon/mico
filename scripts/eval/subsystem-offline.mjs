const pct = (value) => (value * 100).toFixed(1) + '%'

// Each probe owns its thresholds and throws on a failed assertion. Keep the
// original metric paths and record failures separately so later probes can run.
export async function runOfflineSubsystems(probes, onFailure) {
  const report = { status: {} }
  for (const [key, run] of Object.entries(probes)) {
    try {
      report[key] = await run()
      report.status[key] = 'passed'
    } catch (error) {
      report.status[key] = 'failed'
      onFailure(key, error)
    }
  }
  return report
}

const summaries = [
  {
    key: 'calibration',
    label: 'Grader calibration',
    describe: ({ matched, expected }) => `Matched ${matched}/${expected} scripted outcomes`
  },
  {
    key: 'context',
    label: 'Context',
    describe: ({ skills, compaction, history }) => {
      const reads = [history.continued, history.resumed, history.branched]
        .map((stage) => stage.toolResults)
        .join('/')
      return `Skill discovery ${skills.bytes}B (baseline ${skills.baselineBytes}B), constraints retained ${compaction.retainedConstraints}, tool results after continue/resume/branch ${reads}`
    }
  },
  {
    key: 'skills',
    label: 'Skills',
    describe: (s) =>
      `F1 ${pct(s.f1)} (P ${pct(s.precision)} / R ${pct(s.recall)}), leaks ${s.manualOrRejectLeakCount}, lint rules ${s.lintRuleCoverage}/${s.thresholds.lintRuleCoverage}`
  },
  {
    key: 'memoryPlanfence',
    label: 'Memory & PlanFence',
    describe: ({ planFence: p }) =>
      `Drift ${p.trueDriftDetected}/${p.trueDriftTotal}, negative control FP ${p.negativeControlFalsePositives}/${p.negativeControlTotal}`
  },
  {
    key: 'mcp',
    label: 'MCP (300 tools)',
    describe: ({ retrieval, chaosFirewall }) => {
      const scale = retrieval[300]
      return `Recall@5 ${pct(scale.recallAt5)}, schema compression ${scale.schemaDeferredCompressionRatio.toFixed(2)}x, secret leaks ${chaosFirewall.presenterSecretLeakCount}`
    }
  },
  {
    key: 'codeMode',
    label: 'Code Mode',
    describe: ({ mcpLoopAndReplay: rpc, workerBusyLoop }) =>
      `MCP reads ${rpc.readOnlyMcpCalls}, writes ${rpc.writeSinkCalls}, replayed calls ${rpc.replayedRpcCalls}, worker recovery result ${workerBusyLoop.recoveredResult}`
  }
]

export function summarizeSubsystems(report) {
  let ok = Object.keys(report?.status ?? {}).length === summaries.length
  const lines = summaries.map(({ key, label, describe }) => {
    const status = report?.status?.[key]
    if (status === 'passed' && report[key]) return `| ${label} | ${describe(report[key])} | PASS |`
    ok = false
    return `| ${label} | — | ${status === 'failed' ? 'FAIL' : 'NOT_RUN'} |`
  })
  return { lines, ok }
}
