import { homedir } from 'node:os'

import type { ExternalAppDescriptor } from '@shared/ipc/schemas/external-apps'

import { detectLinuxApps } from './detect-linux'
import { detectDarwinApps } from './detect-macos'
import { detectWindowsApps } from './detect-win32'
import { openInExternalApp } from './opener'
import {
  createDefaultFindOnPath,
  defaultPathExists,
  getEnvCaseInsensitive,
  normalizePlatform,
  sanitizeExternalAppEnv
} from './probes'
import {
  type DetachedSpawnOptions,
  type DetectExternalAppsOptions,
  EXTERNAL_APPS_CACHE_TTL_MS,
  type ExecFileInvocationOptions,
  type ExecutableProbe,
  type ExternalAppPlatform,
  type ExternalAppRunnerDeps,
  type ExternalAppsCacheEntry,
  type OpenExternalAppInput,
  type PathExistsProbe
} from './types'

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

export type {
  DetachedSpawnOptions,
  DetectExternalAppsOptions,
  ExecFileInvocationOptions,
  ExternalAppPlatform,
  ExternalAppRunnerDeps,
  OpenExternalAppInput
}
export { detectExternalApps, EXTERNAL_APPS_CACHE_TTL_MS, openInExternalApp, sanitizeExternalAppEnv }
