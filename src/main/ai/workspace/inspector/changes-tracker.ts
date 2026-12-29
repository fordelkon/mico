import { realpath } from 'node:fs/promises'

import type {
  WorkspaceGitChange,
  WorkspaceGitChanges,
  WorkspaceGitFileStatus
} from '@shared/ipc/schemas/workspace-inspector'

import { execGit, probeGitWorkspace } from './git-runner'

export const MAX_GIT_CHANGES = 200

export type WorkspaceGitChangesResult = Omit<WorkspaceGitChanges, 'projectId'>

type ClassifiedGitStatus = {
  readonly status: WorkspaceGitFileStatus
  readonly staged: boolean
  readonly unstaged: boolean
}

function stripGitPrefix(rawPath: string, prefix: string): string | undefined {
  let mapped = rawPath
  if (prefix.length > 0) {
    if (!rawPath.startsWith(prefix)) return undefined
    mapped = rawPath.slice(prefix.length)
  }
  if (mapped.length === 0 || mapped.startsWith('/')) return undefined
  if (mapped.split('/').some((segment) => segment === '..')) return undefined
  return mapped
}

function classifyGitStatus(x: string, y: string): ClassifiedGitStatus {
  if (x === '?' && y === '?') {
    return { status: 'untracked', staged: false, unstaged: true }
  }
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return { status: 'conflicted', staged: false, unstaged: true }
  }
  const staged = x !== ' '
  const unstaged = y !== ' '
  if (x === 'R' || y === 'R') {
    return { status: 'renamed', staged, unstaged }
  }
  if (x === 'D' || y === 'D') {
    return { status: 'deleted', staged, unstaged }
  }
  if (x === 'A' || y === 'A' || x === 'C' || y === 'C') {
    return { status: 'added', staged, unstaged }
  }
  return { status: 'modified', staged, unstaged }
}

const inFlightGitChangesByRoot = new Map<string, Promise<WorkspaceGitChangesResult>>()

async function readWorkspaceGitChanges(realRoot: string): Promise<WorkspaceGitChangesResult> {
  const workspace = await probeGitWorkspace(realRoot)
  if (!workspace) {
    return { isGitRepo: false, branch: null, files: [], truncated: false }
  }

  const { prefix, branch } = workspace
  const statusStdout = await execGit(
    ['status', '--porcelain=v1', '-z', '-uall', '--', '.'],
    realRoot
  )

  const tokens = statusStdout.split('\0')
  const files: WorkspaceGitChange[] = []
  let truncated = false
  let index = 0

  while (index < tokens.length) {
    const record = tokens[index]
    index += 1
    if (record.length < 4 || record[2] !== ' ') continue

    const x = record[0]
    const y = record[1]
    const rawPath = record.slice(3)
    const hasOriginalPath = x === 'R' || x === 'C' || y === 'R' || y === 'C'
    let rawOriginalPath: string | undefined
    if (hasOriginalPath && index < tokens.length) {
      rawOriginalPath = tokens[index]
      index += 1
    }

    if (x === '!' && y === '!') continue
    const mappedPath = stripGitPrefix(rawPath, prefix)
    if (!mappedPath) continue

    if (files.length >= MAX_GIT_CHANGES) {
      truncated = true
      break
    }

    const classified = classifyGitStatus(x, y)
    const change: WorkspaceGitChange = {
      path: mappedPath,
      status: classified.status,
      staged: classified.staged,
      unstaged: classified.unstaged
    }
    if (rawOriginalPath !== undefined) {
      const mappedOriginal = stripGitPrefix(rawOriginalPath, prefix)
      if (mappedOriginal !== undefined) {
        change.originalPath = mappedOriginal
      }
    }
    files.push(change)
  }

  return {
    isGitRepo: true,
    branch,
    files,
    truncated
  }
}

/**
 * Inspects git branch and working tree status for `rootPath` using hardened read-only git flags,
 * coalescing concurrent in-flight polls for the same canonical workspace root.
 */
export async function getWorkspaceGitChanges(rootPath: string): Promise<WorkspaceGitChangesResult> {
  const realRoot = await realpath(rootPath).catch(() => {
    throw new Error('Cannot open this workspace. Check the folder location and permissions.')
  })
  const existing = inFlightGitChangesByRoot.get(realRoot)
  if (existing) return existing

  const task = readWorkspaceGitChanges(realRoot).finally(() => {
    if (inFlightGitChangesByRoot.get(realRoot) === task) {
      inFlightGitChangesByRoot.delete(realRoot)
    }
  })
  inFlightGitChangesByRoot.set(realRoot, task)
  return task
}
