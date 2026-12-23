import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  PROTECTED_FILES,
  PROTECTED_SUBPATHS,
  canonicalizePath,
  resolveDeniedReadTargets
} from './sandbox'
import type { BwrapArgsOptions, ShellConfig } from './types'

const LINUX_BWRAP_EXEC = 'bwrap'

let cachedBwrapAvailable: boolean | undefined

/**
 * Checks whether Linux bubblewrap (`bwrap`) can create a minimal read-only root sandbox.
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

function buildBwrapArgs(
  cwd: string,
  shell: ShellConfig,
  command: string,
  deniedReadPaths?: readonly string[],
  options?: BwrapArgsOptions
): string[] {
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
    canonicalCwd
  ]

  for (const relativeProtected of [...PROTECTED_SUBPATHS, ...PROTECTED_FILES]) {
    const protectedPath = join(canonicalCwd, relativeProtected)
    if (existsSync(protectedPath)) {
      args.push('--ro-bind', protectedPath, protectedPath)
    }
  }

  for (const deniedTarget of resolveDeniedReadTargets(deniedReadPaths)) {
    try {
      const info = statSync(deniedTarget)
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
  return args
}

export { buildBwrapArgs, isBwrapAvailable, LINUX_BWRAP_EXEC }
