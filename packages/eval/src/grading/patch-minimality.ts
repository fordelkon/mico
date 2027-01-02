import { rm } from 'node:fs/promises'
import type { EvalScenario } from '../contracts'
import { gradeScenarioWorkspace } from './grader'
import {
  buildCandidateWithRevertedHunks,
  collectSortedFileMapPaths,
  extractFileHunks,
  type PatchHunk
} from './patch-analysis'
import { materializeScenarioWorkspace, overlayWorkspaceFiles } from './workspace'

const DEFAULT_MAX_HUNKS_TO_TEST = 20

interface EvaluatedPatchHunk extends PatchHunk {
  readonly tested: boolean
  /** `true` if reverting broke tests, `false` if tests still passed, `null` if untested or baseline failed. */
  readonly necessary: boolean | null
}

interface MeasureCodeNecessityOptions {
  readonly scenario: EvalScenario
  readonly baseFiles: ReadonlyMap<string, string>
  readonly currentFiles: ReadonlyMap<string, string>
  readonly maxHunksToTest?: number
  readonly gradeTimeoutMs?: number
  readonly gradeFn?: (candidateFiles: ReadonlyMap<string, string>) => Promise<boolean> | boolean
}

interface CodeNecessityResult {
  readonly baselinePassed: boolean
  readonly totalHunks: number
  readonly testedHunks: number
  readonly necessaryHunks: number
  readonly unnecessaryHunks: number
  readonly unnecessaryPatchRatio: number | null
  readonly prunedStillPasses: boolean
  readonly prunedFiles: ReadonlyMap<string, string>
  readonly hunks: readonly EvaluatedPatchHunk[]
}

function createWorkspaceGradeFn(
  scenario: EvalScenario,
  trackedPaths: readonly string[],
  gradeTimeoutMs?: number
): (candidateFiles: ReadonlyMap<string, string>) => Promise<boolean> {
  return async (candidateFiles) => {
    const workspaceDir = await materializeScenarioWorkspace(scenario, 'mico-eval-dra-')
    try {
      await overlayWorkspaceFiles(workspaceDir, candidateFiles, {
        removeMissingPaths: trackedPaths,
        onUnsafePath: 'skip'
      })
      const grading = await gradeScenarioWorkspace(scenario, workspaceDir, gradeTimeoutMs)
      return grading.passed
    } finally {
      await rm(workspaceDir, { recursive: true, force: true })
    }
  }
}

/**
 * Test-driven patch minimality and code-necessity analyzer (`NP_code`, arXiv:2611.34875).
 * Verifies the baseline patch passes, ablates each hunk individually (up to `maxHunksToTest`)
 * to identify unnecessary over-edits whose removal preserves passing tests, and verifies
 * joint pruning (`prunedStillPasses`) to expose hidden cross-hunk interaction dependencies.
 */
async function measureCodeNecessity(
  options: MeasureCodeNecessityOptions
): Promise<CodeNecessityResult> {
  const { scenario, baseFiles, currentFiles } = options
  const maxHunksToTest = Math.max(
    0,
    Math.floor(options.maxHunksToTest ?? DEFAULT_MAX_HUNKS_TO_TEST)
  )

  const allPaths = collectSortedFileMapPaths(baseFiles, currentFiles)

  const allHunks: PatchHunk[] = []
  for (const relPath of allPaths) {
    allHunks.push(...extractFileHunks(relPath, baseFiles.get(relPath), currentFiles.get(relPath)))
  }

  const gradeCandidate =
    options.gradeFn ?? createWorkspaceGradeFn(scenario, allPaths, options.gradeTimeoutMs)

  const baselinePassed = Boolean(await gradeCandidate(new Map(currentFiles)))
  if (!baselinePassed) {
    return {
      baselinePassed: false,
      totalHunks: allHunks.length,
      testedHunks: 0,
      necessaryHunks: 0,
      unnecessaryHunks: 0,
      unnecessaryPatchRatio: null,
      prunedStillPasses: false,
      prunedFiles: new Map(currentFiles),
      hunks: allHunks.map((hunk) => ({ ...hunk, tested: false, necessary: null }))
    }
  }

  const evaluatedHunks: EvaluatedPatchHunk[] = []
  const unnecessaryList: PatchHunk[] = []
  const testLimit = Math.min(allHunks.length, maxHunksToTest)
  let necessaryHunks = 0
  let unnecessaryHunks = 0

  for (let index = 0; index < allHunks.length; index += 1) {
    const hunk = allHunks[index]
    if (index >= testLimit) {
      evaluatedHunks.push({ ...hunk, tested: false, necessary: null })
      continue
    }

    const candidateFiles = buildCandidateWithRevertedHunks(baseFiles, currentFiles, [hunk])
    const passedWithoutHunk = Boolean(await gradeCandidate(candidateFiles))
    if (passedWithoutHunk) {
      unnecessaryHunks += 1
      unnecessaryList.push(hunk)
      evaluatedHunks.push({ ...hunk, tested: true, necessary: false })
    } else {
      necessaryHunks += 1
      evaluatedHunks.push({ ...hunk, tested: true, necessary: true })
    }
  }

  const prunedFiles = buildCandidateWithRevertedHunks(baseFiles, currentFiles, unnecessaryList)
  const prunedStillPasses =
    unnecessaryList.length === 0 ? true : Boolean(await gradeCandidate(prunedFiles))

  return {
    baselinePassed: true,
    totalHunks: allHunks.length,
    testedHunks: testLimit,
    necessaryHunks,
    unnecessaryHunks,
    unnecessaryPatchRatio: testLimit > 0 ? unnecessaryHunks / testLimit : null,
    prunedStillPasses,
    prunedFiles,
    hunks: evaluatedHunks
  }
}

export type { CodeNecessityResult, EvaluatedPatchHunk, MeasureCodeNecessityOptions }
export { measureCodeNecessity }
