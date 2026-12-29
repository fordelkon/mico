import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative } from 'node:path'
import { finished } from 'node:stream/promises'
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1'
import { utf8CmdArgs } from './cmd'
import { contains, resolveMxcTools } from './mxc-tools'
import {
  isPathCoveredByDeniedTargets,
  isTier0ProtectedFileName,
  PROTECTED_FILES,
  PROTECTED_SEGMENT_SEQUENCES,
  PROTECTED_SUBPATHS,
  resolveDefaultDeniedHostReadPaths,
  resolveDeniedReadTargets
} from './sandbox'
import type { BashExecOptions, BashExecResult, GitWriteScope } from './types'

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
  readonly mxcToolRoots?: readonly string[]
  readonly mxcReadGitMetadata?: boolean
  readonly deniedReadPaths?: readonly string[]
  readonly gitWriteAccess?: GitWriteScope
}

export interface MxcGitFilesystemPlan {
  readonly skipDenyGitRoot: boolean
  readonly addReadonlyGitRoot: boolean
  readonly extraDeniedPaths: readonly string[]
  readonly emptyGitTemplateDir: boolean
}

type DirectoryEntryLike = {
  readonly name: string
  isDirectory(): boolean
}

function resolveMxcGitFilesystemPlan(
  root: string,
  entries: readonly DirectoryEntryLike[],
  denied: ReadonlySet<string>,
  policy: Pick<MxcExecutionPolicy, 'readOnly' | 'mxcReadGitMetadata' | 'gitWriteAccess'>
): MxcGitFilesystemPlan {
  const git = join(root, '.git')
  const deniedList = [...denied]
  const hasDotGitEntry = entries.some((entry) => entry.name.toLowerCase() === '.git')
  // Never follow a linked worktree pointer or junction into another project.
  const hasRegularGitDir =
    entries.some((entry) => entry.name.toLowerCase() === '.git' && entry.isDirectory()) &&
    (() => {
      try {
        return relative(git, realpathSync.native(git)) === ''
      } catch {
        return false
      }
    })()

  const allowGitWrite =
    !policy.readOnly && (policy.gitWriteAccess === 'metadata' || policy.gitWriteAccess === 'config')
  const coveredByDenied = isPathCoveredByDeniedTargets(git, deniedList)

  if (allowGitWrite && hasRegularGitDir && !coveredByDenied) {
    const extraDeniedPaths = [join(git, 'hooks')]
    if (policy.gitWriteAccess === 'metadata') {
      extraDeniedPaths.push(
        join(git, 'config'),
        join(git, 'config.lock'),
        join(git, 'config.worktree'),
        join(git, 'info', 'attributes')
      )
    }
    return {
      skipDenyGitRoot: true,
      addReadonlyGitRoot: false,
      extraDeniedPaths,
      emptyGitTemplateDir: policy.gitWriteAccess === 'config'
    }
  }

  if (
    !policy.readOnly &&
    policy.gitWriteAccess === 'config' &&
    !hasDotGitEntry &&
    !coveredByDenied
  ) {
    return {
      skipDenyGitRoot: true,
      addReadonlyGitRoot: false,
      extraDeniedPaths: [],
      emptyGitTemplateDir: true
    }
  }

  const readGit =
    Boolean(policy.mxcReadGitMetadata) &&
    hasRegularGitDir &&
    !deniedList.some((path) => contains(path, git))
  if (readGit) {
    return {
      skipDenyGitRoot: true,
      addReadonlyGitRoot: true,
      extraDeniedPaths: [],
      emptyGitTemplateDir: false
    }
  }

  return {
    skipDenyGitRoot: false,
    addReadonlyGitRoot: false,
    extraDeniedPaths: [],
    emptyGitTemplateDir: false
  }
}

// PSEC accepts a missing leaf but rejects missing parent directories. Protect
// the first missing segment so the command cannot create the protected path.
function denyTarget(target: string): string {
  let current = target
  while (!existsSync(dirname(current))) {
    if (dirname(current) === current) throw new Error('Cannot resolve a denied Windows path.')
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
  const git = join(root, '.git')
  const gitPlan = resolveMxcGitFilesystemPlan(root, entries, denied, policy)
  for (const name of [...PROTECTED_SUBPATHS, ...PROTECTED_FILES]) {
    if (name !== '.git' || !gitPlan.skipDenyGitRoot) denied.add(join(root, name))
  }
  for (const extraDenied of gitPlan.extraDeniedPaths) denied.add(extraDenied)
  for (const parts of PROTECTED_SEGMENT_SEQUENCES) denied.add(join(root, ...parts))
  for (const { name } of entries) {
    if (isTier0ProtectedFileName(name)) denied.add(join(root, name))
  }
  const deniedPaths = [...new Set([...denied].map(denyTarget))]
  // Tool discovery must not add a writable project directory to the trusted PATH.
  const tools = await resolveMxcTools([...deniedPaths, root], process, policy.mxcToolRoots)
  const readable = new Set([windows, ...tools.readonlyPaths])
  if (gitPlan.addReadonlyGitRoot) readable.add(git)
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
  if (gitPlan.emptyGitTemplateDir) {
    environment.GIT_TEMPLATE_DIR = ''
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
          onStderr(
            !existsSync(join(cwd, '.git'))
              ? 'MXC: This workspace has no .git directory. Open a repository to use Git status or diff.\n'
              : 'MXC: Git metadata is protected. Check Read Git metadata and blocked paths. Only regular .git directories at the workspace root are supported.\n'
          )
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
