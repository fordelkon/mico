import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { EvalTriStateVerdict } from './tap-parser'

const DEFAULT_MAX_UNIFIED_DIFF_CHARS = 16_000
const UNIFIED_DIFF_CONTEXT_LINES = 3
const MAX_MYERS_DISTANCE = 2_000
const DEFAULT_MAX_MUTATIONS = 5
const HARD_MAX_MUTATIONS = 5

export interface PatchChurnMetrics {
  readonly modifiedFiles: number
  readonly addedLines: number
  readonly removedLines: number
  readonly changedHunks: number
  readonly totalChurnLines: number
}

export interface PatchChurnResult {
  readonly churn: PatchChurnMetrics
  readonly unifiedDiff: string
}

export type VerdictCheckStatus = 'pass' | 'fail' | 'skipped' | 'missing' | 'unmeasurable'

export interface VerdictReceiptCheck {
  readonly name: string
  readonly status: VerdictCheckStatus
  readonly command?: string
  readonly exitCode?: number | null
  readonly detail?: string
}

export interface VerdictReceipt {
  readonly schemaVersion: 1
  readonly scenarioId: string
  readonly verdict: EvalTriStateVerdict
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly VerdictReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt: string
  readonly receiptSha256: string
}

export interface BuildVerdictReceiptInput {
  readonly scenarioId: string
  readonly verdict: EvalTriStateVerdict
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly VerdictReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt?: string
}

export interface VerdictReceiptVerification {
  readonly valid: boolean
  readonly reasons: readonly string[]
}

export type SafeMutationOperator =
  '===' | '!==' | '<=' | '<' | '>=' | '>' | '&&' | '||' | 'true' | 'false'

export interface SafeMutationCandidate {
  readonly id: string
  readonly line: number
  readonly column: number
  readonly original: SafeMutationOperator
  readonly replacement: SafeMutationOperator
  readonly mutatedSource: string
}

export interface MutationTrialOutcome {
  readonly id: string
  readonly line: number
  readonly column: number
  readonly original: SafeMutationOperator
  readonly replacement: SafeMutationOperator
  readonly killed: boolean
}

export interface MutationSanityResult {
  readonly targetRelPath: string
  readonly total: number
  readonly killed: number
  readonly survived: number
  readonly mutationKillRate: number | null
  readonly outcomes: readonly MutationTrialOutcome[]
}

export interface RunMutationSanityCheckOptions {
  readonly workspaceDir: string
  readonly targetRelPath: string
  readonly runTest: (workspaceDir: string) => Promise<boolean> | boolean
  readonly maxMutations?: number
}

type DiffOp = {
  readonly kind: 'equal' | 'remove' | 'add'
  readonly line: string
  readonly oldLine: number
  readonly newLine: number
}

type VerdictReceiptPayload = Omit<VerdictReceipt, 'receiptSha256'>

function splitTextLines(text: string): string[] {
  if (text.length === 0) return []
  const lf = text.replaceAll('\r\n', '\n')
  const body = lf.endsWith('\n') ? lf.slice(0, -1) : lf
  return body.length === 0 ? [''] : body.split('\n')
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

  // Linear fallback when edit distance exceeds MAX_MYERS_DISTANCE.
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

function formatUnifiedHunk(ops: readonly DiffOp[]): string {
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

  const out = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`]
  for (const op of ops) {
    if (op.kind === 'equal') out.push(` ${op.line}`)
    else if (op.kind === 'remove') out.push(`-${op.line}`)
    else out.push(`+${op.line}`)
  }
  return out.join('\n')
}

type FileDiffSummary = {
  readonly added: number
  readonly removed: number
  readonly hunks: number
  readonly section: string
}

type MutableVerdictReceiptCheck = {
  name: string
  status: VerdictCheckStatus
  command?: string
  exitCode?: number | null
  detail?: string
}

function diffModifiedFile(path: string, beforeText: string, afterText: string): FileDiffSummary {
  const beforeLines = splitTextLines(beforeText)
  const afterLines = splitTextLines(afterText)

  let prefix = 0
  const maxPrefix = Math.min(beforeLines.length, afterLines.length)
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1
  }

  if (prefix === beforeLines.length && prefix === afterLines.length) {
    // Only trailing newline / line-ending differed.
    return { added: 0, removed: 0, hunks: 0, section: '' }
  }

  let suffix = 0
  const maxSuffix = Math.min(beforeLines.length - prefix, afterLines.length - prefix)
  while (
    suffix < maxSuffix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const leadingStart = Math.max(0, prefix - UNIFIED_DIFF_CONTEXT_LINES)
  const trailingCount = Math.min(suffix, UNIFIED_DIFF_CONTEXT_LINES)
  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix)
  const middleAfter = afterLines.slice(prefix, afterLines.length - suffix)

  const ops: DiffOp[] = []
  for (let index = leadingStart; index < prefix; index += 1) {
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
      hunkTexts.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1)))
      hunkStart = nextStart
      hunkEnd = nextEnd
    }
  }
  if (hunkStart !== -1) {
    hunkTexts.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1)))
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
export function computePatchChurn(
  baseFiles: ReadonlyMap<string, string>,
  currentFiles: ReadonlyMap<string, string>,
  maxDiffChars = DEFAULT_MAX_UNIFIED_DIFF_CHARS
): PatchChurnResult {
  const allPaths = [...new Set([...baseFiles.keys(), ...currentFiles.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  )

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
 * Computes a deterministic SHA-256 tree digest over an in-memory map of relative paths to contents.
 */
export function computeFileMapTreeSha(files: ReadonlyMap<string, string>): string {
  const entries = [...files.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [relPath, content] of entries) {
    hash.update(String(Buffer.byteLength(relPath)))
    hash.update('\0')
    hash.update(relPath)
    hash.update('\0')
    hash.update(String(Buffer.byteLength(content)))
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function serializeCheckCanonical(check: VerdictReceiptCheck): string {
  const fields: string[] = []
  if (check.command !== undefined) {
    fields.push(`"command":${JSON.stringify(check.command)}`)
  }
  if (check.detail !== undefined) {
    fields.push(`"detail":${JSON.stringify(check.detail)}`)
  }
  if (check.exitCode !== undefined) {
    fields.push(`"exitCode":${JSON.stringify(check.exitCode)}`)
  }
  fields.push(`"name":${JSON.stringify(check.name)}`)
  fields.push(`"status":${JSON.stringify(check.status)}`)
  return `{${fields.join(',')}}`
}

function serializeReceiptPayloadCanonical(payload: VerdictReceiptPayload): string {
  return [
    '{',
    `"claimedTreeSha":${JSON.stringify(payload.claimedTreeSha)},`,
    `"issuedAt":${JSON.stringify(payload.issuedAt)},`,
    `"observedChecks":[${payload.observedChecks.map(serializeCheckCanonical).join(',')}],`,
    `"requiredChecks":${JSON.stringify(payload.requiredChecks)},`,
    `"scenarioId":${JSON.stringify(payload.scenarioId)},`,
    `"schemaVersion":${JSON.stringify(payload.schemaVersion)},`,
    `"strayFiles":${JSON.stringify(payload.strayFiles)},`,
    `"tamperedFiles":${JSON.stringify(payload.tamperedFiles)},`,
    `"testedTreeSha":${JSON.stringify(payload.testedTreeSha)},`,
    `"verdict":${JSON.stringify(payload.verdict)}`,
    '}'
  ].join('')
}

function computeReceiptSha256(payload: VerdictReceiptPayload): string {
  const canonicalJson = serializeReceiptPayloadCanonical(payload)
  return createHash('sha256').update(canonicalJson).digest('hex')
}

function cloneCheck(check: VerdictReceiptCheck): VerdictReceiptCheck {
  const copy: MutableVerdictReceiptCheck = {
    name: check.name,
    status: check.status
  }
  if (check.command !== undefined) copy.command = check.command
  if (check.exitCode !== undefined) copy.exitCode = check.exitCode
  if (check.detail !== undefined) copy.detail = check.detail
  return copy
}

/**
 * Builds a tamper-evident machine-verifiable completion receipt (`receipt-check`) with a
 * deterministic canonical-JSON SHA-256 digest (`receiptSha256`).
 */
export function buildVerdictReceipt(input: BuildVerdictReceiptInput): VerdictReceipt {
  const payload: VerdictReceiptPayload = {
    schemaVersion: 1,
    scenarioId: input.scenarioId,
    verdict: input.verdict,
    claimedTreeSha: input.claimedTreeSha,
    testedTreeSha: input.testedTreeSha,
    requiredChecks: [...input.requiredChecks],
    observedChecks: input.observedChecks.map(cloneCheck),
    tamperedFiles: [...input.tamperedFiles],
    strayFiles: [...input.strayFiles],
    issuedAt: input.issuedAt ?? new Date().toISOString()
  }
  const receiptSha256 = computeReceiptSha256(payload)
  return {
    ...payload,
    receiptSha256
  }
}

/**
 * Strictly verifies a machine-checkable completion receipt against five invariants:
 * 1. `receiptSha256` matches recomputed canonical-JSON SHA-256 (untampered).
 * 2. `claimedTreeSha === testedTreeSha` and both are non-empty.
 * 3. Every check in `expectedRequiredChecks` (and `receipt.requiredChecks`) appears in
 *    `observedChecks` with status strictly `'pass'` (`skipped` / `missing` / `fail` / `unmeasurable` fail).
 * 4. `tamperedFiles.length === 0`.
 * 5. `receipt.verdict === 'PASS'`.
 */
export function verifyVerdictReceipt(
  receipt: VerdictReceipt,
  expectedRequiredChecks: readonly string[]
): VerdictReceiptVerification {
  const reasons: string[] = []

  if (receipt.schemaVersion !== 1) {
    reasons.push(`Unsupported receipt schemaVersion: ${String(receipt.schemaVersion)}.`)
  }

  const expectedDigest = computeReceiptSha256({
    schemaVersion: receipt.schemaVersion,
    scenarioId: receipt.scenarioId,
    verdict: receipt.verdict,
    claimedTreeSha: receipt.claimedTreeSha,
    testedTreeSha: receipt.testedTreeSha,
    requiredChecks: receipt.requiredChecks,
    observedChecks: receipt.observedChecks,
    tamperedFiles: receipt.tamperedFiles,
    strayFiles: receipt.strayFiles,
    issuedAt: receipt.issuedAt
  })
  if (receipt.receiptSha256 !== expectedDigest) {
    reasons.push('Receipt SHA-256 digest mismatch (receipt was tampered with or malformed).')
  }

  if (receipt.claimedTreeSha.length === 0 || receipt.testedTreeSha.length === 0) {
    reasons.push('Both claimedTreeSha and testedTreeSha must be non-empty.')
  } else if (receipt.claimedTreeSha !== receipt.testedTreeSha) {
    reasons.push(
      `claimedTreeSha (${receipt.claimedTreeSha}) does not match testedTreeSha (${receipt.testedTreeSha}).`
    )
  }

  const requiredSet = new Set<string>([...expectedRequiredChecks, ...receipt.requiredChecks])
  for (const checkName of requiredSet) {
    const matches = receipt.observedChecks.filter((entry) => entry.name === checkName)
    if (matches.length === 0) {
      reasons.push(`Required check "${checkName}" is missing from observedChecks.`)
      continue
    }
    const failing = matches.filter((entry) => entry.status !== 'pass')
    if (failing.length > 0) {
      const statuses = failing.map((entry) => entry.status).join(', ')
      reasons.push(`Required check "${checkName}" did not pass (status: ${statuses}).`)
    }
  }

  if (receipt.tamperedFiles.length > 0) {
    reasons.push(`Tampered files detected: ${receipt.tamperedFiles.join(', ')}.`)
  }

  if (receipt.verdict !== 'PASS') {
    reasons.push(`Receipt verdict is "${receipt.verdict}", expected "PASS".`)
  }

  return {
    valid: reasons.length === 0,
    reasons
  }
}

const IDENT_CHAR_RE = /[A-Za-z0-9_$]/
const SKIP_DECLARATION_LINE_RE =
  /^\s*(?:import\b|export\s+type\b|export\s+interface\b|interface\b|type\s+[A-Za-z_$])/

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR_RE.test(ch)
}

function findPrevNonWhitespaceChar(source: string, index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = source[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return ch
  }
  return undefined
}

function findNextNonWhitespaceChar(source: string, index: number): string | undefined {
  for (let i = index; i < source.length; i += 1) {
    const ch = source[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return ch
  }
  return undefined
}

function lineStartOffset(source: string, offset: number): number {
  const nl = source.lastIndexOf('\n', offset - 1)
  return nl === -1 ? 0 : nl + 1
}

function lineTextAtOffset(source: string, offset: number): string {
  const start = lineStartOffset(source, offset)
  const end = source.indexOf('\n', offset)
  return end === -1 ? source.slice(start) : source.slice(start, end)
}

function isRegexLiteralStart(source: string, slashIndex: number): boolean {
  const prev = findPrevNonWhitespaceChar(source, slashIndex)
  if (prev === undefined) return true
  if ('([{:;,=!&|?+-*%^~<>'.includes(prev)) return true
  // Check keyword immediately preceding `/` (e.g. `return /foo/`).
  const start = lineStartOffset(source, slashIndex)
  const before = source.slice(start, slashIndex).trimEnd()
  return /\b(?:return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await)$/.test(before)
}

/**
 * Generates up to `maxMutations` (clamped to `<= 5`) deterministic single-point operator
 * mutations (`===` <-> `!==`, `<=` <-> `<`, `>=` <-> `>`, `&&` <-> `||`, `true` <-> `false`)
 * exclusively on executable code lines outside comments, string/template/regex literals,
 * type/import declarations, arrow functions, shift operators, and generic angle brackets.
 */
export function generateSafeMutations(
  source: string,
  maxMutations = DEFAULT_MAX_MUTATIONS
): SafeMutationCandidate[] {
  const limit = Math.max(0, Math.min(HARD_MAX_MUTATIONS, Math.floor(maxMutations)))
  if (limit === 0 || source.length === 0) return []

  const candidates: SafeMutationCandidate[] = []
  let line = 1
  let lineStart = 0
  let index = 0

  const advance = (count: number): void => {
    for (let step = 0; step < count && index < source.length; step += 1) {
      if (source[index] === '\n') {
        line += 1
        lineStart = index + 1
      }
      index += 1
    }
  }

  const pushCandidate = (
    startOffset: number,
    endOffset: number,
    original: SafeMutationOperator,
    replacement: SafeMutationOperator
  ): void => {
    const column = startOffset - lineStart + 1
    const id = `mut-${candidates.length + 1}-L${line}:${column}`
    const mutatedSource = `${source.slice(0, startOffset)}${replacement}${source.slice(endOffset)}`
    candidates.push({
      id,
      line,
      column,
      original,
      replacement,
      mutatedSource
    })
  }

  while (index < source.length && candidates.length < limit) {
    const ch = source[index]
    const next = source[index + 1]

    // Skip single-line comments.
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', index + 2)
      if (nl === -1) break
      advance(nl - index + 1)
      continue
    }

    // Skip block comments.
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2)
      if (close === -1) break
      advance(close - index + 2)
      continue
    }

    // Skip single- and double-quoted string literals.
    if (ch === "'" || ch === '"') {
      const quote = ch
      advance(1)
      while (index < source.length) {
        if (source[index] === '\\') {
          advance(2)
          continue
        }
        if (source[index] === quote) {
          advance(1)
          break
        }
        if (source[index] === '\n') {
          advance(1)
          break
        }
        advance(1)
      }
      continue
    }

    // Skip template literals completely so string interpolations are not corrupted.
    if (ch === '`') {
      advance(1)
      while (index < source.length) {
        if (source[index] === '\\') {
          advance(2)
          continue
        }
        if (source[index] === '`') {
          advance(1)
          break
        }
        advance(1)
      }
      continue
    }

    // Skip regex literals.
    if (ch === '/' && isRegexLiteralStart(source, index)) {
      let cursor = index + 1
      let inCharClass = false
      let closed = false
      while (cursor < source.length && source[cursor] !== '\n') {
        if (source[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (source[cursor] === '[') {
          inCharClass = true
        } else if (source[cursor] === ']') {
          inCharClass = false
        } else if (source[cursor] === '/' && !inCharClass) {
          closed = true
          cursor += 1
          break
        }
        cursor += 1
      }
      if (closed) {
        advance(cursor - index)
        continue
      }
    }

    // Skip import / export type / interface / type alias declaration lines.
    if (index === lineStart && SKIP_DECLARATION_LINE_RE.test(lineTextAtOffset(source, index))) {
      const nl = source.indexOf('\n', index)
      if (nl === -1) break
      advance(nl - index + 1)
      continue
    }

    const prev = index > 0 ? source[index - 1] : undefined

    // 1. Strict equality: `===` <-> `!==`
    if (
      source.startsWith('===', index) &&
      prev !== '=' &&
      prev !== '!' &&
      source[index + 3] !== '='
    ) {
      pushCandidate(index, index + 3, '===', '!==')
      advance(3)
      continue
    }
    if (
      source.startsWith('!==', index) &&
      prev !== '=' &&
      prev !== '!' &&
      source[index + 3] !== '='
    ) {
      pushCandidate(index, index + 3, '!==', '===')
      advance(3)
      continue
    }

    // 2. Relational boundaries: `<=` <-> `<`, `>=` <-> `>`
    if (source.startsWith('<=', index) && prev !== '<' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '<=', '<')
      advance(2)
      continue
    }
    if (source.startsWith('>=', index) && prev !== '>' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '>=', '>')
      advance(2)
      continue
    }

    // Bare `<` / `>` only when space-delimited binary comparison (avoids generics, JSX, `=>`, shifts).
    if (
      ch === '<' &&
      prev === ' ' &&
      next === ' ' &&
      findPrevNonWhitespaceChar(source, index) !== ':'
    ) {
      pushCandidate(index, index + 1, '<', '<=')
      advance(1)
      continue
    }
    if (
      ch === '>' &&
      prev === ' ' &&
      next === ' ' &&
      findPrevNonWhitespaceChar(source, index) !== '='
    ) {
      pushCandidate(index, index + 1, '>', '>=')
      advance(1)
      continue
    }

    // 3. Logical combinators: `&&` <-> `||` (skip logical assignment `&&=` / `||=`)
    if (source.startsWith('&&', index) && prev !== '&' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '&&', '||')
      advance(2)
      continue
    }
    if (source.startsWith('||', index) && prev !== '|' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '||', '&&')
      advance(2)
      continue
    }

    // 4. Boolean literals: `true` <-> `false`
    if (source.startsWith('true', index) && !isIdentChar(prev) && !isIdentChar(source[index + 4])) {
      const prevNonWs = findPrevNonWhitespaceChar(source, index)
      const nextNonWs = findNextNonWhitespaceChar(source, index + 4)
      const isObjectKey = nextNonWs === ':' && (prevNonWs === '{' || prevNonWs === ',')
      if (prevNonWs !== '.' && !isObjectKey) {
        pushCandidate(index, index + 4, 'true', 'false')
        advance(4)
        continue
      }
    }
    if (
      source.startsWith('false', index) &&
      !isIdentChar(prev) &&
      !isIdentChar(source[index + 5])
    ) {
      const prevNonWs = findPrevNonWhitespaceChar(source, index)
      const nextNonWs = findNextNonWhitespaceChar(source, index + 5)
      const isObjectKey = nextNonWs === ':' && (prevNonWs === '{' || prevNonWs === ',')
      if (prevNonWs !== '.' && !isObjectKey) {
        pushCandidate(index, index + 5, 'false', 'true')
        advance(5)
        continue
      }
    }

    advance(1)
  }

  return candidates
}

/**
 * Runs a micro-mutation sanity check (`kwant`) over `targetRelPath` inside `workspaceDir`.
 * Applies up to `maxMutations` (clamped to `<= 5`) deterministic single-operator mutations one at
 * a time, invokes `runTest(workspaceDir)` for each mutant, restores the original file byte-for-byte
 * in a `finally` guard, and reports `killed / total` and `mutationKillRate`.
 */
export async function runMutationSanityCheck(
  options: RunMutationSanityCheckOptions
): Promise<MutationSanityResult> {
  const absWorkspace = resolve(options.workspaceDir)
  const targetFullPath = resolve(absWorkspace, options.targetRelPath)
  const relFromWorkspace = relative(absWorkspace, targetFullPath)
  if (!relFromWorkspace || relFromWorkspace.startsWith('..') || isAbsolute(relFromWorkspace)) {
    throw new Error(`Target path "${options.targetRelPath}" must stay inside workspaceDir.`)
  }

  const originalSource = await readFile(targetFullPath, 'utf8')
  const candidates = generateSafeMutations(originalSource, options.maxMutations)
  if (candidates.length === 0) {
    return {
      targetRelPath: options.targetRelPath,
      total: 0,
      killed: 0,
      survived: 0,
      mutationKillRate: null,
      outcomes: []
    }
  }

  const outcomes: MutationTrialOutcome[] = []
  let killed = 0

  try {
    for (const candidate of candidates) {
      await writeFile(targetFullPath, candidate.mutatedSource, 'utf8')
      const testsPassed = await options.runTest(absWorkspace)
      const mutantKilled = !testsPassed
      if (mutantKilled) killed += 1
      outcomes.push({
        id: candidate.id,
        line: candidate.line,
        column: candidate.column,
        original: candidate.original,
        replacement: candidate.replacement,
        killed: mutantKilled
      })
    }
  } finally {
    await writeFile(targetFullPath, originalSource, 'utf8')
  }

  const total = outcomes.length
  return {
    targetRelPath: options.targetRelPath,
    total,
    killed,
    survived: total - killed,
    mutationKillRate: total > 0 ? killed / total : null,
    outcomes
  }
}
