import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SandboxNetworkPolicy } from '@mico/protocol'

import { normalizePolicySegment } from '../../workspace/fs/path-policy'

/**
 * Tier-0 control, VCS, hook, IDE, and agent configuration directories that remain
 * kernel write-locked inside `workspace-write` OS sandboxes.
 * Tier-1 project files (`package.json`, `Cargo.toml`, `Makefile`, `pyproject.toml`,
 * `.github`, `AGENTS.md`, `DESIGN.md`) are governed by higher-level policy rather
 * than OS write locks.
 */
const TIER0_PROTECTED_DIRECTORIES = [
  '.git',
  '.husky',
  '.mico',
  '.claude',
  '.agents',
  '.cursor',
  '.codex',
  '.pi',
  '.gemini',
  '.vscode',
  '.idea',
  '.devcontainer',
  '.direnv'
] as const

/**
 * Tier-0 control, credential, and shell-profile filenames write-locked by OS sandboxes.
 */
const TIER0_PROTECTED_FILES = [
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.pre-commit-config.yaml',
  '.env',
  '.envrc',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  'config.fish'
] as const

/** Non-secret `.env.*` template suffixes excluded from Tier-0 OS write locks. */
const SAFE_ENV_TEMPLATE_SUFFIXES = ['example', 'sample', 'template', 'dist'] as const

const TIER0_PROTECTED_FILE_SET = new Set<string>(
  TIER0_PROTECTED_FILES.map((name) => normalizePolicySegment(name))
)
const SAFE_ENV_TEMPLATE_FILE_SET = new Set<string>(
  SAFE_ENV_TEMPLATE_SUFFIXES.map((suffix) => `.env.${suffix}`)
)

const PROTECTED_SUBPATHS: readonly string[] = TIER0_PROTECTED_DIRECTORIES
const PROTECTED_FILES: readonly string[] = TIER0_PROTECTED_FILES
const PROTECTED_SEGMENT_SEQUENCES: readonly (readonly string[])[] = [['.cargo', 'config.toml']]
const PROTECTED_SKILL_ROOTS: readonly string[] = []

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

function isTier0ProtectedFileName(fileName: string): boolean {
  const name = normalizePolicySegment(fileName)
  if (SAFE_ENV_TEMPLATE_FILE_SET.has(name)) return false
  return (
    name === '.env' ||
    name.startsWith('.env.') ||
    name.startsWith('.yarnrc.') ||
    TIER0_PROTECTED_FILE_SET.has(name)
  )
}

function resolveEffectiveNetworkPolicy(options?: {
  networkPolicy?: SandboxNetworkPolicy
  denyNetwork?: boolean
}): SandboxNetworkPolicy {
  if (options?.networkPolicy !== undefined) return options.networkPolicy
  return options?.denyNetwork === true ? 'deny' : 'unrestricted'
}

function isValidTcpPort(port: number | undefined): port is number {
  return port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65_535
}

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

const MAX_GIT_POINTER_FILE_BYTES = 4096

type WorkspaceGitTargets =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'missing'; readonly dotGitPath: string }
  | {
      readonly kind: 'directory'
      readonly dotGitPath: string
      readonly gitDir: string
      readonly commonGitDir: string
    }
  | {
      readonly kind: 'worktree'
      readonly dotGitPath: string
      readonly gitDir: string
      readonly commonGitDir: string
    }

function isCaseInsensitivePlatform(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32'
}

function canonicalizeNearestAncestor(targetPath: string): string {
  const resolved = resolve(targetPath)
  const missingSegments: string[] = []
  let cursor = resolved
  for (;;) {
    try {
      const real = realpathSync.native(cursor)
      return missingSegments.length > 0 ? join(real, ...missingSegments.reverse()) : real
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return resolved
      missingSegments.push(basename(cursor))
      cursor = parent
    }
  }
}

function pathContains(parent: string, child: string): boolean {
  const caseInsensitive = isCaseInsensitivePlatform()
  const normParent = caseInsensitive ? resolve(parent).toLowerCase() : resolve(parent)
  const normChild = caseInsensitive ? resolve(child).toLowerCase() : resolve(child)
  const rel = relative(normParent, normChild)
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../'))
  )
}

/**
 * Checks whether `targetPath` overlaps any entry in `deniedReadTargets` in either direction
 * (denied contains target OR target contains denied), case-insensitively on darwin/win32,
 * so unlocking `.git` can never weaken a `deniedReadPaths` boundary.
 */
function isPathCoveredByDeniedTargets(
  targetPath: string,
  deniedReadTargets?: readonly string[]
): boolean {
  if (!deniedReadTargets?.length) return false
  const resolvedTarget = resolve(targetPath)
  const canonicalTarget = canonicalizeNearestAncestor(resolvedTarget)
  const targetVariants =
    canonicalTarget === resolvedTarget ? [resolvedTarget] : [resolvedTarget, canonicalTarget]

  for (const rawDenied of deniedReadTargets) {
    const trimmed = rawDenied.trim()
    if (!trimmed) continue
    const resolvedDenied = resolve(trimmed)
    const canonicalDenied = canonicalizeNearestAncestor(resolvedDenied)
    const deniedVariants =
      canonicalDenied === resolvedDenied ? [resolvedDenied] : [resolvedDenied, canonicalDenied]

    for (const targetVariant of targetVariants) {
      for (const deniedVariant of deniedVariants) {
        if (
          pathContains(deniedVariant, targetVariant) ||
          pathContains(targetVariant, deniedVariant)
        ) {
          return true
        }
      }
    }
  }
  return false
}

function resolveRealNonSymlinkDirectory(targetPath: string): string | undefined {
  try {
    const info = lstatSync(targetPath)
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined
    const real = realpathSync.native(targetPath)
    if (!statSync(real).isDirectory()) return undefined
    return real
  } catch {
    return undefined
  }
}

/**
 * Synchronously resolves the workspace root's Git admin targets (`dotGitPath`, `gitDir`,
 * and `commonGitDir`) fail-closed:
 * - Symlinked `.git` entries, invalid/oversized `gitdir:` or `commondir` pointers, and any
 *   target overlapping `deniedReadTargets` resolve to `{ kind: 'unavailable' }`.
 * - A missing `.git` in an existing workspace resolves to `{ kind: 'missing', dotGitPath }`.
 * - A regular `.git` directory resolves to `{ kind: 'directory', ... }`.
 * - A linked worktree `.git` pointer file resolves to `{ kind: 'worktree', ... }`.
 */
function resolveWorkspaceGitTargets(
  canonicalCwd: string,
  deniedReadTargets?: readonly string[]
): WorkspaceGitTargets {
  const resolvedCwd = canonicalizePath(canonicalCwd)
  try {
    if (!statSync(resolvedCwd).isDirectory()) return { kind: 'unavailable' }
  } catch {
    return { kind: 'unavailable' }
  }

  const dotGitPath = join(resolvedCwd, '.git')
  let info
  try {
    info = lstatSync(dotGitPath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      if (isPathCoveredByDeniedTargets(dotGitPath, deniedReadTargets)) {
        return { kind: 'unavailable' }
      }
      return { kind: 'missing', dotGitPath }
    }
    return { kind: 'unavailable' }
  }

  if (info.isSymbolicLink()) return { kind: 'unavailable' }

  if (info.isDirectory()) {
    if (canonicalizePath(dotGitPath) !== dotGitPath) return { kind: 'unavailable' }
    if (isPathCoveredByDeniedTargets(dotGitPath, deniedReadTargets)) {
      return { kind: 'unavailable' }
    }
    return {
      kind: 'directory',
      dotGitPath,
      gitDir: dotGitPath,
      commonGitDir: dotGitPath
    }
  }

  if (!info.isFile()) return { kind: 'unavailable' }
  if (info.size > MAX_GIT_POINTER_FILE_BYTES) return { kind: 'unavailable' }
  if (canonicalizePath(dotGitPath) !== dotGitPath) return { kind: 'unavailable' }
  if (isPathCoveredByDeniedTargets(dotGitPath, deniedReadTargets)) {
    return { kind: 'unavailable' }
  }

  let rawPointer: string
  try {
    rawPointer = readFileSync(dotGitPath, 'utf8')
  } catch {
    return { kind: 'unavailable' }
  }
  if (rawPointer.includes('\0')) return { kind: 'unavailable' }

  const match = /^gitdir:\s*(.+?)\s*$/m.exec(rawPointer)
  const rawGitDir = match?.[1]?.trim() ?? ''
  if (!rawGitDir || rawGitDir.includes('\0')) return { kind: 'unavailable' }

  const resolvedGitDir = resolve(resolvedCwd, rawGitDir)
  const gitDir = resolveRealNonSymlinkDirectory(resolvedGitDir)
  if (!gitDir) return { kind: 'unavailable' }
  if (
    isPathCoveredByDeniedTargets(resolvedGitDir, deniedReadTargets) ||
    isPathCoveredByDeniedTargets(gitDir, deniedReadTargets)
  ) {
    return { kind: 'unavailable' }
  }

  const fallbackCommonDir = (): string | undefined =>
    basename(dirname(gitDir)) === 'worktrees'
      ? resolveRealNonSymlinkDirectory(dirname(dirname(gitDir)))
      : gitDir

  let commonGitDir: string | undefined
  const commonDirPointer = join(gitDir, 'commondir')
  try {
    const commonInfo = lstatSync(commonDirPointer)
    if (
      commonInfo.isSymbolicLink() ||
      !commonInfo.isFile() ||
      commonInfo.size > MAX_GIT_POINTER_FILE_BYTES
    ) {
      return { kind: 'unavailable' }
    }
    const rawCommonText = readFileSync(commonDirPointer, 'utf8')
    if (rawCommonText.includes('\0')) return { kind: 'unavailable' }
    const rawCommon = rawCommonText.trim()
    commonGitDir =
      rawCommon.length > 0
        ? resolveRealNonSymlinkDirectory(resolve(gitDir, rawCommon))
        : fallbackCommonDir()
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      commonGitDir = fallbackCommonDir()
    } else {
      return { kind: 'unavailable' }
    }
  }

  if (!commonGitDir) return { kind: 'unavailable' }
  if (isPathCoveredByDeniedTargets(commonGitDir, deniedReadTargets)) {
    return { kind: 'unavailable' }
  }

  return {
    kind: 'worktree',
    dotGitPath,
    gitDir,
    commonGitDir
  }
}

export {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  SAFE_ENV_TEMPLATE_SUFFIXES,
  TIER0_PROTECTED_DIRECTORIES,
  TIER0_PROTECTED_FILES,
  canonicalizePath,
  isPathCoveredByDeniedTargets,
  isTier0ProtectedFileName,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy,
  resolveWorkspaceGitTargets,
  type WorkspaceGitTargets
}
