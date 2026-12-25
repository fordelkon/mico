import { assertEditSize } from './edit-size'

type EditSpan = {
  start: number
  end: number
}

type EditMatchResult = {
  mode: 'exact' | 'fuzzy'
  spans: EditSpan[]
}

type WindowedDiffResult = {
  diff: string
  firstChangedLine: number
  addedLines: number
  removedLines: number
}

type IndexedLine = {
  raw: string
  start: number
  end: number
  normalized: string
}

type GraphemeMapEntry = {
  normStart: number
  normEnd: number
  rawStart: number
  rawEnd: number
}

type DiffOp = {
  kind: 'equal' | 'remove' | 'add'
  line: string
  oldLine: number
  newLine: number
}

type BomSplitResult = {
  bom: string
  content: string
}

type LineGraphemeMap = {
  normalized: string
  entries: GraphemeMapEntry[]
}

const SMART_SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B]/g
const SMART_DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F]/g
const UNICODE_DASHES = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g
const UNICODE_SPACES = /[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g
const TRAILING_SPACES = /[ \t\u00A0\u2002-\u200A\u202F\u205F\u3000]+$/
const MAX_MYERS_DISTANCE = 2_000

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function splitBom(text: string): BomSplitResult {
  if (text.startsWith('\uFEFF')) {
    return { bom: '\uFEFF', content: text.slice(1) }
  }
  return { bom: '', content: text }
}

function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlf = text.indexOf('\r\n')
  if (crlf === -1) return '\n'
  const lf = text.indexOf('\n')
  return lf === -1 || crlf < lf ? '\r\n' : '\n'
}

function normalizeTextSegment(segment: string): string {
  return segment
    .normalize('NFKC')
    .replace(SMART_SINGLE_QUOTES, "'")
    .replace(SMART_DOUBLE_QUOTES, '"')
    .replace(UNICODE_DASHES, '-')
    .replace(UNICODE_SPACES, ' ')
}

function normalizeLine(line: string): string {
  const withoutTrailing = line.replace(TRAILING_SPACES, '')
  return normalizeTextSegment(withoutTrailing).replace(/[ \t]+$/, '')
}

function normalizeForFuzzyMatch(text: string): string {
  return text.split('\n').map(normalizeLine).join('\n')
}

function indexLines(sourceLf: string): IndexedLine[] {
  const rawLines = sourceLf.split('\n')
  const indexed: IndexedLine[] = []
  let offset = 0
  for (const raw of rawLines) {
    const end = offset + raw.length
    indexed.push({
      raw,
      start: offset,
      end,
      normalized: normalizeLine(raw)
    })
    offset = end + 1
  }
  return indexed
}

function buildLineGraphemeMap(rawLine: string): LineGraphemeMap {
  const trimmedRaw = rawLine.replace(TRAILING_SPACES, '')
  const entries: GraphemeMapEntry[] = []
  let normalized = ''
  for (const segment of graphemeSegmenter.segment(trimmedRaw)) {
    const piece = normalizeTextSegment(segment.segment)
    const normStart = normalized.length
    normalized += piece
    entries.push({
      normStart,
      normEnd: normalized.length,
      rawStart: segment.index,
      rawEnd: segment.index + segment.segment.length
    })
  }
  // Trim any trailing spaces created by NFKC normalization (e.g. compatibility spaces).
  const finalNormalized = normalized.replace(/[ \t]+$/, '')
  return { normalized: finalNormalized, entries }
}

function mapNormalizedRangeToRaw(
  entries: readonly GraphemeMapEntry[],
  normStart: number,
  normEnd: number
): EditSpan | null {
  if (normStart === normEnd) return null
  let rawStart: number | undefined
  let rawEnd: number | undefined
  for (const entry of entries) {
    if (rawStart === undefined && entry.normStart === normStart) {
      rawStart = entry.rawStart
    }
    if (entry.normEnd === normEnd) {
      rawEnd = entry.rawEnd
      if (rawStart !== undefined) break
    }
  }
  if (rawStart === undefined || rawEnd === undefined) return null
  return { start: rawStart, end: rawEnd }
}

function findSingleLineFuzzyMatches(
  sourceLines: readonly IndexedLine[],
  targetRawLine: string,
  targetNorm: string
): EditSpan[] {
  const spans: EditSpan[] = []
  const targetHasTrailingSpace = TRAILING_SPACES.test(targetRawLine)

  for (const line of sourceLines) {
    if (line.normalized === targetNorm) {
      if (targetHasTrailingSpace) {
        spans.push({ start: line.start, end: line.end })
      } else {
        const { entries } = buildLineGraphemeMap(line.raw)
        const mapped = mapNormalizedRangeToRaw(entries, 0, targetNorm.length)
        const rawEnd = mapped ? mapped.end : line.raw.replace(TRAILING_SPACES, '').length
        spans.push({ start: line.start, end: line.start + rawEnd })
      }
      continue
    }
    if (!line.normalized.includes(targetNorm)) continue

    const { normalized, entries } = buildLineGraphemeMap(line.raw)
    let searchFrom = 0
    while (searchFrom <= normalized.length - targetNorm.length) {
      const idx = normalized.indexOf(targetNorm, searchFrom)
      if (idx === -1) break
      const mapped = mapNormalizedRangeToRaw(entries, idx, idx + targetNorm.length)
      if (mapped) {
        const reachesLineEnd = idx + targetNorm.length === normalized.length
        const rawEnd = reachesLineEnd && targetHasTrailingSpace ? line.raw.length : mapped.end
        spans.push({
          start: line.start + mapped.start,
          end: line.start + rawEnd
        })
        searchFrom = idx + targetNorm.length
      } else {
        searchFrom = idx + 1
      }
    }
  }
  return spans
}

function findMultiLineFuzzyMatches(
  sourceLines: readonly IndexedLine[],
  targetRawLines: readonly string[],
  targetNormLines: readonly string[]
): EditSpan[] {
  const lineCount = targetRawLines.length
  if (sourceLines.length < lineCount) return []

  const spans: EditSpan[] = []
  let lastEnd = -1
  const lastIndex = lineCount - 1
  const lastTargetHasTrailingSpace = TRAILING_SPACES.test(targetRawLines[lastIndex])

  for (let startLine = 0; startLine <= sourceLines.length - lineCount; startLine++) {
    let middleMatches = true
    for (let offset = 1; offset < lastIndex; offset++) {
      if (sourceLines[startLine + offset].normalized !== targetNormLines[offset]) {
        middleMatches = false
        break
      }
    }
    if (!middleMatches) continue

    const firstSource = sourceLines[startLine]
    const firstTargetNorm = targetNormLines[0]
    let spanStart: number | undefined
    if (firstTargetNorm === '') {
      if (targetRawLines[0] === '') {
        spanStart = firstSource.end
      } else if (firstSource.normalized === '') {
        spanStart = firstSource.start
      }
    } else if (firstSource.normalized === firstTargetNorm) {
      spanStart = firstSource.start
    } else if (firstSource.normalized.endsWith(firstTargetNorm)) {
      const { normalized, entries } = buildLineGraphemeMap(firstSource.raw)
      const normStart = normalized.length - firstTargetNorm.length
      const mapped = mapNormalizedRangeToRaw(entries, normStart, normalized.length)
      if (mapped) spanStart = firstSource.start + mapped.start
    }
    if (spanStart === undefined || spanStart < lastEnd) continue

    const lastSource = sourceLines[startLine + lastIndex]
    const lastTargetNorm = targetNormLines[lastIndex]
    let spanEnd: number | undefined
    if (lastTargetNorm === '') {
      if (targetRawLines[lastIndex] === '') {
        spanEnd = lastSource.start
      } else if (lastSource.normalized === '') {
        spanEnd = lastSource.end
      }
    } else if (lastSource.normalized === lastTargetNorm) {
      spanEnd = lastSource.end
    } else if (lastSource.normalized.startsWith(lastTargetNorm)) {
      const { normalized, entries } = buildLineGraphemeMap(lastSource.raw)
      const mapped = mapNormalizedRangeToRaw(entries, 0, lastTargetNorm.length)
      if (mapped) {
        const reachesLineEnd = lastTargetNorm.length === normalized.length
        const rawEnd =
          reachesLineEnd && lastTargetHasTrailingSpace ? lastSource.raw.length : mapped.end
        spanEnd = lastSource.start + rawEnd
      }
    }
    if (spanEnd === undefined || spanEnd < spanStart) continue

    spans.push({ start: spanStart, end: spanEnd })
    lastEnd = spanEnd
  }

  return spans
}

/**
 * Finds exact matches of `targetLf` in `sourceLf` first. Only when zero exact
 * matches exist does it fall back to fuzzy matching, mapping spans back to exact
 * offsets in `sourceLf` so untouched lines preserve original bytes.
 */
function findEditMatches(sourceLf: string, targetLf: string): EditMatchResult {
  if (targetLf.length === 0) return { mode: 'exact', spans: [] }

  const exactSpans: EditSpan[] = []
  let position = 0
  while (position <= sourceLf.length - targetLf.length) {
    const index = sourceLf.indexOf(targetLf, position)
    if (index === -1) break
    exactSpans.push({ start: index, end: index + targetLf.length })
    position = index + targetLf.length
  }
  if (exactSpans.length > 0) {
    return { mode: 'exact', spans: exactSpans }
  }

  const normalizedTarget = normalizeForFuzzyMatch(targetLf)
  if (normalizedTarget.length === 0) {
    return { mode: 'fuzzy', spans: [] }
  }

  const sourceLines = indexLines(sourceLf)
  const targetRawLines = targetLf.split('\n')
  const targetNormLines = targetRawLines.map(normalizeLine)
  const fuzzySpans =
    targetRawLines.length === 1
      ? findSingleLineFuzzyMatches(sourceLines, targetRawLines[0], targetNormLines[0])
      : findMultiLineFuzzyMatches(sourceLines, targetRawLines, targetNormLines)

  return { mode: 'fuzzy', spans: fuzzySpans }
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

  for (let d = finalDistance; d > 0; d--) {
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
      x--
      y--
    }

    if (x === prevX) {
      reversed.push({
        kind: 'add',
        line: after[y - 1],
        oldLine: baseOldLine + x,
        newLine: baseNewLine + y
      })
      y--
    } else {
      reversed.push({
        kind: 'remove',
        line: before[x - 1],
        oldLine: baseOldLine + x,
        newLine: baseNewLine + y
      })
      x--
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({
      kind: 'equal',
      line: before[x - 1],
      oldLine: baseOldLine + x,
      newLine: baseNewLine + y
    })
    x--
    y--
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

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && before[x] === after[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x === n && y === m) {
        return backtrackMyers(trace, before, after, d, baseOldLine, baseNewLine)
      }
    }
  }

  // Fallback for very large rewrites exceeding MAX_MYERS_DISTANCE edits: stay O(N).
  const fallback: DiffOp[] = []
  for (let index = 0; index < n; index++) {
    fallback.push({
      kind: 'remove',
      line: before[index],
      oldLine: baseOldLine + index + 1,
      newLine: baseNewLine
    })
  }
  for (let index = 0; index < m; index++) {
    fallback.push({
      kind: 'add',
      line: after[index],
      oldLine: baseOldLine + n,
      newLine: baseNewLine + index + 1
    })
  }
  return fallback
}

function splitDiffLines(textLf: string): string[] {
  return textLf.length === 0 ? [] : textLf.split('\n')
}

function formatHunk(ops: readonly DiffOp[]): string {
  let oldStart = 0
  let newStart = 0
  let oldCount = 0
  let newCount = 0

  for (const op of ops) {
    if (op.kind === 'equal') {
      if (oldCount === 0) oldStart = op.oldLine
      if (newCount === 0) newStart = op.newLine
      oldCount++
      newCount++
    } else if (op.kind === 'remove') {
      if (oldCount === 0) oldStart = op.oldLine
      oldCount++
    } else {
      if (newCount === 0) newStart = op.newLine
      newCount++
    }
  }

  if (oldCount === 0) {
    oldStart = ops[0]?.oldLine ?? 0
  }
  if (newCount === 0) {
    newStart = ops[0]?.newLine ?? 0
  }

  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`]
  for (const op of ops) {
    if (op.kind === 'equal') lines.push(`  ${op.line}`)
    else if (op.kind === 'remove') lines.push(`- ${op.line}`)
    else lines.push(`+ ${op.line}`)
  }
  return lines.join('\n')
}

/**
 * Generates a compact windowed unified diff without quadratic blowup on large files.
 */
function generateWindowedDiff(
  beforeLf: string,
  afterLf: string,
  contextLines = 4
): WindowedDiffResult {
  const safeContext = Math.max(0, contextLines)
  const bothEndWithNewline = beforeLf.endsWith('\n') && afterLf.endsWith('\n')
  const beforeLines = splitDiffLines(bothEndWithNewline ? beforeLf.slice(0, -1) : beforeLf)
  const afterLines = splitDiffLines(bothEndWithNewline ? afterLf.slice(0, -1) : afterLf)

  let prefix = 0
  const maxPrefix = Math.min(beforeLines.length, afterLines.length)
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix++
  }

  if (prefix === beforeLines.length && prefix === afterLines.length) {
    return { diff: '', firstChangedLine: 0, addedLines: 0, removedLines: 0 }
  }

  let suffix = 0
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix)
  while (
    suffix < maxSuffix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const leadingStart = Math.max(0, prefix - safeContext)
  const trailingCount = Math.min(suffix, safeContext)
  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix)
  const middleAfter = afterLines.slice(prefix, afterLines.length - suffix)

  const ops: DiffOp[] = []
  for (let index = leadingStart; index < prefix; index++) {
    ops.push({
      kind: 'equal',
      line: beforeLines[index],
      oldLine: index + 1,
      newLine: index + 1
    })
  }
  ops.push(...diffLineSlice(middleBefore, middleAfter, prefix, prefix))

  const suffixOldStart = beforeLines.length - suffix
  const suffixNewStart = afterLines.length - suffix
  for (let offset = 0; offset < trailingCount; offset++) {
    ops.push({
      kind: 'equal',
      line: beforeLines[suffixOldStart + offset],
      oldLine: suffixOldStart + offset + 1,
      newLine: suffixNewStart + offset + 1
    })
  }

  let addedLines = 0
  let removedLines = 0
  const changedIndices: number[] = []
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]
    if (op.kind === 'add') {
      addedLines++
      changedIndices.push(index)
    } else if (op.kind === 'remove') {
      removedLines++
      changedIndices.push(index)
    }
  }

  const hunks: string[] = []
  let hunkStart = -1
  let hunkEnd = -1
  for (const changedIndex of changedIndices) {
    const nextStart = Math.max(0, changedIndex - safeContext)
    const nextEnd = Math.min(ops.length - 1, changedIndex + safeContext)
    if (hunkStart === -1) {
      hunkStart = nextStart
      hunkEnd = nextEnd
    } else if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd
    } else {
      hunks.push(formatHunk(ops.slice(hunkStart, hunkEnd + 1)))
      hunkStart = nextStart
      hunkEnd = nextEnd
    }
  }
  if (hunkStart !== -1) {
    hunks.push(formatHunk(ops.slice(hunkStart, hunkEnd + 1)))
  }

  return {
    diff: hunks.join('\n'),
    firstChangedLine: prefix + 1,
    addedLines,
    removedLines
  }
}

/** Returns the 1-based line number for a character offset in LF-normalized text. */
function findLineNumberAtOffset(sourceLf: string, offset: number): number {
  let line = 1
  const clamped = Math.min(offset, sourceLf.length)
  for (let index = 0; index < clamped; index += 1) {
    if (sourceLf.charCodeAt(index) === 10) line += 1
  }
  return line
}

/**
 * Finds the best single candidate 1-based line number when an Edit `old_string` fails to match.
 * Scores candidate lines across the most distinctive non-trivial lines in `targetLf` rather than
 * blindly matching the first line (which is often boilerplate like `return {` or `} else {`).
 */
function findClosestEditLine(sourceLf: string, targetLf: string): number | null {
  const targetLines = targetLf
    .split('\n')
    .map((line, index) => ({ index, trimmed: normalizeLine(line.trim()) }))
    .filter((entry) => entry.trimmed.length >= 3)
  if (targetLines.length === 0) return null

  const sourceLines = sourceLf.split('\n')
  const normalizedSource = sourceLines.map((line) => normalizeLine(line.trim()))

  // Prefer longer, alphanumeric-rich anchor lines over boilerplate punctuation.
  const anchors = [...targetLines]
    .sort((left, right) => {
      const leftAlpha = left.trimmed.replace(/[^a-zA-Z0-9_$]/g, '').length
      const rightAlpha = right.trimmed.replace(/[^a-zA-Z0-9_$]/g, '').length
      return rightAlpha - leftAlpha || right.trimmed.length - left.trimmed.length
    })
    .slice(0, 4)

  let bestStartLine: number | null = null
  let bestScore = 0

  for (const anchor of anchors) {
    for (let srcIdx = 0; srcIdx < normalizedSource.length; srcIdx += 1) {
      const line = normalizedSource[srcIdx]
      const exact = line === anchor.trimmed
      const partial = !exact && line.includes(anchor.trimmed)
      if (!exact && !partial) continue

      const candidateStart = Math.max(0, srcIdx - anchor.index)
      let score = exact ? 3 : 1
      for (const other of targetLines) {
        if (other.index === anchor.index) continue
        const checkIdx = candidateStart + other.index
        if (checkIdx < 0 || checkIdx >= normalizedSource.length) continue
        if (normalizedSource[checkIdx] === other.trimmed) score += 2
        else if (normalizedSource[checkIdx].includes(other.trimmed)) score += 1
      }
      if (score > bestScore) {
        bestScore = score
        bestStartLine = candidateStart + 1
      }
    }
  }

  return bestStartLine
}

/**
 * Formats a compact, 1-based numbered source snippet centered around `centerLine` so a failed
 * Edit gives the agent exact live lines directly without burning an extra Read round-trip.
 */
function formatNumberedSnippet(
  sourceLf: string,
  centerLine: number,
  radius = 6,
  maxChars = 1_000
): string {
  const lines = sourceLf.split('\n')
  if (lines.length === 0) return ''
  const clampedCenter = Math.max(1, Math.min(lines.length, centerLine))
  const start = Math.max(1, clampedCenter - radius)
  const end = Math.min(lines.length, clampedCenter + radius)
  const width = String(end).length
  const out: string[] = []
  let used = 0
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    const formatted = `${String(lineNo).padStart(width, ' ')}| ${lines[lineNo - 1]}`
    if (out.length > 0 && used + formatted.length + 1 > maxChars) {
      out.push('... [snippet truncated]')
      break
    }
    out.push(formatted)
    used += formatted.length + 1
  }
  return out.join('\n')
}

/** Formats concise 1-line numbered previews for ambiguous multi-match Edit locations. */
function formatMultiMatchPreview(
  sourceLf: string,
  spans: readonly EditSpan[],
  maxMatches = 5
): string {
  const lines = sourceLf.split('\n')
  const previews: string[] = []
  for (const span of spans.slice(0, maxMatches)) {
    const lineNo = findLineNumberAtOffset(sourceLf, span.start)
    const text = (lines[lineNo - 1] ?? '').trim().slice(0, 100)
    previews.push(`  line ${lineNo}: ${text}`)
  }
  return previews.join('\n')
}

type EditHunkInput = {
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
}

type PlannedEditReplacement = {
  readonly hunkIndex: number
  readonly start: number
  readonly end: number
  readonly replacement: string
}

type ApplyEditHunksResult = {
  readonly nextLf: string
  readonly totalReplacements: number
  readonly matchMode: 'exact' | 'fuzzy'
  readonly previewLines: readonly string[]
}

/**
 * Matches every hunk against the original LF-normalized source, rejects ambiguous or
 * overlapping/nested spans, and applies all sorted replacements in one atomic pass.
 */
function applyEditHunks(sourceLf: string, hunks: readonly EditHunkInput[]): ApplyEditHunksResult {
  const planned: PlannedEditReplacement[] = []
  const previewLines: string[] = []
  let totalReplacements = 0
  let replacementBytes = 0
  let matchMode: 'exact' | 'fuzzy' = 'exact'

  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]
    const hunkLabel = hunks.length > 1 ? `Edit[${index}] ` : 'Edit '
    const beforeLf = hunk.old_string.replaceAll('\r\n', '\n')
    const afterLf = hunk.new_string.replaceAll('\r\n', '\n')
    const replaceAll = hunk.replace_all ?? false

    const matchResult = findEditMatches(sourceLf, beforeLf)
    if (matchResult.spans.length === 0) {
      const hintLine = findClosestEditLine(sourceLf, beforeLf)
      const locationHint =
        hintLine !== null
          ? ` Closest candidate starts near line ${hintLine}:\n${formatNumberedSnippet(sourceLf, hintLine)}\nCheck exact indentation and surrounding lines.`
          : ' Read the file again and copy the exact text to replace.'
      throw new Error(`${hunkLabel}old_string was not found.${locationHint}`)
    }

    if (!replaceAll) {
      const hasOverlap =
        matchResult.spans.length > 1 ||
        (matchResult.mode === 'exact'
          ? sourceLf.indexOf(beforeLf, matchResult.spans[0].start + 1) >= 0
          : findEditMatches(sourceLf.slice(matchResult.spans[0].start + 1), beforeLf).spans.length >
            0)
      if (hasOverlap) {
        const lineNumbers = matchResult.spans
          .slice(0, 6)
          .map((span) => findLineNumberAtOffset(sourceLf, span.start))
        const locations =
          matchResult.spans.length > 1
            ? ` Found ${matchResult.spans.length} matches at line(s) ${lineNumbers.join(', ')}:\n${formatMultiMatchPreview(sourceLf, matchResult.spans)}\n`
            : ' '
        throw new Error(
          `${hunkLabel}old_string must match exactly once.${locations}Include more surrounding text, or set replace_all=true to change every occurrence.`
        )
      }
    }

    const selectedSpans = replaceAll ? matchResult.spans : [matchResult.spans[0]]
    // Bound replace_all expansion before materializing repeated text. The final check
    // also counts unchanged spans, the BOM and restored line endings.
    replacementBytes += Buffer.byteLength(afterLf, 'utf8') * selectedSpans.length
    assertEditSize(replacementBytes, 'Edited content')
    const hunkChangesAnything = selectedSpans.some(
      (span) => sourceLf.slice(span.start, span.end) !== afterLf
    )
    if (!hunkChangesAnything) {
      throw new Error(
        `${hunkLabel}produced no change. Re-read the file and provide an actual change.`
      )
    }

    for (const span of selectedSpans) {
      planned.push({
        hunkIndex: index,
        start: span.start,
        end: span.end,
        replacement: afterLf
      })
    }

    totalReplacements += selectedSpans.length
    if (matchResult.mode === 'fuzzy') matchMode = 'fuzzy'
    previewLines.push(
      ...beforeLf.split('\n').map((line) => `- ${line}`),
      ...afterLf.split('\n').map((line) => `+ ${line}`)
    )
  }

  planned.sort(
    (left, right) =>
      left.start - right.start || left.end - right.end || left.hunkIndex - right.hunkIndex
  )

  for (let index = 1; index < planned.length; index += 1) {
    const previous = planned[index - 1]
    const current = planned[index]
    if (current.start < previous.end) {
      const firstHunk = Math.min(previous.hunkIndex, current.hunkIndex)
      const secondHunk = Math.max(previous.hunkIndex, current.hunkIndex)
      const overlapLine = findLineNumberAtOffset(sourceLf, current.start)
      throw new Error(
        `Edit[${firstHunk}] and Edit[${secondHunk}] match overlapping or nested spans near line ${overlapLine}. Combine overlapping changes into a single replacement or target distinct regions of the original file.`
      )
    }
  }

  let nextLf = ''
  let cursor = 0
  for (const item of planned) {
    nextLf += sourceLf.slice(cursor, item.start) + item.replacement
    cursor = item.end
  }
  nextLf += sourceLf.slice(cursor)

  if (nextLf === sourceLf) {
    throw new Error('Edit produced no change. Re-read the file and provide an actual change.')
  }

  return {
    nextLf,
    totalReplacements,
    matchMode,
    previewLines
  }
}

export {
  applyEditHunks,
  detectLineEnding,
  findClosestEditLine,
  findEditMatches,
  findLineNumberAtOffset,
  formatMultiMatchPreview,
  formatNumberedSnippet,
  generateWindowedDiff,
  normalizeForFuzzyMatch,
  splitBom,
  type ApplyEditHunksResult,
  type BomSplitResult,
  type EditHunkInput,
  type EditMatchResult,
  type EditSpan,
  type WindowedDiffResult
}
