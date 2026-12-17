import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import * as z from 'zod'
import {
  TaskDependencySchema,
  TaskProgressSchema,
  type TaskDependency,
  type TaskProgress
} from '../contracts/task-progress'
import { type AgentTool, defineAgentTool } from './contract'

const RECORD_TASK_PROGRESS = 'RecordTaskProgress'
const MAX_DEPENDENCY_HASH_BYTES = 1024 * 1024
const MAX_AUTO_DEPENDENCIES = 16
const MAX_LARGE_FILE_SNAPSHOTS = 256
const emptyInput = z.strictObject({})

const REFERENCED_PATH_TOKEN_RE =
  /(?:^|[\s`'"([{])((?:[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|py|rs|go|sql|css|html|yml|yaml|sh|toml|c|cpp|h|java|rb|vue|svelte))|(?:(?:[A-Za-z0-9_./-]+\/)?(?:Makefile|Dockerfile)(?:\.[A-Za-z0-9_.-]+)?))(?=$|[\s`'")\]}:,;])/g

type FileStatSnapshot = {
  size: number
  mtimeMs: number
}

const largeFileSnapshots = new Map<string, FileStatSnapshot>()

function recordLargeFileSnapshot(key: string, snapshot: FileStatSnapshot): void {
  if (largeFileSnapshots.has(key)) {
    largeFileSnapshots.delete(key)
  } else if (largeFileSnapshots.size >= MAX_LARGE_FILE_SNAPSHOTS) {
    const oldest = largeFileSnapshots.keys().next().value
    if (oldest !== undefined) largeFileSnapshots.delete(oldest)
  }
  largeFileSnapshots.set(key, snapshot)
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

function classifyLargeOrUnhashedFile(
  rel: string,
  dep: TaskDependency,
  info: FileStatSnapshot,
  snapshotKey: string
): string {
  const recorded = largeFileSnapshots.get(snapshotKey)
  if (info.size > MAX_DEPENDENCY_HASH_BYTES) {
    if (dep.sha256) return `${rel} (modified; exceeds 1 MiB)`
    if (recorded && (info.size !== recorded.size || info.mtimeMs !== recorded.mtimeMs)) {
      return `${rel} (modified; size/mtime drift)`
    }
    return `${rel} (unhashed; exceeds 1 MiB)`
  }
  if (recorded && (info.size !== recorded.size || info.mtimeMs !== recorded.mtimeMs)) {
    return `${rel} (modified; size/mtime drift)`
  }
  return `${rel} (unhashed)`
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

  const explicitByRelPath = new Map<string, TaskDependency>()
  const candidateRelPaths: string[] = []
  const seen = new Set<string>()

  if (progress.dependencies) {
    for (const dep of progress.dependencies) {
      const rel = normalizeWorkspaceRelPath(cwd, dep.file_path)
      if (!rel || seen.has(rel)) continue
      seen.add(rel)
      explicitByRelPath.set(rel, dep)
      candidateRelPaths.push(rel)
    }
  }

  const notes = [progress.goal, ...progress.completed, ...progress.next, ...progress.blockers]
  for (const text of notes) {
    for (const match of text.matchAll(REFERENCED_PATH_TOKEN_RE)) {
      if (candidateRelPaths.length >= MAX_AUTO_DEPENDENCIES) break
      const rel = normalizeWorkspaceRelPath(cwd, match[1])
      if (!rel || seen.has(rel)) continue
      seen.add(rel)
      candidateRelPaths.push(rel)
    }
  }

  if (candidateRelPaths.length === 0) return progress

  const resolvedDeps: TaskDependency[] = []
  for (const rel of candidateRelPaths.slice(0, MAX_AUTO_DEPENDENCIES)) {
    const fullPath = resolve(cwd, rel)
    try {
      const canonicalTarget = await realpath(fullPath)
      if (!isCanonicalWithinRoot(canonicalRoot, canonicalTarget)) {
        const explicit = explicitByRelPath.get(rel)
        if (explicit) {
          resolvedDeps.push(
            explicit.sha256 ? { file_path: rel, sha256: explicit.sha256 } : { file_path: rel }
          )
        }
        continue
      }
      const info = await stat(canonicalTarget)
      if (info.isFile() && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        const content = await readFile(canonicalTarget)
        resolvedDeps.push({ file_path: rel, sha256: sha256Hex(content) })
        continue
      }
      if (info.isFile() && info.size > MAX_DEPENDENCY_HASH_BYTES) {
        recordLargeFileSnapshot(`${canonicalRoot}\0${rel}`, {
          size: info.size,
          mtimeMs: info.mtimeMs
        })
        resolvedDeps.push({ file_path: rel })
        continue
      }
    } catch {
      // Ignore non-existent inferred paths unless explicitly provided by the caller.
    }
    const explicit = explicitByRelPath.get(rel)
    if (explicit) {
      resolvedDeps.push(
        explicit.sha256 ? { file_path: rel, sha256: explicit.sha256 } : { file_path: rel }
      )
    }
  }

  if (resolvedDeps.length === 0 && progress.dependencies === undefined) {
    return progress
  }
  return { ...progress, dependencies: resolvedDeps }
}

/**
 * Synchronously verifies PlanFence derivation currency (`arXiv:2609.03340`) when injecting
 * a historical checkpoint handoff: reports referenced workspace files that changed,
 * were deleted, exceed the 1 MiB hash limit, or escape the workspace via symlinks.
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
    const rel = normalizeWorkspaceRelPath(cwd, dep.file_path)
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
        const currentHash = sha256Hex(readFileSync(canonicalTarget))
        if (currentHash !== dep.sha256) {
          stale.push(`${rel} (modified)`)
        }
      } else {
        stale.push(
          classifyLargeOrUnhashedFile(
            rel,
            dep,
            { size: info.size, mtimeMs: info.mtimeMs },
            `${canonicalRoot}\0${rel}`
          )
        )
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
 * Asynchronously verifies PlanFence derivation currency with canonical symlink
 * containment checks and >1 MiB drift/unhashed reporting.
 */
async function findStaleTaskDependenciesAsync(
  progress: TaskProgress,
  cwd: string
): Promise<string[]> {
  if (!progress.dependencies?.length) return []
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(resolve(cwd))
  } catch {
    canonicalRoot = resolve(cwd)
  }

  const stale: string[] = []
  for (const dep of progress.dependencies) {
    const rel = normalizeWorkspaceRelPath(cwd, dep.file_path)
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
      if (dep.sha256 && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        const currentHash = sha256Hex(await readFile(canonicalTarget))
        if (currentHash !== dep.sha256) {
          stale.push(`${rel} (modified)`)
        }
      } else {
        stale.push(
          classifyLargeOrUnhashedFile(
            rel,
            dep,
            { size: info.size, mtimeMs: info.mtimeMs },
            `${canonicalRoot}\0${rel}`
          )
        )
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

function createTaskProgressTools(
  read: () => TaskProgress | null
): [AgentTool<z.infer<typeof emptyInput>>, AgentTool<TaskProgress>] {
  return [
    defineAgentTool({
      name: 'ReadTaskProgress',
      description:
        'Read the latest saved handoff in this conversation after a pause or compaction. Returns null before the first handoff. Check historical notes against current evidence and later user corrections before resuming.',
      inputSchema: emptyInput,
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      execute: async (_input, context) => {
        const progress = read()
        if (progress === null) return { output: 'null' }
        const staleDependencies =
          context.cwd && context.cwd !== '(no project workspace)'
            ? await findStaleTaskDependenciesAsync(progress, context.cwd)
            : []
        if (staleDependencies.length === 0) {
          return { output: JSON.stringify(progress) }
        }
        const currencyWarning = `Derivation currency warning: workspace files changed or could not be verified since this handoff was recorded (${staleDependencies.join(', ')}); re-read them before acting on historical notes.`
        return {
          output: JSON.stringify({
            ...progress,
            staleDependencies,
            currencyWarning
          }),
          details: { staleDependencies }
        }
      }
    }),
    defineAgentTool({
      name: RECORD_TASK_PROGRESS,
      description:
        'Replace the handoff at milestones or after a change of goal. Include the current goal, verified work with test or file references, next actions and blockers. Remove superseded plans. When complete, leave next and blockers empty. Keep secrets out.',
      inputSchema: TaskProgressSchema,
      // The normal tool settlement is the only write. Serialize handoffs so a following
      // ReadTaskProgress in the same batch observes the acknowledged record.
      isConcurrencySafe: () => false,
      operation: () => ({ kind: 'read-only' }),
      execute: async (progress, context) => {
        const stamped = await snapshotTaskDependencies(progress, context.cwd)
        return { output: JSON.stringify(stamped) }
      }
    })
  ]
}

export {
  createTaskProgressTools,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  RECORD_TASK_PROGRESS,
  snapshotTaskDependencies,
  TaskDependencySchema,
  TaskProgressSchema,
  type TaskDependency,
  type TaskProgress
}
