import { lstat, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { SubagentWorktreeDiffStat } from '@mico/protocol'
import { normalizeWorkspaceRelativePath } from '../file-leases/patterns'
import { DEFAULT_IO_CONCURRENCY, extractWorktreeChanges, mapConcurrent } from './hash'
import type { WorktreeLease } from './types'

const DEFAULT_MAX_DIFF_BYTES = 256 * 1024
const MAX_LCS_MATRIX_CELLS = 400_000
const CONTEXT_LINES = 3

type WorktreeDiffFileStatus = 'added' | 'modified' | 'deleted'

interface WorktreeDiffFileEntry {
  readonly path: string
  readonly status: WorktreeDiffFileStatus
  readonly insertions: number
  readonly deletions: number
  readonly binary: boolean
}

interface WorktreeDiffResult {
  readonly files: readonly WorktreeDiffFileEntry[]
  readonly diffStat: SubagentWorktreeDiffStat
  readonly diffText: string
}

interface InspectWorktreeDiffOptions {
  readonly filePath?: string
  readonly maxDiffBytes?: number
}

type DiffOp = {
  readonly kind: 'equal' | 'insert' | 'delete'
  readonly line: string
}

type LoadedFileContent =
  | { readonly kind: 'missing' }
  | { readonly kind: 'binary' }
  | { readonly kind: 'text'; readonly lines: readonly string[] }

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

async function readFileForDiff(fullPath: string): Promise<LoadedFileContent> {
  try {
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath)
      return { kind: 'text', lines: [`symlink -> ${target}`] }
    }
    if (!info.isFile()) return { kind: 'missing' }
    const buffer = await readFile(fullPath)
    if (buffer.includes(0)) return { kind: 'binary' }
    return { kind: 'text', lines: splitLines(buffer.toString('utf8')) }
  } catch {
    return { kind: 'missing' }
  }
}

function computeLineOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  // Trim common prefix and suffix to keep matrix dimensions tight.
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: 'equal', line: before[i] })
  }

  const midBefore = before.slice(prefix, before.length - suffix)
  const midAfter = after.slice(prefix, after.length - suffix)

  if (midBefore.length === 0) {
    for (const line of midAfter) ops.push({ kind: 'insert', line })
  } else if (midAfter.length === 0) {
    for (const line of midBefore) ops.push({ kind: 'delete', line })
  } else if (midBefore.length * midAfter.length <= MAX_LCS_MATRIX_CELLS) {
    const rows = midBefore.length + 1
    const cols = midAfter.length + 1
    const dp = new Uint32Array(rows * cols)
    for (let i = midBefore.length - 1; i >= 0; i -= 1) {
      const rowOffset = i * cols
      const nextRowOffset = (i + 1) * cols
      for (let j = midAfter.length - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1
        } else {
          const down = dp[nextRowOffset + j]
          const right = dp[rowOffset + j + 1]
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < midBefore.length && j < midAfter.length) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: 'equal', line: midBefore[i] })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ kind: 'delete', line: midBefore[i] })
        i += 1
      } else {
        ops.push({ kind: 'insert', line: midAfter[j] })
        j += 1
      }
    }
    while (i < midBefore.length) {
      ops.push({ kind: 'delete', line: midBefore[i] })
      i += 1
    }
    while (j < midAfter.length) {
      ops.push({ kind: 'insert', line: midAfter[j] })
      j += 1
    }
  } else {
    // Bounded fallback for very large edits so diffing stays O(n) in time and memory.
    for (const line of midBefore) ops.push({ kind: 'delete', line })
    for (const line of midAfter) ops.push({ kind: 'insert', line })
  }

  for (let i = before.length - suffix; i < before.length; i += 1) {
    ops.push({ kind: 'equal', line: before[i] })
  }
  return ops
}

interface FormattedUnifiedHunks {
  readonly patch: string
  readonly insertions: number
  readonly deletions: number
}

function formatUnifiedHunks(
  relPath: string,
  status: WorktreeDiffFileStatus,
  ops: readonly DiffOp[]
): FormattedUnifiedHunks {
  let insertions = 0
  let deletions = 0
  const changedIndices: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].kind === 'insert') {
      insertions += 1
      changedIndices.push(i)
    } else if (ops[i].kind === 'delete') {
      deletions += 1
      changedIndices.push(i)
    }
  }

  const oldHeader = status === 'added' ? '/dev/null' : `a/${relPath}`
  const newHeader = status === 'deleted' ? '/dev/null' : `b/${relPath}`
  const lines: string[] = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- ${oldHeader}`,
    `+++ ${newHeader}`
  ]

  if (changedIndices.length === 0) {
    return { patch: lines.join('\n'), insertions: 0, deletions: 0 }
  }

  // Group changed indices into hunks with surrounding context lines.
  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES)
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES)
    const prev = ranges.at(-1)
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  for (const range of ranges) {
    let oldStart = 1
    let newStart = 1
    for (let i = 0; i < range.start; i += 1) {
      if (ops[i].kind !== 'insert') oldStart += 1
      if (ops[i].kind !== 'delete') newStart += 1
    }
    let oldCount = 0
    let newCount = 0
    const hunkLines: string[] = []
    for (let i = range.start; i <= range.end; i += 1) {
      const op = ops[i]
      if (op.kind === 'equal') {
        oldCount += 1
        newCount += 1
        hunkLines.push(` ${op.line}`)
      } else if (op.kind === 'delete') {
        oldCount += 1
        hunkLines.push(`-${op.line}`)
      } else {
        newCount += 1
        hunkLines.push(`+${op.line}`)
      }
    }
    const headerOldStart = oldCount === 0 ? Math.max(0, oldStart - 1) : oldStart
    const headerNewStart = newCount === 0 ? Math.max(0, newStart - 1) : newStart
    lines.push(`@@ -${headerOldStart},${oldCount} +${headerNewStart},${newCount} @@`)
    lines.push(...hunkLines)
  }

  return { patch: lines.join('\n'), insertions, deletions }
}

function matchesFilter(relPath: string, filterPath: string | undefined): boolean {
  if (filterPath === undefined || filterPath === '.') return true
  return relPath === filterPath || relPath.startsWith(`${filterPath}/`)
}

/**
 * Non-mutating worktree diff inspection against `lease.baseFileHashes`.
 * Never writes to `mainCwd` or `worktreePath`.
 */
async function inspectWorktreeDiff(
  lease: WorktreeLease,
  options: InspectWorktreeDiffOptions = {}
): Promise<WorktreeDiffResult> {
  const maxDiffBytes = Math.max(1_024, Math.floor(options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES))
  const filterPath =
    options.filePath !== undefined ? normalizeWorkspaceRelativePath(options.filePath) : undefined

  const extracted = await extractWorktreeChanges(lease.worktreePath, lease.baseFileHashes)
  const changed: Array<{ readonly path: string; readonly status: WorktreeDiffFileStatus }> = []

  for (const relPath of extracted.added) {
    if (matchesFilter(relPath, filterPath)) changed.push({ path: relPath, status: 'added' })
  }
  for (const relPath of extracted.modified) {
    if (matchesFilter(relPath, filterPath)) changed.push({ path: relPath, status: 'modified' })
  }
  for (const relPath of extracted.deleted) {
    if (matchesFilter(relPath, filterPath)) changed.push({ path: relPath, status: 'deleted' })
  }

  changed.sort((left, right) => left.path.localeCompare(right.path))

  const loadedPairs = await mapConcurrent(changed, DEFAULT_IO_CONCURRENCY, async (entry) => {
    const [beforeContent, afterContent] = await Promise.all([
      entry.status === 'added'
        ? Promise.resolve({ kind: 'missing' } as const)
        : readFileForDiff(join(lease.mainCwd, entry.path)),
      entry.status === 'deleted'
        ? Promise.resolve({ kind: 'missing' } as const)
        : readFileForDiff(join(lease.worktreePath, entry.path))
    ])
    return { entry, beforeContent, afterContent }
  })

  const files: WorktreeDiffFileEntry[] = []
  const patchSections: string[] = []
  let totalInsertions = 0
  let totalDeletions = 0
  let diffBytes = 0
  let truncated = false

  for (const { entry, beforeContent, afterContent } of loadedPairs) {
    if (beforeContent.kind === 'binary' || afterContent.kind === 'binary') {
      files.push({
        path: entry.path,
        status: entry.status,
        insertions: 0,
        deletions: 0,
        binary: true
      })
      const binaryPatch = `diff --git a/${entry.path} b/${entry.path}\nBinary files differ (${entry.status})`
      const nextBytes = Buffer.byteLength(binaryPatch, 'utf8') + 2
      if (!truncated && diffBytes + nextBytes <= maxDiffBytes) {
        patchSections.push(binaryPatch)
        diffBytes += nextBytes
      } else {
        truncated = true
      }
      continue
    }

    const beforeLines = beforeContent.kind === 'text' ? beforeContent.lines : []
    const afterLines = afterContent.kind === 'text' ? afterContent.lines : []
    const ops = computeLineOps(beforeLines, afterLines)
    const formatted = formatUnifiedHunks(entry.path, entry.status, ops)

    files.push({
      path: entry.path,
      status: entry.status,
      insertions: formatted.insertions,
      deletions: formatted.deletions,
      binary: false
    })
    totalInsertions += formatted.insertions
    totalDeletions += formatted.deletions

    const sectionBytes = Buffer.byteLength(formatted.patch, 'utf8') + 2
    if (!truncated && diffBytes + sectionBytes <= maxDiffBytes) {
      patchSections.push(formatted.patch)
      diffBytes += sectionBytes
    } else {
      truncated = true
    }
  }

  let diffText = patchSections.join('\n\n')
  if (truncated) {
    diffText = `${diffText}${diffText ? '\n\n' : ''}[Diff output truncated at ${maxDiffBytes} bytes.]`
  }

  return {
    files,
    diffStat: {
      filesChanged: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
      paths: files.map((file) => file.path)
    },
    diffText
  }
}

export {
  DEFAULT_MAX_DIFF_BYTES,
  inspectWorktreeDiff,
  type InspectWorktreeDiffOptions,
  type WorktreeDiffFileEntry,
  type WorktreeDiffFileStatus,
  type WorktreeDiffResult
}
