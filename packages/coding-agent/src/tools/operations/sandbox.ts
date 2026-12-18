import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const PROTECTED_SUBPATHS = [
  '.git',
  '.husky',
  '.github',
  '.mico',
  '.claude',
  '.vscode',
  '.cursor',
  '.codex',
  '.pi',
  '.agents',
  '.gemini',
  '.devcontainer',
  '.idea',
  '.direnv'
] as const
const PROTECTED_FILES = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gitmodules',
  '.gitattributes',
  '.gitconfig',
  '.env',
  '.envrc',
  'AGENTS.md',
  'AGENTS.override.md',
  'CLAUDE.md',
  '.pre-commit-config.yaml'
] as const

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

function resolveDeniedReadTargets(deniedReadPaths: readonly string[] | undefined): string[] {
  if (!deniedReadPaths?.length) return []
  const targets = new Set<string>()
  for (const rawPath of deniedReadPaths) {
    const trimmed = rawPath.trim()
    if (!trimmed) continue
    const expanded =
      trimmed === '~'
        ? homedir()
        : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
          ? join(homedir(), trimmed.slice(2))
          : trimmed
    const lexical = resolve(expanded)
    targets.add(lexical)
    try {
      targets.add(realpathSync.native(lexical))
    } catch {
      // Keep lexical path even when the target does not exist yet.
    }
  }
  return [...targets]
}

export { PROTECTED_FILES, PROTECTED_SUBPATHS, canonicalizePath, resolveDeniedReadTargets }
