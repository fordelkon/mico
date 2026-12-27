import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { rgPath } from '@vscode/ripgrep'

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

async function versions(roots: string[], subpath: string, pattern: RegExp): Promise<string[]> {
  const result: string[] = []
  for (const root of roots) {
    const parent = join(root, subpath)
    if (!(await canonical(parent))) continue
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
    const names = entries.filter((item) => item.isDirectory() && pattern.test(item.name))
    names.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))
    for (const entry of names.slice(0, 24)) result.push(join(parent, entry.name))
  }
  return result
}

const nvmVersion = /^v\d+\.\d+\.\d+$/
const uvVersion = /^cpython-\d+\.\d+\.\d+-windows-[\w-]+$/
const rustChannel = /(?:stable|beta|nightly|\d+\.\d+(?:\.\d+)?)(?:-\d{4}-\d{2}-\d{2})?/
const jdkVersion = /^jdk-?\d[\w.+-]*$/i

// A Windows NVM link is only a hint. Never grant the link, its siblings,
// or targets outside the manager's own version directories.
async function nodeRoots(host: NodeJS.ProcessEnv, execPath: string, path: string[]) {
  const nvm = host.NVM_HOME ?? (host.LOCALAPPDATA && join(host.LOCALAPPDATA, 'nvm'))
  const managed = (root: string) =>
    localPath(nvm) && relative(nvm, dirname(root)) === '' && nvmVersion.test(basename(root))
  const roots: string[] = []
  const candidates = path.filter((dir) => basename(dir).toLowerCase() === 'nodejs' || managed(dir))
  if (localPath(host.NVM_SYMLINK)) candidates.unshift(host.NVM_SYMLINK)
  for (const candidate of candidates.slice(0, 16)) {
    const root = await realpath(candidate).catch(() => undefined)
    if (!localPath(root)) continue
    const standalone = relative(candidate, root) === '' && basename(root).toLowerCase() === 'nodejs'
    if (standalone || managed(root)) roots.push(root)
  }
  // The desktop runs Electron, whose directory must not become a grant.
  if (basename(execPath).toLowerCase() === 'node.exe') {
    const node = await realpath(execPath).catch(() => undefined)
    if (node) roots.push(dirname(node))
  }
  if (localPath(nvm)) roots.push(...(await versions([nvm], '', nvmVersion)))
  return roots
}

type Installation = { name: string; root: string; bin: string }

/** Pair each active executable directory with its own read-only installation.
 * Settings may also enumerate alternatives without mounting them. */
export async function resolveMxcTools(
  denied: readonly string[],
  { env: host, execPath }: Pick<NodeJS.Process, 'env' | 'execPath'>,
  toolRoots: readonly string[] = [],
  enumerate = false
) {
  const installations: Installation[] = []
  const paths = new Set<string>()
  const readonlyPaths = new Set<string>()
  const env: Record<string, string> = {}
  const home = localPath(host.USERPROFILE) ? host.USERPROFILE : homedir()
  const blocked = (root: string) => denied.some((path) => contains(path, root))
  const allowed = (root: string) =>
    localPath(root) &&
    resolve(root) !== parse(resolve(root)).root &&
    !contains(root, home) &&
    // A more specific MXC rule wins over an ancestor deny.
    !blocked(root)

  async function available(root: string, executable: string) {
    const binary = join(root, executable)
    return allowed(root) && !blocked(binary) && (await installed(binary))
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

  async function select(
    name: string,
    executable: string,
    candidates: (string | undefined)[],
    variable?: string,
    validate?: (root: string) => Promise<boolean>
  ) {
    const seen = new Set<string>()
    let selected: string | undefined
    const limit = installations.length + (enumerate ? 12 : 1)
    for (const candidate of candidates) {
      if (!localPath(candidate)) continue
      const root = resolve(candidate)
      const key = root.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (!(await available(root, executable)) || (validate && !(await validate(root)))) continue
      installations.push({ name, root, bin: dirname(join(root, executable)) })
      if (!selected) {
        selected = root
        mount(root, executable)
        if (variable) env[variable] = root
      }
      if (installations.length >= limit) break
    }
    return selected
  }

  await select('node', 'node.exe', [
    ...configured,
    ...(await nodeRoots(host, execPath, path)),
    ...standard('nodejs')
  ])
  await select('git', 'cmd/git.exe', [
    ...configured,
    ...fromPath(/^(?:Portable)?Git$/i, /^(?:cmd|bin)$/i),
    ...standard('Git')
  ])
  await select(
    'go',
    'bin/go.exe',
    [...configured, host.GOROOT, ...fromPath(/^go(?:\d+[\d.]*)?$/i, /^bin$/i), ...standard('Go')],
    'GOROOT'
  )
  await select(
    'dotnet',
    'dotnet.exe',
    [...configured, host.DOTNET_ROOT, ...fromPath(/^dotnet$/i), ...standard('dotnet')],
    'DOTNET_ROOT'
  )
  await select(
    'java',
    'bin/java.exe',
    [
      ...configured,
      host.JAVA_HOME,
      ...fromPath(jdkVersion, /^bin$/i),
      ...(await versions(programs, 'Java', jdkVersion)),
      ...(await versions(programs, 'Eclipse Adoptium', jdkVersion))
    ],
    'JAVA_HOME'
  )
  await select('cmake', 'bin/cmake.exe', [
    ...configured,
    ...fromPath(/^cmake$/i, /^bin$/i),
    ...standard('CMake')
  ])
  await select('pwsh', 'pwsh.exe', [...configured, ...standard('PowerShell/7')])

  const uv = [
    host.UV_PYTHON_INSTALL_DIR,
    localPath(host.APPDATA) ? join(host.APPDATA, 'uv/python') : undefined
  ].filter(localPath)
  await select('python', 'python.exe', [
    ...configured,
    ...fromPath(/^Python\d{2,3}$/i),
    ...fromPath(uvVersion),
    ...(await versions(uv, '', uvVersion)),
    ...(await versions(programs, 'Python', /^Python\d+$/i))
  ])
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
  rustRoots.push(...(await versions([...configured, ...homes], 'toolchains', managedRust)))
  const rust = await select(
    'rust',
    'bin/cargo.exe',
    rustRoots,
    undefined,
    async (root) =>
      (await available(root, 'bin/rustc.exe')) &&
      (await canonical(join(root, 'lib/rustlib', target, 'lib')))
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
      if (allowed(sdk) && (await installed(join(sdk, 'um', arch, 'kernel32.lib')))) {
        readonlyPaths.add(sdk)
        env.LIB = [env.LIB, join(sdk, 'um', arch), join(sdk, 'ucrt', arch)]
          .filter(Boolean)
          .join(';')
        break
      }
    }
  }
  return { paths, readonlyPaths, env, installations }
}
