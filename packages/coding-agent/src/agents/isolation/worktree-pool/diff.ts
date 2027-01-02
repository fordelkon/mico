import { lstat, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  diffLineArrays,
  formatUnifiedHunk,
  type LineDiffOp,
  type SubagentWorktreeDiffStat
} from '@mico/protocol'
import { normalizeWorkspaceRelativePath } from '../file-leases/patterns'
import { DEFAULT_IO_CONCURRENCY, extractWorktreeChanges, mapConcurrent } from './hash'
import type { WorktreeLease } from './types'

const DEFAULT_MAX_DIFF_BYTES = 256 * 1024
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

interface FormattedUnifiedDiff {
  readonly patch: string
  readonly insertions: number
  readonly deletions: number
}

function formatUnifiedFileDiff(
  relPath: string,
  status: WorktreeDiffFileStatus,
  beforeLines: readonly string[],
  afterLines: readonly string[]
): FormattedUnifiedDiff {
  const oldHeader = status === 'added' ? '/dev/null' : `a/${relPath}`
  const newHeader = status === 'deleted' ? '/dev/null' : `b/${relPath}`
  const headerLines = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- ${oldHeader}`,
    `+++ ${newHeader}`
  ]

  const { prefixCount, suffixCount, ops: middleOps } = diffLineArrays(beforeLines, afterLines)
  if (middleOps.length === 0) {
    return { patch: headerLines.join('\n'), insertions: 0, deletions: 0 }
  }

  const leadingStart = Math.max(0, prefixCount - CONTEXT_LINES)
  const trailingCount = Math.min(suffixCount, CONTEXT_LINES)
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

  let insertions = 0
  let deletions = 0
  const changedIndices: number[] = []
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind === 'add') {
      insertions += 1
      changedIndices.push(index)
    } else if (ops[index].kind === 'remove') {
      deletions += 1
      changedIndices.push(index)
    }
  }

  const hunks: string[] = []
  let hunkStart = -1
  let hunkEnd = -1
  for (const changedIndex of changedIndices) {
    const nextStart = Math.max(0, changedIndex - CONTEXT_LINES)
    const nextEnd = Math.min(ops.length - 1, changedIndex + CONTEXT_LINES)
    if (hunkStart === -1) {
      hunkStart = nextStart
      hunkEnd = nextEnd
    } else if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd
    } else {
      hunks.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1), 'standard'))
      hunkStart = nextStart
      hunkEnd = nextEnd
    }
  }
  if (hunkStart !== -1) {
    hunks.push(formatUnifiedHunk(ops.slice(hunkStart, hunkEnd + 1), 'standard'))
  }

  return { patch: [...headerLines, ...hunks].join('\n'), insertions, deletions }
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

  const extracted = await extractWorktreeChanges(
    lease.worktreePath,
    lease.baseFileHashes,
    lease.gitWorktreeMeta
  )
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
    const formatted = formatUnifiedFileDiff(entry.path, entry.status, beforeLines, afterLines)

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
  type InspectWorktreeDiffOptions,
  inspectWorktreeDiff,
  type WorktreeDiffFileEntry,
  type WorktreeDiffFileStatus,
  type WorktreeDiffResult
}
