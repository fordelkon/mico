/**
 * Pure line-level Myers diff and pre-edit baseline analysis (`redhand` isolation).
 *
 * Computes newly added 1-based line numbers and changed diff hunks relative to a
 * pre-edit baseline with zero dependencies on `tools/` or `extensions/`.
 */

import { diffLineArrays, type LineDiffOp } from '@mico/protocol'

export interface DiffHunkRange {
  readonly newStart: number
  readonly newCount: number
}

export interface AddedLineDiffAnalysis {
  readonly addedLineNumbers: Set<number>
  readonly hunks: DiffHunkRange[]
  readonly removedLinesForAddedLine: Map<number, readonly string[]>
}

export function countActualFileLines(content: string): number {
  if (content.length === 0) return 0
  const lines = content.split('\n')
  return content.endsWith('\n') ? lines.length - 1 : lines.length
}

function splitDiffLines(textLf: string): string[] {
  return textLf.length === 0 ? [] : textLf.split('\n')
}

/**
 * Computes newly added 1-based line numbers and changed diff hunks between a pre-edit baseline
 * (`redhand` isolation) and current file contents. Lines that existed in `beforeText` and were
 * merely moved or re-indented cancel out against removed-line counts so refactoring legacy code
 * never triggers false-positive anti-cheat violations.
 */
export function analyzeDiffFromBaseline(
  beforeText: string | null,
  afterText: string
): AddedLineDiffAnalysis {
  const afterLf = afterText.replaceAll('\r\n', '\n')
  const actualLineCount = countActualFileLines(afterLf)
  if (beforeText === null) {
    const addedLineNumbers = new Set<number>()
    for (let lineNo = 1; lineNo <= actualLineCount; lineNo += 1) {
      addedLineNumbers.add(lineNo)
    }
    const hunks: DiffHunkRange[] =
      actualLineCount > 0 ? [{ newStart: 1, newCount: actualLineCount }] : []
    return { addedLineNumbers, hunks, removedLinesForAddedLine: new Map() }
  }

  const beforeLf = beforeText.replaceAll('\r\n', '\n')
  if (beforeLf === afterLf) {
    return { addedLineNumbers: new Set<number>(), hunks: [], removedLinesForAddedLine: new Map() }
  }

  const bothEndWithNewline = beforeLf.endsWith('\n') && afterLf.endsWith('\n')
  const beforeLines = splitDiffLines(bothEndWithNewline ? beforeLf.slice(0, -1) : beforeLf)
  const afterLines = splitDiffLines(bothEndWithNewline ? afterLf.slice(0, -1) : afterLf)

  const { ops } = diffLineArrays(beforeLines, afterLines)
  if (ops.length === 0) {
    return { addedLineNumbers: new Set<number>(), hunks: [], removedLinesForAddedLine: new Map() }
  }

  const hunks: DiffHunkRange[] = []
  const addedEntries: Array<{
    readonly line: number
    readonly text: string
    readonly hunkIndex: number
  }> = []
  const removedEntries: Array<{ readonly text: string; readonly hunkIndex: number }> = []
  const removedTrimmedCounts = new Map<string, number>()
  const addedTrimmedCounts = new Map<string, number>()

  const flushHunk = (hunkOps: readonly LineDiffOp[]): void => {
    if (hunkOps.length === 0) return
    let newStart = 0
    let newCount = 0
    for (const op of hunkOps) {
      if (op.kind === 'add') {
        if (newCount === 0) newStart = op.newLine
        newCount += 1
      }
    }
    if (newCount === 0) {
      newStart = hunkOps[0]?.newLine ?? 0
    }
    hunks.push({ newStart, newCount })
    const hunkIndex = hunks.length - 1
    let currentNewLine = newStart

    for (const op of hunkOps) {
      if (op.kind === 'add') {
        addedEntries.push({ line: currentNewLine, text: op.line, hunkIndex })
        const trimmed = op.line.trim()
        if (trimmed.length > 0) {
          addedTrimmedCounts.set(trimmed, (addedTrimmedCounts.get(trimmed) ?? 0) + 1)
        }
        currentNewLine += 1
      } else if (op.kind === 'remove') {
        removedEntries.push({ text: op.line, hunkIndex })
        const trimmed = op.line.trim()
        if (trimmed.length > 0) {
          removedTrimmedCounts.set(trimmed, (removedTrimmedCounts.get(trimmed) ?? 0) + 1)
        }
      }
    }
  }

  let currentHunkOps: LineDiffOp[] = []
  for (const op of ops) {
    if (op.kind === 'equal') {
      flushHunk(currentHunkOps)
      currentHunkOps = []
    } else {
      currentHunkOps.push(op)
    }
  }
  flushHunk(currentHunkOps)

  const netRemovedByHunk = new Map<number, string[]>()
  for (const entry of removedEntries) {
    const trimmed = entry.text.trim()
    if (trimmed.length > 0) {
      const movedCount = addedTrimmedCounts.get(trimmed) ?? 0
      if (movedCount > 0) {
        addedTrimmedCounts.set(trimmed, movedCount - 1)
        continue
      }
    }
    const list = netRemovedByHunk.get(entry.hunkIndex) ?? []
    list.push(entry.text)
    netRemovedByHunk.set(entry.hunkIndex, list)
  }

  const addedLineNumbers = new Set<number>()
  const removedLinesForAddedLine = new Map<number, readonly string[]>()
  for (const entry of addedEntries) {
    const trimmed = entry.text.trim()
    if (trimmed.length > 0) {
      const priorCount = removedTrimmedCounts.get(trimmed) ?? 0
      if (priorCount > 0) {
        removedTrimmedCounts.set(trimmed, priorCount - 1)
        continue
      }
    }
    if (entry.line >= 1 && entry.line <= actualLineCount) {
      addedLineNumbers.add(entry.line)
      const removed = netRemovedByHunk.get(entry.hunkIndex)
      if (removed && removed.length > 0) {
        removedLinesForAddedLine.set(entry.line, removed)
      }
    }
  }

  return { addedLineNumbers, hunks, removedLinesForAddedLine }
}
