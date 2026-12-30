import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  type ActiveBashSandbox,
  type BashOperations,
  createBasicBashOperations,
  type LocalBashSandboxMode
} from '@mico/coding-agent/primitives'
import type {
  WorktreeHardenedBashOptions,
  WorktreeProtectedPaths,
  WorktreeWorkerBashOperationsOptions,
  WritableWorkerSandboxSupportOptions
} from './types'

async function canonicalizePathIfExists(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

function deduplicatePaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of paths) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
  }
  return out
}

function isContainedInDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

async function findNearestDotGit(startDir: string): Promise<string | null> {
  let cursor = resolve(startDir)
  for (;;) {
    const candidate = join(cursor, '.git')
    try {
      await lstat(candidate)
      return candidate
    } catch {
      // Walk up until a `.git` pointer/directory is located or root is reached.
    }
    const parent = dirname(cursor)
    if (parent === cursor) return null
    cursor = parent
  }
}

/**
 * Resolves the worktree `.git` pointer file along with its canonical `gitdir`, shared
 * `commondir` (main repository `.git`), and main-repository `.git/hooks` + `.git/config` paths
 * so OS sandboxes and policy guards can close worktree `.git` hook/config escape vectors.
 */
async function resolveWorktreeProtectedPaths(
  worktreePath: string
): Promise<WorktreeProtectedPaths> {
  const canonicalWorktree = await canonicalizePathIfExists(worktreePath)
  const dotGitPath = await findNearestDotGit(canonicalWorktree)
  if (dotGitPath === null) {
    return {
      worktreeGitFile: null,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: []
    }
  }

  let dotGitStat
  try {
    dotGitStat = await stat(dotGitPath)
  } catch {
    // Dangling `.git` symlink: still protect the `.git` entry itself fail-closed.
    return {
      worktreeGitFile: dotGitPath,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: [dotGitPath]
    }
  }

  if (dotGitStat.isDirectory()) {
    const gitDir = await canonicalizePathIfExists(dotGitPath)
    const hooksPath = join(gitDir, 'hooks')
    const configPath = join(gitDir, 'config')
    return {
      worktreeGitFile: null,
      gitDir,
      commonGitDir: gitDir,
      protectedPaths: deduplicatePaths([
        gitDir,
        hooksPath,
        await canonicalizePathIfExists(hooksPath),
        configPath,
        await canonicalizePathIfExists(configPath)
      ])
    }
  }

  const worktreeGitFile = await canonicalizePathIfExists(dotGitPath)
  let rawPointer: string
  try {
    rawPointer = await readFile(worktreeGitFile, 'utf8')
  } catch {
    return {
      worktreeGitFile,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: deduplicatePaths([dotGitPath, worktreeGitFile])
    }
  }

  const match = /^gitdir:\s*(.+?)\s*$/m.exec(rawPointer)
  if (!match) {
    return {
      worktreeGitFile,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: deduplicatePaths([dotGitPath, worktreeGitFile])
    }
  }

  const rawGitDirTarget = match[1].trim()
  const gitDir = await canonicalizePathIfExists(resolve(dirname(worktreeGitFile), rawGitDirTarget))

  let commonGitDir: string
  try {
    const rawCommonDir = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
    if (rawCommonDir.length > 0) {
      commonGitDir = await canonicalizePathIfExists(resolve(gitDir, rawCommonDir))
    } else if (basename(dirname(gitDir)) === 'worktrees') {
      commonGitDir = await canonicalizePathIfExists(dirname(dirname(gitDir)))
    } else {
      commonGitDir = gitDir
    }
  } catch {
    commonGitDir =
      basename(dirname(gitDir)) === 'worktrees'
        ? await canonicalizePathIfExists(dirname(dirname(gitDir)))
        : gitDir
  }

  const hooksPath = join(commonGitDir, 'hooks')
  const configPath = join(commonGitDir, 'config')
  const protectedPaths = deduplicatePaths([
    dotGitPath,
    worktreeGitFile,
    gitDir,
    commonGitDir,
    hooksPath,
    await canonicalizePathIfExists(hooksPath),
    configPath,
    await canonicalizePathIfExists(configPath)
  ])

  return {
    worktreeGitFile,
    gitDir,
    commonGitDir,
    protectedPaths
  }
}

/**
 * Verifies that an OS sandbox is available for writable worktree workers, refusing fallback
 * unless the caller explicitly opts in with `allowUnsandboxed: true`.
 */
function assertWritableWorkerSandboxSupported(
  options: WritableWorkerSandboxSupportOptions = {}
): ActiveBashSandbox {
  const sandbox: LocalBashSandboxMode = options.sandbox ?? 'auto'
  const platform = options.platform ?? process.platform
  const allowUnsandboxed = options.allowUnsandboxed === true

  const activeSandbox: ActiveBashSandbox =
    options.activeSandbox !== undefined
      ? options.activeSandbox
      : sandbox === 'none'
        ? 'none'
        : platform === process.platform
          ? (options.sandboxBackend?.resolveActiveSandbox(sandbox) ?? 'none')
          : 'none'

  if (sandbox === 'none') {
    if (allowUnsandboxed) return 'none'
    throw new Error(
      'Writable worktree workers require an OS sandbox (sandbox: "auto", "mxc", "seatbelt", or "bwrap"). Pass allowUnsandboxed: true only if you intentionally opt out of OS isolation.'
    )
  }

  if (activeSandbox !== 'none') {
    return activeSandbox
  }

  if (allowUnsandboxed) {
    return 'none'
  }

  if (platform === 'win32') {
    throw new Error(
      'Writable worktree workers require Microsoft MXC on native Windows. Check ProcessContainer support or use WSL2 with bubblewrap. Only trusted test hosts should opt out with allowUnsandboxed: true.'
    )
  }

  throw new Error(
    `Writable worktree workers require an active OS sandbox (requested "${sandbox}"), but neither macOS Seatbelt nor Linux bubblewrap (bwrap) is available on ${platform}. Install bubblewrap / run outside nested sandboxes or explicitly opt in with allowUnsandboxed: true.`
  )
}

function buildHardenedBashOptions(
  options: WorktreeWorkerBashOperationsOptions,
  sandbox: LocalBashSandboxMode,
  denyNetwork: boolean,
  failClosed: boolean
): WorktreeHardenedBashOptions {
  const bashOptions: WorktreeHardenedBashOptions = {
    sandbox,
    denyNetwork,
    failClosed,
    inheritEnv: false
  }
  if (options.mxcToolRoots !== undefined) bashOptions.mxcToolRoots = options.mxcToolRoots
  if (options.macToolBins !== undefined) bashOptions.macToolBins = options.macToolBins
  if (options.mxcReadGitMetadata !== undefined) {
    bashOptions.mxcReadGitMetadata = options.mxcReadGitMetadata
  }
  if (options.sandboxMode !== undefined) bashOptions.sandboxMode = options.sandboxMode
  if (options.networkPolicy !== undefined) bashOptions.networkPolicy = options.networkPolicy
  if (options.allowlistDomains !== undefined) {
    bashOptions.allowlistDomains = options.allowlistDomains
  }
  if (options.egressProxy !== undefined) bashOptions.egressProxy = options.egressProxy
  if (options.onEgressDecision !== undefined) {
    bashOptions.onEgressDecision = options.onEgressDecision
  }
  if (options.inWorktree !== undefined) bashOptions.inWorktree = options.inWorktree
  if (options.postExitPipeIdleMs !== undefined) {
    bashOptions.postExitPipeIdleMs = options.postExitPipeIdleMs
  }
  if (options.spawnProcess !== undefined) bashOptions.spawnProcess = options.spawnProcess
  if (options.unavailableBackend !== undefined) {
    bashOptions.unavailableBackend = options.unavailableBackend
  }
  if (options.denyHostCredentialReads !== undefined) {
    bashOptions.denyHostCredentialReads = options.denyHostCredentialReads
  }
  if (options.maskMissingProtectedFiles !== undefined) {
    bashOptions.maskMissingProtectedFiles = options.maskMissingProtectedFiles
  }
  return bashOptions
}

interface PreparedWorktreeBashOperations {
  readonly canonicalWorktree: string
  readonly bashOps: BashOperations
}

/**
 * Builds a hardened `BashOperations` bound to an isolated writable `worktreePath`:
 * - OS sandbox (`sandbox: 'auto'` by default, failing closed when `sandboxBackend` is absent or unavailable)
 * - Offline by default (`denyNetwork: true`)
 * - Scrubbed environment (`inheritEnv: false`) so host secrets never leak into worker shells
 * - Main-repo `.git/hooks` masked via `deniedReadPaths` alongside host credentials
 * - Rejects execution attempts whose `cwd` escapes `worktreePath`
 */
function createWorktreeWorkerBashOperations(
  worktreePath: string,
  options: WorktreeWorkerBashOperationsOptions = {}
): BashOperations {
  const resolvedWorktreePath = resolve(worktreePath)
  const sandbox: LocalBashSandboxMode = options.sandbox ?? 'auto'
  const denyNetwork = options.denyNetwork ?? true
  const failClosed = options.sandboxMode === 'read-only' || (options.failClosed ?? true)
  const sandboxBackend = options.sandboxBackend

  let preparedOpsPromise: Promise<PreparedWorktreeBashOperations> | undefined

  const getPrepared = () => {
    preparedOpsPromise ??= (async () => {
      const [canonicalWorktree, protectedInfo] = await Promise.all([
        canonicalizePathIfExists(resolvedWorktreePath),
        resolveWorktreeProtectedPaths(resolvedWorktreePath)
      ])
      const mergedDeniedReadPaths: string[] = []
      if (process.platform === 'win32') {
        // The worker can outlive a repository initialization. Resolve this
        // denial against the cwd of every command, even if .git is absent now.
        mergedDeniedReadPaths.push('.git', ...protectedInfo.protectedPaths)
      } else if (protectedInfo.commonGitDir !== null) {
        mergedDeniedReadPaths.push(join(protectedInfo.commonGitDir, 'hooks'))
      }
      if (options.deniedReadPaths?.length) {
        mergedDeniedReadPaths.push(...options.deniedReadPaths)
      }

      const bashOptions = buildHardenedBashOptions(options, sandbox, denyNetwork, failClosed)
      if (mergedDeniedReadPaths.length > 0) {
        bashOptions.deniedReadPaths = deduplicatePaths(mergedDeniedReadPaths)
      }

      let bashOps: BashOperations
      if (sandboxBackend !== undefined) {
        bashOps = sandboxBackend.createHardenedBashOperations(bashOptions)
      } else if (sandbox === 'none' || (!failClosed && options.sandboxMode !== 'read-only')) {
        bashOps = createBasicBashOperations({
          inheritEnv: false,
          postExitPipeIdleMs: options.postExitPipeIdleMs,
          spawnProcess: options.spawnProcess
        })
      } else {
        throw new Error(
          `Worktree worker Bash requested OS sandbox "${sandbox}" with failClosed enabled, but no sandboxBackend was provided. Pass sandboxBackend from @mico/plugin-governance or explicitly opt into unsandboxed execution with sandbox: "none" (or failClosed: false).`
        )
      }

      return {
        canonicalWorktree,
        bashOps
      }
    })()
    return preparedOpsPromise
  }

  return {
    shell:
      sandboxBackend?.resolveActiveSandbox(sandbox, options.spawnProcess !== undefined) === 'mxc'
        ? 'cmd'
        : undefined,
    async exec(command, cwd, execOptions) {
      if (options.sandboxMode === 'read-only' && sandbox === 'none') {
        throw new Error('Read-only worker commands require an active OS sandbox.')
      }
      const { canonicalWorktree, bashOps } = await getPrepared()
      const canonicalCwd = await canonicalizePathIfExists(cwd)
      if (!isContainedInDirectory(canonicalWorktree, canonicalCwd)) {
        throw new Error(
          `Worktree worker Bash refused cwd "${cwd}" outside assigned worktree "${resolvedWorktreePath}".`
        )
      }
      return bashOps.exec(command, cwd, {
        ...execOptions,
        gitInspection: undefined,
        gitWriteAccess: 'none'
      })
    }
  }
}

export {
  assertWritableWorkerSandboxSupported,
  createWorktreeWorkerBashOperations,
  resolveWorktreeProtectedPaths
}
