import { execFile, spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import {
  type DetachedSpawnOptions,
  type ExecFileInvocationOptions,
  type ExecutableProbe,
  type ExternalAppPlatform,
  type PathExistsProbe,
  type PathHelpers,
  PROBE_TIMEOUT_MS
} from './types'

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const upperTarget = targetKey.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase() === upperTarget) {
      return value
    }
  }
  return undefined
}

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

export {
  anyExecutableFound,
  anyPathExists,
  createDefaultFindOnPath,
  defaultExecFile,
  defaultPathExists,
  defaultSpawnDetached,
  getEnvCaseInsensitive,
  isPathWithinOrEqual,
  normalizePlatform,
  pathApiFor,
  probeWithTimeout,
  sanitizeExternalAppEnv
}
