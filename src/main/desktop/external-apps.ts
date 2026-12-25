import { execFile, spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import type { ExternalAppDescriptor, ExternalAppId } from '@shared/ipc/schemas/external-apps'
import { shell } from 'electron'

const EXTERNAL_APPS_CACHE_TTL_MS = 30_000
const PROBE_TIMEOUT_MS = 1_500
const LAUNCH_TIMEOUT_MS = 5_000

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
  readonly homeDir?: string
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
  readonly openPath?: (fullPath: string) => Promise<string>
  readonly showItemInFolder?: (fullPath: string) => void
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

const MAC_APP_CANDIDATES: readonly MacAppCandidate[] = [
  {
    bundleFile: 'Ghostty.app',
    descriptor: { id: 'ghostty', name: 'Ghostty', category: 'terminal' }
  },
  {
    bundleFile: 'Warp.app',
    descriptor: { id: 'warp', name: 'Warp', category: 'terminal' }
  },
  {
    bundleFile: 'iTerm.app',
    descriptor: { id: 'iterm', name: 'iTerm', category: 'terminal' }
  },
  {
    bundleFile: 'WezTerm.app',
    descriptor: { id: 'wezterm', name: 'WezTerm', category: 'terminal' }
  },
  {
    bundleFile: 'kitty.app',
    descriptor: { id: 'kitty', name: 'kitty', category: 'terminal' }
  },
  {
    bundleFile: 'Cursor.app',
    descriptor: { id: 'cursor', name: 'Cursor', category: 'editor' }
  },
  {
    bundleFile: 'Visual Studio Code.app',
    descriptor: { id: 'vscode', name: 'VS Code', category: 'editor' }
  },
  {
    bundleFile: 'Visual Studio Code - Insiders.app',
    descriptor: { id: 'vscode-insiders', name: 'VS Code Insiders', category: 'editor' }
  },
  {
    bundleFile: 'Zed.app',
    descriptor: { id: 'zed', name: 'Zed', category: 'editor' }
  },
  {
    bundleFile: 'Windsurf.app',
    descriptor: { id: 'windsurf', name: 'Windsurf', category: 'editor' }
  }
]

const MAC_APP_LAUNCH_NAME = new Map<ExternalAppId, string>([
  ['terminal', 'Terminal'],
  ['iterm', 'iTerm'],
  ['ghostty', 'Ghostty'],
  ['warp', 'Warp'],
  ['wezterm', 'WezTerm'],
  ['kitty', 'kitty'],
  ['cursor', 'Cursor'],
  ['vscode', 'Visual Studio Code'],
  ['vscode-insiders', 'Visual Studio Code - Insiders'],
  ['zed', 'Zed'],
  ['windsurf', 'Windsurf']
])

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

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const upperTarget = targetKey.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase() === upperTarget) {
      return value
    }
  }
  return undefined
}

function windowsInstallPaths(
  env: NodeJS.ProcessEnv,
  localAppDataRelativePaths: readonly string[],
  programFilesRelativePaths: readonly string[] = []
): readonly string[] {
  const candidates: string[] = []
  const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
  if (localAppData) {
    for (const rel of localAppDataRelativePaths) {
      candidates.push(win32Path.join(localAppData, rel))
    }
  }
  const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles')
  if (programFiles) {
    for (const rel of programFilesRelativePaths) {
      candidates.push(win32Path.join(programFiles, rel))
    }
  }
  return candidates
}

const WINDOWS_APP_CANDIDATES: readonly WindowsAppCandidate[] = [
  {
    descriptor: { id: 'windows-terminal', name: 'Windows Terminal', category: 'terminal' },
    executables: ['wt.exe'],
    standardPaths: (env) => windowsInstallPaths(env, ['Microsoft\\WindowsApps\\wt.exe'])
  },
  {
    descriptor: { id: 'wezterm', name: 'WezTerm', category: 'terminal' },
    executables: ['wezterm.exe', 'wezterm'],
    standardPaths: (env) => windowsInstallPaths(env, [], ['WezTerm\\wezterm.exe'])
  },
  {
    descriptor: { id: 'cursor', name: 'Cursor', category: 'editor' },
    executables: ['cursor', 'Cursor.exe'],
    standardPaths: (env) =>
      windowsInstallPaths(env, ['Programs\\cursor\\Cursor.exe'], ['cursor\\Cursor.exe'])
  },
  {
    descriptor: { id: 'vscode', name: 'VS Code', category: 'editor' },
    executables: ['code', 'Code.exe'],
    standardPaths: (env) =>
      windowsInstallPaths(
        env,
        ['Programs\\Microsoft VS Code\\Code.exe'],
        ['Microsoft VS Code\\Code.exe']
      )
  },
  {
    descriptor: { id: 'vscode-insiders', name: 'VS Code Insiders', category: 'editor' },
    executables: ['code-insiders', 'Code - Insiders.exe'],
    standardPaths: (env) =>
      windowsInstallPaths(
        env,
        ['Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe'],
        ['Microsoft VS Code Insiders\\Code - Insiders.exe']
      )
  },
  {
    descriptor: { id: 'zed', name: 'Zed', category: 'editor' },
    executables: ['zed', 'zed.exe'],
    standardPaths: (env) => windowsInstallPaths(env, ['Programs\\Zed\\Zed.exe'])
  },
  {
    descriptor: { id: 'windsurf', name: 'Windsurf', category: 'editor' },
    executables: ['windsurf', 'Windsurf.exe'],
    standardPaths: (env) =>
      windowsInstallPaths(env, ['Programs\\Windsurf\\Windsurf.exe'], ['Windsurf\\Windsurf.exe'])
  }
]

const WINDOWS_EDITOR_FALLBACK_CLI = new Map<ExternalAppId, string>([
  ['cursor', 'cursor'],
  ['vscode', 'code'],
  ['vscode-insiders', 'code-insiders'],
  ['zed', 'zed'],
  ['windsurf', 'windsurf']
])

const LINUX_APP_CANDIDATES: readonly LinuxAppCandidate[] = [
  {
    descriptor: { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
    executables: ['ghostty']
  },
  {
    descriptor: { id: 'kitty', name: 'kitty', category: 'terminal' },
    executables: ['kitty']
  },
  {
    descriptor: { id: 'wezterm', name: 'WezTerm', category: 'terminal' },
    executables: ['wezterm']
  },
  {
    descriptor: { id: 'warp', name: 'Warp', category: 'terminal' },
    executables: ['warp-terminal']
  },
  {
    descriptor: { id: 'terminal', name: 'Terminal', category: 'terminal' },
    executables: ['gnome-terminal', 'konsole', 'x-terminal-emulator']
  },
  {
    descriptor: { id: 'cursor', name: 'Cursor', category: 'editor' },
    executables: ['cursor']
  },
  {
    descriptor: { id: 'vscode', name: 'VS Code', category: 'editor' },
    executables: ['code']
  },
  {
    descriptor: { id: 'vscode-insiders', name: 'VS Code Insiders', category: 'editor' },
    executables: ['code-insiders']
  },
  {
    descriptor: { id: 'zed', name: 'Zed', category: 'editor' },
    executables: ['zed', 'zeditor']
  },
  {
    descriptor: { id: 'windsurf', name: 'Windsurf', category: 'editor' },
    executables: ['windsurf']
  }
]

const LINUX_EDITOR_CLI = new Map<ExternalAppId, string>([
  ['cursor', 'cursor'],
  ['vscode', 'code'],
  ['vscode-insiders', 'code-insiders'],
  ['windsurf', 'windsurf']
])

function normalizePlatform(platform: NodeJS.Platform): ExternalAppPlatform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

function pathApiFor(platform: ExternalAppPlatform): PathHelpers {
  return platform === 'win32' ? win32Path : posixPath
}

function isPathWithinOrEqual(
  pathApi: PathHelpers,
  rootPath: string,
  candidatePath: string
): boolean {
  const rel = pathApi.relative(rootPath, candidatePath)
  if (rel === '') return true
  if (rel === '..') return false
  if (rel.startsWith(`..${pathApi.sep}`) || rel.startsWith('../')) return false
  if (pathApi.isAbsolute(rel)) return false
  return true
}

/**
 * Strips Electron-internal environment variables before spawning external user tools.
 */
function sanitizeExternalAppEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('ELECTRON_')) continue
    sanitized[key] = value
  }
  return sanitized
}

async function probeWithTimeout(
  probe: () => Promise<boolean>,
  timeoutMs: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<boolean>((resolvePromise) => {
    timer = setTimeout(() => {
      resolvePromise(false)
    }, timeoutMs)
  })
  const safeProbe = probe().catch(() => false)
  try {
    return await Promise.race([safeProbe, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function defaultPathExists(candidatePath: string): Promise<boolean> {
  try {
    await stat(candidatePath)
    return true
  } catch {
    return false
  }
}

async function defaultExecutableExists(
  candidatePath: string,
  platform: ExternalAppPlatform
): Promise<boolean> {
  try {
    const info = await stat(candidatePath)
    if (!info.isFile()) return false
    if (platform !== 'win32') {
      await access(candidatePath, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function createDefaultFindOnPath(
  platform: ExternalAppPlatform,
  env: NodeJS.ProcessEnv,
  pathExists: PathExistsProbe,
  useNativeExecutableCheck: boolean
): ExecutableProbe {
  const pathApi = pathApiFor(platform)
  const pathVar =
    platform === 'win32' ? (getEnvCaseInsensitive(env, 'PATH') ?? '') : (env.PATH ?? '')
  const delimiter = platform === 'win32' ? ';' : ':'
  const directories = pathVar
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter((entry) => entry.length > 0)
  const pathext =
    platform === 'win32'
      ? (getEnvCaseInsensitive(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim())
          .filter((ext) => ext.length > 0)
      : []

  const checkCandidate = useNativeExecutableCheck
    ? (candidate: string) => defaultExecutableExists(candidate, platform)
    : pathExists

  return async (executable: string): Promise<boolean> => {
    if (directories.length === 0 || executable.length === 0) return false
    const candidates: string[] = []
    const hasExtension = platform === 'win32' && pathApi.extname(executable).length > 0
    for (const dir of directories) {
      if (platform === 'win32' && !hasExtension) {
        for (const ext of pathext) {
          candidates.push(pathApi.join(dir, `${executable}${ext}`))
        }
      } else {
        candidates.push(pathApi.join(dir, executable))
      }
    }
    const matches = await Promise.all(
      candidates.map((candidate) =>
        probeWithTimeout(() => checkCandidate(candidate), PROBE_TIMEOUT_MS)
      )
    )
    return matches.some(Boolean)
  }
}

const DEFAULT_PATH_PROBE_KEY: PathExistsProbe = defaultPathExists
const DEFAULT_EXEC_PROBE_KEY: ExecutableProbe = async () => false

const externalAppsCache = new WeakMap<
  PathExistsProbe,
  WeakMap<ExecutableProbe, Map<string, ExternalAppsCacheEntry>>
>()

function getCacheStore(
  pathProbeKey: PathExistsProbe,
  execProbeKey: ExecutableProbe
): Map<string, ExternalAppsCacheEntry> {
  let byExec = externalAppsCache.get(pathProbeKey)
  if (!byExec) {
    byExec = new WeakMap<ExecutableProbe, Map<string, ExternalAppsCacheEntry>>()
    externalAppsCache.set(pathProbeKey, byExec)
  }
  let store = byExec.get(execProbeKey)
  if (!store) {
    store = new Map<string, ExternalAppsCacheEntry>()
    byExec.set(execProbeKey, store)
  }
  return store
}

function buildCacheKey(
  platform: ExternalAppPlatform,
  homeDir: string,
  env: NodeJS.ProcessEnv
): string {
  const pathVar =
    platform === 'win32' ? (getEnvCaseInsensitive(env, 'PATH') ?? '') : (env.PATH ?? '')
  const localAppData =
    platform === 'win32' ? (getEnvCaseInsensitive(env, 'LOCALAPPDATA') ?? '') : ''
  const programFiles =
    platform === 'win32' ? (getEnvCaseInsensitive(env, 'ProgramFiles') ?? '') : ''
  return `${platform}\0${homeDir}\0${pathVar}\0${localAppData}\0${programFiles}`
}

async function anyPathExists(
  candidates: readonly string[],
  pathExists: PathExistsProbe
): Promise<boolean> {
  if (candidates.length === 0) return false
  const results = await Promise.all(
    candidates.map((candidate) => probeWithTimeout(() => pathExists(candidate), PROBE_TIMEOUT_MS))
  )
  return results.some(Boolean)
}

async function anyExecutableFound(
  executables: readonly string[],
  findOnPath: ExecutableProbe
): Promise<boolean> {
  if (executables.length === 0) return false
  const results = await Promise.all(
    executables.map((executable) =>
      probeWithTimeout(() => findOnPath(executable), PROBE_TIMEOUT_MS)
    )
  )
  return results.some(Boolean)
}

async function detectDarwinApps(
  homeDir: string,
  pathExists: PathExistsProbe
): Promise<readonly ExternalAppDescriptor[]> {
  const probed = await Promise.all(
    MAC_APP_CANDIDATES.map(async (candidate) => {
      const paths = [`/Applications/${candidate.bundleFile}`]
      if (homeDir.length > 0) {
        paths.push(posixPath.join(homeDir, 'Applications', candidate.bundleFile))
      }
      const found = await anyPathExists(paths, pathExists)
      return found ? candidate.descriptor : null
    })
  )

  const terminals: ExternalAppDescriptor[] = [
    { id: 'terminal', name: 'Terminal', category: 'terminal' }
  ]
  const editors: ExternalAppDescriptor[] = []
  for (const descriptor of probed) {
    if (!descriptor) continue
    if (descriptor.category === 'terminal') terminals.push(descriptor)
    else editors.push(descriptor)
  }

  return [
    ...terminals,
    ...editors,
    { id: 'file-manager', name: 'Finder', category: 'file-manager' }
  ]
}

async function detectWindowsApps(
  env: NodeJS.ProcessEnv,
  pathExists: PathExistsProbe,
  findOnPath: ExecutableProbe
): Promise<readonly ExternalAppDescriptor[]> {
  const probed = await Promise.all(
    WINDOWS_APP_CANDIDATES.map(async (candidate) => {
      const [onPath, atStandardPath] = await Promise.all([
        anyExecutableFound(candidate.executables, findOnPath),
        anyPathExists(candidate.standardPaths(env), pathExists)
      ])
      return onPath || atStandardPath ? candidate.descriptor : null
    })
  )

  const terminals: ExternalAppDescriptor[] = [
    { id: 'powershell', name: 'PowerShell', category: 'terminal' }
  ]
  const editors: ExternalAppDescriptor[] = []
  for (const descriptor of probed) {
    if (!descriptor) continue
    if (descriptor.category === 'terminal') terminals.push(descriptor)
    else editors.push(descriptor)
  }

  return [
    ...terminals,
    ...editors,
    { id: 'file-manager', name: 'Explorer', category: 'file-manager' }
  ]
}

async function detectLinuxApps(
  findOnPath: ExecutableProbe
): Promise<readonly ExternalAppDescriptor[]> {
  const probed = await Promise.all(
    LINUX_APP_CANDIDATES.map(async (candidate) => {
      const found = await anyExecutableFound(candidate.executables, findOnPath)
      return found ? candidate.descriptor : null
    })
  )

  const terminals: ExternalAppDescriptor[] = []
  const editors: ExternalAppDescriptor[] = []
  for (const descriptor of probed) {
    if (!descriptor) continue
    if (descriptor.category === 'terminal') terminals.push(descriptor)
    else editors.push(descriptor)
  }

  return [...terminals, ...editors, { id: 'file-manager', name: 'Files', category: 'file-manager' }]
}

/**
 * Detects installed external terminals, editors, and the OS file manager.
 * Results are cached in memory for 30 seconds per prober/environment key.
 */
async function detectExternalApps(
  options: DetectExternalAppsOptions = {}
): Promise<readonly ExternalAppDescriptor[]> {
  const platform = normalizePlatform(options.platform ?? process.platform)
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const cacheTtlMs = options.cacheTtlMs ?? EXTERNAL_APPS_CACHE_TTL_MS
  const pathExists = options.pathExists ?? defaultPathExists
  const findOnPath =
    options.findOnPath ??
    createDefaultFindOnPath(platform, env, pathExists, options.pathExists === undefined)

  const pathProbeKey = options.pathExists ?? DEFAULT_PATH_PROBE_KEY
  const execProbeKey = options.findOnPath ?? DEFAULT_EXEC_PROBE_KEY
  const cacheStore = getCacheStore(pathProbeKey, execProbeKey)
  const cacheKey = buildCacheKey(platform, homeDir, env)

  if (!options.bypassCache) {
    const cached = cacheStore.get(cacheKey)
    if (cached && now() < cached.expiresAt) {
      return [...cached.apps]
    }
  }

  let detected: readonly ExternalAppDescriptor[]
  if (platform === 'darwin') {
    detected = await detectDarwinApps(homeDir, pathExists)
  } else if (platform === 'win32') {
    detected = await detectWindowsApps(env, pathExists, findOnPath)
  } else {
    detected = await detectLinuxApps(findOnPath)
  }

  cacheStore.set(cacheKey, {
    apps: [...detected],
    expiresAt: now() + cacheTtlMs
  })

  return [...detected]
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileInvocationOptions
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, [...args], options, (error) => {
      if (error) rejectPromise(error)
      else resolvePromise()
    })
  })
}

function defaultSpawnDetached(
  file: string,
  args: readonly string[],
  options: DetachedSpawnOptions
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, [...args], options)
    let settled = false
    const settle = (error?: Error): void => {
      if (settled) return
      settled = true
      if (error) rejectPromise(error)
      else resolvePromise()
    }
    child.once('error', (error) => {
      settle(error)
    })
    child.once('spawn', () => {
      child.unref()
      settle()
    })
  })
}

function resolveValidatedTargets(
  platform: ExternalAppPlatform,
  input: OpenExternalAppInput
): ResolvedExternalAppTarget {
  const pathApi = pathApiFor(platform)
  if (
    input.rootPath.length === 0 ||
    input.targetPath.length === 0 ||
    input.rootPath.includes('\0') ||
    input.targetPath.includes('\0')
  ) {
    throw new Error('External app target path is invalid.')
  }
  if (!pathApi.isAbsolute(input.rootPath) || !pathApi.isAbsolute(input.targetPath)) {
    throw new Error('External app paths must be absolute.')
  }
  if (!isPathWithinOrEqual(pathApi, input.rootPath, input.targetPath)) {
    throw new Error('External app target escapes workspace root.')
  }
  const targetDir = input.isFile ? pathApi.dirname(input.targetPath) : input.targetPath
  if (!isPathWithinOrEqual(pathApi, input.rootPath, targetDir)) {
    throw new Error('External app working directory escapes workspace root.')
  }
  return { targetPath: input.targetPath, targetDir }
}

async function resolveWindowsEditorExecutable(
  appId: ExternalAppId,
  env: NodeJS.ProcessEnv,
  pathExists: PathExistsProbe
): Promise<string | undefined> {
  const fallbackCli = WINDOWS_EDITOR_FALLBACK_CLI.get(appId)
  if (!fallbackCli) return undefined
  const candidate = WINDOWS_APP_CANDIDATES.find((entry) => entry.descriptor.id === appId)
  if (candidate) {
    for (const standardPath of candidate.standardPaths(env)) {
      if (await probeWithTimeout(() => pathExists(standardPath), PROBE_TIMEOUT_MS)) {
        return standardPath
      }
    }
  }
  return fallbackCli
}

async function openOnDarwin(
  appId: ExternalAppId,
  targetPath: string,
  targetDir: string,
  sanitizedEnv: NodeJS.ProcessEnv,
  runExecFile: NonNullable<ExternalAppRunnerDeps['execFile']>
): Promise<void> {
  const macAppName = MAC_APP_LAUNCH_NAME.get(appId)
  if (!macAppName) {
    throw new Error(`External app "${appId}" is not supported on darwin.`)
  }
  const launchTarget = TERMINAL_APP_IDS.has(appId) ? targetDir : targetPath
  await runExecFile('open', ['-a', macAppName, launchTarget], {
    env: sanitizedEnv,
    shell: false,
    timeout: LAUNCH_TIMEOUT_MS,
    windowsHide: true
  })
}

async function openOnWindows(
  appId: ExternalAppId,
  targetPath: string,
  targetDir: string,
  sanitizedEnv: NodeJS.ProcessEnv,
  runExecFile: NonNullable<ExternalAppRunnerDeps['execFile']>,
  runSpawnDetached: NonNullable<ExternalAppRunnerDeps['spawnDetached']>,
  pathExists: PathExistsProbe
): Promise<void> {
  if (appId === 'windows-terminal') {
    await runExecFile('wt.exe', ['-d', targetDir], {
      env: sanitizedEnv,
      shell: false,
      timeout: LAUNCH_TIMEOUT_MS,
      windowsHide: true
    })
    return
  }
  if (appId === 'powershell') {
    await runSpawnDetached('powershell.exe', ['-NoExit'], {
      cwd: targetDir,
      detached: true,
      env: sanitizedEnv,
      shell: false,
      stdio: 'ignore',
      windowsHide: false
    })
    return
  }
  if (appId === 'wezterm') {
    await runExecFile('wezterm', ['start', '--cwd', targetDir], {
      env: sanitizedEnv,
      shell: false,
      timeout: LAUNCH_TIMEOUT_MS,
      windowsHide: true
    })
    return
  }
  const editorExecutable = await resolveWindowsEditorExecutable(appId, sanitizedEnv, pathExists)
  if (!editorExecutable) {
    throw new Error(`External app "${appId}" is not supported on win32.`)
  }
  await runExecFile(editorExecutable, [targetPath], {
    env: sanitizedEnv,
    shell: false,
    timeout: LAUNCH_TIMEOUT_MS,
    windowsHide: true
  })
}

async function openOnLinux(
  appId: ExternalAppId,
  targetPath: string,
  targetDir: string,
  sanitizedEnv: NodeJS.ProcessEnv,
  runExecFile: NonNullable<ExternalAppRunnerDeps['execFile']>,
  runSpawnDetached: NonNullable<ExternalAppRunnerDeps['spawnDetached']>,
  findOnPath: ExecutableProbe
): Promise<void> {
  const spawnOptions: DetachedSpawnOptions = {
    cwd: targetDir,
    detached: true,
    env: sanitizedEnv,
    shell: false,
    stdio: 'ignore',
    windowsHide: false
  }
  const execOptions: ExecFileInvocationOptions = {
    env: sanitizedEnv,
    shell: false,
    timeout: LAUNCH_TIMEOUT_MS,
    windowsHide: true
  }

  if (appId === 'ghostty') {
    await runSpawnDetached('ghostty', [`--working-directory=${targetDir}`], spawnOptions)
    return
  }
  if (appId === 'kitty') {
    await runSpawnDetached('kitty', ['--directory', targetDir], spawnOptions)
    return
  }
  if (appId === 'wezterm') {
    await runSpawnDetached('wezterm', ['start', '--cwd', targetDir], spawnOptions)
    return
  }
  if (appId === 'warp') {
    await runSpawnDetached('warp-terminal', [targetDir], spawnOptions)
    return
  }
  if (appId === 'terminal') {
    if (await probeWithTimeout(() => findOnPath('gnome-terminal'), PROBE_TIMEOUT_MS)) {
      await runSpawnDetached('gnome-terminal', ['--working-directory', targetDir], spawnOptions)
      return
    }
    if (await probeWithTimeout(() => findOnPath('konsole'), PROBE_TIMEOUT_MS)) {
      await runSpawnDetached('konsole', ['--workdir', targetDir], spawnOptions)
      return
    }
    await runSpawnDetached('x-terminal-emulator', [], spawnOptions)
    return
  }
  if (appId === 'zed') {
    const hasZed = await probeWithTimeout(() => findOnPath('zed'), PROBE_TIMEOUT_MS)
    const command =
      !hasZed && (await probeWithTimeout(() => findOnPath('zeditor'), PROBE_TIMEOUT_MS))
        ? 'zeditor'
        : 'zed'
    await runExecFile(command, [targetPath], execOptions)
    return
  }
  const editorCli = LINUX_EDITOR_CLI.get(appId)
  if (!editorCli) {
    throw new Error(`External app "${appId}" is not supported on linux.`)
  }
  await runExecFile(editorCli, [targetPath], execOptions)
}

/**
 * Opens a workspace-contained directory or file in an external terminal, editor, or file manager
 * without invoking a shell or passing Electron-internal environment variables.
 */
async function openInExternalApp(
  input: OpenExternalAppInput,
  deps: ExternalAppRunnerDeps = {}
): Promise<void> {
  const platform = normalizePlatform(deps.platform ?? process.platform)
  const { targetPath, targetDir } = resolveValidatedTargets(platform, input)

  if (input.appId === 'file-manager') {
    if (input.isFile) {
      const revealFile = deps.showItemInFolder ?? ((fullPath) => shell.showItemInFolder(fullPath))
      revealFile(targetPath)
      return
    }
    const openDirectory = deps.openPath ?? ((fullPath) => shell.openPath(fullPath))
    const openError = await openDirectory(targetPath)
    if (openError) {
      throw new Error(`Unable to open workspace folder: ${openError}`)
    }
    return
  }

  const sanitizedEnv = sanitizeExternalAppEnv(deps.env ?? process.env)
  const runExecFile = deps.execFile ?? defaultExecFile
  const runSpawnDetached = deps.spawnDetached ?? defaultSpawnDetached
  const pathExists = deps.pathExists ?? defaultPathExists
  const findOnPath =
    deps.findOnPath ??
    createDefaultFindOnPath(platform, sanitizedEnv, pathExists, deps.pathExists === undefined)

  if (platform === 'darwin') {
    await openOnDarwin(input.appId, targetPath, targetDir, sanitizedEnv, runExecFile)
    return
  }
  if (platform === 'win32') {
    await openOnWindows(
      input.appId,
      targetPath,
      targetDir,
      sanitizedEnv,
      runExecFile,
      runSpawnDetached,
      pathExists
    )
    return
  }
  await openOnLinux(
    input.appId,
    targetPath,
    targetDir,
    sanitizedEnv,
    runExecFile,
    runSpawnDetached,
    findOnPath
  )
}

export type {
  DetachedSpawnOptions,
  DetectExternalAppsOptions,
  ExecFileInvocationOptions,
  ExternalAppPlatform,
  ExternalAppRunnerDeps,
  OpenExternalAppInput
}
export { detectExternalApps, EXTERNAL_APPS_CACHE_TTL_MS, openInExternalApp, sanitizeExternalAppEnv }
