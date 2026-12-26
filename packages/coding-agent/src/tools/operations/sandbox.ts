import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import {
  PROTECTED_DIRECTORY_NAMES,
  PROTECTED_FILE_NAMES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOT_PATHS
} from '../../workspace/fs/path-policy'

const PROTECTED_SUBPATHS = PROTECTED_DIRECTORY_NAMES
const PROTECTED_FILES = PROTECTED_FILE_NAMES
const PROTECTED_SKILL_ROOTS = PROTECTED_SKILL_ROOT_PATHS

const DEFAULT_HOST_CREDENTIAL_RELATIVE_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.pypirc',
  join('.config', 'gh'),
  join('.docker', 'config.json')
] as const

function resolveDefaultDeniedHostReadPaths(homeDir: string = homedir()): string[] {
  const trimmed = homeDir.trim()
  if (!trimmed) return []
  return DEFAULT_HOST_CREDENTIAL_RELATIVE_PATHS.map((relativePath) => join(trimmed, relativePath))
}

function canonicalizePath(targetPath: string): string {
  const expanded =
    targetPath === '~'
      ? homedir()
      : targetPath.startsWith('~/') || targetPath.startsWith('~\\')
        ? join(homedir(), targetPath.slice(2))
        : targetPath
  const resolved = resolve(expanded)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function resolveDeniedReadTargets(
  deniedReadPaths: readonly string[] | undefined,
  cwd?: string
): string[] {
  if (!deniedReadPaths?.length) return []
  const targets = new Set<string>()
  const canonicalCwd = cwd ? canonicalizePath(cwd) : undefined
  for (const rawPath of deniedReadPaths) {
    const trimmed = rawPath.trim()
    if (!trimmed) continue
    const expanded =
      trimmed === '~'
        ? homedir()
        : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
          ? join(homedir(), trimmed.slice(2))
          : trimmed
    const lexicalCandidates =
      cwd && !isAbsolute(expanded)
        ? [resolve(cwd, expanded), ...(canonicalCwd ? [resolve(canonicalCwd, expanded)] : [])]
        : [resolve(expanded)]
    for (const lexical of lexicalCandidates) {
      targets.add(lexical)
      try {
        targets.add(realpathSync.native(lexical))
      } catch {
        // Keep lexical path even when the target does not exist yet.
      }
    }
  }
  return [...targets]
}

export {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  canonicalizePath,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets
}
