import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { normalizePolicySegment } from '../../workspace/fs/path-policy'
import {
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SKILL_ROOTS,
  PROTECTED_SUBPATHS,
  canonicalizePath,
  isTier0ProtectedFileName,
  isValidTcpPort,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets,
  resolveEffectiveNetworkPolicy
} from './sandbox'
import type {
  BwrapArgsOptions,
  EgressProxyChildEnv,
  EgressProxyEndpoint,
  ShellConfig
} from './types'

const LINUX_BWRAP_EXEC = 'bwrap'
const BWRAP_EGRESS_SOCKET_PATH = '/run/mico-egress.sock'
const BWRAP_EGRESS_SOCKET_ENV_VAR = 'MICO_EGRESS_PROXY_SOCKET'
const MAX_NESTED_SCAN_DEPTH = 4
const MAX_NESTED_SCAN_NODES = 2_000
const DEFAULT_MAX_BWRAP_ARGV_BYTES = 64 * 1024
const DEFAULT_MAX_BWRAP_PROTECTED_PATHS = 256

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
   * When true (default), bind `/dev/null` read-only over non-existent top-level Tier-0
   * protected file paths so sandboxed commands cannot create new `.env`, `.envrc`, `.npmrc`, etc.
   */
  maskMissingProtectedFiles?: boolean
  /**
   * Upper bound on total UTF-8 argv bytes consumed by `bwrap` mount and isolation flags
   * (excluding the `-- <shell> <command>` tail) to avoid `E2BIG` / `ARG_MAX` overflow on
   * deep repositories. Defaults to 64 KiB.
   */
  maxArgvBytes?: number
  /**
   * Upper bound on nested protected paths added beyond top-level workspace protections.
   * Defaults to 256.
   */
  maxProtectedPaths?: number
}

type BwrapInvocation = {
  args: string[]
  /** Environment variables exposing mounted host egress proxy endpoints inside bwrap. */
  env: Readonly<EgressProxyChildEnv>
  /** Removes any empty mount-point stub files left in `cwd` by `bwrap` for missing targets. */
  cleanup: () => void
}

type CollectedProtectedPath = {
  path: string
  isTopLevel: boolean
  isDirectory: boolean
}

type DeniedMountEntry = {
  kind: 'tmpfs' | 'devnull'
  target: string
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

function buildBwrapEgressEnv(egressProxy?: EgressProxyEndpoint): EgressProxyChildEnv {
  if (egressProxy === undefined) return {}
  const env: EgressProxyChildEnv = {}
  const trimmedSocket = egressProxy.unixSocketPath?.trim()
  if (trimmedSocket) {
    env[BWRAP_EGRESS_SOCKET_ENV_VAR] = BWRAP_EGRESS_SOCKET_PATH
  }
  if (isValidTcpPort(egressProxy.httpPort)) {
    const httpUrl = `http://127.0.0.1:${egressProxy.httpPort}`
    env.HTTP_PROXY = httpUrl
    env.HTTPS_PROXY = httpUrl
    env.http_proxy = httpUrl
    env.https_proxy = httpUrl
    env.ALL_PROXY = httpUrl
    env.all_proxy = httpUrl
  }
  if (isValidTcpPort(egressProxy.socksPort)) {
    const socksUrl = `socks5h://127.0.0.1:${egressProxy.socksPort}`
    env.ALL_PROXY = socksUrl
    env.all_proxy = socksUrl
  }
  if (Object.keys(env).length > 0) {
    env.NO_PROXY = 'localhost,127.0.0.1'
    env.no_proxy = 'localhost,127.0.0.1'
  }
  return env
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    lstatSync(targetPath)
    return true
  } catch {
    return false
  }
}

function isWithinDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel))
}

function pathDepthWithin(baseDir: string, candidate: string): number {
  const rel = relative(baseDir, candidate)
  if (!rel || rel === '.') return 0
  return rel.split(/[\\/]/).filter(Boolean).length
}

function compareTopDown(baseDir: string, a: string, b: string): number {
  const depthDiff = pathDepthWithin(baseDir, a) - pathDepthWithin(baseDir, b)
  if (depthDiff !== 0) return depthDiff
  return a < b ? -1 : a > b ? 1 : 0
}

function measureArgvBytes(args: readonly string[]): number {
  let total = 0
  for (const arg of args) {
    total += Buffer.byteLength(arg) + 1
  }
  return total
}

/**
 * Collects existing real ancestor directories strictly inside `canonicalCwd` (excluding
 * `canonicalCwd` itself and `targetPath` itself), ordered shallowest-to-deepest.
 * Bind-mounting each ancestor onto itself turns it into an active mount point so Linux
 * `rename(2)` / `rmdir(2)` on a parent directory fails with `EBUSY`, preventing `mv <parent>`
 * from bypassing child read-only or `/dev/null` mounts.
 */
function collectStrictAncestorsWithinCwd(canonicalCwd: string, targetPath: string): string[] {
  if (!isWithinDirectory(canonicalCwd, targetPath) || targetPath === canonicalCwd) return []
  const ancestors: string[] = []
  let cursor = dirname(targetPath)
  while (cursor !== canonicalCwd && isWithinDirectory(canonicalCwd, cursor)) {
    try {
      const info = lstatSync(cursor)
      if (info.isDirectory()) {
        ancestors.push(cursor)
      }
    } catch {
      // Ancestor does not exist on disk; cannot pin it.
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  ancestors.reverse()
  return ancestors
}

/**
 * Performs a bounded breadth-first scan of `canonicalCwd` (depth <= 4, node cap <= 2000,
 * skipping `.git` and `node_modules`) to discover existing nested Tier-0 protected directories
 * and files including `.env.*` (excluding safe templates), `.yarnrc.*`, and `.cargo/config.toml`.
 */
function collectExistingProtectedPaths(canonicalCwd: string): CollectedProtectedPath[] {
  const found = new Map<string, CollectedProtectedPath>()

  const recordExisting = (target: string, isTopLevel: boolean): void => {
    if (found.has(target)) return
    try {
      const info = lstatSync(target)
      found.set(target, {
        path: target,
        isTopLevel,
        isDirectory: info.isDirectory()
      })
    } catch {
      // Path disappeared or cannot be inspected.
    }
  }

  // Seed direct top-level Tier-0 protected sequences (e.g. `.cargo/config.toml`).
  for (const sequence of PROTECTED_SEGMENT_SEQUENCES) {
    const target = join(canonicalCwd, ...sequence)
    if (existsSync(target)) recordExisting(target, true)
  }
  for (const skillRoot of PROTECTED_SKILL_ROOTS) {
    const target = join(canonicalCwd, skillRoot)
    if (existsSync(target)) recordExisting(target, true)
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
      const isTopLevel = current.depth === 0

      if (entry.isDirectory()) {
        if (PROTECTED_DIRECTORY_SET.has(normalized)) {
          recordExisting(entryPath, isTopLevel)
          // Protected directory is read-only bound as a whole; skip descending into `.git`, etc.
          continue
        }
        if (current.depth === 0 && ROOT_ONLY_SKILL_DIR_SET.has(normalized)) {
          recordExisting(entryPath, true)
          continue
        }
        if (normalized === 'node_modules') {
          continue
        }
        if (normalized === '.cargo') {
          const cargoConfig = join(entryPath, 'config.toml')
          if (existsSync(cargoConfig)) recordExisting(cargoConfig, current.depth === 0)
        }
        if (current.depth < MAX_NESTED_SCAN_DEPTH) {
          queue.push({ dir: entryPath, depth: current.depth + 1 })
        }
        continue
      }

      if (isTier0ProtectedFileName(entry.name)) {
        recordExisting(entryPath, isTopLevel)
      }
    }
  }

  return [...found.values()].sort((a, b) => compareTopDown(canonicalCwd, a.path, b.path))
}

function buildBwrapInvocation(
  cwd: string,
  shell: ShellConfig,
  command: string,
  deniedReadPaths?: readonly string[],
  options?: HardenedBwrapArgsOptions
): BwrapInvocation {
  const canonicalCwd = canonicalizePath(cwd)
  const isReadOnly = options?.sandboxMode === 'read-only'
  const effectiveNetworkPolicy = resolveEffectiveNetworkPolicy(options)
  const isolateNetwork =
    effectiveNetworkPolicy === 'deny' || effectiveNetworkPolicy === 'allowlist-proxy'
  const rawUnixSocketPath =
    effectiveNetworkPolicy === 'allowlist-proxy'
      ? options?.egressProxy?.unixSocketPath?.trim()
      : undefined
  const mountedUnixSocketPath = rawUnixSocketPath ? resolve(rawUnixSocketPath) : undefined

  const baseArgs = [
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
    '/tmp'
  ]

  if (isReadOnly) {
    // `/` is already `--ro-bind / /`; only re-expose `canonicalCwd` read-only if it lives
    // underneath the fresh `--tmpfs /tmp` mount.
    if (isWithinDirectory('/tmp', canonicalCwd)) {
      baseArgs.push('--ro-bind', canonicalCwd, canonicalCwd)
    }
  } else {
    baseArgs.push('--bind', canonicalCwd, canonicalCwd)
  }

  baseArgs.push('--new-session', '--cap-drop', 'ALL', '--unshare-ipc', '--unshare-uts')

  const maxArgvBytes =
    options?.maxArgvBytes !== undefined &&
    Number.isFinite(options.maxArgvBytes) &&
    options.maxArgvBytes > 0
      ? Math.floor(options.maxArgvBytes)
      : DEFAULT_MAX_BWRAP_ARGV_BYTES
  const maxProtectedPaths =
    options?.maxProtectedPaths !== undefined &&
    Number.isFinite(options.maxProtectedPaths) &&
    options.maxProtectedPaths >= 0
      ? Math.floor(options.maxProtectedPaths)
      : DEFAULT_MAX_BWRAP_PROTECTED_PATHS

  let usedBytes =
    measureArgvBytes(baseArgs) +
    (isolateNetwork ? measureArgvBytes(['--unshare-net']) : 0) +
    (mountedUnixSocketPath !== undefined
      ? measureArgvBytes(['--bind', mountedUnixSocketPath, BWRAP_EGRESS_SOCKET_PATH])
      : 0)

  const pinnedAncestors = new Set<string>()
  const protectedMounts: string[] = []
  const protectedSet = new Set<string>()
  const protectedDirSet = new Set<string>()
  const stubTargets: string[] = []
  const deniedMounts: DeniedMountEntry[] = []
  const deniedTargetSet = new Set<string>()
  const deniedDirSet = new Set<string>()

  // 1. Reserve denied-read mounts (host credentials + explicit deniedReadPaths) and their
  //    in-workspace ancestor pins first so deep repos can never starve credential isolation.
  const configuredDeniedReadPaths: string[] = []
  if (options?.denyHostCredentialReads !== false) {
    configuredDeniedReadPaths.push(...resolveDefaultDeniedHostReadPaths())
  }
  if (deniedReadPaths?.length) {
    configuredDeniedReadPaths.push(...deniedReadPaths)
  }

  for (const deniedTarget of resolveDeniedReadTargets(configuredDeniedReadPaths, canonicalCwd)) {
    if (deniedTargetSet.has(deniedTarget)) continue
    try {
      const info = statSync(deniedTarget)
      if (info.isDirectory()) {
        deniedTargetSet.add(deniedTarget)
        deniedDirSet.add(deniedTarget)
        deniedMounts.push({ kind: 'tmpfs', target: deniedTarget })
        usedBytes += measureArgvBytes(['--tmpfs', deniedTarget])
      } else if (info.isFile()) {
        deniedTargetSet.add(deniedTarget)
        deniedMounts.push({ kind: 'devnull', target: deniedTarget })
        usedBytes += measureArgvBytes(['--ro-bind', '/dev/null', deniedTarget])
      } else {
        continue
      }
      if (!isReadOnly) {
        for (const ancestor of collectStrictAncestorsWithinCwd(canonicalCwd, deniedTarget)) {
          if (!pinnedAncestors.has(ancestor) && !deniedDirSet.has(ancestor)) {
            pinnedAncestors.add(ancestor)
            usedBytes += measureArgvBytes(['--bind', ancestor, ancestor])
          }
        }
      }
    } catch {
      // Target does not exist; nothing to mask inside the mount namespace.
    }
  }
  // Never emit a writable `--bind` pin for a directory that is itself masked via `--tmpfs`.
  for (const deniedDir of deniedDirSet) {
    if (pinnedAncestors.delete(deniedDir)) {
      usedBytes -= measureArgvBytes(['--bind', deniedDir, deniedDir])
    }
  }

  if (!isReadOnly) {
    // 2. Collect existing Tier-0 protected paths (top-level priority first, then nested shallowest-first).
    const existingProtected = collectExistingProtectedPaths(canonicalCwd)
    const topLevelProtected = existingProtected.filter((entry) => entry.isTopLevel)
    const nestedProtected = existingProtected.filter((entry) => !entry.isTopLevel)

    const addProtectedEntry = (entry: CollectedProtectedPath, enforceArgvCap: boolean): boolean => {
      if (protectedSet.has(entry.path) || deniedTargetSet.has(entry.path)) return true
      const neededAncestors = collectStrictAncestorsWithinCwd(canonicalCwd, entry.path).filter(
        (ancestor) =>
          !pinnedAncestors.has(ancestor) &&
          !deniedDirSet.has(ancestor) &&
          !protectedDirSet.has(ancestor)
      )
      let entryBytes = measureArgvBytes(['--ro-bind', entry.path, entry.path])
      for (const ancestor of neededAncestors) {
        entryBytes += measureArgvBytes(['--bind', ancestor, ancestor])
      }
      if (enforceArgvCap && usedBytes + entryBytes > maxArgvBytes) {
        return false
      }
      usedBytes += entryBytes
      for (const ancestor of neededAncestors) {
        pinnedAncestors.add(ancestor)
      }
      if (entry.isDirectory) {
        protectedDirSet.add(entry.path)
        if (pinnedAncestors.delete(entry.path)) {
          usedBytes -= measureArgvBytes(['--bind', entry.path, entry.path])
        }
      }
      protectedSet.add(entry.path)
      protectedMounts.push(entry.path)
      return true
    }

    for (const entry of topLevelProtected) {
      addProtectedEntry(entry, false)
    }

    // 3. Mask non-existent top-level Tier-0 protected files with read-only `/dev/null` stubs before
    //    spending remaining argv budget on deep nested protected files.
    if (options?.maskMissingProtectedFiles !== false) {
      for (const relativeFile of PROTECTED_FILES) {
        const protectedPath = join(canonicalCwd, relativeFile)
        if (
          protectedSet.has(protectedPath) ||
          deniedTargetSet.has(protectedPath) ||
          pathExistsOrSymlink(protectedPath)
        ) {
          continue
        }
        const entryBytes = measureArgvBytes(['--ro-bind', '/dev/null', protectedPath])
        if (usedBytes + entryBytes > maxArgvBytes) continue
        usedBytes += entryBytes
        protectedSet.add(protectedPath)
        stubTargets.push(protectedPath)
      }
    }

    // 4. Add nested Tier-0 protected paths and their ancestor pins while staying within the argv budget.
    let nestedAdded = 0
    for (const entry of nestedProtected) {
      if (nestedAdded >= maxProtectedPaths) break
      if (!addProtectedEntry(entry, true)) break
      nestedAdded += 1
    }
  }

  // 5. Assemble final bwrap arguments in strict top-down mount order:
  //    base flags -> writable ancestor pins -> read-only protected mounts -> `/dev/null` stubs
  //    -> denied-read masks -> optional `--unshare-net` & egress UDS mount -> `-- <shell> <command>`.
  const args: string[] = [...baseArgs]

  const orderedAncestors = [...pinnedAncestors]
    .filter((ancestor) => !protectedDirSet.has(ancestor) && !deniedDirSet.has(ancestor))
    .sort((a, b) => compareTopDown(canonicalCwd, a, b))
  for (const ancestor of orderedAncestors) {
    args.push('--bind', ancestor, ancestor)
  }

  protectedMounts.sort((a, b) => compareTopDown(canonicalCwd, a, b))
  for (const protectedPath of protectedMounts) {
    args.push('--ro-bind', protectedPath, protectedPath)
  }

  for (const stubPath of stubTargets) {
    args.push('--ro-bind', '/dev/null', stubPath)
  }

  deniedMounts.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'tmpfs' ? -1 : 1
    return compareTopDown(canonicalCwd, a.target, b.target)
  })
  for (const entry of deniedMounts) {
    if (entry.kind === 'tmpfs') {
      args.push('--tmpfs', entry.target)
    } else {
      args.push('--ro-bind', '/dev/null', entry.target)
    }
  }

  if (isolateNetwork) {
    args.push('--unshare-net')
  }

  if (mountedUnixSocketPath !== undefined) {
    args.push('--bind', mountedUnixSocketPath, BWRAP_EGRESS_SOCKET_PATH)
  }

  args.push('--', shell.executable, ...shell.arguments, command)

  const env =
    effectiveNetworkPolicy === 'allowlist-proxy' ? buildBwrapEgressEnv(options?.egressProxy) : {}

  const cleanup = (): void => {
    for (const stubPath of stubTargets) {
      try {
        const info = lstatSync(stubPath)
        if (info.isFile() && !info.isSymbolicLink() && info.size === 0) {
          unlinkSync(stubPath)
        }
      } catch {
        // Stub was never materialized on disk or already removed.
      }
    }
  }

  return { args, env, cleanup }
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
  buildBwrapEgressEnv,
  buildBwrapInvocation,
  BWRAP_EGRESS_SOCKET_ENV_VAR,
  BWRAP_EGRESS_SOCKET_PATH,
  DEFAULT_MAX_BWRAP_ARGV_BYTES,
  DEFAULT_MAX_BWRAP_PROTECTED_PATHS,
  isBwrapAvailable,
  LINUX_BWRAP_EXEC,
  MAX_NESTED_SCAN_DEPTH,
  MAX_NESTED_SCAN_NODES,
  type BwrapInvocation,
  type HardenedBwrapArgsOptions
}
