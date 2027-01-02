import { join } from 'node:path'

type PathRegistry = Readonly<{
  userDataDir: string
  sessionsDb: string
  catalogDb: string
  providersDb: string
  memoryDir: string
  memoryDb: string
  settingsFile: string
  networkFile: string
  appearanceFile: string
  tasksFile: string
  secretsFile: string
}>

function assertValidPath(value: string, label: string): void {
  if (value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${label} must be a non-empty path without NUL bytes.`)
  }
}

/**
 * Builds an immutable registry of canonical Mico desktop persistence paths
 * rooted at `userDataDir`.
 */
function createPathRegistry(userDataDir: string): PathRegistry {
  assertValidPath(userDataDir, 'userDataDir')
  const memoryDir = join(userDataDir, 'memory')
  return Object.freeze({
    userDataDir,
    sessionsDb: join(userDataDir, 'sessions.db'),
    catalogDb: join(userDataDir, 'catalog.db'),
    providersDb: join(userDataDir, 'providers.db'),
    memoryDir,
    memoryDb: join(memoryDir, 'memory.db'),
    settingsFile: join(userDataDir, 'settings.json'),
    networkFile: join(userDataDir, 'network.json'),
    appearanceFile: join(userDataDir, 'preferences.json'),
    tasksFile: join(userDataDir, 'tasks.json'),
    secretsFile: join(userDataDir, 'secrets.json')
  })
}

export type { PathRegistry }
export { createPathRegistry }
