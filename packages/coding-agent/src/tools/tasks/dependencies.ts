import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { MemoryContext, TaskDependency, TaskProgress } from '@mico/protocol'
import { extractSymbolSourceBlock } from '../../workspace/outline'

const MAX_DEPENDENCY_HASH_BYTES = 1024 * 1024
const MAX_AUTO_DEPENDENCIES = 16
const MAX_GIT_HEAD_BYTES = 4096
const MTIME_EPSILON_MS = 0.5

const REFERENCED_PATH_TOKEN_RE =
  /(?:^|[\s`'"([{])((?:[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|py|rs|go|sql|css|html|yml|yaml|sh|toml|c|cpp|h|java|rb|vue|svelte))|(?:(?:[A-Za-z0-9_./-]+\/)?(?:Makefile|Dockerfile)(?:\.[A-Za-z0-9_.-]+)?))(?=$|[\s`'")\]}:,;])/g

type FileStatSnapshot = {
  size: number
  mtimeMs: number
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function isMissingError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

function isCanonicalWithinRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function normalizeWorkspaceRelPath(cwd: string, candidatePath: string): string | null {
  const trimmed = candidatePath.trim().replace(/^\.\//, '')
  if (!trimmed || trimmed.startsWith('http://') || trimmed.startsWith('https://')) return null
  const absRoot = resolve(cwd)
  const absTarget = resolve(absRoot, trimmed)
  const rel = relative(absRoot, absTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replaceAll('\\', '/')
}

interface ParsedDependencySymbol {
  rawPath: string
  symbol?: string
}

function splitOptionalSymbol(dep: TaskDependency): ParsedDependencySymbol {
  if (dep.symbol !== undefined) {
    return { rawPath: dep.file_path, symbol: dep.symbol }
  }
  const hashIndex = dep.file_path.lastIndexOf('#')
  if (hashIndex === -1) return { rawPath: dep.file_path }
  const afterHash = dep.file_path.slice(hashIndex + 1).trim()
  if (!afterHash || afterHash.includes('/') || afterHash.includes('\\')) {
    return { rawPath: dep.file_path }
  }
  return { rawPath: dep.file_path.slice(0, hashIndex).trim(), symbol: afterHash }
}

function resolveWorkspaceRoot(cwd: string): Promise<string> {
  const root = resolve(cwd)
  return realpath(root).catch(() => root)
}

function symbolHash(bytes: Buffer, path: string, symbol: string): string | undefined {
  const block = extractSymbolSourceBlock(bytes.toString('utf8'), extname(path), symbol)
  return block === null ? undefined : sha256Hex(Buffer.from(block.text, 'utf8'))
}

function hasPersistedStatDrift(dep: TaskDependency, info: FileStatSnapshot): boolean {
  if (dep.size !== undefined && info.size !== dep.size) return true
  if (dep.mtimeMs !== undefined && Math.abs(info.mtimeMs - dep.mtimeMs) > MTIME_EPSILON_MS) {
    return true
  }
  return false
}

function classifyLargeOrUnhashedFile(
  rel: string,
  dep: TaskDependency,
  info: FileStatSnapshot
): string {
  const tooLarge = info.size > MAX_DEPENDENCY_HASH_BYTES
  if (tooLarge && dep.sha256) return `${rel} (modified; exceeds 1 MiB)`
  if (hasPersistedStatDrift(dep, info)) return `${rel} (modified; size/mtime drift)`
  return tooLarge ? `${rel} (unhashed; exceeds 1 MiB)` : `${rel} (unhashed)`
}

/**
 * Best-effort zero-subprocess async read of `.git/HEAD` (resolving `ref:` to the
 * underlying commit SHA when present as a contained regular file).
 */
async function readWorkspaceGitHead(canonicalRoot: string): Promise<string | undefined> {
  const gitDir = resolve(canonicalRoot, '.git')
  const headPath = resolve(gitDir, 'HEAD')
  try {
    const headLink = await lstat(headPath)
    if (!headLink.isFile() || headLink.size > MAX_GIT_HEAD_BYTES) return undefined
    const canonicalHead = await realpath(headPath)
    if (!isCanonicalWithinRoot(canonicalRoot, canonicalHead)) return undefined
    const rawHead = (await readFile(canonicalHead, 'utf8')).trim()
    if (!rawHead || rawHead.length > 128) return undefined
    const refMatch = /^ref:\s*([^\s]+)$/.exec(rawHead)
    if (refMatch) {
      const refTarget = resolve(gitDir, refMatch[1])
      try {
        const refLink = await lstat(refTarget)
        if (refLink.isFile() && refLink.size <= MAX_GIT_HEAD_BYTES) {
          const canonicalRef = await realpath(refTarget)
          if (isCanonicalWithinRoot(canonicalRoot, canonicalRef)) {
            const commit = (await readFile(canonicalRef, 'utf8')).trim()
            if (/^[a-f0-9]{7,64}$/i.test(commit)) return commit
          }
        }
      } catch {
        // Packed refs or unborn branch: fall back to the symbolic ref string.
      }
      return rawHead.slice(0, 128)
    }
    return rawHead
  } catch {
    return undefined
  }
}

/** Resolve the same contained regular file for recording, verification and self-edit tracking. */
async function inspectDependency(
  canonicalRoot: string,
  rel: string
): Promise<({ path: string } & FileStatSnapshot) | { issue: string }> {
  const path = await realpath(resolve(canonicalRoot, rel))
  if (!isCanonicalWithinRoot(canonicalRoot, path)) return { issue: 'outside workspace' }
  const info = await stat(path)
  if (!info.isFile()) return { issue: 'not a file' }
  return { path, size: info.size, mtimeMs: info.mtimeMs }
}

async function readSelfModifiedHash(
  cwd: string,
  relativePath: string
): Promise<string | undefined> {
  const rel = normalizeWorkspaceRelPath(cwd, relativePath)
  if (!rel) return undefined
  const file = await inspectDependency(await resolveWorkspaceRoot(cwd), rel)
  if ('issue' in file || file.size > MAX_DEPENDENCY_HASH_BYTES) return undefined
  return sha256Hex(await readFile(file.path))
}

async function snapshotDependency(
  canonicalRoot: string,
  dep: TaskDependency
): Promise<TaskDependency | undefined> {
  const { file_path, symbol } = dep
  const file = await inspectDependency(canonicalRoot, file_path)
  if ('issue' in file) return undefined
  const entry: TaskDependency = { file_path, size: file.size, mtimeMs: file.mtimeMs }
  // Large files retain only metadata, which survives a restart.
  if (file.size > MAX_DEPENDENCY_HASH_BYTES) return entry
  const content = await readFile(file.path)
  entry.sha256 = sha256Hex(content)
  if (symbol !== undefined) {
    entry.symbol = symbol
    const hash = symbolHash(content, file.path, symbol) ?? dep.snippetSha256
    if (hash !== undefined) entry.snippetSha256 = hash
  }
  return entry
}

async function snapshotTaskDependencies(
  progress: TaskProgress,
  cwd: string | undefined
): Promise<TaskProgress> {
  if (!cwd || cwd === '(no project workspace)') return progress

  const canonicalRoot = await resolveWorkspaceRoot(cwd)
  const candidates = new Map<string, { dependency: TaskDependency; explicit: boolean }>()
  for (const dep of progress.dependencies ?? []) {
    if (candidates.size >= MAX_AUTO_DEPENDENCIES) break
    const { rawPath, symbol } = splitOptionalSymbol(dep)
    const rel = normalizeWorkspaceRelPath(cwd, rawPath)
    if (!rel) continue
    const key = symbol ? `${rel}#${symbol}` : rel
    if (!candidates.has(key)) {
      const entry = { ...dep, file_path: rel }
      if (symbol !== undefined) entry.symbol = symbol
      candidates.set(key, { dependency: entry, explicit: true })
    }
  }

  const notes = [progress.goal, ...progress.completed, ...progress.next, ...progress.blockers]
  for (const text of notes) {
    for (const match of text.matchAll(REFERENCED_PATH_TOKEN_RE)) {
      if (candidates.size >= MAX_AUTO_DEPENDENCIES) break
      const rel = normalizeWorkspaceRelPath(cwd, match[1])
      if (rel && !candidates.has(rel)) {
        candidates.set(rel, { dependency: { file_path: rel }, explicit: false })
      }
    }
  }

  const gitHead = progress.gitHead ?? (await readWorkspaceGitHead(canonicalRoot))
  if (!candidates.size) return gitHead !== undefined ? { ...progress, gitHead } : progress

  const resolvedDeps: TaskDependency[] = []
  for (const { dependency: dep, explicit } of candidates.values()) {
    const entry = await snapshotDependency(canonicalRoot, dep).catch(() => undefined)
    if (entry) resolvedDeps.push(entry)
    // An unavailable explicit dependency must still produce a warning on the next read.
    else if (explicit) resolvedDeps.push(dep)
  }

  const next: TaskProgress = { ...progress }
  if (resolvedDeps.length > 0 || progress.dependencies !== undefined) {
    next.dependencies = resolvedDeps
  }
  if (gitHead !== undefined) {
    next.gitHead = gitHead
  }
  return next
}

/** Checkpoint admission checks metadata synchronously without reading file contents. */
function findStaleTaskDependencies(progress: TaskProgress, cwd: string): string[] {
  if (!progress.dependencies?.length) return []
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync.native(resolve(cwd))
  } catch {
    canonicalRoot = resolve(cwd)
  }

  const stale: string[] = []
  for (const dep of progress.dependencies) {
    const { rawPath } = splitOptionalSymbol(dep)
    const rel = normalizeWorkspaceRelPath(cwd, rawPath)
    if (!rel) {
      stale.push(`${dep.file_path} (outside workspace)`)
      continue
    }
    const fullPath = resolve(cwd, rel)
    try {
      const canonicalTarget = realpathSync.native(fullPath)
      if (!isCanonicalWithinRoot(canonicalRoot, canonicalTarget)) {
        stale.push(`${rel} (outside workspace)`)
        continue
      }
      const info = statSync(canonicalTarget)
      if (!info.isFile()) {
        stale.push(`${rel} (not a file)`)
        continue
      }
      if (dep.sha256 && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        if (hasPersistedStatDrift(dep, info)) {
          stale.push(`${rel} (modified)`)
        }
      } else {
        stale.push(classifyLargeOrUnhashedFile(rel, dep, info))
      }
    } catch (error) {
      stale.push(
        error instanceof Error && isMissingError(error) ? `${rel} (missing)` : `${rel} (unreadable)`
      )
    }
  }
  return stale
}

async function checkDependency(
  dep: TaskDependency,
  cwd: string,
  canonicalRoot: string,
  selfHashes?: ReadonlyMap<string, string>
): Promise<string | null> {
  const { rawPath, symbol } = splitOptionalSymbol(dep)
  const rel = normalizeWorkspaceRelPath(cwd, rawPath)
  if (!rel) return `${dep.file_path} (outside workspace)`
  try {
    const file = await inspectDependency(canonicalRoot, rel)
    if ('issue' in file) return `${rel} (${file.issue})`
    const selfHash = selfHashes?.get(rel)
    const checkSymbol = symbol && dep.snippetSha256
    if (file.size > MAX_DEPENDENCY_HASH_BYTES || (!dep.sha256 && !checkSymbol && !selfHash)) {
      return classifyLargeOrUnhashedFile(rel, dep, file)
    }
    const bytes = await readFile(file.path)
    const hash = sha256Hex(bytes)
    if (hash === selfHash || hash === dep.sha256) return null
    if (symbol && dep.snippetSha256) {
      const actual = symbolHash(bytes, file.path, symbol)
      if (actual === undefined) return `${rel}#${symbol} (symbol missing)`
      return actual === dep.snippetSha256 ? null : `${rel}#${symbol} (symbol modified)`
    }
    return dep.sha256 ? `${rel} (modified)` : classifyLargeOrUnhashedFile(rel, dep, file)
  } catch (error) {
    return error instanceof Error && isMissingError(error)
      ? `${rel} (missing)`
      : `${rel} (unreadable)`
  }
}

/** Only pre-action checks may discount edits made by the active agent. */
async function findStaleTaskDependenciesAsync(
  progress: TaskProgress,
  cwd: string,
  selfHashes?: ReadonlyMap<string, string>
): Promise<string[]> {
  const canonicalRoot = await resolveWorkspaceRoot(cwd)
  const stale: string[] = []
  for (const dep of progress.dependencies ?? []) {
    const drift = await checkDependency(dep, cwd, canonicalRoot, selfHashes)
    if (drift !== null) stale.push(drift)
  }
  if (progress.gitHead) {
    const currentHead = await readWorkspaceGitHead(canonicalRoot)
    if (currentHead && currentHead !== progress.gitHead) {
      stale.push(`git HEAD moved (${progress.gitHead.slice(0, 12)} -> ${currentHead.slice(0, 12)})`)
    }
  }

  return stale
}

async function checkTaskMemoryDependencies(
  progress: TaskProgress,
  memory?: Pick<MemoryContext, 'checkRevisions'>
): Promise<string[]> {
  if (!progress.memoryDependencies?.length || !memory?.checkRevisions) return []
  const results = await memory.checkRevisions(progress.memoryDependencies)
  const stale: string[] = []
  for (const item of results) {
    if (!item.stale) continue
    if (item.currentRevision === null) {
      stale.push(
        `${item.scope}/${item.key} (memory missing or deleted; expected rev ${item.expectedRevision})`
      )
    } else {
      stale.push(
        `${item.scope}/${item.key} (memory rev ${item.expectedRevision} -> ${item.currentRevision})`
      )
    }
  }
  return stale
}

function checkHandoffDependencies(
  progress: TaskProgress,
  cwd: string,
  memory?: Pick<MemoryContext, 'checkRevisions'>
) {
  return Promise.all([
    cwd && cwd !== '(no project workspace)' ? findStaleTaskDependenciesAsync(progress, cwd) : [],
    checkTaskMemoryDependencies(progress, memory)
  ])
}

export {
  checkHandoffDependencies,
  checkTaskMemoryDependencies,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  normalizeWorkspaceRelPath,
  readSelfModifiedHash,
  snapshotTaskDependencies,
  splitOptionalSymbol
}
