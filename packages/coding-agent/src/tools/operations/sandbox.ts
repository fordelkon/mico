import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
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

export {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  SAFE_ENV_TEMPLATE_SUFFIXES,
  TIER0_PROTECTED_DIRECTORIES,
  TIER0_PROTECTED_FILES,
  canonicalizePath,
  isTier0ProtectedFileName,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy
}
