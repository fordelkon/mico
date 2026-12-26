import type { ExternalAppDescriptor, ExternalAppId } from '@shared/ipc/schemas/external-apps'

import { anyExecutableFound } from './probes'
import type { ExecutableProbe, LinuxAppCandidate } from './types'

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

export { detectLinuxApps, LINUX_EDITOR_CLI }
