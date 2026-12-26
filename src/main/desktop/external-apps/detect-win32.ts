import { win32 as win32Path } from 'node:path'

import type { ExternalAppDescriptor, ExternalAppId } from '@shared/ipc/schemas/external-apps'

import {
  anyExecutableFound,
  anyPathExists,
  getEnvCaseInsensitive,
  probeWithTimeout
} from './probes'
import {
  type ExecutableProbe,
  type PathExistsProbe,
  PROBE_TIMEOUT_MS,
  type WindowsAppCandidate
} from './types'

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

export { detectWindowsApps, resolveWindowsEditorExecutable }
