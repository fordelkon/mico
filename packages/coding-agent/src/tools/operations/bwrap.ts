import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { isProtectedWorkspaceFileName, normalizePolicySegment } from '../path-policy'
import {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  canonicalizePath,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets
} from './sandbox'
import type { BwrapArgsOptions, ShellConfig } from './types'

const LINUX_BWRAP_EXEC = 'bwrap'
const MAX_NESTED_SCAN_DEPTH = 4
const MAX_NESTED_SCAN_NODES = 2_000

const PROTECTED_DIRECTORY_SET = new Set<string>(
  PROTECTED_SUBPATHS.map((dir) => normalizePolicySegment(dir))
)
const ROOT_ONLY_SKILL_DIR_SET = new Set<string>(
  PROTECTED_SKILL_ROOTS.filter(
    (root) => !root.includes('/') && !PROTECTED_DIRECTORY_SET.has(normalizePolicySegment(root))
  ).map((root) => normalizePolicySegment(root))
)

type HardenedBwrapArgsOptions = BwrapArgsOptions & {
  /**
   * When true (default), mask standard host credential paths (`~/.ssh`, `~/.aws`, etc.)
   * if they exist on the host filesystem.
   */
  denyHostCredentialReads?: boolean
  /**
   * When true (default), bind `/dev/null` read-only over non-existent top-level protected
   * file paths so sandboxed commands cannot create new `.env`, `.envrc`, `.npmrc`, etc.
   */
  maskMissingProtectedFiles?: boolean
}

type BwrapInvocation = {
  args: string[]
  /** Removes any empty mount-point stub files left in `cwd` by `bwrap` for missing targets. */
  cleanup: () => void
}

let cachedBwrapAvailable: boolean | undefined

/**
 * Checks whether Linux bubblewrap (`bwrap`) can create a hardened read-only root sandbox.
 * Returns false on non-Linux platforms or when user namespaces / bwrap are unavailable.
 */
function isBwrapAvailable(): boolean {
  if (process.platform !== 'linux') return false
  if (cachedBwrapAvailable !== undefined) return cachedBwrapAvailable
  try {
    const probe = spawnSync(
      LINUX_BWRAP_EXEC,
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--unshare-pid',
        '--proc',
        '/proc',
        '--die-with-parent',
        '--new-session',
        '--cap-drop',
        'ALL',
        '--unshare-ipc',
        '--unshare-uts',
        '--',
        'true'
      ],
      { stdio: 'ignore', timeout: 2_000 }
    )
    cachedBwrapAvailable = probe.status === 0
  } catch {
    cachedBwrapAvailable = false
  }
  return cachedBwrapAvailable
}

/**
 * Performs a bounded breadth-first scan of `canonicalCwd` (depth <= 4, node cap <= 2000,
 * skipping `.git` and `node_modules`) to discover existing nested protected directories and files
 * including `.env.*`, `.yarnrc.*`, and `.cargo/config.toml`.
 */
function collectExistingProtectedPaths(canonicalCwd: string): string[] {
  const found = new Set<string>()

  // Seed direct top-level protected sequences (e.g. `.cargo/config.toml`) and skill roots.
  for (const sequence of PROTECTED_SEGMENT_SEQUENCES) {
    const target = join(canonicalCwd, ...sequence)
    if (existsSync(target)) found.add(target)
  }
  for (const skillRoot of PROTECTED_SKILL_ROOTS) {
    const target = join(canonicalCwd, skillRoot)
    if (existsSync(target)) found.add(target)
  }

  const queue: Array<{ dir: string; depth: number }> = [{ dir: canonicalCwd, depth: 0 }]
  let visitedNodes = 0

  while (queue.length > 0 && visitedNodes < MAX_NESTED_SCAN_NODES) {
    const current = queue.shift()
    if (!current) break

    let entries
    try {
      entries = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      visitedNodes += 1
      if (visitedNodes > MAX_NESTED_SCAN_NODES) break

      const normalized = normalizePolicySegment(entry.name)
      const entryPath = join(current.dir, entry.name)

      if (entry.isDirectory()) {
        if (PROTECTED_DIRECTORY_SET.has(normalized)) {
          found.add(entryPath)
          // Protected directory is read-only bound as a whole; skip descending into `.git`, etc.
          continue
        }
        if (current.depth === 0 && ROOT_ONLY_SKILL_DIR_SET.has(normalized)) {
          found.add(entryPath)
          continue
        }
        if (normalized === 'node_modules') {
          continue
        }
        if (normalized === '.cargo') {
          const cargoConfig = join(entryPath, 'config.toml')
          if (existsSync(cargoConfig)) found.add(cargoConfig)
        }
        if (current.depth < MAX_NESTED_SCAN_DEPTH) {
          queue.push({ dir: entryPath, depth: current.depth + 1 })
        }
        continue
      }

      if (isProtectedWorkspaceFileName(entry.name)) {
        found.add(entryPath)
      }
    }
  }

  return [...found]
}

function buildBwrapInvocation(
  cwd: string,
  shell: ShellConfig,
  command: string,
  deniedReadPaths?: readonly string[],
  options?: HardenedBwrapArgsOptions
): BwrapInvocation {
  const canonicalCwd = canonicalizePath(cwd)
  const args = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--unshare-pid',
    '--proc',
    '/proc',
    '--die-with-parent',
    '--tmpfs',
    '/tmp',
    '--bind',
    canonicalCwd,
    canonicalCwd,
    '--new-session',
    '--cap-drop',
    'ALL',
    '--unshare-ipc',
    '--unshare-uts'
  ]

  const boundPaths = new Set<string>()
  const existingProtected = collectExistingProtectedPaths(canonicalCwd)
  for (const protectedPath of existingProtected) {
    if (boundPaths.has(protectedPath)) continue
    boundPaths.add(protectedPath)
    args.push('--ro-bind', protectedPath, protectedPath)
  }

  // Mask non-existent top-level protected files with read-only `/dev/null` stubs so the
  // sandboxed command cannot create new `.env`, `.envrc`, `.npmrc`, `AGENTS.md`, etc.
  const stubTargets: string[] = []
  if (options?.maskMissingProtectedFiles !== false) {
    for (const relativeFile of PROTECTED_FILES) {
      const protectedPath = join(canonicalCwd, relativeFile)
      if (boundPaths.has(protectedPath) || existsSync(protectedPath)) continue
      boundPaths.add(protectedPath)
      stubTargets.push(protectedPath)
      args.push('--ro-bind', '/dev/null', protectedPath)
    }
  }

  const configuredDeniedReadPaths: string[] = []
  if (options?.denyHostCredentialReads !== false) {
    configuredDeniedReadPaths.push(...resolveDefaultDeniedHostReadPaths())
  }
  if (deniedReadPaths?.length) {
    configuredDeniedReadPaths.push(...deniedReadPaths)
  }

  const maskedDenied = new Set<string>()
  for (const deniedTarget of resolveDeniedReadTargets(configuredDeniedReadPaths, canonicalCwd)) {
    if (maskedDenied.has(deniedTarget)) continue
    try {
      const info = statSync(deniedTarget)
      maskedDenied.add(deniedTarget)
      if (info.isDirectory()) {
        args.push('--tmpfs', deniedTarget)
      } else if (info.isFile()) {
        args.push('--ro-bind', '/dev/null', deniedTarget)
      }
    } catch {
      // Target does not exist; nothing to mask inside the mount namespace.
    }
  }

  if (options?.denyNetwork === true) {
    args.push('--unshare-net')
  }

  args.push('--', shell.executable, ...shell.arguments, command)

  const cleanup = () => {
    for (const stubPath of stubTargets) {
      try {
        const info = lstatSync(stubPath)
        if (info.isFile() && info.size === 0) {
          unlinkSync(stubPath)
        }
      } catch {
        // Stub was never materialized on disk or already removed.
      }
    }
  }

  return { args, cleanup }
}

function buildBwrapArgs(
  cwd: string,
  shell: ShellConfig,
  command: string,
  deniedReadPaths?: readonly string[],
  options?: HardenedBwrapArgsOptions
): string[] {
  return buildBwrapInvocation(cwd, shell, command, deniedReadPaths, options).args
}

export {
  buildBwrapArgs,
  buildBwrapInvocation,
  isBwrapAvailable,
  LINUX_BWRAP_EXEC,
  MAX_NESTED_SCAN_DEPTH,
  MAX_NESTED_SCAN_NODES,
  type BwrapInvocation,
  type HardenedBwrapArgsOptions
}
