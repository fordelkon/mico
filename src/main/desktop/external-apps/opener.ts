import type { ExternalAppId } from '@shared/ipc/schemas/external-apps'
import { shell } from 'electron'

import { LINUX_EDITOR_CLI } from './detect-linux'
import { MAC_APP_LAUNCH_NAME, TERMINAL_APP_IDS } from './detect-macos'
import { resolveWindowsEditorExecutable } from './detect-win32'
import {
  createDefaultFindOnPath,
  defaultExecFile,
  defaultPathExists,
  defaultSpawnDetached,
  isPathWithinOrEqual,
  normalizePlatform,
  pathApiFor,
  probeWithTimeout,
  sanitizeExternalAppEnv
} from './probes'
import {
  type DetachedSpawnOptions,
  type ExecFileInvocationOptions,
  type ExecutableProbe,
  type ExternalAppPlatform,
  type ExternalAppRunnerDeps,
  LAUNCH_TIMEOUT_MS,
  type OpenExternalAppInput,
  type PathExistsProbe,
  PROBE_TIMEOUT_MS,
  type ResolvedExternalAppTarget
} from './types'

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

export { openInExternalApp }
