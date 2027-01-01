import { spawn } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DEFAULT_IGNORED_WORKSPACE_DIRS } from './fs/path-policy'

const MAX_MEMORY_SNAPSHOT_FILE_BYTES = 4 * 1024 * 1024
const GIT_COMMAND_TIMEOUT_MS = 30_000
const SNAPSHOT_IO_CONCURRENCY = 16
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

async function mapSnapshotConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const length = items.length
  if (length === 0) return []
  const limit = Math.max(1, Math.min(length, Math.floor(concurrency)))
  const results: R[] = []
  let nextIndex = 0

  const runLane = async (): Promise<void> => {
    for (;;) {
      const current = nextIndex
      if (current >= length) return
      nextIndex += 1
      results[current] = await worker(items[current])
    }
  }

  const lanes: Promise<void>[] = []
  for (let lane = 0; lane < limit; lane += 1) {
    lanes.push(runLane())
  }
  await Promise.all(lanes)
  return results
}

const CHECKPOINT_IGNORED_DIRS = new Set<string>([
  ...DEFAULT_IGNORED_WORKSPACE_DIRS,
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'build'
])

const HARDENED_GIT_FLAGS: readonly string[] = [
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.symlinks=true',
  '-c',
  'core.filemode=true',
  '-c',
  'core.quotepath=false',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.required=false',
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat'
]

type MemorySnapshotEntry =
  | { readonly kind: 'file'; readonly content: Buffer; readonly mode: number }
  | { readonly kind: 'symlink'; readonly target: string }

type WorkspaceSnapshotRecord =
  | {
      readonly backend: 'shadow-git'
      readonly treeHash: string
      readonly files: ReadonlySet<string>
      readonly dirs: ReadonlySet<string>
      readonly fileCount: number
    }
  | {
      readonly backend: 'memory'
      readonly entries: ReadonlyMap<string, MemorySnapshotEntry>
      readonly files: ReadonlySet<string>
      readonly dirs: ReadonlySet<string>
      readonly fileCount: number
    }

interface WorkspaceSnapshotStoreOptions {
  readonly gitExecutable?: string
  /** Absolute or workspace-relative file/directory paths excluded from snapshot and rewind. */
  readonly excludedPaths?: readonly string[]
}

function normalizeExcludedPaths(
  cwd: string,
  excludedPaths?: readonly string[]
): ReadonlySet<string> {
  const excluded = new Set<string>()
  if (!excludedPaths?.length) return excluded
  const absCwd = resolve(cwd)
  for (const rawPath of excludedPaths) {
    const absTarget = isAbsolute(rawPath) ? resolve(rawPath) : resolve(absCwd, rawPath)
    const rel = relative(absCwd, absTarget).replaceAll('\\', '/')
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      excluded.add(rel.replace(/\/+$/, ''))
    }
  }
  return excluded
}

function buildHardenedGitEnv(
  gitDir?: string,
  workTree?: string,
  indexFile?: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('GIT_')) continue
    env[key] = value
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_CONFIG_COUNT = '6'
  env.GIT_CONFIG_KEY_0 = 'core.hooksPath'
  env.GIT_CONFIG_VALUE_0 = NULL_DEVICE
  env.GIT_CONFIG_KEY_1 = 'core.fsmonitor'
  env.GIT_CONFIG_VALUE_1 = 'false'
  env.GIT_CONFIG_KEY_2 = 'core.autocrlf'
  env.GIT_CONFIG_VALUE_2 = 'false'
  env.GIT_CONFIG_KEY_3 = 'core.quotepath'
  env.GIT_CONFIG_VALUE_3 = 'false'
  env.GIT_CONFIG_KEY_4 = 'core.attributesFile'
  env.GIT_CONFIG_VALUE_4 = NULL_DEVICE
  env.GIT_CONFIG_KEY_5 = 'diff.external'
  env.GIT_CONFIG_VALUE_5 = ''

  if (gitDir !== undefined) env.GIT_DIR = gitDir
  if (workTree !== undefined) env.GIT_WORK_TREE = workTree
  if (indexFile !== undefined) env.GIT_INDEX_FILE = indexFile
  return env
}

function runGit(
  gitExecutable: string,
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdin?: Buffer }
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(gitExecutable, [...HARDENED_GIT_FLAGS, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectPromise(
        new Error(`Shadow git command timed out after ${GIT_COMMAND_TIMEOUT_MS}ms: git ${args[0]}`)
      )
    }, GIT_COMMAND_TIMEOUT_MS)

    const finish = (error: Error | null, stdout = ''): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectPromise(error)
      else resolvePromise(stdout)
    }

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      if (code === 0) {
        finish(null, stdout)
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
        finish(
          new Error(
            `Shadow git command failed (exit ${code ?? 'signal'}): git ${args[0]}${stderr ? ` — ${stderr}` : ''}`
          )
        )
      }
    })

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before consuming stdin.
    })
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin)
    } else {
      child.stdin.end()
    }
  })
}

async function scanWorkspace(
  rootDir: string,
  excludedPaths: ReadonlySet<string>
): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = []
  const dirs: string[] = []
  let pendingDirs = [rootDir]

  while (pendingDirs.length > 0) {
    const nextDirs: string[] = []
    await mapSnapshotConcurrent(pendingDirs, SNAPSHOT_IO_CONCURRENCY, async (currentDir) => {
      const entries = await readdir(currentDir, { withFileTypes: true })
      for (const entry of entries) {
        if (CHECKPOINT_IGNORED_DIRS.has(entry.name)) continue
        const fullPath = join(currentDir, entry.name)
        const rel = relative(rootDir, fullPath).replaceAll('\\', '/')
        if (excludedPaths.has(rel)) continue
        if (entry.isSymbolicLink() || entry.isFile()) {
          files.push(rel)
        } else if (entry.isDirectory()) {
          dirs.push(rel)
          nextDirs.push(fullPath)
        }
      }
    })
    pendingDirs = nextDirs
  }

  files.sort((left, right) => left.localeCompare(right))
  dirs.sort((left, right) => left.localeCompare(right))
  return { files, dirs }
}

async function captureInMemorySnapshot(
  cwd: string,
  files: readonly string[],
  dirs: readonly string[]
): Promise<Extract<WorkspaceSnapshotRecord, { backend: 'memory' }>> {
  const loaded = await mapSnapshotConcurrent(
    files,
    SNAPSHOT_IO_CONCURRENCY,
    async (relPath): Promise<readonly [string, MemorySnapshotEntry]> => {
      const fullPath = join(cwd, relPath)
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        return [relPath, { kind: 'symlink', target: await readlink(fullPath) }]
      }
      // Restore deletes unlisted files, so an incomplete backup must never become a checkpoint.
      if (!info.isFile()) {
        throw new Error(`Cannot capture memory snapshot: ${relPath} changed file type.`)
      }
      if (info.size > MAX_MEMORY_SNAPSHOT_FILE_BYTES) {
        throw new Error(
          `Cannot capture memory snapshot: ${relPath} exceeds the 4 MiB file limit. Check Git availability and retry.`
        )
      }
      const content = await readFile(fullPath)
      if (content.length !== info.size) {
        throw new Error(`Cannot capture memory snapshot: ${relPath} changed size while reading.`)
      }
      return [relPath, { kind: 'file', content, mode: info.mode & 0o777 }]
    }
  )
  return {
    backend: 'memory',
    entries: new Map(loaded),
    files: new Set(files),
    dirs: new Set(dirs),
    fileCount: files.length
  }
}

function sortDirsDeepestFirst(dirs: readonly string[]): string[] {
  return [...dirs].sort((left, right) => {
    const depthDelta = right.split('/').length - left.split('/').length
    if (depthDelta !== 0) return depthDelta
    return right.length - left.length
  })
}

/**
 * Isolated shadow-git workspace snapshot backend for AgentRewind.
 * Stores all objects and index state in a private temporary bare git directory completely
 * isolated from any repository `.git`, with hooks, fsmonitor, and filters hard-disabled.
 * Falls back transparently to an in-memory file/symlink/mode snapshot if `git` is unavailable.
 */
class WorkspaceSnapshotStore {
  readonly #cwd: string
  readonly #gitExecutable: string
  readonly #excludedPaths: ReadonlySet<string>
  #shadowGitDir: string | null = null
  #lastIndexedFiles: ReadonlySet<string> | null = null
  #gitUnavailable = false

  constructor(cwd: string, options: WorkspaceSnapshotStoreOptions = {}) {
    this.#cwd = cwd
    this.#gitExecutable = options.gitExecutable ?? 'git'
    this.#excludedPaths = normalizeExcludedPaths(cwd, options.excludedPaths)
  }

  get shadowGitDir(): string | null {
    return this.#shadowGitDir
  }

  async capture(): Promise<WorkspaceSnapshotRecord> {
    const { files, dirs } = await scanWorkspace(this.#cwd, this.#excludedPaths)

    if (!this.#gitUnavailable) {
      let gitDir: string | null = null
      try {
        gitDir = await this.#ensureShadowGitDir()
      } catch {
        this.#gitUnavailable = true
        await this.#cleanupShadowGitDir()
      }
      if (gitDir !== null) {
        try {
          const indexFile = join(gitDir, 'index')
          const env = buildHardenedGitEnv(gitDir, this.#cwd, indexFile)
          const currentFilesSet = new Set(files)

          if (this.#lastIndexedFiles !== null) {
            try {
              const refreshPaths = [...files]
              for (const prevPath of this.#lastIndexedFiles) {
                if (!currentFilesSet.has(prevPath)) {
                  refreshPaths.push(prevPath)
                }
              }
              if (refreshPaths.length > 0) {
                const nulPaths = Buffer.from(`${refreshPaths.join('\0')}\0`, 'utf8')
                await runGit(
                  this.#gitExecutable,
                  ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'],
                  {
                    cwd: this.#cwd,
                    env,
                    stdin: nulPaths
                  }
                )
              }
            } catch {
              this.#lastIndexedFiles = null
            }
          }

          if (this.#lastIndexedFiles === null) {
            await rm(indexFile, { force: true })
            if (files.length > 0) {
              const nulPaths = Buffer.from(`${files.join('\0')}\0`, 'utf8')
              await runGit(
                this.#gitExecutable,
                ['update-index', '--add', '--replace', '-z', '--stdin'],
                {
                  cwd: this.#cwd,
                  env,
                  stdin: nulPaths
                }
              )
            }
          }

          const treeHash = (
            await runGit(this.#gitExecutable, ['write-tree'], { cwd: this.#cwd, env })
          ).trim()
          this.#lastIndexedFiles = currentFilesSet

          return {
            backend: 'shadow-git',
            treeHash,
            files: currentFilesSet,
            dirs: new Set(dirs),
            fileCount: files.length
          }
        } catch {
          this.#lastIndexedFiles = null
          // Keep existing shadow-git directory intact for prior checkpoints; fall back for this snapshot.
        }
      }
    }

    return captureInMemorySnapshot(this.#cwd, files, dirs)
  }

  async restore(snapshot: WorkspaceSnapshotRecord): Promise<void> {
    const current = await scanWorkspace(this.#cwd, this.#excludedPaths)

    for (const relPath of current.files) {
      if (!snapshot.files.has(relPath)) {
        await rm(join(this.#cwd, relPath), { force: true })
      }
    }

    for (const relDir of current.dirs) {
      if (snapshot.files.has(relDir)) {
        await rm(join(this.#cwd, relDir), { recursive: true, force: true })
      }
    }

    if (snapshot.backend === 'shadow-git') {
      const gitDir = this.#shadowGitDir
      if (!gitDir) {
        throw new Error('Shadow git repository has been disposed and cannot restore snapshots.')
      }
      const indexFile = join(gitDir, 'index')
      this.#lastIndexedFiles = null
      await rm(indexFile, { force: true })
      const env = buildHardenedGitEnv(gitDir, this.#cwd, indexFile)
      if (snapshot.files.size > 0) {
        await runGit(this.#gitExecutable, ['read-tree', snapshot.treeHash], {
          cwd: this.#cwd,
          env
        })
        await runGit(this.#gitExecutable, ['checkout-index', '-a', '-f'], {
          cwd: this.#cwd,
          env
        })
      }
    } else {
      for (const [relPath, entry] of snapshot.entries.entries()) {
        const dest = join(this.#cwd, relPath)
        await mkdir(dirname(dest), { recursive: true })
        if (entry.kind === 'symlink') {
          await rm(dest, { recursive: true, force: true })
          await symlink(entry.target, dest)
        } else {
          try {
            const existing = await lstat(dest)
            if (existing.isSymbolicLink() || existing.isDirectory()) {
              await rm(dest, { recursive: true, force: true })
            }
          } catch {
            // File does not exist yet.
          }
          await writeFile(dest, entry.content)
          if (process.platform !== 'win32') {
            await chmod(dest, entry.mode).catch(() => {})
          }
        }
      }
    }

    for (const relDir of sortDirsDeepestFirst(current.dirs)) {
      if (!snapshot.dirs.has(relDir)) {
        try {
          await rmdir(join(this.#cwd, relDir))
        } catch {
          // Directory may still hold ignored subdirectories (e.g. node_modules) or already be removed.
        }
      }
    }

    for (const relDir of snapshot.dirs) {
      await mkdir(join(this.#cwd, relDir), { recursive: true })
    }
  }

  async dispose(): Promise<void> {
    await this.#cleanupShadowGitDir()
  }

  async #ensureShadowGitDir(): Promise<string> {
    if (this.#shadowGitDir !== null) return this.#shadowGitDir
    const dir = await mkdtemp(join(tmpdir(), 'mico-shadow-git-'))
    this.#shadowGitDir = dir
    const initEnv = buildHardenedGitEnv()
    await runGit(
      this.#gitExecutable,
      ['-c', 'init.defaultBranch=main', 'init', '--bare', '--quiet', dir],
      {
        env: initEnv
      }
    )
    return dir
  }

  async #cleanupShadowGitDir(): Promise<void> {
    const dir = this.#shadowGitDir
    this.#shadowGitDir = null
    this.#lastIndexedFiles = null
    if (dir !== null) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export {
  buildHardenedGitEnv,
  CHECKPOINT_IGNORED_DIRS,
  HARDENED_GIT_FLAGS,
  runGit,
  WorkspaceSnapshotStore
}
export type { WorkspaceSnapshotRecord, WorkspaceSnapshotStoreOptions }
