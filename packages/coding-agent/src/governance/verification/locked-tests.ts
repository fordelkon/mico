import { resolve } from 'node:path'
import { formatWorkspaceDisplayPath } from '../../workspace/fs/tracked-path'
import {
  collectWorkspaceTextFiles,
  computeFileSha256,
  isTier0OrSensitiveTarget,
  MAX_WORKSPACE_SNAPSHOT_FILES,
  type ResolveWorkspacePathGuard,
  type WorkspaceTextFileCandidate
} from './workspace-hash'

export interface LockedTestBaseline {
  readonly fullPath: string
  readonly sha256: string
}

function normalizeLockedPath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
}

function compileLockedGlobPattern(pattern: string): RegExp {
  const normalized = normalizeLockedPath(pattern)
  let regexSource = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized.startsWith('**/', i)) {
      regexSource += '(?:.*/)?'
      i += 2
      continue
    }
    if (normalized.startsWith('**', i)) {
      regexSource += '.*'
      i += 1
      continue
    }
    const ch = normalized[i]
    if (ch === '*') {
      regexSource += '[^/]*'
    } else if (ch === '?') {
      regexSource += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexSource += `\\${ch}`
    } else {
      regexSource += ch
    }
  }
  regexSource += '$'
  return new RegExp(regexSource)
}

function matchesLockedTestPattern(displayPath: string, patterns: readonly string[]): boolean {
  const normalizedPath = normalizeLockedPath(displayPath)
  for (const rawPattern of patterns) {
    const pattern = normalizeLockedPath(rawPattern)
    if (!pattern) continue
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (normalizedPath === pattern) return true
      if (pattern.endsWith('/') && normalizedPath.startsWith(pattern)) return true
      continue
    }
    if (compileLockedGlobPattern(pattern).test(normalizedPath)) {
      return true
    }
  }
  return false
}

export async function captureLockedTestBaselines(
  cwd: string,
  patterns: readonly string[],
  out: Map<string, LockedTestBaseline>,
  resolvePath: ResolveWorkspacePathGuard
): Promise<void> {
  if (patterns.length === 0) return
  const absCwd = resolve(cwd)

  // First inspect explicit literal paths directly so large repos never miss explicitly locked tests.
  for (const rawPattern of patterns) {
    const normalized = normalizeLockedPath(rawPattern)
    if (
      !normalized ||
      normalized.includes('*') ||
      normalized.includes('?') ||
      normalized.endsWith('/')
    ) {
      continue
    }
    if (out.has(normalized)) continue
    try {
      const resolvedTarget = await resolvePath(absCwd, normalized)
      if (isTier0OrSensitiveTarget(normalized, resolvedTarget)) continue
      const sha256 = await computeFileSha256(resolvedTarget.path)
      if (sha256 !== null) {
        out.set(formatWorkspaceDisplayPath(absCwd, resolvedTarget.path), {
          fullPath: resolvedTarget.path,
          sha256
        })
      }
    } catch {
      // Locked path may not exist yet or may be outside workspace.
    }
  }

  const hasGlobPattern = patterns.some(
    (pattern) => pattern.includes('*') || pattern.includes('?') || pattern.endsWith('/')
  )
  if (!hasGlobPattern) return

  const candidates: WorkspaceTextFileCandidate[] = []
  await collectWorkspaceTextFiles(absCwd, absCwd, candidates, MAX_WORKSPACE_SNAPSHOT_FILES)
  for (const candidate of candidates) {
    if (out.has(candidate.displayPath)) continue
    if (!matchesLockedTestPattern(candidate.displayPath, patterns)) continue
    try {
      const resolvedTarget = await resolvePath(absCwd, candidate.displayPath)
      if (isTier0OrSensitiveTarget(candidate.displayPath, resolvedTarget)) continue
      const sha256 = await computeFileSha256(resolvedTarget.path)
      if (sha256 !== null) {
        out.set(candidate.displayPath, {
          fullPath: resolvedTarget.path,
          sha256
        })
      }
    } catch {
      // Skip unreadable or out-of-workspace files.
    }
  }
}

export async function findTamperedLockedTestFiles(
  lockedTestBaselines: ReadonlyMap<string, LockedTestBaseline>
): Promise<string[]> {
  if (lockedTestBaselines.size === 0) return []
  const entries = [...lockedTestBaselines.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const tampered: string[] = []
  for (const [displayPath, baseline] of entries) {
    const currentHash = await computeFileSha256(baseline.fullPath)
    if (currentHash === null) {
      tampered.push(`${displayPath} (deleted)`)
    } else if (currentHash !== baseline.sha256) {
      tampered.push(displayPath)
    }
  }
  return tampered
}

/**
 * Refreshes locked test baselines only if untouched by the agent at prior turn end and
 * modified externally while idle (never launders in-session tampering).
 */
export async function refreshLockedTestBaselinesAfterIdle(
  lockedTestBaselines: Map<string, LockedTestBaseline>,
  lastTurnEndLockedHashes: ReadonlyMap<string, string | null>
): Promise<void> {
  for (const [displayPath, baseline] of lockedTestBaselines.entries()) {
    const priorLockedHash = lastTurnEndLockedHashes.get(displayPath)
    if (priorLockedHash !== baseline.sha256) continue
    const currentDiskHash = await computeFileSha256(baseline.fullPath)
    if (currentDiskHash !== null && currentDiskHash !== priorLockedHash) {
      lockedTestBaselines.set(displayPath, {
        fullPath: baseline.fullPath,
        sha256: currentDiskHash
      })
    }
  }
}

export async function captureLockedTestHashes(
  lockedTestBaselines: ReadonlyMap<string, LockedTestBaseline>,
  out: Map<string, string | null>
): Promise<void> {
  out.clear()
  for (const [displayPath, baseline] of lockedTestBaselines.entries()) {
    out.set(displayPath, await computeFileSha256(baseline.fullPath))
  }
}

export async function captureLockedTestBaselineIfMatched(
  fullPath: string,
  displayPath: string,
  patterns: readonly string[],
  out: Map<string, LockedTestBaseline>
): Promise<void> {
  if (
    patterns.length === 0 ||
    out.has(displayPath) ||
    !matchesLockedTestPattern(displayPath, patterns)
  ) {
    return
  }
  const sha256 = await computeFileSha256(fullPath)
  if (sha256 !== null) {
    out.set(displayPath, { fullPath, sha256 })
  }
}
