import { lstat, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { rgPath } from '@vscode/ripgrep'
import { toolCandidates } from './toolchain-candidates'

type WatchedMxcPathStamp = {
  readonly path: string
  readonly stamp: string
}

type Installation = { name: string; root: string; bin: string }

type CachedMxcToolResolution = {
  readonly paths: readonly string[]
  readonly readonlyPaths: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly installations: readonly Installation[]
  readonly stamps: readonly WatchedMxcPathStamp[]
  readonly expiresAt: number
}

const MAX_RESOLVED_MXC_CACHE_ENTRIES = 32
const RESOLVED_MXC_CACHE_TTL_MS = 30_000
const resolvedMxcToolCache = new Map<string, CachedMxcToolResolution>()

async function captureMxcPathStamp(target: string): Promise<WatchedMxcPathStamp> {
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

async function validateMxcWatchedStamps(stamps: readonly WatchedMxcPathStamp[]): Promise<boolean> {
  const checks = await Promise.all(
    stamps.map(async (entry) => (await captureMxcPathStamp(entry.path)).stamp === entry.stamp)
  )
  return checks.every(Boolean)
}

export function clearMxcToolsCache(): void {
  resolvedMxcToolCache.clear()
}

export function contains(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function localPath(path: string | undefined): path is string {
  if (!path || !isAbsolute(path) || /[;"\0\r\n]/.test(path)) return false
  return process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path)
}

// Do not follow a redirected installation or a shim into a different grant.
async function canonical(path: string): Promise<boolean> {
  const resolved = await realpath(path).catch(() => undefined)
  return resolved !== undefined && relative(path, resolved) === ''
}

async function installed(path: string): Promise<boolean> {
  return (
    (await canonical(path)) &&
    (await stat(path).then(
      (file) => file.isFile(),
      () => false
    ))
  )
}

const nvmVersion = /^v\d+\.\d+\.\d+$/
const uvVersion = /^cpython-\d+\.\d+\.\d+-windows-[\w-]+$/
const rustChannel = /(?:stable|beta|nightly|\d+\.\d+(?:\.\d+)?)(?:-\d{4}-\d{2}-\d{2})?/
const jdkVersion = /^jdk-?\d[\w.+-]*$/i

// A Windows NVM link is only a hint. Never grant the link, its siblings,
// or targets outside the manager's own version directories.
async function nodeRoots(
  host: NodeJS.ProcessEnv,
  execPath: string,
  path: string[],
  watchedPaths: Set<string>
) {
  const nvm = host.NVM_HOME ?? (host.LOCALAPPDATA && join(host.LOCALAPPDATA, 'nvm'))
  if (localPath(nvm)) watchedPaths.add(nvm)
  const managed = (root: string) =>
    localPath(nvm) && relative(nvm, dirname(root)) === '' && nvmVersion.test(basename(root))
  const roots: string[] = []
  const candidates = path.filter((dir) => basename(dir).toLowerCase() === 'nodejs' || managed(dir))
  if (localPath(host.NVM_SYMLINK)) candidates.unshift(host.NVM_SYMLINK)
  for (const candidate of candidates.slice(0, 16)) {
    watchedPaths.add(candidate)
    const root = await realpath(candidate).catch(() => undefined)
    if (!localPath(root)) continue
    watchedPaths.add(root)
    const standalone = relative(candidate, root) === '' && basename(root).toLowerCase() === 'nodejs'
    if (standalone || managed(root)) roots.push(root)
  }
  // The desktop runs Electron, whose directory must not become a grant.
  if (basename(execPath).toLowerCase() === 'node.exe') {
    watchedPaths.add(execPath)
    const node = await realpath(execPath).catch(() => undefined)
    if (node) roots.push(dirname(node))
  }
  return { roots, nvm }
}

/** Pair each active executable directory with its own read-only installation.
 * Settings may also enumerate alternatives without mounting them. */
export async function resolveMxcTools(
  denied: readonly string[],
  { env: host, execPath }: Pick<NodeJS.Process, 'env' | 'execPath'>,
  toolRoots: readonly string[] = [],
  enumerate = false
) {
  const home = localPath(host.USERPROFILE) ? host.USERPROFILE : homedir()
  const cacheKey = JSON.stringify([
    execPath,
    home,
    host.PATH ?? host.Path ?? '',
    host.NVM_HOME ?? '',
    host.NVM_SYMLINK ?? '',
    host.UV_PYTHON_INSTALL_DIR ?? '',
    host.APPDATA ?? '',
    host.LOCALAPPDATA ?? '',
    host.ProgramFiles ?? '',
    host['ProgramFiles(x86)'] ?? '',
    host.GOROOT ?? '',
    host.DOTNET_ROOT ?? '',
    host.JAVA_HOME ?? '',
    host.RUSTUP_HOME ?? '',
    host.RUSTUP_TOOLCHAIN ?? '',
    host.VCToolsInstallDir ?? '',
    host.WindowsSdkDir ?? '',
    toolRoots,
    denied
  ])

  if (enumerate) {
    resolvedMxcToolCache.delete(cacheKey)
  } else {
    const cached = resolvedMxcToolCache.get(cacheKey)
    if (
      cached !== undefined &&
      cached.expiresAt > performance.now() &&
      (await validateMxcWatchedStamps(cached.stamps))
    ) {
      resolvedMxcToolCache.delete(cacheKey)
      resolvedMxcToolCache.set(cacheKey, cached)
      return {
        paths: new Set(cached.paths),
        readonlyPaths: new Set(cached.readonlyPaths),
        env: { ...cached.env },
        installations: [...cached.installations]
      }
    }
  }

  const watchedPaths = new Set<string>()
  const installations: Installation[] = []
  const paths = new Set<string>()
  const readonlyPaths = new Set<string>()
  const env: Record<string, string> = {}
  const blocked = (root: string) => denied.some((path) => contains(path, root))
  const allowed = (root: string) =>
    localPath(root) &&
    resolve(root) !== parse(resolve(root)).root &&
    !contains(root, home) &&
    // A more specific MXC rule wins over an ancestor deny.
    !blocked(root)

  async function available(root: string, executable: string) {
    const binary = join(root, executable)
    watchedPaths.add(root)
    watchedPaths.add(binary)
    return allowed(root) && !blocked(binary) && (await installed(binary))
  }

  async function versions(roots: string[], subpath: string, pattern: RegExp) {
    const result: string[] = []
    for (const root of roots) {
      const parent = join(root, subpath)
      watchedPaths.add(parent)
      if (blocked(parent) || !(await canonical(parent))) continue
      const entries = await toolCandidates(parent, enumerate)
      if (!entries) continue
      const names = entries.filter((name) => pattern.test(name))
      names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      for (const name of names.slice(0, 24)) result.push(join(parent, name))
    }
    return result
  }

  function mount(root: string, executable: string) {
    readonlyPaths.add(root)
    paths.add(dirname(join(root, executable)))
  }

  const configured = toolRoots
    .slice(0, 12)
    .filter(localPath)
    .map((path) => resolve(path))
    .filter(allowed)
  const programs = [host.ProgramFiles, host['ProgramFiles(x86)']].filter(localPath)
  if (localPath(host.LOCALAPPDATA)) programs.push(join(host.LOCALAPPDATA, 'Programs'))
  const standard = (folder: string) => programs.map((base) => join(base, folder))
  const path = (host.PATH ?? host.Path ?? '').split(';', 128).filter(localPath).filter(allowed)
  // Only recognize dedicated product layouts. Never mount shared bin folders,
  // package-manager shims or the entire host search path.
  const fromPath = (pattern: RegExp, subdir?: RegExp) =>
    path
      .filter((dir) => !subdir || subdir.test(basename(dir)))
      .map((dir) => (subdir ? dirname(dir) : dir))
      .filter((root) => pattern.test(basename(root)))
      .slice(0, 16)

  // A configured or active installation usually makes the version tree irrelevant.
  async function discover(
    name: string,
    executable: string,
    candidates: (string | undefined)[],
    variable?: string,
    fallback?: () => Promise<string[]>,
    validate?: (root: string) => Promise<boolean>
  ) {
    const seen = new Set<string>()
    const matches: Installation[] = []
    const limit = enumerate ? 12 : 1
    async function check(roots: (string | undefined)[]) {
      for (const candidate of roots) {
        if (!localPath(candidate)) continue
        const root = resolve(candidate)
        const key = root.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        if (!(await available(root, executable)) || (validate && !(await validate(root)))) continue
        matches.push({ name, root, bin: dirname(join(root, executable)) })
        if (matches.length >= limit) break
      }
    }
    await check(candidates)
    if (fallback && matches.length < limit) await check(await fallback())
    return { matches, executable, variable }
  }

  function select({ matches, executable, variable }: Awaited<ReturnType<typeof discover>>) {
    installations.push(...matches)
    const root = matches[0]?.root
    if (root) {
      mount(root, executable)
      if (variable) env[variable] = root
    }
    return root
  }

  const node = await nodeRoots(host, execPath, path, watchedPaths)
  const nvm = node.nvm
  const uv = [
    host.UV_PYTHON_INSTALL_DIR,
    localPath(host.APPDATA) ? join(host.APPDATA, 'uv/python') : undefined
  ].filter(localPath)
  // Probe independent tools concurrently, then apply grants in fixed PATH order.
  const results = await Promise.all([
    discover('node', 'node.exe', [...configured, ...node.roots], undefined, async () => [
      ...(localPath(nvm) ? await versions([nvm], '', nvmVersion) : []),
      ...standard('nodejs')
    ]),
    discover('git', 'cmd/git.exe', [
      ...configured,
      ...fromPath(/^(?:Portable)?Git$/i, /^(?:cmd|bin)$/i),
      ...standard('Git')
    ]),
    discover(
      'go',
      'bin/go.exe',
      [...configured, host.GOROOT, ...fromPath(/^go(?:\d+[\d.]*)?$/i, /^bin$/i), ...standard('Go')],
      'GOROOT'
    ),
    discover(
      'dotnet',
      'dotnet.exe',
      [...configured, host.DOTNET_ROOT, ...fromPath(/^dotnet$/i), ...standard('dotnet')],
      'DOTNET_ROOT'
    ),
    discover(
      'java',
      'bin/java.exe',
      [...configured, host.JAVA_HOME, ...fromPath(jdkVersion, /^bin$/i)],
      'JAVA_HOME',
      async () => [
        ...(await versions(programs, 'Java', jdkVersion)),
        ...(await versions(programs, 'Eclipse Adoptium', jdkVersion))
      ]
    ),
    discover('cmake', 'bin/cmake.exe', [
      ...configured,
      ...fromPath(/^cmake$/i, /^bin$/i),
      ...standard('CMake')
    ]),
    discover('pwsh', 'pwsh.exe', [...configured, ...standard('PowerShell/7')]),
    discover(
      'python',
      'python.exe',
      [...configured, ...fromPath(/^Python\d{2,3}$/i), ...fromPath(uvVersion)],
      undefined,
      async () => [
        ...(await versions(uv, '', uvVersion)),
        ...(await versions(programs, 'Python', /^Python\d+$/i))
      ]
    )
  ])
  for (const result of results) select(result)
  const rg = rgPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  if (await available(dirname(rg), 'rg.exe')) mount(dirname(rg), 'rg.exe')

  // Both cargo.exe and rustc.exe can be rustup proxies. Require a matching
  // standard library tree before granting the compiler directory.
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const target = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'
  const stable = (root: string) => join(root, 'toolchains', 'stable-' + target)
  const rustRoots = configured.flatMap((root) => [root, stable(root)])
  const homes = [host.RUSTUP_HOME, join(home, '.rustup')].filter(localPath)
  const managedRust = new RegExp('^' + rustChannel.source + '-' + target + '$')
  const hint = host.RUSTUP_TOOLCHAIN
  if (hint) {
    const version = hint.endsWith('-' + target) ? hint : hint + '-' + target
    if (managedRust.test(version)) {
      for (const root of homes) rustRoots.push(join(root, 'toolchains', version))
    }
  }
  rustRoots.push(...fromPath(managedRust, /^bin$/i), ...homes.map(stable))
  const rust = select(
    await discover(
      'rust',
      'bin/cargo.exe',
      rustRoots,
      undefined,
      () => versions([...configured, ...homes], 'toolchains', managedRust),
      async (root) => {
        const stdlib = join(root, 'lib/rustlib', target, 'lib')
        watchedPaths.add(stdlib)
        return (await available(root, 'bin/rustc.exe')) && (await canonical(stdlib))
      }
    )
  )
  if (rust) {
    // A Rust build needs the native linker, CRT and Windows import libraries.
    const years = await versions(programs, 'Microsoft Visual Studio', /^\d+$/)
    const editions = await versions(years, '', /^(BuildTools|Community|Professional|Enterprise)$/i)
    const compilers = await versions(editions, 'VC/Tools/MSVC', /^[\d.]+$/)
    if (localPath(host.VCToolsInstallDir)) compilers.unshift(host.VCToolsInstallDir)
    for (const vc of [...configured, ...compilers]) {
      const linker = join('bin', 'Host' + arch, arch, 'link.exe')
      if (await available(vc, linker)) {
        mount(vc, linker)
        env.LIB = join(vc, 'lib', arch)
        break
      }
    }
    const kits = standard('Windows Kits/10')
    if (localPath(host.WindowsSdkDir)) kits.unshift(host.WindowsSdkDir)
    for (const sdk of await versions([...configured, ...kits], 'Lib', /^[\d.]+$/)) {
      const kernel32 = join(sdk, 'um', arch, 'kernel32.lib')
      watchedPaths.add(sdk)
      watchedPaths.add(kernel32)
      if (allowed(sdk) && (await installed(kernel32))) {
        readonlyPaths.add(sdk)
        env.LIB = [env.LIB, join(sdk, 'um', arch), join(sdk, 'ucrt', arch)]
          .filter(Boolean)
          .join(';')
        break
      }
    }
  }
  if (!enumerate) {
    const stamps = await Promise.all([...watchedPaths].map(captureMxcPathStamp))
    resolvedMxcToolCache.delete(cacheKey)
    if (resolvedMxcToolCache.size >= MAX_RESOLVED_MXC_CACHE_ENTRIES) {
      const oldest = resolvedMxcToolCache.keys().next()
      if (!oldest.done) resolvedMxcToolCache.delete(oldest.value)
    }
    resolvedMxcToolCache.set(cacheKey, {
      paths: [...paths],
      readonlyPaths: [...readonlyPaths],
      env: { ...env },
      installations: [...installations],
      stamps,
      expiresAt: performance.now() + RESOLVED_MXC_CACHE_TTL_MS
    })
  }
  return { paths, readonlyPaths, env, installations }
}
