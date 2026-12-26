import { createHash } from 'node:crypto'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { defineAgentTool, emitToolOutputDelta, type AgentTool } from '../contract'
import { defaultEditOperations, type EditOperations } from '../operations'
import { resolveWorkspacePath } from '../../workspace/fs/path-policy'
import { detectLineEnding, generateWindowedDiff, splitBom } from './edit-diff'
import { assertEditSize } from './edit-size'
import { withFileMutationQueue } from './file-mutation-queue'
import { fileMutationResult } from './file-mutation-result'
import { checkWrittenFileSyntax } from './syntax-check'

const HASHLINE_ALPHABET = 'ZPMQVRWSNKTXJBYH'
const HASHLINE_ANCHOR_RE = new RegExp(
  `^([1-9]\\d*)#([${HASHLINE_ALPHABET}]{2})(?::[^\\r\\n]*)?$`,
  'i'
)
const SIGNIFICANT_CHAR_RE = /[\p{L}\p{N}]/u
const LEADING_ESCAPED_TABS_RE = /^(?:\\t)+/
const MISMATCH_WINDOW_RADIUS = 2

type HashlineAnchor = {
  readonly line: number
  readonly hash: string
}

type HashlineReplaceOp = {
  readonly op: 'replace'
  readonly start: string
  readonly end?: string
  readonly lines: readonly string[] | null
}

type HashlineAppendOp = {
  readonly op: 'append'
  readonly after: string
  readonly lines: readonly string[]
}

type HashlinePrependOp = {
  readonly op: 'prepend'
  readonly before: string
  readonly lines: readonly string[]
}

type HashlineEditOp = HashlineReplaceOp | HashlineAppendOp | HashlinePrependOp

type HashlineAnchorMismatch = {
  readonly editIndex: number
  readonly anchor: string
  readonly line: number
  readonly expectedHash: string
  readonly actualHash: string | null
}

type HashlineApplyResult = {
  readonly content: string
  readonly sourceLf: string
  readonly nextLf: string
  readonly editsApplied: number
  readonly deduplicatedEdits: number
  readonly autocorrections: number
}

type HashlineEditToolOptions = {
  operations?: EditOperations
}

type SplitFileLinesResult = {
  readonly lines: string[]
  readonly hasTrailingNewline: boolean
}

type ParsedOp =
  | {
      readonly kind: 'replace'
      readonly editIndex: number
      readonly startLine: number
      readonly endLine: number
      readonly startAnchor: string
      readonly endAnchor: string | null
      readonly startHash: string
      readonly endHash: string | null
      readonly lines: readonly string[]
    }
  | {
      readonly kind: 'append'
      readonly editIndex: number
      readonly anchorLine: number
      readonly anchorRaw: string
      readonly anchorHash: string
      readonly lines: readonly string[]
    }
  | {
      readonly kind: 'prepend'
      readonly editIndex: number
      readonly anchorLine: number
      readonly anchorRaw: string
      readonly anchorHash: string
      readonly lines: readonly string[]
    }

type MismatchWindow = {
  start: number
  end: number
}

type DeduplicateOpsResult = {
  readonly uniqueOps: ParsedOp[]
  readonly deduplicatedCount: number
}

type TabHealResult = {
  readonly lines: string[]
  readonly healed: number
}

type BoundaryEchoResult = {
  readonly lines: string[]
  readonly stripped: number
}

function splitFileLines(sourceLf: string): SplitFileLinesResult {
  if (sourceLf.length === 0) {
    return { lines: [], hasTrailingNewline: false }
  }
  const hasTrailingNewline = sourceLf.endsWith('\n')
  const body = hasTrailingNewline ? sourceLf.slice(0, -1) : sourceLf
  return { lines: body.split('\n'), hasTrailingNewline }
}

function joinFileLines(lines: readonly string[], hasTrailingNewline: boolean): string {
  if (lines.length === 0) return ''
  const joined = lines.join('\n')
  return hasTrailingNewline ? `${joined}\n` : joined
}

/**
 * Computes a 2-character content tag from the 16-char non-confusing alphabet.
 * Significant lines hash whitespace-stripped content; punctuation-only or blank
 * lines mix the 1-based line number into the seed to disambiguate repeated braces.
 */
function computeLineHash(line: string, lineNumber: number): string {
  const stripped = line.replace(/\s+/g, '')
  const seed = SIGNIFICANT_CHAR_RE.test(stripped) ? stripped : `${lineNumber}:${stripped}`
  const firstByte = createHash('sha256').update(seed, 'utf8').digest()[0] ?? 0
  const high = (firstByte >> 4) & 0x0f
  const low = firstByte & 0x0f
  return `${HASHLINE_ALPHABET[high]}${HASHLINE_ALPHABET[low]}`
}

/**
 * Formats text into `LINE#HASH:TEXT` lines starting at `startLine` (1-based).
 */
function formatHashlineContent(content: string, startLine = 1): string {
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new RangeError(`startLine must be a positive integer, received ${startLine}.`)
  }
  const { content: withoutBom } = splitBom(content)
  const normalizedLf = withoutBom.replaceAll('\r\n', '\n')
  const { lines } = splitFileLines(normalizedLf)
  return lines
    .map((line, index) => {
      const lineNumber = startLine + index
      return `${lineNumber}#${computeLineHash(line, lineNumber)}:${line}`
    })
    .join('\n')
}

/**
 * Parses a `LINE#HASH` anchor, forgiving an optional `:text` suffix copied from
 * formatted hashline output.
 */
function parseHashlineAnchor(anchor: string): HashlineAnchor {
  const trimmed = anchor.trim()
  const match = HASHLINE_ANCHOR_RE.exec(trimmed)
  if (!match) {
    throw new Error(
      `Invalid hashline anchor "${anchor}". Expected "LINE#HASH" (e.g. "12#ZP") using 1-based line numbers and alphabet "${HASHLINE_ALPHABET}".`
    )
  }
  const line = Number(match[1])
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new Error(`Invalid hashline anchor line number in "${anchor}".`)
  }
  return { line, hash: match[2].toUpperCase() }
}

function buildMismatchWindows(
  mismatches: readonly HashlineAnchorMismatch[],
  totalLines: number
): MismatchWindow[] {
  if (totalLines === 0) return []
  const rawWindows: MismatchWindow[] = []
  for (const mismatch of mismatches) {
    if (mismatch.line >= 1 && mismatch.line <= totalLines) {
      rawWindows.push({
        start: Math.max(1, mismatch.line - MISMATCH_WINDOW_RADIUS),
        end: Math.min(totalLines, mismatch.line + MISMATCH_WINDOW_RADIUS)
      })
    } else {
      rawWindows.push({
        start: Math.max(1, totalLines - MISMATCH_WINDOW_RADIUS),
        end: totalLines
      })
    }
  }
  rawWindows.sort((left, right) => left.start - right.start)

  const merged: MismatchWindow[] = []
  for (const window of rawWindows) {
    const previous = merged[merged.length - 1]
    if (!previous || window.start > previous.end + 1) {
      merged.push({ start: window.start, end: window.end })
    } else if (window.end > previous.end) {
      previous.end = window.end
    }
  }
  return merged
}

function formatMismatchMessage(
  originalLines: readonly string[],
  mismatches: readonly HashlineAnchorMismatch[]
): string {
  const summaryParts = mismatches.map((mismatch) => {
    if (mismatch.actualHash === null) {
      return `line ${mismatch.line} expected ${mismatch.line}#${mismatch.expectedHash}, out of bounds (file has ${originalLines.length} line(s))`
    }
    return `line ${mismatch.line} expected ${mismatch.line}#${mismatch.expectedHash}, found ${mismatch.line}#${mismatch.actualHash}`
  })

  const header = `Hashline anchor mismatch (${mismatches.length} stale anchor(s)): ${summaryParts.join('; ')}.`
  if (originalLines.length === 0) {
    return `${header}\nThe file is currently empty.`
  }

  const mismatchedLines = new Set(
    mismatches
      .filter((mismatch) => mismatch.line >= 1 && mismatch.line <= originalLines.length)
      .map((mismatch) => mismatch.line)
  )
  const windows = buildMismatchWindows(mismatches, originalLines.length)
  const renderedBlocks = windows.map((window) => {
    const lines: string[] = []
    for (let lineNo = window.start; lineNo <= window.end; lineNo += 1) {
      const text = originalLines[lineNo - 1]
      const hash = computeLineHash(text, lineNo)
      const marker = mismatchedLines.has(lineNo) ? '>>> ' : '    '
      lines.push(`${marker}${lineNo}#${hash}:${text}`)
    }
    return lines.join('\n')
  })

  return `${header}\nUse the current anchors below and retry without re-reading the file:\n${renderedBlocks.join('\n...\n')}`
}

/**
 * Thrown when one or more hashline anchors fail line-number or hash verification
 * against the live file content. Carries a compact ±2-line recovery window.
 */
class HashlineMismatchError extends Error {
  readonly mismatches: readonly HashlineAnchorMismatch[]

  constructor(originalLines: readonly string[], mismatches: readonly HashlineAnchorMismatch[]) {
    super(formatMismatchMessage(originalLines, mismatches))
    this.name = 'HashlineMismatchError'
    this.mismatches = mismatches
  }
}

function normalizeInputLines(lines: readonly string[] | null): string[] {
  if (lines === null || lines.length === 0) return []
  const normalized: string[] = []
  for (const entry of lines) {
    const lf = entry.replaceAll('\r\n', '\n')
    if (lf.includes('\n')) {
      normalized.push(...lf.split('\n'))
    } else {
      normalized.push(lf)
    }
  }
  return normalized
}

function parseEditOps(edits: readonly HashlineEditOp[]): ParsedOp[] {
  if (edits.length === 0) {
    throw new Error('Hashline edit requires at least one edit operation.')
  }

  return edits.map((edit, editIndex): ParsedOp => {
    if (edit.op === 'replace') {
      const start = parseHashlineAnchor(edit.start)
      const end = edit.end !== undefined ? parseHashlineAnchor(edit.end) : null
      if (end !== null && end.line < start.line) {
        throw new Error(
          `Hashline edit[${editIndex}] replace end line ${end.line} is before start line ${start.line}.`
        )
      }
      return {
        kind: 'replace',
        editIndex,
        startLine: start.line,
        endLine: end ? end.line : start.line,
        startAnchor: edit.start,
        endAnchor: edit.end ?? null,
        startHash: start.hash,
        endHash: end ? end.hash : null,
        lines: normalizeInputLines(edit.lines)
      }
    }

    if (edit.op === 'append') {
      const after = parseHashlineAnchor(edit.after)
      const lines = normalizeInputLines(edit.lines)
      if (lines.length === 0) {
        throw new Error(`Hashline edit[${editIndex}] append requires at least one line.`)
      }
      return {
        kind: 'append',
        editIndex,
        anchorLine: after.line,
        anchorRaw: edit.after,
        anchorHash: after.hash,
        lines
      }
    }

    const before = parseHashlineAnchor(edit.before)
    const lines = normalizeInputLines(edit.lines)
    if (lines.length === 0) {
      throw new Error(`Hashline edit[${editIndex}] prepend requires at least one line.`)
    }
    return {
      kind: 'prepend',
      editIndex,
      anchorLine: before.line,
      anchorRaw: edit.before,
      anchorHash: before.hash,
      lines
    }
  })
}

function verifySingleAnchor(
  originalLines: readonly string[],
  editIndex: number,
  anchor: string,
  line: number,
  expectedHash: string,
  mismatches: HashlineAnchorMismatch[]
): void {
  if (line < 1 || line > originalLines.length) {
    mismatches.push({
      editIndex,
      anchor,
      line,
      expectedHash,
      actualHash: null
    })
    return
  }
  const actualHash = computeLineHash(originalLines[line - 1], line)
  if (actualHash !== expectedHash) {
    mismatches.push({
      editIndex,
      anchor,
      line,
      expectedHash,
      actualHash
    })
  }
}

function validateAllAnchors(originalLines: readonly string[], ops: readonly ParsedOp[]): void {
  const mismatches: HashlineAnchorMismatch[] = []
  for (const op of ops) {
    if (op.kind === 'replace') {
      verifySingleAnchor(
        originalLines,
        op.editIndex,
        op.startAnchor,
        op.startLine,
        op.startHash,
        mismatches
      )
      if (op.endAnchor !== null && op.endHash !== null && op.endLine !== op.startLine) {
        verifySingleAnchor(
          originalLines,
          op.editIndex,
          op.endAnchor,
          op.endLine,
          op.endHash,
          mismatches
        )
      } else if (op.endAnchor !== null && op.endHash !== null && op.endHash !== op.startHash) {
        verifySingleAnchor(
          originalLines,
          op.editIndex,
          op.endAnchor,
          op.endLine,
          op.endHash,
          mismatches
        )
      }
    } else {
      verifySingleAnchor(
        originalLines,
        op.editIndex,
        op.anchorRaw,
        op.anchorLine,
        op.anchorHash,
        mismatches
      )
    }
  }

  if (mismatches.length > 0) {
    throw new HashlineMismatchError(originalLines, mismatches)
  }
}

function canonicalOpKey(op: ParsedOp): string {
  if (op.kind === 'replace') {
    return JSON.stringify(['replace', op.startLine, op.endLine, op.lines])
  }
  return JSON.stringify([op.kind, op.anchorLine, op.lines])
}

function deduplicateExactOps(ops: readonly ParsedOp[]): DeduplicateOpsResult {
  const seen = new Set<string>()
  const uniqueOps: ParsedOp[] = []
  let deduplicatedCount = 0

  for (const op of ops) {
    const key = canonicalOpKey(op)
    if (seen.has(key)) {
      deduplicatedCount += 1
      continue
    }
    seen.add(key)
    uniqueOps.push(op)
  }

  return { uniqueOps, deduplicatedCount }
}

function insertionPoint(op: Extract<ParsedOp, { kind: 'append' | 'prepend' }>): number {
  return op.kind === 'append' ? op.anchorLine * 2 + 1 : op.anchorLine * 2 - 1
}

function describeOpRange(op: ParsedOp): string {
  if (op.kind === 'replace') {
    return op.startLine === op.endLine
      ? `replace(line ${op.startLine})`
      : `replace(lines ${op.startLine}-${op.endLine})`
  }
  return `${op.kind}(line ${op.anchorLine})`
}

function assertNoConflictingOps(ops: readonly ParsedOp[]): void {
  for (let leftIndex = 0; leftIndex < ops.length; leftIndex += 1) {
    const left = ops[leftIndex]
    for (let rightIndex = leftIndex + 1; rightIndex < ops.length; rightIndex += 1) {
      const right = ops[rightIndex]

      if (left.kind === 'replace' && right.kind === 'replace') {
        if (left.startLine <= right.endLine && right.startLine <= left.endLine) {
          throw new Error(
            `Conflicting hashline edits: edit[${left.editIndex}] ${describeOpRange(left)} overlaps edit[${right.editIndex}] ${describeOpRange(right)}.`
          )
        }
        continue
      }

      if (left.kind !== 'replace' && right.kind !== 'replace') {
        if (insertionPoint(left) === insertionPoint(right)) {
          throw new Error(
            `Conflicting hashline edits: edit[${left.editIndex}] ${describeOpRange(left)} and edit[${right.editIndex}] ${describeOpRange(right)} target the same insertion boundary.`
          )
        }
        continue
      }

      const replaceOp = left.kind === 'replace' ? left : right
      const insertOp = left.kind === 'replace' ? right : left
      if (replaceOp.kind === 'replace' && insertOp.kind !== 'replace') {
        if (
          insertOp.anchorLine >= replaceOp.startLine &&
          insertOp.anchorLine <= replaceOp.endLine
        ) {
          throw new Error(
            `Conflicting hashline edits: edit[${insertOp.editIndex}] ${describeOpRange(insertOp)} targets a line inside edit[${replaceOp.editIndex}] ${describeOpRange(replaceOp)}.`
          )
        }
      }
    }
  }
}

function healLeadingEscapedTabs(
  lines: readonly string[],
  originalUsesTabs: boolean
): TabHealResult {
  if (!originalUsesTabs) return { lines: [...lines], healed: 0 }
  let healed = 0
  const result = lines.map((line) => {
    if (!LEADING_ESCAPED_TABS_RE.test(line)) return line
    healed += 1
    return line.replace(LEADING_ESCAPED_TABS_RE, (match) => '\t'.repeat(match.length / 2))
  })
  return { lines: result, healed }
}

function isLineModifiedByOtherOp(
  lineNo: number,
  currentEditIndex: number,
  ops: readonly ParsedOp[]
): boolean {
  for (const op of ops) {
    if (op.editIndex === currentEditIndex) continue
    if (op.kind === 'replace' && lineNo >= op.startLine && lineNo <= op.endLine) {
      return true
    }
  }
  return false
}

function hasInsertionAtBoundary(
  boundary: number,
  currentEditIndex: number,
  ops: readonly ParsedOp[]
): boolean {
  for (const op of ops) {
    if (op.editIndex === currentEditIndex || op.kind === 'replace') continue
    if (insertionPoint(op) === boundary) return true
  }
  return false
}

function stripBoundaryEchoes(
  op: Extract<ParsedOp, { kind: 'replace' }>,
  candidateLines: readonly string[],
  originalLines: readonly string[],
  allOps: readonly ParsedOp[]
): BoundaryEchoResult {
  const result = [...candidateLines]
  let stripped = 0

  if (op.startLine > 1 && result.length > 1) {
    const prevLineNo = op.startLine - 1
    const prevBoundary = prevLineNo * 2 + 1
    const prevLine = originalLines[prevLineNo - 1]
    const originalFirstLine = originalLines[op.startLine - 1]
    const prevUntouched =
      !isLineModifiedByOtherOp(prevLineNo, op.editIndex, allOps) &&
      !hasInsertionAtBoundary(prevBoundary, op.editIndex, allOps)

    if (
      prevUntouched &&
      SIGNIFICANT_CHAR_RE.test(prevLine) &&
      originalFirstLine !== prevLine &&
      result[0] === prevLine &&
      result[1] !== prevLine
    ) {
      result.shift()
      stripped += 1
    }
  }

  if (op.endLine < originalLines.length && result.length > 1) {
    const nextLineNo = op.endLine + 1
    const nextBoundary = op.endLine * 2 + 1
    const nextLine = originalLines[nextLineNo - 1]
    const originalLastLine = originalLines[op.endLine - 1]
    const nextUntouched =
      !isLineModifiedByOtherOp(nextLineNo, op.editIndex, allOps) &&
      !hasInsertionAtBoundary(nextBoundary, op.editIndex, allOps)

    if (
      nextUntouched &&
      SIGNIFICANT_CHAR_RE.test(nextLine) &&
      originalLastLine !== nextLine &&
      result[result.length - 1] === nextLine &&
      result[result.length - 2] !== nextLine
    ) {
      result.pop()
      stripped += 1
    }
  }

  return { lines: result, stripped }
}

function sortPosition(op: ParsedOp): number {
  if (op.kind === 'replace') return op.startLine * 2
  return insertionPoint(op)
}

/**
 * Validates and atomically applies hash-anchored edits bottom-up while
 * preserving BOM, CRLF/LF line endings, and trailing newline semantics.
 */
function applyHashlineEdits(source: string, edits: readonly HashlineEditOp[]): HashlineApplyResult {
  const parsedOps = parseEditOps(edits)
  const { bom, content: withoutBom } = splitBom(source)
  const lineEnding = detectLineEnding(withoutBom)
  const sourceLf = withoutBom.replaceAll('\r\n', '\n')
  const { lines: originalLines, hasTrailingNewline } = splitFileLines(sourceLf)

  // Phase 1: full pre-validation before any mutation.
  validateAllAnchors(originalLines, parsedOps)

  // Phase 2: exact duplicate edit deduplication.
  const { uniqueOps, deduplicatedCount } = deduplicateExactOps(parsedOps)

  // Phase 3: overlap and boundary conflict rejection.
  assertNoConflictingOps(uniqueOps)

  // Phase 4: prepare autocorrected payloads against original snapshot, then apply bottom-up.
  const sortedOps = [...uniqueOps].sort((left, right) => sortPosition(right) - sortPosition(left))
  const workingLines = [...originalLines]
  let autocorrections = 0

  for (const op of sortedOps) {
    if (op.kind === 'replace') {
      const originalSlice = originalLines.slice(op.startLine - 1, op.endLine)
      const originalUsesTabs = originalSlice.some((line) => line.startsWith('\t'))
      const tabHealed = healLeadingEscapedTabs(op.lines, originalUsesTabs)
      const boundaryHealed = stripBoundaryEchoes(op, tabHealed.lines, originalLines, uniqueOps)
      autocorrections += tabHealed.healed + boundaryHealed.stripped
      workingLines.splice(op.startLine - 1, op.endLine - op.startLine + 1, ...boundaryHealed.lines)
    } else if (op.kind === 'append') {
      const originalUsesTabs = originalLines[op.anchorLine - 1].startsWith('\t')
      const tabHealed = healLeadingEscapedTabs(op.lines, originalUsesTabs)
      autocorrections += tabHealed.healed
      workingLines.splice(op.anchorLine, 0, ...tabHealed.lines)
    } else {
      const originalUsesTabs = originalLines[op.anchorLine - 1].startsWith('\t')
      const tabHealed = healLeadingEscapedTabs(op.lines, originalUsesTabs)
      autocorrections += tabHealed.healed
      workingLines.splice(op.anchorLine - 1, 0, ...tabHealed.lines)
    }
  }

  const nextLf = joinFileLines(workingLines, hasTrailingNewline)
  if (nextLf === sourceLf) {
    throw new Error(
      'HashlineEdit produced no change. Re-read the file and provide an actual change.'
    )
  }

  const content = bom + (lineEnding === '\r\n' ? nextLf.replaceAll('\n', '\r\n') : nextLf)
  return {
    content,
    sourceLf,
    nextLf,
    editsApplied: uniqueOps.length,
    deduplicatedEdits: deduplicatedCount,
    autocorrections
  }
}

const HashlineAnchorSchema = z
  .string()
  .min(3)
  .max(512)
  .describe('Line anchor in "LINE#HASH" format from hashline output (e.g. "12#ZP").')

const HashlineReplaceOpSchema = z.strictObject({
  op: z.literal('replace'),
  start: HashlineAnchorSchema.describe('First line anchor to replace (inclusive).'),
  end: HashlineAnchorSchema.optional().describe(
    'Optional last line anchor to replace (inclusive). Omit to replace only the start line.'
  ),
  lines: z
    .array(z.string())
    .nullable()
    .describe('Replacement lines. Pass null or [] to delete the targeted line or range.')
})

const HashlineAppendOpSchema = z.strictObject({
  op: z.literal('append'),
  after: HashlineAnchorSchema.describe('Anchor line after which new lines will be inserted.'),
  lines: z.array(z.string()).min(1).describe('One or more lines to insert after the anchor.')
})

const HashlinePrependOpSchema = z.strictObject({
  op: z.literal('prepend'),
  before: HashlineAnchorSchema.describe('Anchor line before which new lines will be inserted.'),
  lines: z.array(z.string()).min(1).describe('One or more lines to insert before the anchor.')
})

const HashlineEditOpSchema = z.discriminatedUnion('op', [
  HashlineReplaceOpSchema,
  HashlineAppendOpSchema,
  HashlinePrependOpSchema
])

const HashlineEditInputSchema = z.strictObject({
  file_path: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'))
    .describe('Path of the file to edit inside the workspace; prefer an absolute path.'),
  edits: z
    .array(HashlineEditOpSchema)
    .min(1)
    .max(50)
    .describe('One or more hash-anchored edits applied atomically bottom-up.')
})

type HashlineEditInput = z.infer<typeof HashlineEditInputSchema>

function createHashlineEditTool(
  options: HashlineEditToolOptions = {}
): AgentTool<HashlineEditInput> {
  const operations = options.operations ?? defaultEditOperations
  const isLocalOperations = options.operations === undefined

  return defineAgentTool({
    name: 'HashlineEdit',
    description:
      'Edit an existing UTF-8 workspace file using hash-anchored line operations (replace, append, prepend). Source and result must each fit in 1 MiB. Every anchor is validated against live line hashes before applying edits atomically bottom-up while preserving BOM and line endings.',
    promptSnippet:
      'Apply atomic hash-anchored replace, append, or prepend edits to an existing workspace file.',
    promptGuidelines: [
      'Use exact LINE#HASH anchors from the latest hashline view; if an anchor mismatch occurs, use the live anchors returned in the error without re-reading.',
      'Combine non-overlapping edits to the same file in a single HashlineEdit call.'
    ],
    inputSchema: HashlineEditInputSchema,
    operation: ({ file_path }) => ({ kind: 'file-write', path: file_path, allowMissing: false }),
    async validateInput({ edits }) {
      try {
        parseEditOps(edits)
      } catch (error) {
        return {
          message: error instanceof Error ? error.message : 'Invalid hashline edit input.'
        }
      }
      return null
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const { file_path, edits } = input
      const target = await resolveWorkspacePath(context.cwd, file_path)
      return withFileMutationQueue(
        target.path,
        async () => {
          context.signal.throwIfAborted()
          await target.revalidate()
          const original = await operations.readFile(target.canonical)
          assertEditSize(Buffer.byteLength(original, 'utf8'), 'File', 'HashlineEdit')

          const applied = applyHashlineEdits(original, edits)
          assertEditSize(
            Buffer.byteLength(applied.content, 'utf8'),
            'Edited content',
            'HashlineEdit'
          )
          const summary = generateWindowedDiff(applied.sourceLf, applied.nextLf)

          context.signal.throwIfAborted()
          await target.revalidate()
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: summary.diff
          })
          await operations.writeFile(target.canonical, applied.content)

          const syntaxError = isLocalOperations
            ? await checkWrittenFileSyntax(target.path, applied.content, context.signal)
            : null

          const baseOutput = `Successfully applied ${applied.editsApplied} hashline edit(s) in ${file_path}.`
          const details: JsonObject = {
            path: file_path,
            editsApplied: applied.editsApplied,
            firstChangedLine: summary.firstChangedLine,
            addedLines: summary.addedLines,
            removedLines: summary.removedLines,
            diff: summary.diff
          }
          if (applied.deduplicatedEdits > 0) {
            details.deduplicatedEdits = applied.deduplicatedEdits
          }
          if (applied.autocorrections > 0) {
            details.autocorrections = applied.autocorrections
          }
          return fileMutationResult(file_path, baseOutput, details, syntaxError)
        },
        { canonicalPath: target.canonical }
      )
    }
  })
}

export {
  HASHLINE_ALPHABET,
  HashlineMismatchError,
  applyHashlineEdits,
  computeLineHash,
  createHashlineEditTool,
  formatHashlineContent,
  parseHashlineAnchor,
  type HashlineAnchor,
  type HashlineAnchorMismatch,
  type HashlineAppendOp,
  type HashlineApplyResult,
  type HashlineEditInput,
  type HashlineEditOp,
  type HashlineEditToolOptions,
  type HashlinePrependOp,
  type HashlineReplaceOp
}
