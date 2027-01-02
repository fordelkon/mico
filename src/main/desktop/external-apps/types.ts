import type { ExternalAppDescriptor, ExternalAppId } from '@shared/ipc/schemas/external-apps'

const EXTERNAL_APPS_CACHE_TTL_MS = 30_000
const PROBE_TIMEOUT_MS = 1_500
const LAUNCH_TIMEOUT_MS = 5_000

const TERMINAL_APP_IDS: ReadonlySet<ExternalAppId> = new Set([
  'terminal',
  'iterm',
  'ghostty',
  'warp',
  'wezterm',
  'kitty',
  'windows-terminal',
  'powershell'
])

type ExternalAppPlatform = 'darwin' | 'win32' | 'linux'
type PathExistsProbe = (candidatePath: string) => Promise<boolean>
type ExecutableProbe = (executable: string) => Promise<boolean>

type PathHelpers = {
  readonly dirname: (p: string) => string
  readonly extname: (p: string) => string
  readonly isAbsolute: (p: string) => boolean
  readonly join: (...paths: string[]) => string
  readonly relative: (from: string, to: string) => string
  readonly sep: string
}

type ResolvedExternalAppTarget = {
  readonly targetPath: string
  readonly targetDir: string
}

type ExecFileInvocationOptions = {
  readonly cwd?: string
  readonly env: NodeJS.ProcessEnv
  readonly shell: false
  readonly timeout: number
  readonly windowsHide: boolean
}

type DetachedSpawnOptions = {
  readonly cwd?: string
  readonly detached: true
  readonly env: NodeJS.ProcessEnv
  readonly shell: false
  readonly stdio: 'ignore'
  readonly windowsHide: boolean
}

type DetectExternalAppsOptions = {
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly pathExists?: PathExistsProbe
  readonly findOnPath?: ExecutableProbe
  readonly now?: () => number
  readonly cacheTtlMs?: number
  readonly bypassCache?: boolean
}

type OpenExternalAppInput = {
  readonly rootPath: string
  readonly targetPath: string
  readonly isFile: boolean
  readonly appId: ExternalAppId
}

type ExternalAppRunnerDeps = {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: ExecFileInvocationOptions
  ) => Promise<void>
  readonly spawnDetached?: (
    file: string,
    args: readonly string[],
    options: DetachedSpawnOptions
  ) => Promise<void>
  readonly openPath: (fullPath: string) => Promise<string>
  readonly showItemInFolder: (fullPath: string) => void
  readonly pathExists?: PathExistsProbe
  readonly findOnPath?: ExecutableProbe
}

type ExternalAppsCacheEntry = {
  readonly apps: readonly ExternalAppDescriptor[]
  readonly expiresAt: number
}

type MacAppCandidate = {
  readonly bundleFile: string
  readonly descriptor: ExternalAppDescriptor
}

type WindowsAppCandidate = {
  readonly descriptor: ExternalAppDescriptor
  readonly executables: readonly string[]
  readonly standardPaths: (env: NodeJS.ProcessEnv) => readonly string[]
}

type LinuxAppCandidate = {
  readonly descriptor: ExternalAppDescriptor
  readonly executables: readonly string[]
}

export type {
  DetachedSpawnOptions,
  DetectExternalAppsOptions,
  ExecFileInvocationOptions,
  ExecutableProbe,
  ExternalAppPlatform,
  ExternalAppRunnerDeps,
  ExternalAppsCacheEntry,
  LinuxAppCandidate,
  MacAppCandidate,
  OpenExternalAppInput,
  PathExistsProbe,
  PathHelpers,
  ResolvedExternalAppTarget,
  WindowsAppCandidate
}
export { EXTERNAL_APPS_CACHE_TTL_MS, LAUNCH_TIMEOUT_MS, PROBE_TIMEOUT_MS, TERMINAL_APP_IDS }
