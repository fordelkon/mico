import type { MemoryContext, TaskProgress } from '@mico/protocol'
import {
  checkTaskMemoryDependencies,
  findStaleTaskDependenciesAsync,
  normalizeWorkspaceRelPath,
  splitOptionalSymbol
} from '../../tools/tasks/dependencies'

type PlanFenceMemoryRevisionChecker = NonNullable<MemoryContext['checkRevisions']>

interface EvaluatePlanFenceBeforeActionInput {
  readonly cwd: string
  readonly activeProgress: TaskProgress | null | undefined
  readonly targetPaths?: readonly string[]
  readonly replanCount?: number
  readonly checkMemoryRevisions?: PlanFenceMemoryRevisionChecker
  readonly knownSelfModifiedHashes?: ReadonlyMap<string, string>
}

type PlanFenceDrift = {
  readonly staleDependencies: readonly string[]
  readonly staleMemoryDependencies: readonly string[]
  readonly reason: string
}

type PlanFenceDecision =
  | { readonly status: 'clean' }
  | ({ readonly status: 'block_replan' } & PlanFenceDrift)
  | ({ readonly status: 'ask_escalate' } & PlanFenceDrift)

function pathsOverlap(leftRel: string, rightRel: string): boolean {
  return (
    leftRel === rightRel || leftRel.startsWith(`${rightRel}/`) || rightRel.startsWith(`${leftRel}/`)
  )
}

function normalizeCandidateTargetPath(cwd: string, candidate: string): string | null {
  const hashIndex = candidate.lastIndexOf('#')
  const rawPath =
    hashIndex > 0 && !candidate.slice(hashIndex + 1).includes('/')
      ? candidate.slice(0, hashIndex)
      : candidate
  return normalizeWorkspaceRelPath(cwd, rawPath)
}

function buildNormalizedSelfHashMap(
  cwd: string,
  knownSelfModifiedHashes?: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  const normalized = new Map<string, string>()
  if (!knownSelfModifiedHashes || knownSelfModifiedHashes.size === 0) return normalized
  for (const [rawPath, hash] of knownSelfModifiedHashes.entries()) {
    const rel = normalizeCandidateTargetPath(cwd, rawPath)
    if (rel) normalized.set(rel, hash)
  }
  return normalized
}

/** Global actions and edits inside protected scope depend on the entire handoff. */
async function evaluatePlanFenceBeforeAction(
  input: EvaluatePlanFenceBeforeActionInput
): Promise<PlanFenceDecision> {
  const { cwd, activeProgress, targetPaths, replanCount, checkMemoryRevisions } = input
  if (!activeProgress) return { status: 'clean' }

  const hasWorkspace = Boolean(cwd && cwd !== '(no project workspace)')
  const targets = hasWorkspace
    ? (targetPaths ?? [])
        .map((path) => normalizeCandidateTargetPath(cwd, path))
        .filter((path) => path !== null)
    : []
  const touches = (path: string | null) =>
    path !== null && targets.some((target) => pathsOverlap(path, target))
  const checkAll =
    !targetPaths?.length ||
    activeProgress.protectedScope?.some((path) => touches(normalizeCandidateTargetPath(cwd, path)))

  const allDeps = activeProgress.dependencies ?? []
  const dependencies = checkAll
    ? allDeps
    : allDeps.filter((dep) =>
        touches(normalizeWorkspaceRelPath(cwd, splitOptionalSymbol(dep).rawPath))
      )
  const checkWorkspace = checkAll || dependencies.length > 0
  const staleDependencies =
    hasWorkspace && checkWorkspace
      ? await findStaleTaskDependenciesAsync(
          { ...activeProgress, dependencies },
          cwd,
          buildNormalizedSelfHashMap(cwd, input.knownSelfModifiedHashes)
        )
      : []
  // Memory-only handoffs still apply to targeted edits.
  const staleMemoryDependencies =
    checkWorkspace || allDeps.length === 0
      ? await checkTaskMemoryDependencies(activeProgress, { checkRevisions: checkMemoryRevisions })
      : []

  if (staleDependencies.length === 0 && staleMemoryDependencies.length === 0) {
    return { status: 'clean' }
  }

  const driftParts: string[] = []
  if (staleDependencies.length > 0) {
    driftParts.push(`workspace dependencies (${staleDependencies.join(', ')})`)
  }
  if (staleMemoryDependencies.length > 0) {
    driftParts.push(`memory dependencies (${staleMemoryDependencies.join(', ')})`)
  }
  const driftSummary = driftParts.join(' and ')
  const effectiveReplanCount = Math.max(
    0,
    Math.trunc(replanCount ?? activeProgress.replanCount ?? 0)
  )

  if (effectiveReplanCount === 0) {
    return {
      status: 'block_replan',
      staleDependencies,
      staleMemoryDependencies,
      reason: `PlanFence derivation currency violation: ${driftSummary} changed since the active plan was recorded. Re-read the changed inputs and call RecordTaskProgress once to refresh the plan before mutating.`
    }
  }

  return {
    status: 'ask_escalate',
    staleDependencies,
    staleMemoryDependencies,
    reason: `PlanFence single-replan cap exceeded (replanCount=${effectiveReplanCount}): ${driftSummary} changed again after replanning. Confirm with the user before proceeding or re-scope the task.`
  }
}

export { evaluatePlanFenceBeforeAction }
export type {
  EvaluatePlanFenceBeforeActionInput,
  PlanFenceDecision,
  PlanFenceMemoryRevisionChecker
}
