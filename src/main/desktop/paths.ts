import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

type PathRegistry = Readonly<{
  userDataDir: string
  sessionsDb: string
  catalogDb: string
  providersDb: string
  memoryDir: string
  workspacesDir: string
  settingsFile: string
  networkFile: string
  appearanceFile: string
  ensureDir: (dirPath: string) => Promise<void>
}>

type PathRegistryOptions = Readonly<{
  mkdir?: (dirPath: string) => Promise<void>
}>

async function defaultMakeDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true })
}

function assertValidPath(value: string, label: string): void {
  if (value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${label} must be a non-empty path without NUL bytes.`)
  }
}

/**
 * Builds an immutable registry of canonical Mico desktop persistence paths
 * rooted at `userDataDir`, with deduplicated directory creation via `ensureDir`.
 */
function createPathRegistry(userDataDir: string, options: PathRegistryOptions = {}): PathRegistry {
  assertValidPath(userDataDir, 'userDataDir')
  const makeDir = options.mkdir ?? defaultMakeDir
  const ensured = new Map<string, Promise<void>>()

  const ensureDir = Object.freeze(async (dirPath: string): Promise<void> => {
    assertValidPath(dirPath, 'dirPath')
    const canonicalDir = resolve(dirPath)
    const pending = ensured.get(canonicalDir)
    if (pending) return pending
    const created = makeDir(canonicalDir).catch((error) => {
      ensured.delete(canonicalDir)
      throw error
    })
    ensured.set(canonicalDir, created)
    return created
  })

  return Object.freeze({
    userDataDir,
    sessionsDb: join(userDataDir, 'sessions.db'),
    catalogDb: join(userDataDir, 'catalog.db'),
    providersDb: join(userDataDir, 'providers.db'),
    memoryDir: join(userDataDir, 'memory'),
    workspacesDir: join(userDataDir, 'workspaces'),
    settingsFile: join(userDataDir, 'settings.json'),
    networkFile: join(userDataDir, 'network.json'),
    appearanceFile: join(userDataDir, 'preferences.json'),
    ensureDir
  })
}

export type { PathRegistry, PathRegistryOptions }
export { createPathRegistry }
