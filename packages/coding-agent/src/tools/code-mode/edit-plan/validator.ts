import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'

import { MAX_WRITE_BYTES } from '../../contract'
import { generateWindowedDiff, type WindowedDiffResult } from '../../filesystem/edit-diff'
import { assertEditSize, EditSizeLimitError } from '../../filesystem/edit-size'
import { shortContentHash } from '../../filesystem/file-content-tracker'
import { defaultEditOperations, defaultWriteOperations } from '../../operations'
import {
  CodeModeEditPlanError,
  type CodeModeEditPlanFileOperations,
  type CodeModeEditPlanFileSummary,
  type CodeModePlannedFileEntry,
  MAX_EDIT_PLAN_PREVIEW_BYTES
} from './types'

const defaultCodeModeEditPlanFileOperations: CodeModeEditPlanFileOperations = {
  readFile: (targetPath) => defaultEditOperations.readFile(targetPath),
  exists: (targetPath) => defaultWriteOperations.exists(targetPath),
  mkdir: (dirPath) => defaultWriteOperations.mkdir(dirPath),
  writeFile: (targetPath, content) => defaultWriteOperations.writeFile(targetPath, content),
  removeFile: (targetPath) => rm(targetPath, { force: true })
}

type TruncatedUtf8Result = {
  readonly text: string
  readonly truncated: boolean
}

type PlanPreviewResult = {
  readonly preview: string
  readonly previewTruncated: boolean
}

function compareStringsLexical(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  return new TextDecoder().decode(prefix, { stream: true })
}

function truncateUtf8(text: string, maxBytes: number, marker: string): TruncatedUtf8Result {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, maxBytes - markerBytes)
  return {
    text: sliceUtf8Prefix(text, budget) + marker,
    truncated: true
  }
}

function isUnsupportedNoFollowError(error: Error): boolean {
  return 'code' in error && (error.code === 'EINVAL' || error.code === 'ENOSYS')
}

function isMissingPathError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function computeNewFileDiff(afterLf: string): WindowedDiffResult {
  if (afterLf.length === 0) {
    return { diff: '', firstChangedLine: 0, addedLines: 0, removedLines: 0 }
  }
  if (afterLf === '\n') {
    return { diff: '@@ -0,0 +1,1 @@\n+ ', firstChangedLine: 1, addedLines: 1, removedLines: 0 }
  }
  const withoutTrailingNewline = afterLf.endsWith('\n') ? afterLf.slice(0, -1) : afterLf
  return generateWindowedDiff('', withoutTrailingNewline)
}

function computeDeterministicPlanHash(entries: readonly CodeModePlannedFileEntry[]): string {
  const canonicalSorted = [...entries]
    .sort((left, right) => compareStringsLexical(left.lockKey, right.lockKey))
    .map((entry) => ({
      canonicalPath: entry.canonicalPath,
      baseHash: entry.baseHash,
      finalHash: entry.finalHash
    }))
  return createHash('sha256')
    .update('mico-code-mode-edit-plan-v1\0')
    .update(JSON.stringify(canonicalSorted))
    .digest('hex')
}

function buildPlanPreview(
  planHash: string,
  files: readonly CodeModeEditPlanFileSummary[],
  totalAddedLines: number,
  totalRemovedLines: number
): PlanPreviewResult {
  const header = `Edit Plan ${shortContentHash(planHash)} (${files.length} file(s), +${totalAddedLines}/-${totalRemovedLines})`
  const sections = [header]
  for (const file of files) {
    const fileHeader = `--- ${file.filePath} (${file.operation}, +${file.addedLines}/-${file.removedLines})`
    if (file.diff.length > 0) {
      sections.push(`${fileHeader}\n${file.diff}`)
    } else {
      sections.push(fileHeader)
    }
  }
  const rawPreview = sections.join('\n\n')
  const bounded = truncateUtf8(
    rawPreview,
    MAX_EDIT_PLAN_PREVIEW_BYTES,
    '\n[...preview truncated at 16 KiB]'
  )
  return {
    preview: bounded.text,
    previewTruncated: bounded.truncated
  }
}

function classifyResolveError(filePath: string, error: Error): CodeModeEditPlanError {
  const message = error.message
  if (
    message.includes('inside the session workspace') ||
    message.includes('Too many symbolic links') ||
    message.includes('Too many parent directory traversals')
  ) {
    return new CodeModeEditPlanError(
      'workspace_escape',
      `Edit plan rejected unsafe path "${filePath}": ${message}`,
      { details: { path: filePath } }
    )
  }
  if (isMissingPathError(error)) {
    return new CodeModeEditPlanError(
      'edit_failed',
      `Edit plan failed for "${filePath}": file does not exist. Use kind="write" to create a new file.`,
      { details: { path: filePath } }
    )
  }
  return new CodeModeEditPlanError(
    'edit_failed',
    `Edit plan failed to resolve "${filePath}": ${message}`,
    { details: { path: filePath } }
  )
}

function formatPlanCasConflict(
  filePath: string,
  operationKind: 'edit' | 'write',
  reason: 'expected_hash_mismatch' | 'stale_since_read',
  expectedHash: string,
  actualHash: string
): CodeModeEditPlanError {
  const expectedPrefix = shortContentHash(expectedHash)
  const currentPrefix = shortContentHash(actualHash)
  const label = operationKind === 'edit' ? 'Edit' : 'Write'
  const detail =
    reason === 'expected_hash_mismatch'
      ? `expected_hash (${expectedPrefix}) does not match current file hash (${currentPrefix})`
      : `file changed on disk since it was last read or written (expected ${expectedPrefix}, current hash ${currentPrefix})`
  return new CodeModeEditPlanError(
    'cas_conflict',
    `${label} plan conflict on ${filePath}: ${detail}. Re-read ${filePath} or pass expected_hash="${currentPrefix}".`,
    {
      details: {
        path: filePath,
        conflictReason: reason,
        expectedHash: expectedPrefix,
        currentHash: currentPrefix
      }
    }
  )
}

function planFileError(
  path: string,
  context: string,
  error: Error | string
): CodeModeEditPlanError {
  const message = error instanceof Error ? error.message : String(error)
  const tooLarge = error instanceof EditSizeLimitError
  return new CodeModeEditPlanError(
    tooLarge ? 'size_limit_exceeded' : 'edit_failed',
    `${context} "${path}": ${message}`,
    { details: tooLarge ? { path, limitBytes: MAX_WRITE_BYTES } : { path } }
  )
}

async function readPlanFile(
  readFile: CodeModeEditPlanFileOperations['readFile'],
  canonical: string,
  path: string
): Promise<string> {
  try {
    const original = await readFile(canonical)
    assertEditSize(Buffer.byteLength(original, 'utf8'), 'File')
    return original
  } catch (error) {
    throw planFileError(
      path,
      'Edit plan could not read',
      error instanceof Error ? error : String(error)
    )
  }
}

export {
  buildPlanPreview,
  classifyResolveError,
  compareStringsLexical,
  computeDeterministicPlanHash,
  computeNewFileDiff,
  defaultCodeModeEditPlanFileOperations,
  formatPlanCasConflict,
  isMissingPathError,
  isUnsupportedNoFollowError,
  planFileError,
  readPlanFile,
  truncateUtf8
}
