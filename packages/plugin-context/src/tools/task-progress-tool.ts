import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import {
  type MemoryScope,
  RECORD_TASK_PROGRESS,
  type TaskDependency,
  TaskDependencySchema,
  type TaskMemoryDependency,
  TaskMemoryDependencySchema,
  type TaskProgress,
  TaskProgressSchema
} from '@mico/protocol/schemas'
import {
  type AgentTool,
  defineAgentTool,
  extractSymbolSourceBlock
} from '@mico/coding-agent/primitives'

const MAX_DEPENDENCY_HASH_BYTES = 1024 * 1024
const MAX_AUTO_DEPENDENCIES = 16
const MAX_GIT_HEAD_BYTES = 4096
const MTIME_EPSILON_MS = 0.5
const emptyInput = z.strictObject({})
const JsonValueSchema = z.json()

const ReadTaskProgressOutputSchema = z
  .object({
    goal: z.string(),
    completed: z.array(z.string()),
    next: z.array(z.string()),
    blockers: z.array(z.string()),
    dependencies: z.array(TaskDependencySchema).optional(),
    memoryDependencies: z.array(TaskMemoryDependencySchema).optional(),
    protectedScope: z.array(z.string()).optional(),
    replanCount: z.number().int().optional(),
    gitHead: z.string().optional(),
    staleDependencies: z.array(z.string()).optional(),
    staleMemoryDependencies: z.array(z.string()).optional(),
    currencyWarning: z.string().optional()
  })
  .nullable()

const REFERENCED_PATH_TOKEN_RE =
  /(?:^|[\s`'"([{])((?:[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|py|rs|go|sql|css|html|yml|yaml|sh|toml|c|cpp|h|java|rb|vue|svelte))|(?:(?:[A-Za-z0-9_./-]+\/)?(?:Makefile|Dockerfile)(?:\.[A-Za-z0-9_.-]+)?))(?=$|[\s`'")\]}:,;])/g

type FileStatSnapshot = {
  size: number
  mtimeMs: number
}

interface TaskMemoryRevisionCheckResult {
  readonly scope: MemoryScope
  readonly key: string
  readonly expectedRevision: number
  readonly currentRevision: number | null
  readonly stale: boolean
}

type PlanFenceMemoryRevisionChecker = (
  deps: readonly TaskMemoryDependency[]
) => Promise<readonly TaskMemoryRevisionCheckResult[]>

/**
 * Structural memory revision checker accepted by PlanFence task-progress helpers.
 * Compatible with host memory contexts without coupling this package to sibling plugins.
 */
interface TaskProgressMemoryChecker {
  readonly checkRevisions?: PlanFenceMemoryRevisionChecker
}

type TaskProgressToolsOptions = {
  memory?: TaskProgressMemoryChecker
}

interface EvaluatePlanFenceBeforeActionInput {
  readonly cwd: string
  readonly activeProgress: TaskProgress | null | undefined
  readonly targetPaths?: readonly string[]
  readonly replanCount?: number
  readonly checkMemoryRevisions?: PlanFenceMemoryRevisionChecker
  readonly knownSelfModifiedHashes?: ReadonlyMap<string, string>
}

type PlanFenceDecision =
  | { readonly status: 'clean' }
  | {
      readonly status: 'block_replan'
      readonly staleDependencies: readonly string[]
      readonly staleMemoryDependencies: readonly string[]
      readonly reason: string
    }
  | {
      readonly status: 'ask_escalate'
      readonly staleDependencies: readonly string[]
      readonly staleMemoryDependencies: readonly string[]
      readonly reason: string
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
  if (info.size > MAX_DEPENDENCY_HASH_BYTES) {
    if (dep.sha256) return `${rel} (modified; exceeds 1 MiB)`
    if (hasPersistedStatDrift(dep, info)) {
      return `${rel} (modified; size/mtime drift)`
    }
    return `${rel} (unhashed; exceeds 1 MiB)`
  }
  if (hasPersistedStatDrift(dep, info)) {
    return `${rel} (modified; size/mtime drift)`
  }
  return `${rel} (unhashed)`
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

function buildFallbackExplicitDependency(rel: string, explicit: TaskDependency): TaskDependency {
  const entry: TaskDependency = { file_path: rel }
  if (explicit.sha256 !== undefined) entry.sha256 = explicit.sha256
  if (explicit.symbol !== undefined) entry.symbol = explicit.symbol
  if (explicit.snippetSha256 !== undefined) entry.snippetSha256 = explicit.snippetSha256
  if (explicit.size !== undefined) entry.size = explicit.size
  if (explicit.mtimeMs !== undefined) entry.mtimeMs = explicit.mtimeMs
  return entry
}

async function snapshotTaskDependencies(
  progress: TaskProgress,
  cwd: string | undefined
): Promise<TaskProgress> {
  if (!cwd || cwd === '(no project workspace)') return progress

  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(resolve(cwd))
  } catch {
    canonicalRoot = resolve(cwd)
  }

  const candidates: Array<{ rel: string; symbol?: string; explicit?: TaskDependency }> = []
  const seen = new Set<string>()

  if (progress.dependencies) {
    for (const dep of progress.dependencies) {
      const { rawPath, symbol } = splitOptionalSymbol(dep)
      const rel = normalizeWorkspaceRelPath(cwd, rawPath)
      if (!rel) continue
      const dedupKey = symbol ? `${rel}#${symbol}` : rel
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      const explicitEntry: TaskDependency =
        symbol !== undefined && dep.symbol === undefined ? { ...dep, symbol } : dep
      candidates.push(
        symbol !== undefined
          ? { rel, symbol, explicit: explicitEntry }
          : { rel, explicit: explicitEntry }
      )
    }
  }

  const notes = [progress.goal, ...progress.completed, ...progress.next, ...progress.blockers]
  for (const text of notes) {
    for (const match of text.matchAll(REFERENCED_PATH_TOKEN_RE)) {
      if (candidates.length >= MAX_AUTO_DEPENDENCIES) break
      const rel = normalizeWorkspaceRelPath(cwd, match[1])
      if (!rel || seen.has(rel)) continue
      seen.add(rel)
      candidates.push({ rel })
    }
  }

  const gitHead = progress.gitHead ?? (await readWorkspaceGitHead(canonicalRoot))
  if (candidates.length === 0) {
    return gitHead !== undefined ? { ...progress, gitHead } : progress
  }

  const resolvedDeps: TaskDependency[] = []
  for (const candidate of candidates.slice(0, MAX_AUTO_DEPENDENCIES)) {
    const { rel, symbol, explicit } = candidate
    const fullPath = resolve(cwd, rel)
    try {
      const canonicalTarget = await realpath(fullPath)
      if (!isCanonicalWithinRoot(canonicalRoot, canonicalTarget)) {
        if (explicit) resolvedDeps.push(buildFallbackExplicitDependency(rel, explicit))
        continue
      }
      const info = await stat(canonicalTarget)
      if (info.isFile() && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        const content = await readFile(canonicalTarget)
        const entry: TaskDependency = {
          file_path: rel,
          sha256: sha256Hex(content),
          size: info.size,
          mtimeMs: info.mtimeMs
        }
        if (symbol !== undefined) {
          entry.symbol = symbol
          const block = extractSymbolSourceBlock(
            content.toString('utf8'),
            extname(canonicalTarget),
            symbol
          )
          if (block !== null) {
            entry.snippetSha256 = sha256Hex(Buffer.from(block.text, 'utf8'))
          } else if (explicit?.snippetSha256 !== undefined) {
            entry.snippetSha256 = explicit.snippetSha256
          }
        }
        resolvedDeps.push(entry)
        continue
      }
      if (info.isFile() && info.size > MAX_DEPENDENCY_HASH_BYTES) {
        // Persist size/mtime directly on TaskDependency so large-file drift survives restarts.
        resolvedDeps.push({
          file_path: rel,
          size: info.size,
          mtimeMs: info.mtimeMs
        })
        continue
      }
    } catch {
      // Ignore non-existent inferred paths unless explicitly provided by the caller.
    }
    if (explicit) {
      resolvedDeps.push(buildFallbackExplicitDependency(rel, explicit))
    }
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

/**
 * Lightweight synchronous PlanFence currency check using `statSync` + `realpathSync` only
 * (zero main-thread `readFileSync`). Kept for backward-compatible sync callers; prefer
 * `findStaleTaskDependenciesAsync` for full SHA-256 and symbol-snippet verification.
 */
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
      const statSnapshot: FileStatSnapshot = { size: info.size, mtimeMs: info.mtimeMs }
      if (dep.sha256 && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        if (hasPersistedStatDrift(dep, statSnapshot)) {
          stale.push(`${rel} (modified)`)
        }
      } else {
        stale.push(classifyLargeOrUnhashedFile(rel, dep, statSnapshot))
      }
    } catch (error) {
      if (error instanceof Error && isMissingError(error)) {
        stale.push(`${rel} (missing)`)
      } else {
        stale.push(`${rel} (unreadable)`)
      }
    }
  }
  return stale
}

/**
 * Asynchronously verifies PlanFence v2 derivation currency (`node:fs/promises` only):
 * - Canonical symlink containment and file checks
 * - Whole-file SHA-256 and symbol-level `snippetSha256` verification (ignores unrelated edits)
 * - Restart-safe persisted `size`/`mtimeMs` drift detection for >1 MiB files
 * - Optional `.git/HEAD` movement detection when `gitHead` was recorded
 */
async function findStaleTaskDependenciesAsync(
  progress: TaskProgress,
  cwd: string
): Promise<string[]> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(resolve(cwd))
  } catch {
    canonicalRoot = resolve(cwd)
  }

  const stale: string[] = []
  for (const dep of progress.dependencies ?? []) {
    const { rawPath, symbol } = splitOptionalSymbol(dep)
    const rel = normalizeWorkspaceRelPath(cwd, rawPath)
    if (!rel) {
      stale.push(`${dep.file_path} (outside workspace)`)
      continue
    }
    const fullPath = resolve(cwd, rel)
    try {
      const canonicalTarget = await realpath(fullPath)
      if (!isCanonicalWithinRoot(canonicalRoot, canonicalTarget)) {
        stale.push(`${rel} (outside workspace)`)
        continue
      }
      const info = await stat(canonicalTarget)
      if (!info.isFile()) {
        stale.push(`${rel} (not a file)`)
        continue
      }
      const statSnapshot: FileStatSnapshot = { size: info.size, mtimeMs: info.mtimeMs }
      if (info.size > MAX_DEPENDENCY_HASH_BYTES) {
        stale.push(classifyLargeOrUnhashedFile(rel, dep, statSnapshot))
        continue
      }
      if (symbol && dep.snippetSha256) {
        const bytes = await readFile(canonicalTarget)
        if (dep.sha256 && sha256Hex(bytes) === dep.sha256) {
          continue
        }
        const block = extractSymbolSourceBlock(
          bytes.toString('utf8'),
          extname(canonicalTarget),
          symbol
        )
        if (block === null) {
          stale.push(`${rel}#${symbol} (symbol missing)`)
        } else if (sha256Hex(Buffer.from(block.text, 'utf8')) !== dep.snippetSha256) {
          stale.push(`${rel}#${symbol} (symbol modified)`)
        }
        continue
      }
      if (dep.sha256) {
        const currentHash = sha256Hex(await readFile(canonicalTarget))
        if (currentHash !== dep.sha256) {
          stale.push(`${rel} (modified)`)
        }
        continue
      }
      stale.push(classifyLargeOrUnhashedFile(rel, dep, statSnapshot))
    } catch (error) {
      if (error instanceof Error && isMissingError(error)) {
        stale.push(`${rel} (missing)`)
      } else {
        stale.push(`${rel} (unreadable)`)
      }
    }
  }

  if (progress.gitHead) {
    const currentHead = await readWorkspaceGitHead(canonicalRoot)
    if (currentHead && currentHead !== progress.gitHead) {
      stale.push(`git HEAD moved (${progress.gitHead.slice(0, 12)} -> ${currentHead.slice(0, 12)})`)
    }
  }

  return stale
}

function pathsOverlap(leftRel: string, rightRel: string): boolean {
  return (
    leftRel === rightRel || leftRel.startsWith(`${rightRel}/`) || rightRel.startsWith(`${leftRel}/`)
  )
}

function normalizeCandidateTargetPath(cwd: string, candidate: string): string | null {
  const hashIndex = candidate.lastIndexOf('#')
  const rawPath =
    hashIndex > 0 && !candidate.slice(hashIndex + 1).includes('/')
      ? candidate.slice(0, hashIndex)
      : candidate
  return normalizeWorkspaceRelPath(cwd, rawPath)
}

function buildNormalizedSelfHashMap(
  cwd: string,
  knownSelfModifiedHashes?: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  const normalized = new Map<string, string>()
  if (!knownSelfModifiedHashes || knownSelfModifiedHashes.size === 0) return normalized
  for (const [rawPath, hash] of knownSelfModifiedHashes.entries()) {
    const rel = normalizeCandidateTargetPath(cwd, rawPath)
    if (rel) normalized.set(rel, hash)
  }
  return normalized
}

async function checkDependencyStalenessWithSelfFilter(
  dep: TaskDependency,
  cwd: string,
  canonicalRoot: string,
  selfHashes: ReadonlyMap<string, string>
): Promise<string | null> {
  const { rawPath, symbol } = splitOptionalSymbol(dep)
  const rel = normalizeWorkspaceRelPath(cwd, rawPath)
  if (!rel) return `${dep.file_path} (outside workspace)`

  const fullPath = resolve(cwd, rel)
  try {
    const canonicalTarget = await realpath(fullPath)
    if (!isCanonicalWithinRoot(canonicalRoot, canonicalTarget)) {
      return `${rel} (outside workspace)`
    }
    const info = await stat(canonicalTarget)
    if (!info.isFile()) {
      return `${rel} (not a file)`
    }
    const statSnapshot: FileStatSnapshot = { size: info.size, mtimeMs: info.mtimeMs }
    if (info.size > MAX_DEPENDENCY_HASH_BYTES) {
      return classifyLargeOrUnhashedFile(rel, dep, statSnapshot)
    }

    const expectedSelfHash = selfHashes.get(rel)
    if (symbol && dep.snippetSha256) {
      const bytes = await readFile(canonicalTarget)
      const currentHash = sha256Hex(bytes)
      if (expectedSelfHash !== undefined && currentHash === expectedSelfHash) {
        return null
      }
      if (dep.sha256 && currentHash === dep.sha256) {
        return null
      }
      const block = extractSymbolSourceBlock(
        bytes.toString('utf8'),
        extname(canonicalTarget),
        symbol
      )
      if (block === null) return `${rel}#${symbol} (symbol missing)`
      if (sha256Hex(Buffer.from(block.text, 'utf8')) !== dep.snippetSha256) {
        return `${rel}#${symbol} (symbol modified)`
      }
      return null
    }

    if (dep.sha256) {
      const currentHash = sha256Hex(await readFile(canonicalTarget))
      if (expectedSelfHash !== undefined && currentHash === expectedSelfHash) {
        return null
      }
      if (currentHash !== dep.sha256) {
        return `${rel} (modified)`
      }
      return null
    }

    if (expectedSelfHash !== undefined) {
      const currentHash = sha256Hex(await readFile(canonicalTarget))
      if (currentHash === expectedSelfHash) {
        return null
      }
    }
    return classifyLargeOrUnhashedFile(rel, dep, statSnapshot)
  } catch (error) {
    if (error instanceof Error && isMissingError(error)) {
      return `${rel} (missing)`
    }
    return `${rel} (unreadable)`
  }
}

/**
 * PlanFence v3 deterministic pre-action derivation-currency evaluator (`arXiv:2609.03340`).
 * Scopes dependency verification to the action's `targetPaths` (or all active dependencies for
 * global actions such as `Bash` or targets hitting `protectedScope`), skips files whose current
 * SHA-256 matches `knownSelfModifiedHashes`, allows at most one replan refresh (`block_replan`
 * when `replanCount === 0`), and escalates (`ask_escalate`) when `replanCount >= 1`.
 */
async function evaluatePlanFenceBeforeAction(
  input: EvaluatePlanFenceBeforeActionInput
): Promise<PlanFenceDecision> {
  const { cwd, activeProgress, targetPaths, replanCount, checkMemoryRevisions } = input
  if (!activeProgress) return { status: 'clean' }

  const hasWorkspace = Boolean(cwd && cwd !== '(no project workspace)')
  const normalizedTargets: string[] = []
  if (hasWorkspace && targetPaths && targetPaths.length > 0) {
    for (const rawTarget of targetPaths) {
      const rel = normalizeCandidateTargetPath(cwd, rawTarget)
      if (rel) normalizedTargets.push(rel)
    }
  }
  const isGlobalAction = !targetPaths || targetPaths.length === 0

  let hitsProtectedScope = false
  if (hasWorkspace && !isGlobalAction && activeProgress.protectedScope?.length) {
    for (const scopeEntry of activeProgress.protectedScope) {
      const scopeRel = normalizeCandidateTargetPath(cwd, scopeEntry)
      if (!scopeRel) continue
      if (normalizedTargets.some((target) => pathsOverlap(target, scopeRel))) {
        hitsProtectedScope = true
        break
      }
    }
  }

  const allDeps = activeProgress.dependencies ?? []
  const scopedDeps =
    isGlobalAction || hitsProtectedScope
      ? allDeps
      : allDeps.filter((dep) => {
          const { rawPath } = splitOptionalSymbol(dep)
          const depRel = hasWorkspace ? normalizeWorkspaceRelPath(cwd, rawPath) : null
          return depRel !== null && normalizedTargets.some((target) => pathsOverlap(depRel, target))
        })

  const staleDependencies: string[] = []
  if (hasWorkspace) {
    let canonicalRoot: string
    try {
      canonicalRoot = await realpath(resolve(cwd))
    } catch {
      canonicalRoot = resolve(cwd)
    }
    const selfHashes = buildNormalizedSelfHashMap(cwd, input.knownSelfModifiedHashes)
    for (const dep of scopedDeps) {
      const drift = await checkDependencyStalenessWithSelfFilter(
        dep,
        cwd,
        canonicalRoot,
        selfHashes
      )
      if (drift !== null) {
        staleDependencies.push(drift)
      }
    }
    if (activeProgress.gitHead && (isGlobalAction || hitsProtectedScope || scopedDeps.length > 0)) {
      const currentHead = await readWorkspaceGitHead(canonicalRoot)
      if (currentHead && currentHead !== activeProgress.gitHead) {
        staleDependencies.push(
          `git HEAD moved (${activeProgress.gitHead.slice(0, 12)} -> ${currentHead.slice(0, 12)})`
        )
      }
    }
  }

  const shouldCheckMemory =
    Boolean(activeProgress.memoryDependencies?.length && checkMemoryRevisions) &&
    (isGlobalAction || hitsProtectedScope || scopedDeps.length > 0 || allDeps.length === 0)
  const staleMemoryDependencies = shouldCheckMemory
    ? await checkTaskMemoryDependencies(activeProgress, { checkRevisions: checkMemoryRevisions })
    : []

  if (staleDependencies.length === 0 && staleMemoryDependencies.length === 0) {
    return { status: 'clean' }
  }

  const driftParts: string[] = []
  if (staleDependencies.length > 0) {
    driftParts.push(`workspace dependencies (${staleDependencies.join(', ')})`)
  }
  if (staleMemoryDependencies.length > 0) {
    driftParts.push(`memory dependencies (${staleMemoryDependencies.join(', ')})`)
  }
  const driftSummary = driftParts.join(' and ')
  const effectiveReplanCount = Math.max(
    0,
    Math.trunc(replanCount ?? activeProgress.replanCount ?? 0)
  )

  if (effectiveReplanCount === 0) {
    return {
      status: 'block_replan',
      staleDependencies,
      staleMemoryDependencies,
      reason: `PlanFence derivation currency violation: ${driftSummary} changed since the active plan was recorded. Re-read the changed inputs and call RecordTaskProgress once to refresh the plan before mutating.`
    }
  }

  return {
    status: 'ask_escalate',
    staleDependencies,
    staleMemoryDependencies,
    reason: `PlanFence single-replan cap exceeded (replanCount=${effectiveReplanCount}): ${driftSummary} changed again after replanning. Confirm with the user before proceeding or re-scope the task.`
  }
}

/**
 * Verifies PlanFence v2 `memoryDependencies` against live memory store revisions via
 * `TaskProgressMemoryChecker.checkRevisions`.
 */
async function checkTaskMemoryDependencies(
  progress: TaskProgress,
  memory?: TaskProgressMemoryChecker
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

function createTaskProgressTools(
  read: () => TaskProgress | null,
  options?: TaskProgressToolsOptions
): [AgentTool<z.infer<typeof emptyInput>>, AgentTool<TaskProgress>] {
  return [
    defineAgentTool({
      name: 'ReadTaskProgress',
      description:
        'Read the latest saved handoff in this conversation after a pause or compaction. Returns null before the first handoff. Check historical notes against current evidence and later user corrections before resuming.',
      inputSchema: emptyInput,
      outputSchema: ReadTaskProgressOutputSchema,
      codeMode: { namespace: 'tools', method: 'readTaskProgress', readOnly: true },
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      execute: async (_input, context) => {
        const progress = read()
        if (progress === null) return { output: 'null', structuredContent: null }
        const [staleDependencies, staleMemoryDependencies] = await Promise.all([
          context.cwd && context.cwd !== '(no project workspace)'
            ? findStaleTaskDependenciesAsync(progress, context.cwd)
            : Promise.resolve([]),
          checkTaskMemoryDependencies(progress, options?.memory)
        ])
        if (staleDependencies.length === 0 && staleMemoryDependencies.length === 0) {
          const serialized = JSON.stringify(progress)
          return {
            output: serialized,
            structuredContent: JsonValueSchema.parse(JSON.parse(serialized))
          }
        }
        const warningParts: string[] = []
        if (staleDependencies.length > 0) {
          warningParts.push(`workspace files (${staleDependencies.join(', ')})`)
        }
        if (staleMemoryDependencies.length > 0) {
          warningParts.push(`memory records (${staleMemoryDependencies.join(', ')})`)
        }
        const currencyWarning = `Derivation currency warning: ${warningParts.join(' and ')} changed or could not be verified since this handoff was recorded; re-read them before acting on historical notes.`
        const payload: TaskProgress & {
          staleDependencies?: string[]
          staleMemoryDependencies?: string[]
          currencyWarning: string
        } = {
          ...progress,
          currencyWarning
        }
        const details: JsonObject = {}
        if (staleDependencies.length > 0) {
          payload.staleDependencies = staleDependencies
          details.staleDependencies = staleDependencies
        }
        if (staleMemoryDependencies.length > 0) {
          payload.staleMemoryDependencies = staleMemoryDependencies
          details.staleMemoryDependencies = staleMemoryDependencies
        }
        const serialized = JSON.stringify(payload)
        return {
          output: serialized,
          details,
          structuredContent: JsonValueSchema.parse(JSON.parse(serialized))
        }
      }
    }),
    defineAgentTool({
      name: RECORD_TASK_PROGRESS,
      description:
        'Replace the handoff at milestones or after a change of goal. Include the current goal, verified work with test or file references, next actions, blockers, and optional symbol/memory dependencies. Remove superseded plans. When complete, leave next and blockers empty. Keep secrets out.',
      inputSchema: TaskProgressSchema,
      outputSchema: TaskProgressSchema,
      codeMode: { namespace: 'tools', method: 'recordTaskProgress' },
      // The normal tool settlement is the only write. Serialize handoffs so a following
      // ReadTaskProgress in the same batch observes the acknowledged record.
      isConcurrencySafe: () => false,
      operation: () => ({ kind: 'read-only' }),
      execute: async (progress, context) => {
        const stamped = await snapshotTaskDependencies(progress, context.cwd)
        const serialized = JSON.stringify(stamped)
        return {
          output: serialized,
          structuredContent: JsonValueSchema.parse(JSON.parse(serialized))
        }
      }
    })
  ]
}

export {
  checkTaskMemoryDependencies,
  createTaskProgressTools,
  evaluatePlanFenceBeforeAction,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  RECORD_TASK_PROGRESS,
  snapshotTaskDependencies,
  TaskDependencySchema,
  TaskMemoryDependencySchema,
  TaskProgressSchema,
  type EvaluatePlanFenceBeforeActionInput,
  type PlanFenceDecision,
  type PlanFenceMemoryRevisionChecker,
  type TaskDependency,
  type TaskMemoryDependency,
  type TaskMemoryRevisionCheckResult,
  type TaskProgress,
  type TaskProgressMemoryChecker,
  type TaskProgressToolsOptions
}
