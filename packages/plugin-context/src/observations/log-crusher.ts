import { splitsPair } from '@mico/coding-agent/primitives'

/**
 * Deterministic evidence-preserving crusher for non-JSON bulky observations:
 * unified diffs, grep/search listings, and command/test/build logs.
 *
 * Inspired by Headroom + NVlabs/SoL-Pi receipt compression:
 * - Zero LLM calls, sub-millisecond pure string processing.
 * - Every kept causal error, stack trace, diff header, or grep match line is verified
 *   verbatim against `text.includes(line)`.
 * - Guarantees `Buffer.byteLength(output, 'utf8') <= maxBytes` and valid UTF-16/UTF-8.
 */

const LOG_CRUSHER_MIN_BUDGET_BYTES = 128
const MIN_LINES_FOR_CRUSHING = 4
const MAX_CAUSAL_BLOCK_LINES = 24
const SUMMARY_TAIL_SCAN_LINES = 28

type LogCrusherKind = 'unified-diff' | 'grep-listing' | 'command-log'

interface LogCrusherOptions {
  readonly toolName?: string
  readonly handle?: string
  readonly maxBytes: number
  readonly isError?: boolean
}

const DIFF_GIT_RE = /^diff --git /
const DIFF_HEADER_RE =
  /^(?:diff --git |--- |\+\+\+ |index [0-9a-f]+\.\.[0-9a-f]+|new file mode |deleted file mode |rename from |rename to )/
const DIFF_HUNK_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/
const DIFF_CONFLICT_OR_ERROR_RE = /^(?:<{7}|={7}|>{7}|error:|fatal:|CONFLICT\b)/

const GREP_LINE_RE = /^([^\s:][^:]*):(\d+(?::\d+)?:.*)$/

const PASS_LINE_RE =
  /^\s*(?:✓|✔|PASS\b|ok\b|---\s+PASS:|passed\b|test\s+\S+\s+\.\.\.\s+ok\b|\[PASS\])/i
const INFO_PROGRESS_RE =
  /^\s*(?:\[?(?:INFO|DEBUG|TRACE|VERBOSE)\]?[\s:]|(?:downloading|compiling|building|resolving|fetching|installing|checking|bundling|transforming|rendering)\b|\d{1,3}%\s|Progress:|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/i
const COMMAND_EXIT_HEADER_RE = /^Command (?:exited with code|timed out)/i
const ERROR_START_RE =
  /(?:^\s*(?:FAIL\b|✗|✘|×|ERROR\b|ERR!|FATAL\b|panic:|Traceback\b|Unhandled|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error:)|error\s+TS\d+:|Command exited with code\s+[1-9]\d*|Command timed out|\bFAILED\b|\bAssertionError\b|\bExpected:|\bReceived:)/i
const STACK_OR_DETAIL_RE =
  /^\s*(?:at\s+.+|❯\s+.+|>\s*\d+\s*\||\|\s*\^+|File\s+"[^"]+",\s+line\s+\d+|Caused by:|Expected\b|Received\b|-\s+Expected|\+\s+Received|\d+\s*\||[-+]\s+\S)/
const SUMMARY_TAIL_RE =
  /(?:Test Files|Tests\s+\d+|Snapshots|Duration|exit(?:ed with)?\s+code\s+\d+|Command exited with code|Command timed out|Found \d+ error|Failed:\s*\d+|Passed:\s*\d+|Errors:\s*\d+|Summary:|Done in\s+)/i

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function sliceLineToUtf8Bytes(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(line) <= maxBytes) return line
  let low = 0
  let high = Math.min(line.length, maxBytes)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let end = mid
    if (end > 0 && end < line.length && splitsPair(line, end)) end -= 1
    if (utf8Bytes(line.slice(0, end)) <= maxBytes) low = mid
    else high = mid - 1
  }
  let finalEnd = low
  if (finalEnd > 0 && finalEnd < line.length && splitsPair(line, finalEnd)) finalEnd -= 1
  return line.slice(0, finalEnd)
}

function buildPointerFooter(kindLabel: string, handle: string | undefined): string {
  if (handle) {
    return `[Crushed ${kindLabel}. ReadToolResult handle=${handle}]`
  }
  return `[Crushed ${kindLabel}.]`
}

function classifyObservation(
  lines: readonly string[],
  options: LogCrusherOptions
): LogCrusherKind | undefined {
  let hasDiffGit = false
  let hasDiffMinus = false
  let hasDiffPlus = false
  let hasDiffHunk = false
  let grepLines = 0
  let nonEmptyLines = 0
  let noiseOrErrorSignals = 0

  for (const line of lines) {
    if (!line.trim()) continue
    nonEmptyLines += 1
    if (DIFF_GIT_RE.test(line)) hasDiffGit = true
    else if (line.startsWith('--- ')) hasDiffMinus = true
    else if (line.startsWith('+++ ')) hasDiffPlus = true
    else if (DIFF_HUNK_RE.test(line)) hasDiffHunk = true
    if (GREP_LINE_RE.test(line)) grepLines += 1
    if (
      PASS_LINE_RE.test(line) ||
      INFO_PROGRESS_RE.test(line) ||
      ERROR_START_RE.test(line) ||
      SUMMARY_TAIL_RE.test(line)
    ) {
      noiseOrErrorSignals += 1
    }
  }

  if (nonEmptyLines < MIN_LINES_FOR_CRUSHING) return undefined
  if (hasDiffGit || (hasDiffMinus && hasDiffPlus && hasDiffHunk)) {
    return 'unified-diff'
  }
  if (
    grepLines >= MIN_LINES_FOR_CRUSHING &&
    (options.toolName === 'Grep' || grepLines / nonEmptyLines >= 0.4)
  ) {
    return 'grep-listing'
  }
  if (
    options.toolName === 'Bash' ||
    options.toolName === 'RunCode' ||
    options.toolName === 'RunToolProgram' ||
    options.isError === true ||
    noiseOrErrorSignals >= 2
  ) {
    return 'command-log'
  }
  return undefined
}

function appendBoundedLines(
  target: string[],
  candidates: readonly string[],
  usedBytes: { value: number },
  maxContentBytes: number,
  seen: Set<string>
): number {
  let added = 0
  for (const line of candidates) {
    if (seen.has(line)) continue
    const sep = target.length > 0 ? 1 : 0
    const cost = sep + utf8Bytes(line)
    if (usedBytes.value + cost <= maxContentBytes) {
      target.push(line)
      seen.add(line)
      usedBytes.value += cost
      added += 1
    } else if (target.length === 0 && maxContentBytes > 16) {
      const sliced = sliceLineToUtf8Bytes(line, maxContentBytes)
      if (sliced.length > 0) {
        target.push(sliced)
        seen.add(line)
        usedBytes.value += utf8Bytes(sliced)
        added += 1
      }
      break
    }
  }
  return added
}

function crushUnifiedDiff(
  text: string,
  lines: readonly string[],
  maxBytes: number,
  handle?: string
): string | undefined {
  let fileCount = 0
  let hunkCount = 0
  const fileHeaders: string[] = []
  const hunkAndConflictLines: string[] = []
  const changedLines: string[] = []

  for (const line of lines) {
    if (!text.includes(line)) continue
    if (DIFF_GIT_RE.test(line)) {
      fileCount += 1
      fileHeaders.push(line)
    } else if (DIFF_HEADER_RE.test(line)) {
      fileHeaders.push(line)
    } else if (DIFF_HUNK_RE.test(line)) {
      hunkCount += 1
      hunkAndConflictLines.push(line)
    } else if (DIFF_CONFLICT_OR_ERROR_RE.test(line)) {
      hunkAndConflictLines.push(line)
    } else if (line.startsWith('+') || line.startsWith('-')) {
      changedLines.push(line)
    }
  }

  const label = `unified diff (${fileCount || 1} ${fileCount === 1 ? 'file' : 'files'}, ${hunkCount} ${hunkCount === 1 ? 'hunk' : 'hunks'})`
  const footer = buildPointerFooter(label, handle)
  const footerBytes = utf8Bytes(footer)
  if (footerBytes + 16 >= maxBytes) return undefined

  const maxContentBytes = maxBytes - footerBytes - 1
  const out: string[] = []
  const usedBytes = { value: 0 }

  // Walk diff in original order, prioritizing file headers + hunk headers + conflicts first.
  const structuralIndices = new Set<number>()
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (
      text.includes(line) &&
      (DIFF_HEADER_RE.test(line) || DIFF_HUNK_RE.test(line) || DIFF_CONFLICT_OR_ERROR_RE.test(line))
    ) {
      structuralIndices.add(i)
    }
  }

  let omittedStructural = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (!structuralIndices.has(i)) continue
    const line = lines[i]
    const sep = out.length > 0 ? 1 : 0
    const cost = sep + utf8Bytes(line)
    if (usedBytes.value + cost <= maxContentBytes) {
      out.push(line)
      usedBytes.value += cost
    } else {
      omittedStructural += 1
    }
  }

  if (out.length === 0) return undefined

  const remainingForBody = maxContentBytes - usedBytes.value
  if (omittedStructural === 0 && remainingForBody > 48 && changedLines.length > 0) {
    const omittedNoticeReserve = 42
    let keptBody = 0
    for (const line of changedLines) {
      const sep = out.length > 0 ? 1 : 0
      const cost = sep + utf8Bytes(line)
      if (usedBytes.value + cost + omittedNoticeReserve > maxContentBytes) break
      out.push(line)
      usedBytes.value += cost
      keptBody += 1
    }
    const omittedBody = changedLines.length - keptBody
    if (omittedBody > 0) {
      const notice = `[... ${omittedBody} diff lines omitted]`
      const cost = 1 + utf8Bytes(notice)
      if (usedBytes.value + cost <= maxContentBytes) {
        out.push(notice)
        usedBytes.value += cost
      }
    }
  } else if (omittedStructural > 0) {
    const notice = `[... ${omittedStructural} additional diff headers/hunks omitted]`
    while (out.length > 1 && usedBytes.value + 1 + utf8Bytes(notice) > maxContentBytes) {
      const removed = out.pop()
      if (removed !== undefined) usedBytes.value -= utf8Bytes(removed) + (out.length > 0 ? 1 : 0)
    }
    if (usedBytes.value + 1 + utf8Bytes(notice) <= maxContentBytes) {
      out.push(notice)
    }
  }

  out.push(footer)
  const assembled = out.join('\n')
  if (utf8Bytes(assembled) > maxBytes || assembled.length >= text.length) return undefined
  return assembled
}

function crushGrepListing(
  text: string,
  lines: readonly string[],
  maxBytes: number,
  handle?: string
): string | undefined {
  const byFile = new Map<string, string[]>()
  let totalMatches = 0

  for (const line of lines) {
    const match = GREP_LINE_RE.exec(line)
    if (!match || !text.includes(line)) continue
    const file = match[1]
    totalMatches += 1
    const bucket = byFile.get(file)
    if (bucket) bucket.push(line)
    else byFile.set(file, [line])
  }

  if (totalMatches < MIN_LINES_FOR_CRUSHING || byFile.size === 0) return undefined

  const footer = buildPointerFooter('grep output', handle)
  const footerBytes = utf8Bytes(footer)
  if (footerBytes + 24 >= maxBytes) return undefined
  const maxContentBytes = maxBytes - footerBytes - 1

  const fileEntries = [...byFile.entries()]
  const summaryParts = fileEntries
    .slice(0, 12)
    .map(([file, matches]) => `${file} (${matches.length})`)
  const extraFiles = fileEntries.length > 12 ? `, +${fileEntries.length - 12} more files` : ''
  const rawHeader = `[Grep matches across ${fileEntries.length} ${fileEntries.length === 1 ? 'file' : 'files'} (${totalMatches} total): ${summaryParts.join(', ')}${extraFiles}]`
  const header =
    utf8Bytes(rawHeader) <= Math.floor(maxContentBytes * 0.4)
      ? rawHeader
      : sliceLineToUtf8Bytes(rawHeader, Math.max(40, Math.floor(maxContentBytes * 0.4)))

  // Progressively lower the per-file match cap so all files get fair representation.
  for (const perFileCap of [5, 3, 2, 1]) {
    const out: string[] = [header]
    let used = utf8Bytes(header)
    let omittedFiles = 0
    for (const [file, matches] of fileEntries) {
      let keptForFile = 0
      for (const line of matches.slice(0, perFileCap)) {
        const cost = 1 + utf8Bytes(line)
        if (used + cost > maxContentBytes) break
        out.push(line)
        used += cost
        keptForFile += 1
      }
      if (keptForFile === 0) {
        omittedFiles += 1
        continue
      }
      const hiddenInFile = matches.length - keptForFile
      if (hiddenInFile > 0) {
        const note = `  ... (+${hiddenInFile} more in ${file})`
        const noteCost = 1 + utf8Bytes(note)
        if (used + noteCost <= maxContentBytes) {
          out.push(note)
          used += noteCost
        }
      }
    }
    if (omittedFiles > 0) {
      const note = `[... ${omittedFiles} additional files omitted]`
      if (used + 1 + utf8Bytes(note) <= maxContentBytes) {
        out.push(note)
      }
    }
    out.push(footer)
    const candidate = out.join('\n')
    if (utf8Bytes(candidate) <= maxBytes && candidate.length < text.length && out.length >= 3) {
      return candidate
    }
  }

  return undefined
}

function crushCommandLog(
  text: string,
  lines: readonly string[],
  maxBytes: number,
  handle?: string
): string | undefined {
  let passCount = 0
  let infoCount = 0
  let exitHeader: string | undefined
  let firstErrorIndex = -1

  if (lines.length > 0 && COMMAND_EXIT_HEADER_RE.test(lines[0]) && text.includes(lines[0])) {
    exitHeader = lines[0]
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim()) continue
    if (PASS_LINE_RE.test(line)) {
      passCount += 1
      continue
    }
    if (INFO_PROGRESS_RE.test(line)) {
      infoCount += 1
      continue
    }
    if (
      firstErrorIndex === -1 &&
      !(i === 0 && exitHeader !== undefined) &&
      ERROR_START_RE.test(line) &&
      text.includes(line)
    ) {
      firstErrorIndex = i
    }
  }

  // Extract first causal error block + contiguous stack trace verbatim.
  const causalBlock: string[] = []
  if (firstErrorIndex !== -1) {
    let blankRun = 0
    for (
      let i = firstErrorIndex;
      i < lines.length && causalBlock.length < MAX_CAUSAL_BLOCK_LINES;
      i += 1
    ) {
      const line = lines[i]
      if (!line.trim()) {
        blankRun += 1
        if (blankRun >= 2 || causalBlock.length >= 6) break
        continue
      }
      blankRun = 0
      if (i > firstErrorIndex && (PASS_LINE_RE.test(line) || INFO_PROGRESS_RE.test(line))) {
        break
      }
      if (
        i === firstErrorIndex ||
        STACK_OR_DETAIL_RE.test(line) ||
        ERROR_START_RE.test(line) ||
        causalBlock.length < 4
      ) {
        if (text.includes(line)) causalBlock.push(line)
      } else {
        break
      }
    }
  }

  // Extract exit code / test summary tail verbatim.
  const summaryTail: string[] = []
  const tailStart = Math.max(0, lines.length - SUMMARY_TAIL_SCAN_LINES)
  for (let i = tailStart; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || !text.includes(line)) continue
    if (SUMMARY_TAIL_RE.test(line)) {
      summaryTail.push(line)
    }
  }
  // Always keep the very last non-empty line if not already captured.
  for (let i = lines.length - 1; i >= tailStart; i -= 1) {
    const line = lines[i]
    if (line.trim() && text.includes(line)) {
      if (!summaryTail.includes(line)) summaryTail.push(line)
      break
    }
  }

  // Only treat as reducible log if we collapsed noise or extracted causal/summary structure.
  const collapsedNoise = passCount + infoCount
  if (collapsedNoise === 0 && causalBlock.length === 0 && summaryTail.length <= 1 && !exitHeader) {
    return undefined
  }

  const footer = buildPointerFooter('command log', handle)
  const footerBytes = utf8Bytes(footer)
  if (footerBytes + 24 >= maxBytes) return undefined
  const maxContentBytes = maxBytes - footerBytes - 1

  const collapsedParts: string[] = []
  if (passCount > 0) collapsedParts.push(`${passCount} passing`)
  if (infoCount > 0) collapsedParts.push(`${infoCount} info/progress`)
  const collapsedBanner =
    collapsedParts.length > 0
      ? `[Collapsed ${collapsedParts.join(' and ')} lines out of ${lines.length} total]`
      : `[Showing causal excerpt from ${lines.length} log lines]`

  const out: string[] = []
  const usedBytes = { value: 0 }
  const seen = new Set<string>()

  // Reserve room for summary tail so it is not starved by a long stack trace.
  const tailBudget = Math.min(Math.floor(maxContentBytes * 0.35), 256)
  const tailSelected: string[] = []
  const tailUsed = { value: 0 }
  const tailSeen = new Set<string>()
  if (exitHeader) tailSeen.add(exitHeader)
  for (const line of causalBlock) tailSeen.add(line)
  appendBoundedLines(tailSelected, summaryTail, tailUsed, tailBudget, tailSeen)

  const mainBudget = Math.max(
    32,
    maxContentBytes - (tailSelected.length > 0 ? tailUsed.value + 1 : 0)
  )

  if (exitHeader) {
    appendBoundedLines(out, [exitHeader], usedBytes, mainBudget, seen)
  }
  appendBoundedLines(out, [collapsedBanner], usedBytes, mainBudget, seen)
  appendBoundedLines(out, causalBlock, usedBytes, mainBudget, seen)

  for (const line of tailSelected) {
    const sep = out.length > 0 ? 1 : 0
    const cost = sep + utf8Bytes(line)
    if (usedBytes.value + cost <= maxContentBytes) {
      out.push(line)
      usedBytes.value += cost
    }
  }

  out.push(footer)
  const assembled = out.join('\n')
  if (utf8Bytes(assembled) > maxBytes || assembled.length >= text.length) return undefined
  return assembled
}

/**
 * Deterministically crushes bulky unified diffs, grep listings, and command/test/build
 * logs to fit within `options.maxBytes`, preserving causal errors, headers, summary tails,
 * and a `ReadToolResult handle=<handle>` pointer. Returns `undefined` if input already fits
 * or is not a reducible log/diff/grep structure.
 */
function crushLogOrDiffObservation(text: string, options: LogCrusherOptions): string | undefined {
  const { maxBytes, handle } = options
  if (!Number.isFinite(maxBytes) || maxBytes < LOG_CRUSHER_MIN_BUDGET_BYTES) {
    return undefined
  }
  if (utf8Bytes(text) <= maxBytes) return undefined

  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return undefined
  }

  const lines = text.split(/\r?\n/)
  if (lines.length < MIN_LINES_FOR_CRUSHING) return undefined

  const kind = classifyObservation(lines, options)
  if (kind === undefined) return undefined

  if (kind === 'unified-diff') {
    return crushUnifiedDiff(text, lines, maxBytes, handle)
  }
  if (kind === 'grep-listing') {
    return crushGrepListing(text, lines, maxBytes, handle)
  }
  return crushCommandLog(text, lines, maxBytes, handle)
}

export { LOG_CRUSHER_MIN_BUDGET_BYTES, crushLogOrDiffObservation }
export type { LogCrusherKind, LogCrusherOptions }
