import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { MAX_MEMORY_EVIDENCE_FILE_BYTES } from '@mico/protocol'
import { extractSymbolSourceBlock, type SymbolSourceBlock } from '../../../workspace/outline'
import { NO_PROJECT_WORKSPACE } from '../governance'
import { computeNormalizedTokenSha } from './tokens'

const MAX_GIT_HEAD_BYTES = 4096
const MAX_EVIDENCE_CACHE_ENTRIES = 256
const MAX_EVIDENCE_CACHE_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_EVIDENCE_CACHE_FILE_BYTES = 256 * 1024

interface ContainedFileSnapshot {
  sha256: string
  bytes: Buffer
  size: number
  symbolBlocks: Map<string, SymbolSourceBlock | null>
  normalizedShas: Map<string, string>
}

interface CachedContainedFileEntry {
  readonly rawMtimeMs: number
  readonly size: number
  readonly snapshot: ContainedFileSnapshot
}

class EvidenceSnapshotLru {
  private readonly entries = new Map<string, CachedContainedFileEntry>()
  private totalBytes = 0

  get(
    canonicalTarget: string,
    rawMtimeMs: number,
    size: number
  ): ContainedFileSnapshot | undefined {
    const existing = this.entries.get(canonicalTarget)
    if (!existing) return undefined
    if (existing.rawMtimeMs !== rawMtimeMs || existing.size !== size) {
      this.totalBytes -= existing.snapshot.bytes.byteLength
      this.entries.delete(canonicalTarget)
      return undefined
    }
    this.entries.delete(canonicalTarget)
    this.entries.set(canonicalTarget, existing)
    return existing.snapshot
  }

  set(canonicalTarget: string, rawMtimeMs: number, snapshot: ContainedFileSnapshot): void {
    const byteLength = snapshot.bytes.byteLength
    if (byteLength > MAX_EVIDENCE_CACHE_FILE_BYTES || byteLength > MAX_EVIDENCE_CACHE_TOTAL_BYTES) {
      return
    }
    const prior = this.entries.get(canonicalTarget)
    if (prior) {
      this.totalBytes -= prior.snapshot.bytes.byteLength
      this.entries.delete(canonicalTarget)
    }
    while (
      this.entries.size >= MAX_EVIDENCE_CACHE_ENTRIES ||
      (this.totalBytes + byteLength > MAX_EVIDENCE_CACHE_TOTAL_BYTES && this.entries.size > 0)
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      if (oldest) this.totalBytes -= oldest.snapshot.bytes.byteLength
      this.entries.delete(oldestKey)
    }
    this.entries.set(canonicalTarget, { rawMtimeMs, size: snapshot.size, snapshot })
    this.totalBytes += byteLength
  }
}

const evidenceSnapshotCache = new EvidenceSnapshotLru()

type ContainedFileErrorKind = 'outside_root' | 'missing' | 'not_file' | 'too_large' | 'unreadable'

type ContainedFileStatOk = {
  kind: 'ok'
  canonicalTarget: string
  relativePath: string
  rawMtimeMs: number
  mtimeMs: number
  size: number
}

type ContainedFileFailure = { kind: ContainedFileErrorKind }
type ContainedFileStatResult = ContainedFileStatOk | ContainedFileFailure

type ContainedFileReadResult =
  | {
      kind: 'ok'
      snapshot: ContainedFileSnapshot
    }
  | ContainedFileFailure

function isWithinCanonicalRoot(canonicalRoot: string, target: string): boolean {
  const rel = relative(canonicalRoot, target)
  return (
    rel === '' ||
    (!rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

function normalizePosixEvidencePath(rawPath: string): string | null {
  const normalizedSlashes = rawPath.trim().replaceAll('\\', '/')
  if (!normalizedSlashes) return null
  const normalized = posix.normalize(normalizedSlashes).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

async function normalizeLookupFilePath(
  rawPath: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const normalizedSlashes = trimmed.replaceAll('\\', '/')
  if (!isAbsolute(trimmed) && !normalizedSlashes.startsWith('/')) {
    return normalizePosixEvidencePath(trimmed)
  }
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return null
  const lexicalRoot = resolve(cwd)
  const lexicalCandidate = resolve(trimmed)
  const lexicalRel = relative(lexicalRoot, lexicalCandidate)
  if (lexicalRel && isWithinCanonicalRoot(lexicalRoot, lexicalCandidate)) {
    return normalizePosixEvidencePath(lexicalRel.split(sep).join('/'))
  }
  // Handle macOS /var -> /private/var symlink prefixes via canonical realpath comparison.
  try {
    const canonicalRoot = await realpath(lexicalRoot)
    const canonicalCandidate = await realpath(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (canonicalRel && isWithinCanonicalRoot(canonicalRoot, canonicalCandidate)) {
      return normalizePosixEvidencePath(canonicalRel.split(sep).join('/'))
    }
  } catch {
    return null
  }
  return null
}

/**
 * Best-effort zero-subprocess read of the current branch name from `.git/HEAD`
 * when `.git/HEAD` is a regular contained file pointing to `refs/heads/<branch>`.
 */
async function readWorkspaceGitBranch(canonicalCwd: string): Promise<string | undefined> {
  const headPath = resolve(canonicalCwd, '.git', 'HEAD')
  try {
    const linkInfo = await lstat(headPath)
    if (!linkInfo.isFile() || linkInfo.size > MAX_GIT_HEAD_BYTES) return undefined
    const canonicalHead = await realpath(headPath)
    if (!isWithinCanonicalRoot(canonicalCwd, canonicalHead)) return undefined
    const raw = (await readFile(canonicalHead, 'utf8')).trim()
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(raw)
    if (!match) return undefined
    const branch = match[1].trim()
    if (!branch || branch.length > 128) return undefined
    return branch
  } catch {
    return undefined
  }
}

function getCachedSymbolBlock(
  snapshot: ContainedFileSnapshot,
  ext: string,
  symbol: string
): SymbolSourceBlock | null {
  const cacheKey = `${ext}\0${symbol}`
  const cached = snapshot.symbolBlocks.get(cacheKey)
  if (cached !== undefined) return cached
  const block = extractSymbolSourceBlock(snapshot.bytes.toString('utf8'), ext, symbol)
  snapshot.symbolBlocks.set(cacheKey, block)
  return block
}

function getCachedNormalizedTokenSha(
  snapshot: ContainedFileSnapshot,
  ext: string,
  symbol: string,
  block: SymbolSourceBlock
): string {
  const normKey = `${ext}\0${symbol}\0${block.startLine}:${block.endLine}`
  let normSha = snapshot.normalizedShas.get(normKey)
  if (normSha === undefined) {
    normSha = computeNormalizedTokenSha(block.text, {
      ext,
      symbolName: symbol
    })
    snapshot.normalizedShas.set(normKey, normSha)
  }
  return normSha
}

async function resolveContainedFile(
  lexicalRoot: string,
  canonicalRoot: string,
  rawPath: string
): Promise<ContainedFileStatResult> {
  const candidate = resolve(lexicalRoot, rawPath)
  if (!isWithinCanonicalRoot(lexicalRoot, candidate)) return { kind: 'outside_root' }
  try {
    const canonicalTarget = await realpath(candidate)
    if (!isWithinCanonicalRoot(canonicalRoot, canonicalTarget)) return { kind: 'outside_root' }
    const metadata = await stat(canonicalTarget)
    if (!metadata.isFile()) return { kind: 'not_file' }
    if (metadata.size > MAX_MEMORY_EVIDENCE_FILE_BYTES) return { kind: 'too_large' }
    const relativePath = relative(canonicalRoot, canonicalTarget).split(sep).join('/')
    return {
      kind: 'ok',
      canonicalTarget,
      relativePath,
      rawMtimeMs: metadata.mtimeMs,
      mtimeMs: Math.trunc(metadata.mtimeMs),
      size: metadata.size
    }
  } catch (error) {
    return fileError(error instanceof Error ? error : undefined)
  }
}

function fileError(error: Error | undefined): ContainedFileFailure {
  return { kind: error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'unreadable' }
}

function cachedSnapshot(resolved: ContainedFileStatOk): ContainedFileSnapshot | undefined {
  return evidenceSnapshotCache.get(resolved.canonicalTarget, resolved.rawMtimeMs, resolved.size)
}

async function loadContainedSnapshot(
  resolved: ContainedFileStatOk
): Promise<ContainedFileReadResult> {
  const cached = cachedSnapshot(resolved)
  if (cached) return { kind: 'ok', snapshot: cached }
  try {
    const bytes = await readFile(resolved.canonicalTarget)
    if (bytes.byteLength > MAX_MEMORY_EVIDENCE_FILE_BYTES) {
      return { kind: 'too_large' }
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const snapshot: ContainedFileSnapshot = {
      sha256,
      bytes,
      size: resolved.size,
      symbolBlocks: new Map(),
      normalizedShas: new Map()
    }
    evidenceSnapshotCache.set(resolved.canonicalTarget, resolved.rawMtimeMs, snapshot)
    return { kind: 'ok', snapshot }
  } catch (error) {
    return fileError(error instanceof Error ? error : undefined)
  }
}

/** Share path checks and file reads within one operation, including files too large for the LRU. */
async function openEvidenceWorkspace(cwd: string | null | undefined) {
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return undefined
  const lexicalRoot = resolve(cwd)
  const canonicalRoot = await realpath(lexicalRoot)
  const stats = new Map<string, Promise<ContainedFileStatResult>>()
  const reads = new Map<string, Promise<ContainedFileReadResult>>()

  function resolveFile(filePath: string): Promise<ContainedFileStatResult> {
    const existing = stats.get(filePath)
    if (existing) return existing
    const pending = resolveContainedFile(lexicalRoot, canonicalRoot, filePath)
    stats.set(filePath, pending)
    return pending
  }

  function readSnapshot(file: ContainedFileStatResult): Promise<ContainedFileReadResult> {
    if (file.kind !== 'ok') return Promise.resolve(file)
    const existing = reads.get(file.canonicalTarget)
    if (existing) return existing
    const pending = loadContainedSnapshot(file)
    reads.set(file.canonicalTarget, pending)
    return pending
  }

  return { canonicalRoot, resolveFile, readSnapshot }
}

export type { ContainedFileErrorKind, ContainedFileReadResult, ContainedFileSnapshot }
export {
  cachedSnapshot,
  getCachedNormalizedTokenSha,
  getCachedSymbolBlock,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  openEvidenceWorkspace,
  readWorkspaceGitBranch
}
