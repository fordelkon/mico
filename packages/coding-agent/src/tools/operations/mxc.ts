import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative } from 'node:path'
import { finished } from 'node:stream/promises'
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1'
import type { GitWriteScope } from '../../ports/tool-contract'
import { utf8CmdArgs } from './cmd'
import type { BashExecOptions, BashExecResult } from './types'
import { resolveMxcTools } from './mxc-tools'
import {
  isPathCoveredByDeniedTargets,
  isTier0ProtectedFileName,
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SUBPATHS,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets
} from './sandbox'

type MxcSdk = typeof import('@microsoft/mxc-sdk/v1')
let sdk: MxcSdk | undefined

/** Load only on Windows. The DLL must come from the packaged SDK, never the workspace. */
function windowsSdk(): MxcSdk {
  if (sdk) return sdk
  const load = createRequire(import.meta.url)
  const packagePath = load.resolve('@microsoft/mxc-sdk/package.json')
  const archive = packagePath.lastIndexOf('\\app.asar\\')
  const bin =
    archive !== -1
      ? join(packagePath.slice(0, archive), 'mxc', 'bin')
      : join(dirname(packagePath), 'bin')
  const native = join(bin, process.arch)
  if (!existsSync(join(native, 'mxc_ffi.dll'))) throw new Error('Microsoft MXC runtime is missing.')
  // Koffi loads DLLs from a real directory outside Electron's ASAR archive.
  if (archive !== -1 || process.env.MXC_FFI_DIR || process.env.MXC_BIN_DIR) {
    process.env.MXC_FFI_DIR = native
    process.env.MXC_BIN_DIR = bin
  }
  const loaded: MxcSdk = load('@microsoft/mxc-sdk/v1')
  sdk = loaded
  return loaded
}

function supportsRequest(request?: ContainerRequest): boolean {
  const result = windowsSdk().probe(request)
  return result.tier === 'base-container' && result.probes.baseContainerSupportsDenyPaths === true
}

let cachedMxcAvailable: boolean | undefined

function isMxcAvailable(): boolean {
  if (process.platform !== 'win32') return false
  if (cachedMxcAvailable !== undefined) return cachedMxcAvailable
  try {
    cachedMxcAvailable = supportsRequest()
  } catch {
    cachedMxcAvailable = false
  }
  return cachedMxcAvailable
}

export interface MxcExecutionPolicy {
  readonly readOnly: boolean
  readonly gitInspection?: BashExecOptions['gitInspection']
  readonly mxcToolRoots?: readonly string[]
  readonly mxcReadGitMetadata?: boolean
  readonly deniedReadPaths?: readonly string[]
  readonly gitWriteAccess?: GitWriteScope
}

export interface MxcGitFilesystemPlan {
  readonly access: 'denied' | 'read-only' | 'metadata' | 'config'
  readonly readonlyPaths: readonly string[]
  readonly deniedPaths: readonly string[]
}

type DirectoryEntryLike = {
  readonly name: string
  isDirectory(): boolean
}

// A more specific MXC grant can override a parent denial. Never add grants
// through a reparse point, including an existing parent of a missing leaf.
function directGitPath(path: string, kind: 'file' | 'directory'): boolean {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return true
    return (
      (kind === 'file' ? entry.isFile() : entry.isDirectory()) &&
      relative(path, realpathSync.native(path)) === ''
    )
  } catch {
    return false
  }
}

function resolveMxcGitFilesystemPlan(
  root: string,
  entries: readonly DirectoryEntryLike[],
  denied: ReadonlySet<string>,
  policy: MxcExecutionPolicy
): MxcGitFilesystemPlan {
  const git = join(root, '.git')
  const locked: MxcGitFilesystemPlan = { access: 'denied', readonlyPaths: [], deniedPaths: [git] }
  const write = policy.readOnly ? 'none' : policy.gitWriteAccess
  const allowWrite = write === 'metadata' || write === 'config'
  const allowRead = policy.gitInspection || policy.mxcReadGitMetadata
  if (!allowRead && !allowWrite) return locked
  const entry = entries.find(({ name }) => name.toLowerCase() === '.git')
  if (entry && (!entry.isDirectory() || !directGitPath(git, 'directory'))) return locked
  if (isPathCoveredByDeniedTargets(git, [...denied], true)) return locked

  if (!entry && write !== 'config') return locked
  if (!allowWrite) return { access: 'read-only', readonlyPaths: [git], deniedPaths: [] }

  const hooks = join(git, 'hooks')
  if (write === 'config') {
    return { access: 'config', readonlyPaths: [], deniedPaths: entry ? [hooks] : [] }
  }
  // Git reads these files while updating the index. A deny rule would also
  // prevent Git from probing a missing file in a newly initialized repository.
  const readonlyPaths = [
    join(git, 'config'),
    join(git, 'config.worktree'),
    join(git, 'info', 'attributes')
  ]
  if (
    !directGitPath(join(git, 'info'), 'directory') ||
    !readonlyPaths.every((path) => directGitPath(path, 'file'))
  )
    return locked
  return {
    access: 'metadata',
    readonlyPaths,
    deniedPaths: [hooks, join(git, 'config.lock')]
  }
}

// PSEC accepts a missing leaf but rejects missing parent directories. Protect
// the first missing segment so the command cannot create the protected path.
function protectedTarget(target: string): string {
  let current = target
  while (!existsSync(dirname(current))) {
    if (dirname(current) === current) throw new Error('Cannot resolve a protected Windows path.')
    current = dirname(current)
  }
  return current
}

async function workspaceRequest(
  cwd: string,
  command: string,
  scratch: string,
  timeoutMs: number,
  policy: MxcExecutionPolicy
): Promise<ContainerRequest> {
  const windows = process.env.SystemRoot
  if (!windows || !isAbsolute(windows)) throw new Error('Windows system directory is unavailable.')
  const root = realpathSync.native(cwd)
  if (root === parse(root).root || !/^[a-z]:[\\/]/i.test(root)) {
    throw new Error('Windows MXC requires a local project directory below a drive root.')
  }
  const system = join(windows, 'System32')
  const shell = join(system, 'cmd.exe')
  const denied = new Set(
    resolveDeniedReadTargets(
      [...resolveDefaultDeniedHostReadPaths(), ...(policy.deniedReadPaths ?? [])],
      root
    )
  )
  const entries = await readdir(root, { withFileTypes: true })
  const gitPlan = resolveMxcGitFilesystemPlan(root, entries, denied, policy)
  const readable = new Set([windows, ...gitPlan.readonlyPaths.map(protectedTarget)])
  const scopedGit =
    gitPlan.access === 'metadata' ||
    gitPlan.access === 'config' ||
    (gitPlan.access === 'read-only' && policy.gitInspection !== undefined)
  const protectedNames = new Set([...PROTECTED_SUBPATHS, ...PROTECTED_FILES])
  for (const { name } of entries) {
    if (isTier0ProtectedFileName(name)) protectedNames.add(name)
  }
  const attributes = join(root, '.gitattributes')
  if (
    scopedGit &&
    !isPathCoveredByDeniedTargets(attributes, [...denied], true) &&
    directGitPath(attributes, 'file')
  ) {
    readable.add(attributes)
  }
  for (const name of protectedNames) {
    if (name === '.git' || (name.toLowerCase() === '.gitattributes' && readable.has(attributes)))
      continue
    denied.add(join(root, name))
  }
  for (const path of gitPlan.deniedPaths) denied.add(path)
  for (const parts of PROTECTED_SEGMENT_SEQUENCES) denied.add(join(root, ...parts))
  const deniedPaths = [...new Set([...denied].map(protectedTarget))]
  // Tool discovery must not add a writable project directory to the trusted PATH.
  const tools = await resolveMxcTools([...deniedPaths, root], process, policy.mxcToolRoots)
  for (const path of tools.readonlyPaths) readable.add(path)
  const writable = [scratch]
  if (policy.readOnly) readable.add(root)
  else writable.push(root)
  const environment: NonNullable<ContainerRequest['environment']> = {
    SystemRoot: windows,
    WINDIR: windows,
    ComSpec: shell,
    MICO_CMD: command,
    HOME: scratch,
    USERPROFILE: scratch,
    APPDATA: scratch,
    LOCALAPPDATA: scratch,
    TEMP: scratch,
    TMP: scratch,
    CARGO_HOME: join(scratch, 'cargo'),
    ...tools.env,
    PATH: [system, windows, join(system, 'WindowsPowerShell', 'v1.0'), ...tools.paths].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    // A workspace-local node.cmd or git.exe must not shadow an installed tool.
    NoDefaultCurrentDirectoryInExePath: '1',
    NO_COLOR: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0'
  }
  if (gitPlan.access === 'config') {
    environment.GIT_TEMPLATE_DIR = ''
  }
  if (scopedGit) {
    // Reading repository config must not launch its filesystem monitor.
    environment.GIT_CONFIG_COUNT = policy.gitInspection ? '2' : '1'
    environment.GIT_CONFIG_KEY_0 = 'core.fsmonitor'
    environment.GIT_CONFIG_VALUE_0 = 'false'
  }
  if (policy.gitInspection && scopedGit) {
    environment.GIT_CONFIG_KEY_1 = 'core.hooksPath'
    environment.GIT_CONFIG_VALUE_1 = 'NUL'
    if (policy.gitInspection === 'diff') {
      environment.MICO_CMD = command.replace(/\bdiff\b/, 'diff --no-ext-diff --no-textconv')
    }
  }
  return {
    containment: { type: 'processcontainer' },
    workingDirectory: root,
    // MXC redirects TEMP to a per-container path that may not exist yet.
    // Create it inside the sandbox before compilers and linkers need it.
    command: `"${shell}" ${utf8CmdArgs('if not exist "!TEMP!" md "!TEMP!" & ').join(' ')}`,
    timeoutMs,
    environment,
    inheritDefaultEnvironment: false,
    filesystem: {
      readwritePaths: writable,
      readonlyPaths: [...readable],
      deniedPaths
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    // Console programs like Node need Win32k for DLL initialization.
    ui: { disable: false, clipboard: 'none', allowInputInjection: false }
  }
}

function gitAccessHint(cwd: string, policy: MxcExecutionPolicy): string {
  const git = join(cwd, '.git')
  if (!existsSync(git)) {
    return 'MXC: This workspace has no .git directory. Open a repository or request git init in a writable workspace.\n'
  }
  if (!directGitPath(git, 'directory')) {
    return 'MXC: Git metadata is protected. Open a workspace with a regular .git directory at its root. Worktree pointers and junctions are unsupported.\n'
  }
  if (
    policy.gitInspection ||
    policy.mxcReadGitMetadata ||
    policy.gitWriteAccess === 'metadata' ||
    policy.gitWriteAccess === 'config' ||
    isPathCoveredByDeniedTargets(git, resolveDeniedReadTargets(policy.deniedReadPaths, cwd), true)
  ) {
    return 'MXC: Git metadata is protected. Check blocked paths, redirected Git files and isolated worker restrictions.\n'
  }
  return 'MXC: Git metadata is protected. Run git status or git diff separately with basic options. Other queries require Read Git metadata. Git writes require separate authorization in a writable workspace.\n'
}

async function runMxc(
  command: string,
  cwd: string,
  policy: MxcExecutionPolicy,
  options: BashExecOptions
): Promise<BashExecResult> {
  const { signal, timeoutMs, onStdout, onStderr } = options
  signal.throwIfAborted()
  const scratch = await mkdtemp(join(tmpdir(), 'mico-mxc-'))
  try {
    const request = await workspaceRequest(cwd, command, scratch, timeoutMs, policy)
    if (!supportsRequest(request))
      throw new Error('Microsoft MXC cannot enforce this workspace policy.')
    signal.throwIfAborted()
    const child = await windowsSdk().spawn(request, { telemetry: { enabled: false } })
    const stop = () => {
      try {
        child.kill()
      } catch {
        // The native handle may have already closed. wait() remains the settlement barrier.
      }
    }
    try {
      const stdout = child.standardOutput?.setEncoding('utf8').on('data', onStdout)
      let gitError = ''
      const stderr = child.standardError?.setEncoding('utf8').on('data', (text: string) => {
        if (gitError.length < 2048) gitError += text.slice(0, 2048 - gitError.length)
        onStderr(text)
      })
      const drained = Promise.allSettled(
        [stdout, stderr].flatMap((stream) => (stream ? [finished(stream, { cleanup: true })] : []))
      )
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      const result = await child.wait()
      signal.throwIfAborted()
      if (!result.timedOut) {
        for (const stream of await drained) {
          if (stream.status === 'rejected') throw stream.reason
        }
        if (/^fatal: error reading '[^\r\n]*[\\/]\.git'/im.test(gitError)) {
          onStderr(gitAccessHint(cwd, policy))
        }
      }
      return { exitCode: result.exitCode, timedOut: result.timedOut }
    } finally {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) {
        try {
          child.dispose()
        } catch {
          // Keep cancellation as the caller-visible outcome after native termination.
        }
      } else {
        child.dispose()
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

export { isMxcAvailable, resolveMxcGitFilesystemPlan, runMxc }
