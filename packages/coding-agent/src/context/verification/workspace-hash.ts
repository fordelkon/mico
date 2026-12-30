import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import {
  isSensitiveCredentialPath,
  isTier0ProtectedRelativePath
} from '../../workspace/fs/path-policy'
import { MAX_ANTI_CHEAT_FILE_BYTES } from './anti-cheat'

const MAX_OSCILLATION_FILES = 32
const MAX_OSCILLATION_FILE_BYTES = 256 * 1024
export const MAX_WORKSPACE_SNAPSHOT_FILES = 500
export const MAX_CONCURRENT_STATS = 32
const MAX_WORKSPACE_SNAPSHOT_FILE_BYTES = 256 * 1024
const RACY_MTIME_WINDOW_MS = 2_000

const WORKSPACE_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'coverage',
  '.next',
  '.cache',
  '.turbo',
  '.mico',
  '.claude',
  '.vscode',
  '.husky',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
])

const BINARY_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.7z',
  '.wasm',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.mp3',
  '.mp4',
  '.wav',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
  '.class',
  '.jar'
])

export interface WorkspacePathGuardResult {
  readonly path: string
  readonly isHardLocked?: boolean
  readonly isProtected: boolean
  readonly isSensitiveCredential: boolean
}

export function isTier0OrSensitiveTarget(
  displayPath: string,
  resolvedTarget: WorkspacePathGuardResult
): boolean {
  if (resolvedTarget.isSensitiveCredential) return true
  if (resolvedTarget.isHardLocked !== undefined) return resolvedTarget.isHardLocked
  return resolvedTarget.isProtected && isTier0ProtectedRelativePath(displayPath)
}

export type ResolveWorkspacePathGuard = (
  cwd: string,
  targetPath: string
) => Promise<WorkspacePathGuardResult>

export interface WorkspaceFileSnapshot {
  readonly fullPath: string
  readonly mtimeMs: number
  readonly size: number
  readonly contentHash: string
  readonly baselineContent: string | null
}

export interface WorkspaceSnapshotState {
  readonly entries: Map<string, WorkspaceFileSnapshot>
  capturedAtMs: number
}

export interface WorkspaceTextFileCandidate {
  readonly displayPath: string
  readonly fullPath: string
}

export interface CaptureWorkspaceSnapshotOptions {
  readonly preEditBaselines?: ReadonlyMap<string, string | null>
  readonly retainBaselineContent?: boolean
}

export interface ReconcileWorkspaceSnapshotInput {
  readonly snapshot: WorkspaceSnapshotState | null
  readonly preEditBaselines: Map<string, string | null>
  readonly modifiedFilePaths: Map<string, string>
  readonly cwd: string
  readonly resolvePath: ResolveWorkspacePathGuard
  readonly retainBaselineContent?: boolean
}

export interface ReconcileWorkspaceSnapshotResult {
  readonly snapshot: WorkspaceSnapshotState
  readonly changedPaths: string[]
}

export interface RefreshBetweenTurnBaselinesInput {
  readonly cwd: string
  readonly priorSnapshot: WorkspaceSnapshotState | null
  readonly preEditBaselines: Map<string, string | null>
  readonly modifiedFilePaths: Map<string, string>
  readonly lastTurnEndHashes: ReadonlyMap<string, string | null>
  readonly dirtySinceLastVerify: boolean
  readonly resolvePath: ResolveWorkspacePathGuard
  readonly retainBaselineContent?: boolean
}

async function forEachConcurrentBatch<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  for (let start = 0; start < items.length; start += concurrency) {
    const batch = items.slice(start, start + concurrency)
    await Promise.all(batch.map(worker))
  }
}

function isLexicallyTier0OrSensitive(displayPath: string): boolean {
  return isSensitiveCredentialPath(displayPath) || isTier0ProtectedRelativePath(displayPath)
}

export interface RefreshBetweenTurnBaselinesResult {
  readonly freshSnapshot: WorkspaceSnapshotState
  readonly releasedVerifiedPaths: string[]
}

export function formatWorkspaceDisplayPath(
  cwd: string | null | undefined,
  filePath: string
): string {
  if (!cwd) return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const rel = relative(cwd, resolve(cwd, filePath)).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') ? rel : filePath.replaceAll('\\', '/')
}

export function hashTextContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function isLikelyBinaryBuffer(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8_192)
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

export async function computeFileSha256(fullPath: string): Promise<string | null> {
  try {
    const info = await stat(fullPath)
    if (!info.isFile()) return null
    const bytes = await readFile(fullPath)
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return null
  }
}

export async function readBoundedTextFile(fullPath: string): Promise<string | null> {
  try {
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > MAX_ANTI_CHEAT_FILE_BYTES) return null
    return await readFile(fullPath, 'utf8')
  } catch {
    return null
  }
}

export async function collectWorkspaceTextFiles(
  absCwd: string,
  currentDir: string,
  out: WorkspaceTextFileCandidate[],
  limit: number
): Promise<boolean> {
  if (out.length >= limit) return true
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return false
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (out.length >= limit) return true
    if (entry.isSymbolicLink()) continue
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (WORKSPACE_SCAN_SKIP_DIRS.has(entry.name.toLowerCase())) continue
      const hitLimit = await collectWorkspaceTextFiles(absCwd, fullPath, out, limit)
      if (hitLimit) return true
      continue
    }
    if (!entry.isFile()) continue
    const ext = extname(entry.name).toLowerCase()
    if (BINARY_FILE_EXTENSIONS.has(ext)) continue
    const displayPath = formatWorkspaceDisplayPath(absCwd, fullPath)
    out.push({ displayPath, fullPath })
  }
  return out.length >= limit
}

export async function captureWorkspaceSnapshot(
  cwd: string,
  resolvePath: ResolveWorkspacePathGuard,
  options: CaptureWorkspaceSnapshotOptions = {}
): Promise<WorkspaceSnapshotState> {
  const absCwd = resolve(cwd)
  const retainBaselineContent = options.retainBaselineContent ?? true
  const preEditBaselines = options.preEditBaselines
  const candidates: WorkspaceTextFileCandidate[] = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)
  const resolvedEntries = new Map<string, WorkspaceFileSnapshot>()

  await forEachConcurrentBatch(candidates, MAX_CONCURRENT_STATS, async (candidate) => {
    if (isLexicallyTier0OrSensitive(candidate.displayPath)) return
    try {
      const info = await stat(candidate.fullPath)
      if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) return
      const resolvedTarget = await resolvePath(absCwd, candidate.displayPath)
      if (isTier0OrSensitiveTarget(candidate.displayPath, resolvedTarget)) return
      const rawBuffer = await readFile(candidate.fullPath)
      if (isLikelyBinaryBuffer(rawBuffer)) return
      const text = rawBuffer.toString('utf8')
      const priorBaseline = preEditBaselines?.get(candidate.displayPath)
      const baselineContent = retainBaselineContent
        ? priorBaseline !== undefined
          ? priorBaseline
          : text
        : null
      resolvedEntries.set(candidate.displayPath, {
        fullPath: candidate.fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashTextContent(text),
        baselineContent
      })
    } catch {
      // Skip unreadable, protected, or out-of-workspace files.
    }
  })

  // Preserve deterministic candidate ordering in Map iteration.
  const entries = new Map<string, WorkspaceFileSnapshot>()
  for (const candidate of candidates) {
    const snap = resolvedEntries.get(candidate.displayPath)
    if (snap !== undefined) entries.set(candidate.displayPath, snap)
  }

  return {
    entries,
    capturedAtMs: Date.now()
  }
}

export async function syncWorkspaceSnapshotEntry(
  snapshot: WorkspaceSnapshotState | null,
  preEditBaselines: ReadonlyMap<string, string | null>,
  cwd: string,
  displayPath: string,
  fullPath: string,
  resolvePath: ResolveWorkspacePathGuard
): Promise<void> {
  if (!snapshot) return
  try {
    const resolvedTarget = await resolvePath(cwd, displayPath)
    if (isTier0OrSensitiveTarget(displayPath, resolvedTarget)) return
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) return
    const rawBuffer = await readFile(fullPath)
    if (isLikelyBinaryBuffer(rawBuffer)) return
    const text = rawBuffer.toString('utf8')
    const prior = snapshot.entries.get(displayPath)
    const baselineContent =
      prior !== undefined ? prior.baselineContent : (preEditBaselines.get(displayPath) ?? null)
    if (prior !== undefined || snapshot.entries.size < MAX_WORKSPACE_SNAPSHOT_FILES) {
      snapshot.entries.set(displayPath, {
        fullPath,
        mtimeMs: info.mtimeMs,
        size: info.size,
        contentHash: hashTextContent(text),
        baselineContent
      })
    }
    snapshot.capturedAtMs = Date.now()
  } catch {
    // Ignore unreadable or deleted files during snapshot sync.
  }
}

/**
 * Rescans workspace text files against `input.snapshot` to detect any files created,
 * modified, or deleted outside Edit/Write (e.g., via Bash commands like `sed`, `python`,
 * `node -e`, or shell redirections), automatically registering them in `modifiedFilePaths`
 * and preserving original `preEditBaselines` for incremental anti-cheat verification.
 */
export async function reconcileWorkspaceSnapshot(
  input: ReconcileWorkspaceSnapshotInput
): Promise<ReconcileWorkspaceSnapshotResult> {
  const retainBaselineContent = input.retainBaselineContent ?? true
  if (!input.snapshot) {
    const fresh = await captureWorkspaceSnapshot(input.cwd, input.resolvePath, {
      preEditBaselines: input.preEditBaselines,
      retainBaselineContent
    })
    return { snapshot: fresh, changedPaths: [] }
  }

  const absCwd = resolve(input.cwd)
  const snapshot = input.snapshot
  const nowMs = Date.now()
  const candidates: WorkspaceTextFileCandidate[] = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)

  const seenPaths = new Set<string>(candidates.map((item) => item.displayPath))
  type ReconcileCandidateOutcome =
    | {
        readonly kind: 'updated_existing'
        readonly displayPath: string
        readonly fullPath: string
        readonly changed: boolean
        readonly priorBaseline: string | null
        readonly nextEntry: WorkspaceFileSnapshot
      }
    | {
        readonly kind: 'created_new'
        readonly displayPath: string
        readonly fullPath: string
        readonly nextEntry: WorkspaceFileSnapshot
      }
  const outcomes = new Map<string, ReconcileCandidateOutcome>()

  await forEachConcurrentBatch(candidates, MAX_CONCURRENT_STATS, async (candidate) => {
    try {
      const info = await stat(candidate.fullPath)
      if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) return
      const existing = snapshot.entries.get(candidate.displayPath)

      if (existing !== undefined) {
        const isRacyClean =
          Math.abs(nowMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS ||
          Math.abs(snapshot.capturedAtMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS
        if (!isRacyClean && info.mtimeMs === existing.mtimeMs && info.size === existing.size) {
          return
        }
        const rawBuffer = await readFile(candidate.fullPath)
        if (isLikelyBinaryBuffer(rawBuffer)) return
        const text = rawBuffer.toString('utf8')
        const contentHash = hashTextContent(text)
        outcomes.set(candidate.displayPath, {
          kind: 'updated_existing',
          displayPath: candidate.displayPath,
          fullPath: candidate.fullPath,
          changed: contentHash !== existing.contentHash,
          priorBaseline: existing.baselineContent,
          nextEntry: {
            fullPath: candidate.fullPath,
            mtimeMs: info.mtimeMs,
            size: info.size,
            contentHash,
            baselineContent: retainBaselineContent ? existing.baselineContent : null
          }
        })
        return
      }

      // Newly created file not present in prior snapshot.
      if (isLexicallyTier0OrSensitive(candidate.displayPath)) return
      const resolvedTarget = await input.resolvePath(absCwd, candidate.displayPath)
      if (isTier0OrSensitiveTarget(candidate.displayPath, resolvedTarget)) return
      const rawBuffer = await readFile(candidate.fullPath)
      if (isLikelyBinaryBuffer(rawBuffer)) return
      const text = rawBuffer.toString('utf8')
      const contentHash = hashTextContent(text)
      outcomes.set(candidate.displayPath, {
        kind: 'created_new',
        displayPath: candidate.displayPath,
        fullPath: candidate.fullPath,
        nextEntry: {
          fullPath: candidate.fullPath,
          mtimeMs: info.mtimeMs,
          size: info.size,
          contentHash,
          baselineContent: null
        }
      })
    } catch {
      // Skip protected or transient unreadable files.
    }
  })

  const changedPaths: string[] = []
  for (const candidate of candidates) {
    const outcome = outcomes.get(candidate.displayPath)
    if (outcome === undefined) continue
    if (outcome.kind === 'updated_existing') {
      if (outcome.changed) {
        changedPaths.push(outcome.displayPath)
        if (!input.preEditBaselines.has(outcome.displayPath)) {
          input.preEditBaselines.set(outcome.displayPath, outcome.priorBaseline)
        }
        input.modifiedFilePaths.set(outcome.displayPath, outcome.fullPath)
      }
      snapshot.entries.set(outcome.displayPath, outcome.nextEntry)
    } else {
      changedPaths.push(outcome.displayPath)
      if (!input.preEditBaselines.has(outcome.displayPath)) {
        input.preEditBaselines.set(outcome.displayPath, null)
      }
      input.modifiedFilePaths.set(outcome.displayPath, outcome.fullPath)
      if (snapshot.entries.size < MAX_WORKSPACE_SNAPSHOT_FILES) {
        snapshot.entries.set(outcome.displayPath, outcome.nextEntry)
      }
    }
  }

  const missingCandidates = [...snapshot.entries.entries()].filter(
    ([displayPath]) => !seenPaths.has(displayPath)
  )
  const deletedSet = new Set<string>()
  await forEachConcurrentBatch(
    missingCandidates,
    MAX_CONCURRENT_STATS,
    async ([displayPath, existing]) => {
      try {
        await stat(existing.fullPath)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          deletedSet.add(displayPath)
        }
      }
    }
  )
  for (const [displayPath, existing] of missingCandidates) {
    if (!deletedSet.has(displayPath)) continue
    changedPaths.push(displayPath)
    if (!input.preEditBaselines.has(displayPath)) {
      input.preEditBaselines.set(displayPath, existing.baselineContent)
    }
    input.modifiedFilePaths.set(displayPath, existing.fullPath)
    snapshot.entries.delete(displayPath)
  }

  snapshot.capturedAtMs = Date.now()
  return { snapshot, changedPaths }
}

/**
 * Refreshes pre-edit baselines for files modified externally while idle between turns
 * so manual user edits are never blamed on the agent. Reuses settled `(mtimeMs, size)`
 * entries from `priorSnapshot` without re-reading or re-hashing unchanged workspace files.
 */
export async function refreshBetweenTurnBaselines(
  input: RefreshBetweenTurnBaselinesInput
): Promise<RefreshBetweenTurnBaselinesResult> {
  const retainBaselineContent = input.retainBaselineContent ?? true
  let freshSnapshot: WorkspaceSnapshotState

  if (input.priorSnapshot === null) {
    freshSnapshot = await captureWorkspaceSnapshot(input.cwd, input.resolvePath, {
      retainBaselineContent
    })
  } else {
    const absCwd = resolve(input.cwd)
    const priorSnapshot = input.priorSnapshot
    const nowMs = Date.now()
    const candidates: WorkspaceTextFileCandidate[] = []
    await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)
    const refreshedEntries = new Map<string, WorkspaceFileSnapshot>()

    await forEachConcurrentBatch(candidates, MAX_CONCURRENT_STATS, async (candidate) => {
      if (isLexicallyTier0OrSensitive(candidate.displayPath)) return
      try {
        const info = await stat(candidate.fullPath)
        if (!info.isFile() || info.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) return
        const priorEntry = priorSnapshot.entries.get(candidate.displayPath)
        const mustReRead =
          priorEntry === undefined ||
          input.modifiedFilePaths.has(candidate.displayPath) ||
          info.mtimeMs !== priorEntry.mtimeMs ||
          info.size !== priorEntry.size ||
          Math.abs(nowMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS ||
          Math.abs(priorSnapshot.capturedAtMs - info.mtimeMs) < RACY_MTIME_WINDOW_MS

        if (!mustReRead && priorEntry !== undefined) {
          refreshedEntries.set(candidate.displayPath, priorEntry)
          return
        }

        if (priorEntry === undefined) {
          const resolvedTarget = await input.resolvePath(absCwd, candidate.displayPath)
          if (isTier0OrSensitiveTarget(candidate.displayPath, resolvedTarget)) return
        }
        const rawBuffer = await readFile(candidate.fullPath)
        if (isLikelyBinaryBuffer(rawBuffer)) return
        const text = rawBuffer.toString('utf8')
        refreshedEntries.set(candidate.displayPath, {
          fullPath: candidate.fullPath,
          mtimeMs: info.mtimeMs,
          size: info.size,
          contentHash: hashTextContent(text),
          baselineContent: retainBaselineContent ? text : null
        })
      } catch {
        // Skip unreadable, protected, or out-of-workspace files.
      }
    })

    const orderedEntries = new Map<string, WorkspaceFileSnapshot>()
    for (const candidate of candidates) {
      const snap = refreshedEntries.get(candidate.displayPath)
      if (snap !== undefined) orderedEntries.set(candidate.displayPath, snap)
    }
    freshSnapshot = {
      entries: orderedEntries,
      capturedAtMs: Date.now()
    }
  }

  const releasedVerifiedPaths: string[] = []
  for (const [displayPath, fullPath] of input.modifiedFilePaths.entries()) {
    const freshEntry = freshSnapshot.entries.get(displayPath)
    const currentText =
      freshEntry !== undefined && freshEntry.baselineContent !== null
        ? freshEntry.baselineContent
        : await readBoundedTextFile(fullPath)
    const currentHash =
      freshEntry !== undefined
        ? freshEntry.contentHash
        : currentText !== null
          ? hashTextContent(currentText)
          : null
    const priorHash =
      input.lastTurnEndHashes.get(displayPath) ??
      input.priorSnapshot?.entries.get(displayPath)?.contentHash ??
      null

    if (currentHash !== priorHash) {
      if (currentText !== null) {
        input.preEditBaselines.set(displayPath, currentText)
      } else {
        input.preEditBaselines.delete(displayPath)
      }
      if (!input.dirtySinceLastVerify) {
        releasedVerifiedPaths.push(displayPath)
      }
    } else if (freshEntry !== undefined && input.preEditBaselines.has(displayPath)) {
      freshSnapshot.entries.set(displayPath, {
        ...freshEntry,
        baselineContent: retainBaselineContent
          ? (input.preEditBaselines.get(displayPath) ?? null)
          : null
      })
    }
  }
  return { freshSnapshot, releasedVerifiedPaths }
}

export async function hashModifiedFilesState(
  modifiedFilePaths: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFilePaths.size === 0 || modifiedFilePaths.size > MAX_OSCILLATION_FILES) {
    return null
  }
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    try {
      const info = await stat(fullPath)
      if (info.size > MAX_OSCILLATION_FILE_BYTES) return null
      const content = await readFile(fullPath, 'utf8')
      hash.update(String(Buffer.byteLength(displayPath)))
      hash.update('\0')
      hash.update(displayPath)
      hash.update('\0')
      hash.update(String(Buffer.byteLength(content)))
      hash.update('\0')
      hash.update(content)
      hash.update('\0')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        hash.update(String(Buffer.byteLength(displayPath)))
        hash.update('\0')
        hash.update(displayPath)
        hash.update('\0<DELETED>\0')
        continue
      }
      return null
    }
  }
  return hash.digest('hex')
}

export async function resolveVerificationTreeSha(
  modifiedFilePaths: ReadonlyMap<string, string>
): Promise<string | null> {
  if (modifiedFilePaths.size === 0) return null
  const direct = await hashModifiedFilesState(modifiedFilePaths)
  if (direct !== null) return direct
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [displayPath, fullPath] of entries) {
    hash.update(String(Buffer.byteLength(displayPath)))
    hash.update('\0')
    hash.update(displayPath)
    hash.update('\0')
    try {
      const info = await stat(fullPath)
      hash.update(`${info.size}:${info.mtimeMs}\0`)
    } catch {
      hash.update('<DELETED>\0')
    }
  }
  return hash.digest('hex')
}

export async function captureModifiedFileHashes(
  modifiedFilePaths: ReadonlyMap<string, string>,
  out: Map<string, string | null>
): Promise<void> {
  out.clear()
  const entries = [...modifiedFilePaths.entries()]
  await forEachConcurrentBatch(entries, MAX_CONCURRENT_STATS, async ([displayPath, fullPath]) => {
    const text = await readBoundedTextFile(fullPath)
    out.set(displayPath, text !== null ? hashTextContent(text) : null)
  })
}

export async function capturePreEditBaselineIfAbsent(
  fullPath: string,
  displayPath: string,
  preEditBaselines: Map<string, string | null>
): Promise<void> {
  if (preEditBaselines.has(displayPath)) return
  try {
    const info = await stat(fullPath)
    if (info.isFile() && info.size <= MAX_ANTI_CHEAT_FILE_BYTES) {
      preEditBaselines.set(displayPath, await readFile(fullPath, 'utf8'))
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      preEditBaselines.set(displayPath, null)
    }
  }
}
