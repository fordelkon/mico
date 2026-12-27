import { constants } from 'node:fs'
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'

type MacTool = { name: string; root: string; bin: string }

const SYSTEM_BINS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
const MAX_PATH_DIRS = 64
const MAX_VERSIONS = 12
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

function absolute(path: string | undefined): path is string {
  return Boolean(path && isAbsolute(path) && !path.includes(delimiter) && !/[\0\r\n]/.test(path))
}

function outsideWorkspace(path: string, cwd: string | undefined): boolean {
  if (!cwd) return true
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

async function scanMacTools(
  env: NodeJS.ProcessEnv,
  cwd?: string,
  preferredBins: readonly string[] = []
) {
  const home = absolute(env.HOME) ? env.HOME : homedir()
  const nvm = absolute(env.NVM_DIR) ? env.NVM_DIR : join(home, '.nvm')
  const rustup = absolute(env.RUSTUP_HOME) ? env.RUSTUP_HOME : join(home, '.rustup')
  const uv = absolute(env.UV_PYTHON_INSTALL_DIR)
    ? env.UV_PYTHON_INSTALL_DIR
    : join(home, '.local/share/uv/python')
  const pyenv = absolute(env.PYENV_ROOT) ? env.PYENV_ROOT : join(home, '.pyenv')
  const workspace = cwd ? await realpath(cwd).catch(() => cwd) : undefined

  async function eligible(path: string) {
    if (!absolute(path) || !outsideWorkspace(path, workspace)) return false
    const resolved = await realpath(path).catch(() => undefined)
    return resolved !== undefined && outsideWorkspace(resolved, workspace)
  }

  async function versions(root: string, pattern: RegExp, preferred?: string) {
    if (!(await eligible(root))) return []
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    const names = entries
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => entry.name)
    const matches = (name: string) =>
      Boolean(preferred && (name === preferred || name.startsWith(preferred + '.')))
    names.sort(
      (a, b) =>
        Number(matches(b)) - Number(matches(a)) || b.localeCompare(a, 'en', { numeric: true })
    )
    return names.slice(0, MAX_VERSIONS).map((name) => join(root, name, 'bin'))
  }

  const alias = join(nvm, 'alias/default')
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

  // No global PATH edits or persistent cache. Recheck links for each workspace and command.
  const found = await Promise.all(
    [...candidates].map(async (bin) => {
      if (!(await eligible(bin))) return undefined
      if (!(await stat(bin).catch(() => undefined))?.isDirectory()) return undefined
      let pointsIntoWorkspace = false
      const matches = await Promise.all(
        Object.entries(tools).map(async ([name, files]) => {
          if (bin === '/usr/bin' && (name === 'java' || name === 'python')) return undefined
          let installed = false
          for (const file of files) {
            const binary = join(bin, file)
            try {
              await access(binary, constants.X_OK)
              if (!(await stat(binary)).isFile()) continue
              if (!(await eligible(binary))) pointsIntoWorkspace = true
              else installed = true
            } catch {
              // An absent or non-executable file is not a candidate.
            }
          }
          return installed ? { name, root: dirname(bin), bin } : undefined
        })
      )
      if (pointsIntoWorkspace) return undefined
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
  return { bins, installations }
}

export async function discoverMacTools(
  env: NodeJS.ProcessEnv,
  cwd?: string,
  preferredBins?: readonly string[]
): Promise<MacTool[]> {
  return (await scanMacTools(env, cwd, preferredBins)).installations
}

export async function macToolPath(
  env: NodeJS.ProcessEnv,
  cwd: string,
  preferredBins?: readonly string[]
): Promise<string> {
  const { bins } = await scanMacTools(env, cwd, preferredBins)
  return bins.join(delimiter) || '/usr/bin:/bin'
}
