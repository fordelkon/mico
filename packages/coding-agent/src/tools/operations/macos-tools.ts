import { constants } from 'node:fs'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { toolCandidates } from './toolchain-candidates'

type MacTool = { name: string; root: string; bin: string }

type WatchedPathStamp = {
  readonly path: string
  readonly stamp: string
}

type CachedMacToolScan = {
  readonly bins: readonly string[]
  readonly installations: readonly MacTool[]
  readonly stamps: readonly WatchedPathStamp[]
  readonly expiresAt: number
}

const SYSTEM_BINS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
const MAX_PATH_DIRS = 64
const MAX_VERSIONS = 12
const MAX_RESOLVED_TOOL_CACHE_ENTRIES = 32
const RESOLVED_TOOL_CACHE_TTL_MS = 30_000
const resolvedToolCache = new Map<string, CachedMacToolScan>()
const tools = {
  node: ['node'],
  python: ['python3', 'python'],
  rust: ['rustc', 'cargo'],
  git: ['git'],
  go: ['go'],
  java: ['java'],
  dotnet: ['dotnet'],
  cmake: ['cmake'],
  uv: ['uv'],
  bun: ['bun']
}
const binaries = new Set(Object.values(tools).flat())

function absolute(path: string | undefined): path is string {
  return Boolean(path && isAbsolute(path) && !path.includes(delimiter) && !/[\0\r\n]/.test(path))
}

function outside(path: string, cwd: string): boolean {
  const rel = relative(cwd, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

// Read a bounded, numeric NVM default. Never evaluate aliases or source a shell profile.
async function nvmDefault(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile() || info.size > 128) return undefined
  const text = await readFile(path, 'utf8').catch(() => '')
  return /^v?(\d+(?:\.\d+){0,2})$/.exec(text.trim())?.[1]
}

async function capturePathStamp(target: string): Promise<WatchedPathStamp> {
  try {
    const info = await lstat(target, { bigint: true })
    if (info.isSymbolicLink()) {
      const linkTarget = await realpath(target).catch(() => '')
      const targetInfo = linkTarget
        ? await stat(linkTarget, { bigint: true }).catch(() => undefined)
        : undefined
      const targetPart = targetInfo
        ? `${targetInfo.dev}:${targetInfo.ino}:${targetInfo.mode}:${targetInfo.size}:${targetInfo.ctimeNs}:${targetInfo.mtimeNs}`
        : 'MISSING'
      return {
        path: target,
        stamp: `L:${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}->${linkTarget}:${targetPart}`
      }
    }
    return {
      path: target,
      stamp: `F:${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`
    }
  } catch {
    return { path: target, stamp: 'ENOENT' }
  }
}

async function validateWatchedStamps(stamps: readonly WatchedPathStamp[]): Promise<boolean> {
  const checks = await Promise.all(
    stamps.map(async (entry) => (await capturePathStamp(entry.path)).stamp === entry.stamp)
  )
  return checks.every(Boolean)
}

export function clearMacToolsCache(): void {
  resolvedToolCache.clear()
}

async function scanMacTools(
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  preferredBins: readonly string[] = [],
  denied: readonly string[] = [],
  refresh = false,
  preCanonicalCwd = false
) {
  const home = absolute(env.HOME) ? env.HOME : homedir()
  const nvm = absolute(env.NVM_DIR) ? env.NVM_DIR : join(home, '.nvm')
  const rustup = absolute(env.RUSTUP_HOME) ? env.RUSTUP_HOME : join(home, '.rustup')
  const uv = absolute(env.UV_PYTHON_INSTALL_DIR)
    ? env.UV_PYTHON_INSTALL_DIR
    : join(home, '.local/share/uv/python')
  const pyenv = absolute(env.PYENV_ROOT) ? env.PYENV_ROOT : join(home, '.pyenv')
  const workspace = cwd ? (preCanonicalCwd ? cwd : await realpath(cwd).catch(() => cwd)) : undefined
  const excluded = workspace ? [...denied, workspace] : denied
  const allowed = (path: string) => excluded.every((root) => outside(path, root))

  const cacheKey = JSON.stringify([
    home,
    nvm,
    rustup,
    uv,
    pyenv,
    env.PATH ?? '',
    env.JAVA_HOME ?? '',
    env.GOROOT ?? '',
    env.CARGO_HOME ?? '',
    env.VOLTA_HOME ?? '',
    env.DOTNET_ROOT ?? '',
    env.NVM_BIN ?? '',
    workspace ?? '',
    preferredBins,
    denied
  ])

  if (refresh) {
    resolvedToolCache.delete(cacheKey)
  } else {
    const cached = resolvedToolCache.get(cacheKey)
    if (
      cached !== undefined &&
      cached.expiresAt > performance.now() &&
      (await validateWatchedStamps(cached.stamps))
    ) {
      resolvedToolCache.delete(cacheKey)
      resolvedToolCache.set(cacheKey, cached)
      return {
        bins: [...cached.bins],
        installations: [...cached.installations]
      }
    }
  }

  const watchedPaths = new Set<string>()

  async function eligible(path: string) {
    if (!absolute(path) || !allowed(path)) return false
    const resolved = await realpath(path).catch(() => undefined)
    return resolved !== undefined && allowed(resolved)
  }

  async function versions(root: string, pattern: RegExp, preferred?: string) {
    watchedPaths.add(root)
    if (!(await eligible(root))) return []
    const entries = await toolCandidates(root, refresh)
    if (!entries) return []
    const names = entries.filter((name) => pattern.test(name))
    const matches = (name: string) =>
      Boolean(preferred && (name === preferred || name.startsWith(preferred + '.')))
    names.sort(
      (a, b) =>
        Number(matches(b)) - Number(matches(a)) || b.localeCompare(a, 'en', { numeric: true })
    )
    return names.slice(0, MAX_VERSIONS).map((name) => join(root, name, 'bin'))
  }

  const alias = join(nvm, 'alias/default')
  watchedPaths.add(alias)
  const version = (await eligible(alias)) ? await nvmDefault(alias) : undefined
  const [nodes, pythons, managed, compilers] = await Promise.all([
    versions(join(nvm, 'versions/node'), /^v\d+(\.\d+){0,2}$/, version ? 'v' + version : undefined),
    versions(uv, /^cpython-[\d.]+-macos-(aarch64|x86_64)-none$/),
    versions(join(pyenv, 'versions'), /^\d+(\.\d+){1,2}$/),
    versions(
      join(rustup, 'toolchains'),
      /^(stable|beta|nightly|[\d.]+)-(aarch64|x86_64)-apple-darwin$/
    )
  ])

  const inherited = new Set((env.PATH ?? '').split(delimiter, MAX_PATH_DIRS).filter(absolute))
  if (!inherited.size) SYSTEM_BINS.forEach((path) => inherited.add(path))
  // Finder often supplies only system directories. Prefer real installations
  // over Apple's java and python3 launchers in that case.
  const minimal = [...inherited].every((bin) => SYSTEM_BINS.includes(bin))
  const candidates = new Set([
    ...(minimal ? [] : inherited),
    ...[env.JAVA_HOME, env.GOROOT, env.CARGO_HOME, env.VOLTA_HOME]
      .filter(absolute)
      .map((root) => join(root, 'bin')),
    ...[env.DOTNET_ROOT, env.NVM_BIN].filter(absolute),
    ...nodes,
    join(home, 'Library/Application Support/fnm/aliases/default/bin'),
    join(home, '.local/share/fnm/aliases/default/bin'),
    join(home, '.volta/bin'),
    join(home, '.asdf/shims'),
    join(home, '.local/share/mise/shims'),
    join(pyenv, 'shims'),
    join(home, '.cargo/bin'),
    join(home, 'go/bin'),
    join(home, '.local/bin'),
    join(home, '.bun/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/local/go/bin',
    ...pythons,
    ...managed,
    ...compilers,
    ...inherited
  ])
  for (const bin of candidates) watchedPaths.add(bin)

  // If a directory is searchable but cannot be listed, probe each known file.
  const found = await Promise.all(
    [...candidates].map(async (bin) => {
      if (!(await eligible(bin))) return undefined
      const names = await toolCandidates(bin, refresh, binaries)
      if (!names && !(await stat(bin).catch(() => undefined))?.isDirectory()) return undefined
      let restricted = false
      const matchedBinaries: string[] = []
      const matches = await Promise.all(
        Object.entries(tools).map(async ([name, files]) => {
          if (bin === '/usr/bin' && (name === 'java' || name === 'python')) return undefined
          let installed = false
          for (const file of files) {
            if (names && !names.includes(file)) continue
            const binary = join(bin, file)
            if (names) watchedPaths.add(binary)
            try {
              await access(binary, constants.X_OK)
              if (!(await stat(binary)).isFile()) continue
              if (!(await eligible(binary))) {
                restricted = true
              } else {
                installed = true
                matchedBinaries.push(binary)
              }
            } catch {
              // An absent or non-executable file is not a candidate.
            }
          }
          return installed ? { name, root: dirname(bin), bin } : undefined
        })
      )
      for (const binary of matchedBinaries) watchedPaths.add(binary)
      if (restricted) return undefined
      const entries = matches.filter((tool) => tool !== undefined)
      return inherited.has(bin) || entries.length ? { bin, entries } : undefined
    })
  )
  const available = new Map(
    found.filter((item) => item !== undefined).map(({ bin, entries }) => [bin, entries])
  )
  // A preference can only reorder detected installations, never contribute another path.
  const priority = preferredBins.filter((bin) => available.get(bin)?.length)
  const bins = [...new Set([...priority, ...available.keys()])]
  const installations = bins.flatMap((bin) => available.get(bin) ?? [])

  const stamps = await Promise.all([...watchedPaths].map(capturePathStamp))
  resolvedToolCache.delete(cacheKey)
  if (resolvedToolCache.size >= MAX_RESOLVED_TOOL_CACHE_ENTRIES) {
    const oldest = resolvedToolCache.keys().next()
    if (!oldest.done) resolvedToolCache.delete(oldest.value)
  }
  resolvedToolCache.set(cacheKey, {
    bins,
    installations,
    stamps,
    expiresAt: performance.now() + RESOLVED_TOOL_CACHE_TTL_MS
  })

  return { bins, installations }
}

export async function discoverMacTools(
  env: NodeJS.ProcessEnv,
  cwd?: string,
  preferredBins?: readonly string[],
  denied?: readonly string[]
): Promise<MacTool[]> {
  return (await scanMacTools(env, cwd, preferredBins, denied, true)).installations
}

export async function macToolPath(
  env: NodeJS.ProcessEnv,
  cwd: string,
  preferredBins?: readonly string[],
  denied?: readonly string[],
  preCanonicalCwd = false
): Promise<string> {
  const { bins } = await scanMacTools(env, cwd, preferredBins, denied, false, preCanonicalCwd)
  // Empty PATH components resolve against cwd. Never restore excluded system bins.
  return bins.join(delimiter) || '/dev/null'
}
