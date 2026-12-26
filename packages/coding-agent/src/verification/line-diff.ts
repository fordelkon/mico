/**
 * Pure line-level Myers diff and pre-edit baseline analysis (`redhand` isolation).
 *
 * Computes newly added 1-based line numbers and changed diff hunks relative to a
 * pre-edit baseline with zero dependencies on `tools/` or `extensions/`.
 */

const MAX_MYERS_DISTANCE = 2_000

interface DiffOp {
  readonly kind: 'equal' | 'remove' | 'add'
  readonly line: string
  readonly oldLine: number
  readonly newLine: number
}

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

function backtrackMyers(
  trace: readonly Int32Array[],
  before: readonly string[],
  after: readonly string[],
  finalDistance: number,
  baseOldLine: number,
  baseNewLine: number
): DiffOp[] {
  const reversed: DiffOp[] = []
  let x = before.length
  let y = after.length

  for (let d = finalDistance; d > 0; d -= 1) {
    const prevV = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d]) ? k + 1 : k - 1
    const prevX = prevV[prevK + d]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      reversed.push({
        kind: 'equal',
        line: before[x - 1],
        oldLine: baseOldLine + x,
        newLine: baseNewLine + y
      })
      x -= 1
      y -= 1
    }

    if (x === prevX) {
      reversed.push({
        kind: 'add',
        line: after[y - 1],
        oldLine: baseOldLine + x,
        newLine: baseNewLine + y
      })
      y -= 1
    } else {
      reversed.push({
        kind: 'remove',
        line: before[x - 1],
        oldLine: baseOldLine + x,
        newLine: baseNewLine + y
      })
      x -= 1
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({
      kind: 'equal',
      line: before[x - 1],
      oldLine: baseOldLine + x,
      newLine: baseNewLine + y
    })
    x -= 1
    y -= 1
  }

  reversed.reverse()
  return reversed
}

function diffLineSlice(
  before: readonly string[],
  after: readonly string[],
  baseOldLine: number,
  baseNewLine: number
): DiffOp[] {
  const n = before.length
  const m = after.length
  if (n === 0) {
    return after.map((line, index) => ({
      kind: 'add',
      line,
      oldLine: baseOldLine,
      newLine: baseNewLine + index + 1
    }))
  }
  if (m === 0) {
    return before.map((line, index) => ({
      kind: 'remove',
      line,
      oldLine: baseOldLine + index + 1,
      newLine: baseNewLine
    }))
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
        return backtrackMyers(trace, before, after, d, baseOldLine, baseNewLine)
      }
    }
  }

  // Fallback for very large rewrites exceeding MAX_MYERS_DISTANCE edits: stay O(N).
  const fallback: DiffOp[] = []
  for (let index = 0; index < n; index += 1) {
    fallback.push({
      kind: 'remove',
      line: before[index],
      oldLine: baseOldLine + index + 1,
      newLine: baseNewLine
    })
  }
  for (let index = 0; index < m; index += 1) {
    fallback.push({
      kind: 'add',
      line: after[index],
      oldLine: baseOldLine + n,
      newLine: baseNewLine + index + 1
    })
  }
  return fallback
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

  let prefix = 0
  const maxPrefix = Math.min(beforeLines.length, afterLines.length)
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1
  }
  if (prefix === beforeLines.length && prefix === afterLines.length) {
    return { addedLineNumbers: new Set<number>(), hunks: [], removedLinesForAddedLine: new Map() }
  }

  let suffix = 0
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix)
  while (
    suffix < maxSuffix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix)
  const middleAfter = afterLines.slice(prefix, afterLines.length - suffix)
  const ops = diffLineSlice(middleBefore, middleAfter, prefix, prefix)

  const hunks: DiffHunkRange[] = []
  const addedEntries: Array<{
    readonly line: number
    readonly text: string
    readonly hunkIndex: number
  }> = []
  const removedEntries: Array<{ readonly text: string; readonly hunkIndex: number }> = []
  const removedTrimmedCounts = new Map<string, number>()
  const addedTrimmedCounts = new Map<string, number>()

  const flushHunk = (hunkOps: readonly DiffOp[]): void => {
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

  let currentHunkOps: DiffOp[] = []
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
