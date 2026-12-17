import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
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
const emptyInput = z.strictObject({})

const REFERENCED_PATH_TOKEN_RE =
  /(?:^|[\s`'"([{])([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|py|rs|go|sql|css|html|yml|yaml))(?=$|[\s`'")\]}:,;])/g

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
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

async function snapshotTaskDependencies(
  progress: TaskProgress,
  cwd: string | undefined
): Promise<TaskProgress> {
  if (!cwd || cwd === '(no project workspace)') return progress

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
      const info = await stat(fullPath)
      if (info.isFile() && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        const content = await readFile(fullPath)
        resolvedDeps.push({ file_path: rel, sha256: sha256Hex(content) })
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
 * Verifies PlanFence derivation currency (`arXiv:2609.03340`) when injecting a historical
 * checkpoint handoff: reports any referenced workspace files that changed or were deleted
 * on disk after the handoff was recorded.
 */
function findStaleTaskDependencies(progress: TaskProgress, cwd: string): string[] {
  if (!progress.dependencies?.length) return []
  const stale: string[] = []
  for (const dep of progress.dependencies) {
    const rel = normalizeWorkspaceRelPath(cwd, dep.file_path)
    if (!rel) continue
    const fullPath = resolve(cwd, rel)
    try {
      if (!existsSync(fullPath)) {
        stale.push(`${rel} (missing)`)
        continue
      }
      const info = statSync(fullPath)
      if (!info.isFile()) {
        stale.push(`${rel} (not a file)`)
        continue
      }
      if (dep.sha256 && info.size <= MAX_DEPENDENCY_HASH_BYTES) {
        const currentHash = sha256Hex(readFileSync(fullPath))
        if (currentHash !== dep.sha256) {
          stale.push(`${rel} (modified)`)
        }
      }
    } catch {
      stale.push(`${rel} (unreadable)`)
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
      execute: async () => ({ output: JSON.stringify(read()) })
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
  RECORD_TASK_PROGRESS,
  snapshotTaskDependencies,
  TaskDependencySchema,
  TaskProgressSchema,
  type TaskDependency,
  type TaskProgress
}
