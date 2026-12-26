import { posix as posixPath } from 'node:path'

import type { ExternalAppDescriptor, ExternalAppId } from '@shared/ipc/schemas/external-apps'

import { anyPathExists } from './probes'
import type { MacAppCandidate, PathExistsProbe } from './types'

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

export { detectDarwinApps, MAC_APP_LAUNCH_NAME, TERMINAL_APP_IDS }
