import { diffLineArrays, formatUnifiedHunk, type LineDiffOp } from '@mico/protocol'
import type { PatchChurnMetrics } from '../contracts'
import { compareCodeUnits } from '../shared/fs'

const DEFAULT_MAX_UNIFIED_DIFF_CHARS = 16_000
const UNIFIED_DIFF_CONTEXT_LINES = 3

interface PatchChurnResult {
  readonly churn: PatchChurnMetrics
  readonly unifiedDiff: string
}

type PatchHunkKind = 'modify' | 'add-file' | 'delete-file'

interface PatchHunk {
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

interface FileDiffSummary {
  readonly added: number
  readonly removed: number
  readonly hunks: number
  readonly section: string
}

/** Returns the deterministically code-unit-sorted union of keys across two file snapshots. */
function collectSortedFileMapPaths(
  baseFiles: ReadonlyMap<string, string>,
  currentFiles: ReadonlyMap<string, string>
): string[] {
  return [...new Set([...baseFiles.keys(), ...currentFiles.keys()])].sort(compareCodeUnits)
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) return []
  const lf = text.replaceAll('\r\n', '\n')
  const body = lf.endsWith('\n') ? lf.slice(0, -1) : lf
  return body.length === 0 ? [''] : body.split('\n')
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

function diffModifiedFile(path: string, beforeText: string, afterText: string): FileDiffSummary {
  const beforeLines = splitTextLines(beforeText)
  const afterLines = splitTextLines(afterText)

  const { prefixCount, suffixCount, ops: middleOps } = diffLineArrays(beforeLines, afterLines)
  if (prefixCount === beforeLines.length && prefixCount === afterLines.length) {
    // Only trailing newline / line-ending differed.
    return { added: 0, removed: 0, hunks: 0, section: '' }
  }

  const leadingStart = Math.max(0, prefixCount - UNIFIED_DIFF_CONTEXT_LINES)
  const trailingCount = Math.min(suffixCount, UNIFIED_DIFF_CONTEXT_LINES)

  const ops: LineDiffOp[] = []
  for (let index = leadingStart; index < prefixCount; index += 1) {
    ops.push({
      kind: 'equal',
      line: beforeLines[index],
      oldLine: index + 1,
      newLine: index + 1
    })
  }
  ops.push(...middleOps)

  const suffixOldStart = beforeLines.length - suffixCount
  const suffixNewStart = afterLines.length - suffixCount
  for (let offset = 0; offset < trailingCount; offset += 1) {
    ops.push({
      kind: 'equal',
      line: beforeLines[suffixOldStart + offset],
      oldLine: suffixOldStart + offset + 1,
      newLine: suffixNewStart + offset + 1
    })
  }

  let added = 0
  let removed = 0
  const changedIndices: number[] = []
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]
    if (op.kind === 'add') {
      added += 1
      changedIndices.push(index)
    } else if (op.kind === 'remove') {
      removed += 1
      changedIndices.push(index)
    }
  }

  const hunkTexts: string[] = []
  let hunkStart = -1
  let hunkEnd = -1
  for (const changedIndex of changedIndices) {
    const nextStart = Math.max(0, changedIndex - UNIFIED_DIFF_CONTEXT_LINES)
    const nextEnd = Math.min(ops.length - 1, changedIndex + UNIFIED_DIFF_CONTEXT_LINES)
    if (hunkStart === -1) {
      hunkStart = nextStart
      hunkEnd = nextEnd
    } else if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd
    } else {
      hunkTexts.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1), 'standard'))
      hunkStart = nextStart
      hunkEnd = nextEnd
    }
  }
  if (hunkStart !== -1) {
    hunkTexts.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1), 'standard'))
  }

  const section =
    hunkTexts.length > 0 ? [`--- a/${path}`, `+++ b/${path}`, ...hunkTexts].join('\n') : ''

  return { added, removed, hunks: hunkTexts.length, section }
}

/**
 * Pure TypeScript line-level diff and patch churn calculator (`punchtape` / arXiv:2611.34875).
 * Produces exact added/removed line counts, hunk counts, and a bounded standard unified diff
 * across created, modified, and deleted files.
 */
function computePatchChurn(
  baseFiles: ReadonlyMap<string, string>,
  currentFiles: ReadonlyMap<string, string>,
  maxDiffChars = DEFAULT_MAX_UNIFIED_DIFF_CHARS
): PatchChurnResult {
  const allPaths = collectSortedFileMapPaths(baseFiles, currentFiles)

  let modifiedFiles = 0
  let addedLines = 0
  let removedLines = 0
  let changedHunks = 0
  const sections: string[] = []

  for (const path of allPaths) {
    const before = baseFiles.get(path)
    const after = currentFiles.get(path)
    if (before === after) continue

    modifiedFiles += 1

    if (before === undefined && after !== undefined) {
      const afterLines = splitTextLines(after)
      addedLines += afterLines.length
      if (afterLines.length > 0) {
        changedHunks += 1
        const header = `@@ -0,0 +1,${afterLines.length} @@`
        const body = afterLines.map((line) => `+${line}`)
        sections.push(['--- /dev/null', `+++ b/${path}`, header, ...body].join('\n'))
      } else {
        sections.push(['--- /dev/null', `+++ b/${path}`].join('\n'))
      }
      continue
    }

    if (before !== undefined && after === undefined) {
      const beforeLines = splitTextLines(before)
      removedLines += beforeLines.length
      if (beforeLines.length > 0) {
        changedHunks += 1
        const header = `@@ -1,${beforeLines.length} +0,0 @@`
        const body = beforeLines.map((line) => `-${line}`)
        sections.push([`--- a/${path}`, '+++ /dev/null', header, ...body].join('\n'))
      } else {
        sections.push([`--- a/${path}`, '+++ /dev/null'].join('\n'))
      }
      continue
    }

    if (before !== undefined && after !== undefined) {
      const diff = diffModifiedFile(path, before, after)
      addedLines += diff.added
      removedLines += diff.removed
      changedHunks += diff.hunks
      if (diff.section.length > 0) {
        sections.push(diff.section)
      }
    }
  }

  const rawDiff = sections.join('\n')
  const limit = Math.max(0, Math.floor(maxDiffChars))
  const unifiedDiff =
    limit > 0 && rawDiff.length > limit
      ? `${rawDiff.slice(0, limit)}\n... [diff truncated]`
      : limit === 0
        ? ''
        : rawDiff

  return {
    churn: {
      modifiedFiles,
      addedLines,
      removedLines,
      changedHunks,
      totalChurnLines: addedLines + removedLines
    },
    unifiedDiff
  }
}

/**
 * Extracts zero-context line-level patch hunks between `baseContent` and `currentContent`
 * using Myers diff. Newly added files are represented as a single `add-file` hunk, and
 * deleted files are represented as a single `delete-file` hunk.
 */
function extractFileHunks(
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

  const { prefixCount, ops } = diffLineArrays(baseRaw, curRaw)

  const hunks: PatchHunk[] = []
  let oldCursor = prefixCount
  let newCursor = prefixCount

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
function revertSingleHunk(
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

export type { PatchChurnMetrics, PatchChurnResult, PatchHunk, PatchHunkKind }
export {
  buildCandidateWithRevertedHunks,
  collectSortedFileMapPaths,
  computePatchChurn,
  extractFileHunks,
  revertSingleHunk
}
