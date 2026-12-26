import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { rgPath } from '@vscode/ripgrep'

function contains(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function localPath(path: string | undefined): path is string {
  if (!path || !isAbsolute(path) || /[;"]/.test(path)) return false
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
    for (const entry of names) result.push(join(parent, entry.name))
  }
  return result
}

// Electron's directory is the app. Accept a dedicated nodejs installation,
// or NVM's active link only when its target is a version directly under NVM.
async function resolveNodeRoot(
  execPath: string,
  host: NodeJS.ProcessEnv
): Promise<string | undefined> {
  if (basename(execPath).toLowerCase() === 'node.exe') {
    const node = await realpath(execPath).catch(() => undefined)
    if (node) return dirname(node)
  }
  const nvm = host.NVM_HOME ?? (host.LOCALAPPDATA && join(host.LOCALAPPDATA, 'nvm'))
  const candidates = (host.PATH ?? '')
    .split(';')
    .filter((dir) => basename(dir).toLowerCase() === 'nodejs')
  if (host.NVM_SYMLINK) candidates.unshift(host.NVM_SYMLINK)
  for (const candidate of candidates.filter(localPath)) {
    const root = await realpath(candidate).catch(() => undefined)
    if (!root || !localPath(root)) continue
    const standalone = relative(candidate, root) === '' && basename(root).toLowerCase() === 'nodejs'
    const managed =
      localPath(nvm) &&
      relative(nvm, dirname(root)) === '' &&
      /^v\d+\.\d+\.\d+$/.test(basename(root))
    if ((standalone || managed) && (await installed(join(root, 'node.exe')))) return root
  }
  return undefined
}

/** Pair each PATH entry with a read-only grant for its own runtime and dependencies. */
export async function resolveMxcTools(
  denied: readonly string[],
  { env: host, execPath }: Pick<NodeJS.Process, 'env' | 'execPath'>
) {
  const paths = new Set<string>()
  const readonlyPaths = new Set<string>()
  const env: Record<string, string> = {}
  const home = localPath(host.USERPROFILE) ? host.USERPROFILE : homedir()
  const allowed = (root: string) =>
    localPath(root) &&
    root !== parse(root).root &&
    !contains(root, home) &&
    // A more specific MXC rule wins over an ancestor deny.
    !denied.some((path) => contains(path, root))

  async function add(root: string, executable: string): Promise<boolean> {
    const binary = join(root, executable)
    if (!allowed(root) || !(await installed(binary))) return false
    readonlyPaths.add(root)
    paths.add(dirname(binary))
    return true
  }

  const node = await resolveNodeRoot(execPath, host)
  let hasNode = node ? await add(node, 'node.exe') : false

  const programs = [host.ProgramFiles, host['ProgramFiles(x86)']].filter(localPath)
  const local = host.LOCALAPPDATA
  if (localPath(local)) programs.push(join(local, 'Programs'))
  for (const base of programs) {
    await add(join(base, 'Git'), 'cmd/git.exe')
    if (!hasNode) hasNode = await add(join(base, 'nodejs'), 'node.exe')
    await add(join(base, 'Go'), 'bin/go.exe')
    await add(join(base, 'dotnet'), 'dotnet.exe')
    await add(join(base, 'CMake'), 'bin/cmake.exe')
    await add(join(base, 'PowerShell', '7'), 'pwsh.exe')
  }

  // uv's .local/bin launcher needs the actual interpreter. Avoid exposing other
  // per-user shims, shell profiles or package manager credentials.
  const pythonRoots = await versions(programs, 'Python', /^Python\d+$/i)
  const roaming = host.APPDATA
  if (localPath(roaming)) {
    pythonRoots.push(...(await versions([roaming], 'uv/python', /^cpython-[\d.]+-windows-[\w-]+$/)))
  }
  for (const python of pythonRoots) {
    if (await add(python, 'python.exe')) break
  }
  const rg = rgPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  await add(dirname(rg), 'rg.exe')

  // Run the installed compiler directly, without the rustup shims or ~/.cargo.
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const triple = arch === 'arm64' ? 'aarch64' : 'x86_64'
  const rust = join(home, '.rustup', 'toolchains', 'stable-' + triple + '-pc-windows-msvc')
  if (await add(rust, 'bin/cargo.exe')) {
    // A Rust build needs the native linker, CRT and Windows import libraries.
    const years = await versions(programs, 'Microsoft Visual Studio', /^\d+$/)
    const editions = await versions(years, '', /^(BuildTools|Community|Professional|Enterprise)$/i)
    for (const vc of await versions(editions, 'VC/Tools/MSVC', /^[\d.]+$/)) {
      if (await add(vc, join('bin', 'Host' + arch, arch, 'link.exe'))) {
        env.LIB = join(vc, 'lib', arch)
        break
      }
    }
    for (const sdk of await versions(programs, 'Windows Kits/10/Lib', /^[\d.]+$/)) {
      if (allowed(sdk) && (await installed(join(sdk, 'um', arch, 'kernel32.lib')))) {
        readonlyPaths.add(sdk)
        env.LIB = [env.LIB, join(sdk, 'um', arch), join(sdk, 'ucrt', arch)]
          .filter(Boolean)
          .join(';')
        break
      }
    }
  }
  return { paths, readonlyPaths, env }
}
