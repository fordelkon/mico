import { WorkspaceExternalAppsSchema } from '@shared/ipc/schemas/external-apps'
import { describe, expect, it, vi } from 'vitest'

import { stripElectronEnv } from '../env'
import {
  type DetachedSpawnOptions,
  detectExternalApps,
  EXTERNAL_APPS_CACHE_TTL_MS,
  type ExecFileInvocationOptions,
  openInExternalApp
} from './index'

const noopFileManagerDeps = {
  openPath: async (): Promise<string> => '',
  showItemInFolder: (): void => undefined
}

describe('external-apps detection', () => {
  it('user lists external apps on macOS when apps exist in system and user folders, then built-ins and installed apps appear once', async () => {
    const installed = new Set([
      '/Applications/Ghostty.app',
      '/Applications/Cursor.app',
      '/Applications/Visual Studio Code.app',
      '/Applications/Windsurf.app',
      '/Users/dev/Applications/iTerm.app',
      '/Users/dev/Applications/Zed.app',
      '/Users/dev/Applications/Cursor.app'
    ])
    const pathExists = vi.fn<(candidatePath: string) => Promise<boolean>>(async (candidate) =>
      installed.has(candidate)
    )

    const apps = await detectExternalApps({
      platform: 'darwin',
      homeDir: '/Users/dev',
      pathExists
    })

    expect(WorkspaceExternalAppsSchema.parse({ apps })).toEqual({
      apps: [
        { id: 'terminal', name: 'Terminal', category: 'terminal' },
        { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
        { id: 'iterm', name: 'iTerm', category: 'terminal' },
        { id: 'cursor', name: 'Cursor', category: 'editor' },
        { id: 'vscode', name: 'VS Code', category: 'editor' },
        { id: 'zed', name: 'Zed', category: 'editor' },
        { id: 'windsurf', name: 'Windsurf', category: 'editor' },
        { id: 'file-manager', name: 'Finder', category: 'file-manager' }
      ]
    })
  })

  it('user lists external apps on Windows when apps exist on PATH or LocalAppData, then defaults and installed apps appear', async () => {
    const onPath = new Set(['wt.exe', 'cursor'])
    const onDisk = new Set([
      'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'
    ])
    const findOnPath = vi.fn<(executable: string) => Promise<boolean>>(async (cmd) =>
      onPath.has(cmd)
    )
    const pathExists = vi.fn<(candidatePath: string) => Promise<boolean>>(async (candidate) =>
      onDisk.has(candidate)
    )

    const apps = await detectExternalApps({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', PATH: '' },
      findOnPath,
      pathExists
    })

    expect(apps).toEqual([
      { id: 'powershell', name: 'PowerShell', category: 'terminal' },
      { id: 'windows-terminal', name: 'Windows Terminal', category: 'terminal' },
      { id: 'cursor', name: 'Cursor', category: 'editor' },
      { id: 'vscode', name: 'VS Code', category: 'editor' },
      { id: 'file-manager', name: 'Explorer', category: 'file-manager' }
    ])
  })

  it('user lists external apps on Linux when terminals and editors are on PATH, then Files and detected apps appear', async () => {
    const onPath = new Set([
      'ghostty',
      'kitty',
      'wezterm',
      'warp-terminal',
      'gnome-terminal',
      'cursor',
      'code',
      'zed'
    ])
    const findOnPath = vi.fn<(executable: string) => Promise<boolean>>(async (cmd) =>
      onPath.has(cmd)
    )

    const apps = await detectExternalApps({
      platform: 'linux',
      findOnPath
    })

    expect(apps).toEqual([
      { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
      { id: 'kitty', name: 'kitty', category: 'terminal' },
      { id: 'wezterm', name: 'WezTerm', category: 'terminal' },
      { id: 'warp', name: 'Warp', category: 'terminal' },
      { id: 'terminal', name: 'Terminal', category: 'terminal' },
      { id: 'cursor', name: 'Cursor', category: 'editor' },
      { id: 'vscode', name: 'VS Code', category: 'editor' },
      { id: 'zed', name: 'Zed', category: 'editor' },
      { id: 'file-manager', name: 'Files', category: 'file-manager' }
    ])
  })

  it('user requests external apps repeatedly when within 30 seconds, then cached results reuse probes until TTL expires', async () => {
    let clock = 1_000
    let ghosttyInstalled = false
    const pathExists = vi.fn<(candidatePath: string) => Promise<boolean>>(
      async (candidate) => ghosttyInstalled && candidate === '/Applications/Ghostty.app'
    )

    const first = await detectExternalApps({
      platform: 'darwin',
      homeDir: '/Users/dev',
      pathExists,
      now: () => clock
    })
    const callsAfterFirst = pathExists.mock.calls.length
    expect(first.map((entry) => entry.id)).toEqual(['terminal', 'file-manager'])

    ghosttyInstalled = true
    clock += EXTERNAL_APPS_CACHE_TTL_MS - 1
    const second = await detectExternalApps({
      platform: 'darwin',
      homeDir: '/Users/dev',
      pathExists,
      now: () => clock
    })
    expect(pathExists.mock.calls.length).toBe(callsAfterFirst)
    expect(second.map((entry) => entry.id)).toEqual(['terminal', 'file-manager'])

    clock += 1
    const third = await detectExternalApps({
      platform: 'darwin',
      homeDir: '/Users/dev',
      pathExists,
      now: () => clock
    })
    expect(pathExists.mock.calls.length).toBeGreaterThan(callsAfterFirst)
    expect(third.map((entry) => entry.id)).toEqual(['terminal', 'ghostty', 'file-manager'])
  })
})

describe('external-apps launching', () => {
  it('user opens an external app when Electron env flags are set, then ELECTRON_* variables are stripped from child env', async () => {
    const rawEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/dev',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      electron_no_asar: '1'
    }
    const cleaned = stripElectronEnv(rawEnv)
    expect(cleaned).toEqual({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/dev'
    })

    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)

    await openInExternalApp(
      {
        rootPath: '/Users/dev/project',
        targetPath: '/Users/dev/project',
        isFile: false,
        appId: 'terminal'
      },
      { ...noopFileManagerDeps, platform: 'darwin', env: rawEnv, execFile }
    )

    expect(execFile).toHaveBeenCalledOnce()
    const [, , options] = execFile.mock.calls[0]
    expect(options.shell).toBe(false)
    expect(options.env).toEqual({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/dev'
    })
  })

  it('user opens a macOS terminal when targeting a file or root, then open -a launches the containing folder', async () => {
    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)

    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo/src/index.ts',
        isFile: true,
        appId: 'ghostty'
      },
      { ...noopFileManagerDeps, platform: 'darwin', execFile }
    )
    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo',
        isFile: false,
        appId: 'terminal'
      },
      { ...noopFileManagerDeps, platform: 'darwin', execFile }
    )

    expect(execFile).toHaveBeenNthCalledWith(
      1,
      'open',
      ['-a', 'Ghostty', '/Users/dev/repo/src'],
      expect.objectContaining({ shell: false })
    )
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      'open',
      ['-a', 'Terminal', '/Users/dev/repo'],
      expect.objectContaining({ shell: false })
    )
  })

  it('user opens a macOS editor when targeting a file or root, then open -a passes the exact target path', async () => {
    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)

    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo/src/index.ts',
        isFile: true,
        appId: 'vscode'
      },
      { ...noopFileManagerDeps, platform: 'darwin', execFile }
    )
    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo',
        isFile: false,
        appId: 'cursor'
      },
      { ...noopFileManagerDeps, platform: 'darwin', execFile }
    )

    expect(execFile).toHaveBeenNthCalledWith(
      1,
      'open',
      ['-a', 'Visual Studio Code', '/Users/dev/repo/src/index.ts'],
      expect.objectContaining({ shell: false })
    )
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      'open',
      ['-a', 'Cursor', '/Users/dev/repo'],
      expect.objectContaining({ shell: false })
    )
  })

  it('user opens Windows apps when launching terminals and editors, then wt.exe PowerShell and editors run without a shell', async () => {
    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)
    const spawnDetached = vi.fn<
      (file: string, args: readonly string[], options: DetachedSpawnOptions) => Promise<void>
    >(async () => undefined)
    const codeExe = 'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'
    const pathExists = vi.fn<(candidatePath: string) => Promise<boolean>>(
      async (candidate) => candidate === codeExe
    )
    const env: NodeJS.ProcessEnv = {
      LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
      ELECTRON_RUN_AS_NODE: '1'
    }

    await openInExternalApp(
      {
        rootPath: 'C:\\dev\\repo',
        targetPath: 'C:\\dev\\repo\\src\\app.ts',
        isFile: true,
        appId: 'windows-terminal'
      },
      { ...noopFileManagerDeps, platform: 'win32', env, execFile, spawnDetached, pathExists }
    )
    await openInExternalApp(
      {
        rootPath: 'C:\\dev\\repo',
        targetPath: 'C:\\dev\\repo\\src\\app.ts',
        isFile: true,
        appId: 'powershell'
      },
      { ...noopFileManagerDeps, platform: 'win32', env, execFile, spawnDetached, pathExists }
    )
    await openInExternalApp(
      {
        rootPath: 'C:\\dev\\repo',
        targetPath: 'C:\\dev\\repo\\src\\app.ts',
        isFile: true,
        appId: 'vscode'
      },
      { ...noopFileManagerDeps, platform: 'win32', env, execFile, spawnDetached, pathExists }
    )
    await openInExternalApp(
      {
        rootPath: 'C:\\dev\\repo',
        targetPath: 'C:\\dev\\repo',
        isFile: false,
        appId: 'cursor'
      },
      { ...noopFileManagerDeps, platform: 'win32', env, execFile, spawnDetached, pathExists }
    )

    expect(execFile).toHaveBeenNthCalledWith(
      1,
      'wt.exe',
      ['-d', 'C:\\dev\\repo\\src'],
      expect.objectContaining({ shell: false })
    )
    expect(spawnDetached).toHaveBeenCalledWith(
      'powershell.exe',
      ['-NoExit'],
      expect.objectContaining({
        cwd: 'C:\\dev\\repo\\src',
        detached: true,
        shell: false,
        stdio: 'ignore',
        windowsHide: false
      })
    )
    expect(spawnDetached.mock.calls[0][2].env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      codeExe,
      ['C:\\dev\\repo\\src\\app.ts'],
      expect.objectContaining({ shell: false })
    )
    expect(execFile).toHaveBeenNthCalledWith(
      3,
      'cursor',
      ['C:\\dev\\repo'],
      expect.objectContaining({ shell: false })
    )
  })

  it('user opens Linux apps when launching terminals and editors, then working directories and files pass without a shell', async () => {
    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)
    const spawnDetached = vi.fn<
      (file: string, args: readonly string[], options: DetachedSpawnOptions) => Promise<void>
    >(async () => undefined)
    const findOnPath = vi.fn<(executable: string) => Promise<boolean>>(async (cmd) => cmd === 'zed')

    await openInExternalApp(
      {
        rootPath: '/home/dev/repo',
        targetPath: '/home/dev/repo/src/main.ts',
        isFile: true,
        appId: 'ghostty'
      },
      { ...noopFileManagerDeps, platform: 'linux', execFile, spawnDetached, findOnPath }
    )
    await openInExternalApp(
      {
        rootPath: '/home/dev/repo',
        targetPath: '/home/dev/repo/src/main.ts',
        isFile: true,
        appId: 'kitty'
      },
      { ...noopFileManagerDeps, platform: 'linux', execFile, spawnDetached, findOnPath }
    )
    await openInExternalApp(
      {
        rootPath: '/home/dev/repo',
        targetPath: '/home/dev/repo/src/main.ts',
        isFile: true,
        appId: 'wezterm'
      },
      { ...noopFileManagerDeps, platform: 'linux', execFile, spawnDetached, findOnPath }
    )
    await openInExternalApp(
      {
        rootPath: '/home/dev/repo',
        targetPath: '/home/dev/repo',
        isFile: false,
        appId: 'terminal'
      },
      { ...noopFileManagerDeps, platform: 'linux', execFile, spawnDetached, findOnPath }
    )
    await openInExternalApp(
      {
        rootPath: '/home/dev/repo',
        targetPath: '/home/dev/repo/src/main.ts',
        isFile: true,
        appId: 'zed'
      },
      { ...noopFileManagerDeps, platform: 'linux', execFile, spawnDetached, findOnPath }
    )

    expect(spawnDetached).toHaveBeenNthCalledWith(
      1,
      'ghostty',
      ['--working-directory=/home/dev/repo/src'],
      expect.objectContaining({ cwd: '/home/dev/repo/src', shell: false, detached: true })
    )
    expect(spawnDetached).toHaveBeenNthCalledWith(
      2,
      'kitty',
      ['--directory', '/home/dev/repo/src'],
      expect.objectContaining({ cwd: '/home/dev/repo/src', shell: false, detached: true })
    )
    expect(spawnDetached).toHaveBeenNthCalledWith(
      3,
      'wezterm',
      ['start', '--cwd', '/home/dev/repo/src'],
      expect.objectContaining({ cwd: '/home/dev/repo/src', shell: false, detached: true })
    )
    expect(spawnDetached).toHaveBeenNthCalledWith(
      4,
      'x-terminal-emulator',
      [],
      expect.objectContaining({ cwd: '/home/dev/repo', shell: false, detached: true })
    )
    expect(execFile).toHaveBeenCalledWith(
      'zed',
      ['/home/dev/repo/src/main.ts'],
      expect.objectContaining({ shell: false })
    )
  })

  it('user opens the file manager when targeting a file or folder, then files reveal in folder and roots open directly', async () => {
    const openPath = vi.fn<(fullPath: string) => Promise<string>>(async () => '')
    const showItemInFolder = vi.fn<(fullPath: string) => void>()

    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo/src/app.ts',
        isFile: true,
        appId: 'file-manager'
      },
      { platform: 'darwin', openPath, showItemInFolder }
    )
    expect(showItemInFolder).toHaveBeenCalledWith('/Users/dev/repo/src/app.ts')
    expect(openPath).not.toHaveBeenCalled()

    await openInExternalApp(
      {
        rootPath: '/Users/dev/repo',
        targetPath: '/Users/dev/repo',
        isFile: false,
        appId: 'file-manager'
      },
      { platform: 'darwin', openPath, showItemInFolder }
    )
    expect(openPath).toHaveBeenCalledWith('/Users/dev/repo')
    expect(showItemInFolder).toHaveBeenCalledTimes(1)

    openPath.mockResolvedValueOnce('Folder missing')
    await expect(
      openInExternalApp(
        {
          rootPath: '/Users/dev/repo',
          targetPath: '/Users/dev/repo',
          isFile: false,
          appId: 'file-manager'
        },
        { platform: 'darwin', openPath, showItemInFolder }
      )
    ).rejects.toThrow('Unable to open workspace folder: Folder missing')
  })

  it('user invokes external launch when target escapes root or app is unsupported on platform, then launch is rejected', async () => {
    const execFile = vi.fn<
      (file: string, args: readonly string[], options: ExecFileInvocationOptions) => Promise<void>
    >(async () => undefined)

    await expect(
      openInExternalApp(
        {
          rootPath: '/Users/dev/repo',
          targetPath: '/etc/passwd',
          isFile: true,
          appId: 'vscode'
        },
        { ...noopFileManagerDeps, platform: 'darwin', execFile }
      )
    ).rejects.toThrow('escapes workspace root')

    await expect(
      openInExternalApp(
        {
          rootPath: '/Users/dev/repo',
          targetPath: '/Users/dev/repo',
          isFile: true,
          appId: 'terminal'
        },
        { ...noopFileManagerDeps, platform: 'darwin', execFile }
      )
    ).rejects.toThrow('escapes workspace root')

    await expect(
      openInExternalApp(
        {
          rootPath: '/Users/dev/repo',
          targetPath: '/Users/dev/repo',
          isFile: false,
          appId: 'windows-terminal'
        },
        { ...noopFileManagerDeps, platform: 'darwin', execFile }
      )
    ).rejects.toThrow('not supported on darwin')

    expect(execFile).not.toHaveBeenCalled()
  })
})
