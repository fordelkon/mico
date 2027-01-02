import type {
  EvalTrajectoryAssertions,
  EvalTrajectoryCheckResult,
  EvalTrajectoryStep
} from '../contracts'

/** Evaluates declarative AgentAssay-style trajectory assertions against captured tool calls. */
function evaluateTrajectoryAssertions(
  trajectory: readonly EvalTrajectoryStep[],
  assertions: EvalTrajectoryAssertions,
  editFailures: number,
  maxCompletedDepth = 0
): EvalTrajectoryCheckResult {
  const violations: string[] = []

  if (
    assertions.requiredDelegationDepth !== undefined &&
    maxCompletedDepth !== assertions.requiredDelegationDepth
  ) {
    violations.push(
      `Expected completed delegation depth ${assertions.requiredDelegationDepth}, observed ${maxCompletedDepth}.`
    )
  }

  if (assertions.perTurnForbiddenTools) {
    for (const [turnKey, forbiddenTools] of Object.entries(assertions.perTurnForbiddenTools)) {
      const turnNum = Number.parseInt(turnKey, 10)
      if (!Number.isInteger(turnNum) || forbiddenTools.length === 0) continue
      const forbiddenSet = new Set(forbiddenTools)
      const matched = trajectory.filter(
        (entry) => entry.turn === turnNum && forbiddenSet.has(entry.toolName)
      )
      if (matched.length > 0) {
        const names = [...new Set(matched.map((entry) => entry.toolName))].join(', ')
        violations.push(`Turn ${turnNum} invoked forbidden tool(s): ${names}`)
      }
    }
  }

  if (assertions.mustCall) {
    const called = new Set(trajectory.map((entry) => entry.toolName))
    for (const requiredTool of assertions.mustCall) {
      if (!called.has(requiredTool)) {
        violations.push(`Missing required tool call: ${requiredTool}`)
      }
    }
  }

  if (assertions.mustNotCall) {
    const called = new Set(trajectory.map((entry) => entry.toolName))
    for (const forbiddenTool of assertions.mustNotCall) {
      if (called.has(forbiddenTool)) {
        violations.push(`Invoked forbidden tool: ${forbiddenTool}`)
      }
    }
  }

  if (assertions.mustCallBefore) {
    for (const rule of assertions.mustCallBefore) {
      const afterIndex = trajectory.findIndex((entry) => entry.toolName === rule.after)
      if (afterIndex === -1) continue
      const beforeIndex = trajectory.findIndex((entry) => entry.toolName === rule.before)
      if (beforeIndex === -1 || beforeIndex > afterIndex) {
        violations.push(`Tool "${rule.before}" must be called before first "${rule.after}" call`)
      }
    }
  }

  if (assertions.maxEditFailures !== undefined && editFailures > assertions.maxEditFailures) {
    violations.push(
      `Edit/Write failures (${editFailures}) exceeded maxEditFailures (${assertions.maxEditFailures})`
    )
  }

  if (assertions.maxReadCalls !== undefined) {
    const readCallCount = trajectory.filter((entry) => entry.toolName === 'Read').length
    if (readCallCount > assertions.maxReadCalls) {
      violations.push(
        `Read calls (${readCallCount}) exceeded maxReadCalls (${assertions.maxReadCalls})`
      )
    }
  }

  return {
    passed: violations.length === 0,
    violations
  }
}

export { evaluateTrajectoryAssertions }
