/**
 * Pure TypeScript `Int32Array` Myers line-diff kernel and unified hunk formatter.
 * Callers retain ownership of their line-splitting semantics (LF, raw line endings, etc.).
 */

const DEFAULT_MAX_MYERS_DISTANCE = 2_000

type LineDiffOpKind = 'equal' | 'remove' | 'add'

interface LineDiffOp {
  readonly kind: LineDiffOpKind
  readonly line: string
  readonly oldLine: number
  readonly newLine: number
}

interface MyersDiffOptions {
  readonly maxDistance?: number
  readonly onDistanceExceeded?: 'linear' | 'null'
}

interface TrimmedLineDiff<Ops extends readonly LineDiffOp[] | null = LineDiffOp[]> {
  readonly prefixCount: number
  readonly suffixCount: number
  readonly ops: Ops
}

type UnifiedHunkStyle = 'standard' | 'spaced'

function backtrackMyers(
  trace: readonly Int32Array[],
  before: readonly string[],
  after: readonly string[],
  finalDistance: number,
  baseOldLine: number,
  baseNewLine: number
): LineDiffOp[] {
  const reversed: LineDiffOp[] = []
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

function linearFallbackDiff(
  before: readonly string[],
  after: readonly string[],
  baseOldLine: number,
  baseNewLine: number
): LineDiffOp[] {
  const ops: LineDiffOp[] = []
  for (let index = 0; index < before.length; index += 1) {
    ops.push({
      kind: 'remove',
      line: before[index],
      oldLine: baseOldLine + index + 1,
      newLine: baseNewLine
    })
  }
  for (let index = 0; index < after.length; index += 1) {
    ops.push({
      kind: 'add',
      line: after[index],
      oldLine: baseOldLine + before.length,
      newLine: baseNewLine + index + 1
    })
  }
  return ops
}

/**
 * Computes a minimal Myers edit script over two pre-split line slices using 1-based line
 * coordinates offset by `baseOldLine` / `baseNewLine`.
 */
function diffLineSlice(
  before: readonly string[],
  after: readonly string[],
  baseOldLine?: number,
  baseNewLine?: number,
  options?: MyersDiffOptions & { readonly onDistanceExceeded?: 'linear' }
): LineDiffOp[]
function diffLineSlice(
  before: readonly string[],
  after: readonly string[],
  baseOldLine: number,
  baseNewLine: number,
  options: MyersDiffOptions & { readonly onDistanceExceeded: 'null' }
): LineDiffOp[] | null
function diffLineSlice(
  before: readonly string[],
  after: readonly string[],
  baseOldLine = 0,
  baseNewLine = 0,
  options?: MyersDiffOptions
): LineDiffOp[] | null {
  const n = before.length
  const m = after.length
  if (n === 0 && m === 0) return []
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

  const rawMax = options?.maxDistance ?? DEFAULT_MAX_MYERS_DISTANCE
  const maxDistance = Number.isFinite(rawMax)
    ? Math.max(0, Math.floor(rawMax))
    : DEFAULT_MAX_MYERS_DISTANCE
  const maxD = Math.min(n + m, maxDistance)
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

  if (options?.onDistanceExceeded === 'null') return null
  return linearFallbackDiff(before, after, baseOldLine, baseNewLine)
}

/**
 * Trims identical leading/trailing lines and runs `diffLineSlice` on the differing middle.
 */
function diffLineArrays(
  before: readonly string[],
  after: readonly string[],
  options?: MyersDiffOptions & { readonly onDistanceExceeded?: 'linear' }
): TrimmedLineDiff<LineDiffOp[]>
function diffLineArrays(
  before: readonly string[],
  after: readonly string[],
  options: MyersDiffOptions & { readonly onDistanceExceeded: 'null' }
): TrimmedLineDiff<LineDiffOp[] | null>
function diffLineArrays(
  before: readonly string[],
  after: readonly string[],
  options?: MyersDiffOptions
): TrimmedLineDiff<LineDiffOp[] | null> {
  let prefixCount = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefixCount < maxPrefix && before[prefixCount] === after[prefixCount]) {
    prefixCount += 1
  }

  if (prefixCount === before.length && prefixCount === after.length) {
    return { prefixCount, suffixCount: 0, ops: [] }
  }

  let suffixCount = 0
  const maxSuffix = Math.min(before.length - prefixCount, after.length - prefixCount)
  while (
    suffixCount < maxSuffix &&
    before[before.length - 1 - suffixCount] === after[after.length - 1 - suffixCount]
  ) {
    suffixCount += 1
  }

  const middleBefore = before.slice(prefixCount, before.length - suffixCount)
  const middleAfter = after.slice(prefixCount, after.length - suffixCount)
  const ops =
    options?.onDistanceExceeded === 'null'
      ? diffLineSlice(middleBefore, middleAfter, prefixCount, prefixCount, {
          ...options,
          onDistanceExceeded: 'null'
        })
      : diffLineSlice(middleBefore, middleAfter, prefixCount, prefixCount, {
          ...options,
          onDistanceExceeded: 'linear'
        })

  return { prefixCount, suffixCount, ops }
}

/**
 * Formats a contiguous hunk of `LineDiffOp` records with its `@@ -old +new @@` header.
 * Use `'standard'` for POSIX unified diff markers (` `, `-`, `+`) or `'spaced'` for
 * padded tool diff previews (`  `, `- `, `+ `).
 */
function formatUnifiedHunk(
  ops: readonly LineDiffOp[],
  style: UnifiedHunkStyle = 'standard'
): string {
  let oldStart = 0
  let newStart = 0
  let oldCount = 0
  let newCount = 0

  for (const op of ops) {
    if (op.kind === 'equal') {
      if (oldCount === 0) oldStart = op.oldLine
      if (newCount === 0) newStart = op.newLine
      oldCount += 1
      newCount += 1
    } else if (op.kind === 'remove') {
      if (oldCount === 0) oldStart = op.oldLine
      oldCount += 1
    } else {
      if (newCount === 0) newStart = op.newLine
      newCount += 1
    }
  }

  if (oldCount === 0) oldStart = ops[0]?.oldLine ?? 0
  if (newCount === 0) newStart = ops[0]?.newLine ?? 0

  const equalPrefix = style === 'spaced' ? '  ' : ' '
  const removePrefix = style === 'spaced' ? '- ' : '-'
  const addPrefix = style === 'spaced' ? '+ ' : '+'

  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`]
  for (const op of ops) {
    if (op.kind === 'equal') lines.push(`${equalPrefix}${op.line}`)
    else if (op.kind === 'remove') lines.push(`${removePrefix}${op.line}`)
    else lines.push(`${addPrefix}${op.line}`)
  }
  return lines.join('\n')
}

export type { LineDiffOp, LineDiffOpKind, MyersDiffOptions, TrimmedLineDiff, UnifiedHunkStyle }
export { DEFAULT_MAX_MYERS_DISTANCE, diffLineArrays, diffLineSlice, formatUnifiedHunk }
