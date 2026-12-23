import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { gradeScenarioWorkspace, materializeScenarioWorkspace } from './grader'
import type { EvalScenario } from './types'

const DEFAULT_MAX_HUNKS_TO_TEST = 20
const MAX_MYERS_DISTANCE = 2_000

export type PatchHunkKind = 'modify' | 'add-file' | 'delete-file'

export interface PatchHunk {
  readonly id: string
  readonly relPath: string
  readonly kind: PatchHunkKind
  /** 1-based start line in `baseContent` (`oldStartLine - 1` is always the 0-based splice index). */
  readonly oldStartLine: number
  readonly oldLineCount: number
  /** 1-based start line in `currentContent` (`newStartLine - 1` is always the 0-based splice index). */
  readonly newStartLine: number
  readonly newLineCount: number
  readonly removedLines: readonly string[]
  readonly addedLines: readonly string[]
}

export interface EvaluatedPatchHunk extends PatchHunk {
  readonly tested: boolean
  /** `true` if reverting broke tests, `false` if tests still passed, `null` if untested or baseline failed. */
  readonly necessary: boolean | null
}

export interface MeasureCodeNecessityOptions {
  readonly scenario: EvalScenario
  readonly baseFiles: ReadonlyMap<string, string>
  readonly currentFiles: ReadonlyMap<string, string>
  readonly maxHunksToTest?: number
  readonly gradeTimeoutMs?: number
  readonly gradeFn?: (candidateFiles: ReadonlyMap<string, string>) => Promise<boolean> | boolean
}

export interface CodeNecessityResult {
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

type RawDiffOp = {
  readonly kind: 'equal' | 'remove' | 'add'
  readonly line: string
}

function splitRawLines(text: string): string[] {
  if (text.length === 0) return []
  const lines: string[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      lines.push(text.slice(start))
      break
    }
    lines.push(text.slice(start, nl + 1))
    start = nl + 1
  }
  return lines
}

function stripLineEnding(rawLine: string): string {
  if (rawLine.endsWith('\r\n')) return rawLine.slice(0, -2)
  if (rawLine.endsWith('\n')) return rawLine.slice(0, -1)
  return rawLine
}

function backtrackMyers(
  trace: readonly Int32Array[],
  before: readonly string[],
  after: readonly string[],
  finalDistance: number
): RawDiffOp[] {
  const reversed: RawDiffOp[] = []
  let x = before.length
  let y = after.length

  for (let d = finalDistance; d > 0; d -= 1) {
    const prevV = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d]) ? k + 1 : k - 1
    const prevX = prevV[prevK + d]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      reversed.push({ kind: 'equal', line: before[x - 1] })
      x -= 1
      y -= 1
    }

    if (x === prevX) {
      reversed.push({ kind: 'add', line: after[y - 1] })
      y -= 1
    } else {
      reversed.push({ kind: 'remove', line: before[x - 1] })
      x -= 1
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({ kind: 'equal', line: before[x - 1] })
    x -= 1
    y -= 1
  }

  reversed.reverse()
  return reversed
}

function diffRawLines(before: readonly string[], after: readonly string[]): RawDiffOp[] {
  const n = before.length
  const m = after.length
  if (n === 0) {
    return after.map((line) => ({ kind: 'add', line }))
  }
  if (m === 0) {
    return before.map((line) => ({ kind: 'remove', line }))
  }

  const maxD = Math.min(n + m, MAX_MYERS_DISTANCE)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && before[x] === after[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x === n && y === m) {
        return backtrackMyers(trace, before, after, d)
      }
    }
  }

  // Linear fallback when edit distance exceeds MAX_MYERS_DISTANCE.
  const fallback: RawDiffOp[] = []
  for (const line of before) {
    fallback.push({ kind: 'remove', line })
  }
  for (const line of after) {
    fallback.push({ kind: 'add', line })
  }
  return fallback
}

/**
 * Extracts zero-context line-level patch hunks between `baseContent` and `currentContent`
 * using Myers diff. Newly added files are represented as a single `add-file` hunk, and
 * deleted files are represented as a single `delete-file` hunk.
 */
export function extractFileHunks(
  relPath: string,
  baseContent: string | undefined,
  currentContent: string | undefined
): PatchHunk[] {
  if (baseContent === undefined && currentContent === undefined) return []

  if (baseContent === undefined && currentContent !== undefined) {
    const curRaw = splitRawLines(currentContent)
    return [
      {
        id: `${relPath}#0`,
        relPath,
        kind: 'add-file',
        oldStartLine: 1,
        oldLineCount: 0,
        newStartLine: 1,
        newLineCount: curRaw.length,
        removedLines: [],
        addedLines: curRaw.map(stripLineEnding)
      }
    ]
  }

  if (baseContent !== undefined && currentContent === undefined) {
    const baseRaw = splitRawLines(baseContent)
    return [
      {
        id: `${relPath}#0`,
        relPath,
        kind: 'delete-file',
        oldStartLine: 1,
        oldLineCount: baseRaw.length,
        newStartLine: 1,
        newLineCount: 0,
        removedLines: baseRaw.map(stripLineEnding),
        addedLines: []
      }
    ]
  }

  if (baseContent === currentContent) return []

  const baseRaw = splitRawLines(baseContent ?? '')
  const curRaw = splitRawLines(currentContent ?? '')

  let prefix = 0
  const maxPrefix = Math.min(baseRaw.length, curRaw.length)
  while (prefix < maxPrefix && baseRaw[prefix] === curRaw[prefix]) {
    prefix += 1
  }

  let suffix = 0
  const maxSuffix = Math.min(baseRaw.length - prefix, curRaw.length - prefix)
  while (
    suffix < maxSuffix &&
    baseRaw[baseRaw.length - 1 - suffix] === curRaw[curRaw.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const middleBase = baseRaw.slice(prefix, baseRaw.length - suffix)
  const middleCur = curRaw.slice(prefix, curRaw.length - suffix)
  const ops = diffRawLines(middleBase, middleCur)

  const hunks: PatchHunk[] = []
  let oldCursor = prefix
  let newCursor = prefix

  let activeOldStart = -1
  let activeNewStart = -1
  let activeOldCount = 0
  let activeNewCount = 0
  let activeRemoved: string[] = []
  let activeAdded: string[] = []

  const flushHunk = (): void => {
    if (activeOldStart === -1) return
    hunks.push({
      id: `${relPath}#${hunks.length}`,
      relPath,
      kind: 'modify',
      oldStartLine: activeOldStart + 1,
      oldLineCount: activeOldCount,
      newStartLine: activeNewStart + 1,
      newLineCount: activeNewCount,
      removedLines: activeRemoved,
      addedLines: activeAdded
    })
    activeOldStart = -1
    activeNewStart = -1
    activeOldCount = 0
    activeNewCount = 0
    activeRemoved = []
    activeAdded = []
  }

  for (const op of ops) {
    if (op.kind === 'equal') {
      flushHunk()
      oldCursor += 1
      newCursor += 1
      continue
    }
    if (activeOldStart === -1) {
      activeOldStart = oldCursor
      activeNewStart = newCursor
    }
    if (op.kind === 'remove') {
      activeRemoved.push(stripLineEnding(op.line))
      activeOldCount += 1
      oldCursor += 1
    } else {
      activeAdded.push(stripLineEnding(op.line))
      activeNewCount += 1
      newCursor += 1
    }
  }
  flushHunk()

  return hunks
}

function revertHunksFromContent(
  baseContent: string | undefined,
  currentContent: string | undefined,
  hunks: readonly PatchHunk[]
): string | undefined {
  if (hunks.length === 0) return currentContent
  if (hunks.some((hunk) => hunk.kind === 'add-file')) return undefined
  if (hunks.some((hunk) => hunk.kind === 'delete-file')) return baseContent

  const baseRaw = splitRawLines(baseContent ?? '')
  const curRaw = splitRawLines(currentContent ?? '')
  const sorted = [...hunks].sort((left, right) =>
    left.newStartLine !== right.newStartLine
      ? left.newStartLine - right.newStartLine
      : left.oldStartLine - right.oldStartLine
  )

  const out: string[] = []
  let cursor = 0

  for (const hunk of sorted) {
    const newStartIdx = Math.max(0, Math.min(curRaw.length, hunk.newStartLine - 1))
    const newEndIdx = Math.max(
      newStartIdx,
      Math.min(curRaw.length, newStartIdx + hunk.newLineCount)
    )
    const oldStartIdx = Math.max(0, Math.min(baseRaw.length, hunk.oldStartLine - 1))
    const oldEndIdx = Math.max(
      oldStartIdx,
      Math.min(baseRaw.length, oldStartIdx + hunk.oldLineCount)
    )
    if (newStartIdx < cursor) continue
    for (let i = cursor; i < newStartIdx; i += 1) {
      out.push(curRaw[i])
    }
    for (let i = oldStartIdx; i < oldEndIdx; i += 1) {
      out.push(baseRaw[i])
    }
    cursor = newEndIdx
  }

  for (let i = cursor; i < curRaw.length; i += 1) {
    out.push(curRaw[i])
  }
  return out.join('')
}

/**
 * Reverts a single extracted `PatchHunk` from `currentContent` back toward `baseContent`,
 * leaving all other hunks and original line endings intact.
 */
export function revertSingleHunk(
  baseContent: string | undefined,
  currentContent: string | undefined,
  hunk: PatchHunk
): string {
  if (hunk.kind === 'add-file') return baseContent ?? ''
  if (hunk.kind === 'delete-file') return baseContent ?? ''
  return revertHunksFromContent(baseContent, currentContent, [hunk]) ?? ''
}

function buildCandidateWithRevertedHunks(
  baseFiles: ReadonlyMap<string, string>,
  currentFiles: ReadonlyMap<string, string>,
  hunksToRevert: readonly PatchHunk[]
): Map<string, string> {
  const candidate = new Map<string, string>(currentFiles)
  if (hunksToRevert.length === 0) return candidate

  const byPath = new Map<string, PatchHunk[]>()
  for (const hunk of hunksToRevert) {
    const bucket = byPath.get(hunk.relPath)
    if (bucket) bucket.push(hunk)
    else byPath.set(hunk.relPath, [hunk])
  }

  for (const [relPath, fileHunks] of byPath.entries()) {
    const reverted = revertHunksFromContent(
      baseFiles.get(relPath),
      currentFiles.get(relPath),
      fileHunks
    )
    if (reverted === undefined) {
      candidate.delete(relPath)
    } else {
      candidate.set(relPath, reverted)
    }
  }

  return candidate
}

function createWorkspaceGradeFn(
  scenario: EvalScenario,
  trackedPaths: readonly string[],
  gradeTimeoutMs?: number
): (candidateFiles: ReadonlyMap<string, string>) => Promise<boolean> {
  return async (candidateFiles) => {
    const workspaceDir = await materializeScenarioWorkspace(scenario, 'mico-eval-dra-')
    const absWorkspace = resolve(workspaceDir)
    try {
      const targetPaths = new Set<string>([...trackedPaths, ...candidateFiles.keys()])
      for (const relPath of targetPaths) {
        const fullPath = resolve(absWorkspace, relPath)
        const rel = relative(absWorkspace, fullPath)
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
          continue
        }
        const content = candidateFiles.get(relPath)
        if (content === undefined) {
          await rm(fullPath, { force: true })
        } else {
          await mkdir(dirname(fullPath), { recursive: true })
          await writeFile(fullPath, content, 'utf8')
        }
      }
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
export async function measureCodeNecessity(
  options: MeasureCodeNecessityOptions
): Promise<CodeNecessityResult> {
  const { scenario, baseFiles, currentFiles } = options
  const maxHunksToTest = Math.max(
    0,
    Math.floor(options.maxHunksToTest ?? DEFAULT_MAX_HUNKS_TO_TEST)
  )

  const allPaths = [...new Set([...baseFiles.keys(), ...currentFiles.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  )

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
