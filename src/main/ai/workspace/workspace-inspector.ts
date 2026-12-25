import { execFile, spawn } from 'node:child_process'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { redactSecrets } from '@mico/coding-agent'

import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileTree,
  WorkspaceGitChange,
  WorkspaceGitChanges,
  WorkspaceGitFileDiff,
  WorkspaceGitFileStatus
} from '@shared/ipc/schemas/workspace-inspector'

const DEFAULT_MAX_FILE_ENTRIES = 600
const DEFAULT_MAX_FILE_DEPTH = 6
const MAX_PREVIEW_BYTES = 64 * 1024
const BINARY_SNIFF_BYTES = 8 * 1024
const MAX_GIT_CHANGES = 200
const MAX_DIFF_BYTES = 128 * 1024
const GIT_TIMEOUT_MS = 5_000
const MAX_GIT_EXEC_BUFFER_BYTES = 4 * 1024 * 1024
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

const IGNORED_WORKSPACE_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.DS_Store'
])

const HARDENED_READONLY_GIT_FLAGS: readonly string[] = [
  '--literal-pathspecs',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat'
]

const BINARY_DIFF_MARKER_RE = /^(?:Binary files .+ and .+ differ|GIT binary patch)$/m
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

const EXTENSION_TO_LANGUAGE = new Map<string, string>([
  ['ts', 'ts'],
  ['mts', 'ts'],
  ['cts', 'ts'],
  ['tsx', 'tsx'],
  ['js', 'js'],
  ['mjs', 'js'],
  ['cjs', 'js'],
  ['jsx', 'jsx'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['json5', 'json'],
  ['md', 'md'],
  ['mdx', 'md'],
  ['markdown', 'md'],
  ['css', 'css'],
  ['scss', 'css'],
  ['less', 'css'],
  ['html', 'html'],
  ['htm', 'html'],
  ['xml', 'xml'],
  ['svg', 'xml'],
  ['py', 'py'],
  ['pyi', 'py'],
  ['go', 'go'],
  ['rs', 'rs'],
  ['sh', 'sh'],
  ['bash', 'sh'],
  ['zsh', 'sh'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['toml', 'toml'],
  ['sql', 'sql'],
  ['txt', 'txt'],
  ['log', 'txt'],
  ['c', 'c'],
  ['h', 'c'],
  ['cpp', 'cpp'],
  ['cc', 'cpp'],
  ['cxx', 'cpp'],
  ['hpp', 'cpp'],
  ['java', 'java'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['swift', 'swift'],
  ['rb', 'ruby'],
  ['php', 'php'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['graphql', 'graphql'],
  ['gql', 'graphql'],
  ['tla', 'tla'],
  ['ini', 'ini'],
  ['conf', 'ini'],
  ['cfg', 'ini'],
  ['env', 'ini']
])

const BASENAME_TO_LANGUAGE = new Map<string, string>([
  ['dockerfile', 'dockerfile'],
  ['makefile', 'makefile'],
  ['.gitignore', 'txt'],
  ['.env', 'ini']
])

type ResolveContainedPathOptions = {
  readonly allowMissing?: boolean
}

type ContainedPathResult = {
  readonly realRoot: string
  readonly targetPath: string
  readonly relativePath: string
  readonly exists: boolean
}

type ListWorkspaceFilesOptions = {
  readonly maxEntries?: number
  readonly maxDepth?: number
  readonly query?: string
  readonly paths?: readonly string[]
}

type WorkspaceFileTreeResult = Omit<WorkspaceFileTree, 'projectId'>
type WorkspaceGitChangesResult = Omit<WorkspaceGitChanges, 'projectId'>

type MutableFileTreeNode = {
  readonly entry: WorkspaceFileEntry
  readonly children: MutableFileTreeNode[]
}

type BoundedGitResult = {
  readonly buffer: Buffer
  readonly truncated: boolean
  readonly exitCode: number | null
}

type BoundedFileBytesResult = {
  readonly buffer: Buffer
  readonly rawBytes: number
  readonly truncated: boolean
}

type ClassifiedGitStatus = {
  readonly status: WorkspaceGitFileStatus
  readonly staged: boolean
  readonly unstaged: boolean
}

type SyntheticDiffResult = {
  readonly diff: string
  readonly truncated: boolean
}

function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  )
}

function isPathWithinOrEqual(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
  )
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return relative(rootDir, targetPath).replaceAll('\\', '/')
}

function compareEntryNames(left: string, right: string): number {
  const lowerLeft = left.toLowerCase()
  const lowerRight = right.toLowerCase()
  if (lowerLeft !== lowerRight) return lowerLeft < lowerRight ? -1 : 1
  if (left !== right) return left < right ? -1 : 1
  return 0
}

function decodeUtf8Clean(buffer: Buffer, truncated: boolean): string {
  if (!truncated || buffer.length === 0) {
    return buffer.toString('utf8')
  }
  const lastByte = buffer[buffer.length - 1]
  if (lastByte < 0x80) {
    return buffer.toString('utf8')
  }
  const minIndex = Math.max(0, buffer.length - 4)
  for (let i = buffer.length - 1; i >= minIndex; i -= 1) {
    const byte = buffer[i]
    if ((byte & 0xc0) === 0x80) continue
    let expectedLength = 1
    if ((byte & 0xe0) === 0xc0) expectedLength = 2
    else if ((byte & 0xf0) === 0xe0) expectedLength = 3
    else if ((byte & 0xf8) === 0xf0) expectedLength = 4
    if (buffer.length - i < expectedLength) {
      return buffer.subarray(0, i).toString('utf8')
    }
    break
  }
  return buffer.toString('utf8')
}

function inferLanguageFromPath(relativePath: string): string | undefined {
  const fileName = basename(relativePath).toLowerCase()
  const byName = BASENAME_TO_LANGUAGE.get(fileName)
  if (byName !== undefined) return byName
  const ext = extname(fileName).slice(1)
  if (!ext) return undefined
  return EXTENSION_TO_LANGUAGE.get(ext)
}

function buildReadOnlyGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('GIT_')) continue
    env[key] = value
  }
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  return env
}

function execGit(args: readonly string[], realRoot: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      [...HARDENED_READONLY_GIT_FLAGS, '-C', realRoot, ...args],
      {
        env: buildReadOnlyGitEnv(),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_EXEC_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8'
      },
      (error, stdout) => {
        if (error) rejectPromise(error)
        else resolvePromise(stdout)
      }
    )
  })
}

function spawnGitBounded(
  args: readonly string[],
  realRoot: string,
  maxBytes: number
): Promise<BoundedGitResult> {
  if (maxBytes <= 0) {
    return Promise.resolve({ buffer: Buffer.alloc(0), truncated: true, exitCode: 0 })
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...HARDENED_READONLY_GIT_FLAGS, '-C', realRoot, ...args], {
      env: buildReadOnlyGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    const chunks: Buffer[] = []
    let collectedBytes = 0
    let truncated = false
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectPromise(new Error(`Git command timed out after ${GIT_TIMEOUT_MS}ms.`))
    }, GIT_TIMEOUT_MS)

    const finish = (error: Error | null, result?: BoundedGitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) rejectPromise(error)
      else if (result) resolvePromise(result)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated || settled) return
      if (collectedBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - collectedBytes
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          collectedBytes += remaining
        }
        truncated = true
        child.stdout.destroy()
        child.kill('SIGTERM')
        return
      }
      chunks.push(chunk)
      collectedBytes += chunk.length
    })

    child.stderr.on('data', () => {
      // Drain stderr so git never stalls on a full pipe.
    })

    child.on('error', (error) => {
      if (truncated) {
        finish(null, { buffer: Buffer.concat(chunks), truncated: true, exitCode: null })
      } else {
        finish(error)
      }
    })

    child.on('close', (code) => {
      finish(null, {
        buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
        truncated,
        exitCode: code
      })
    })
  })
}

/**
 * Resolves a workspace-relative path against the canonical root directory and rejects
 * absolute paths, null bytes, `..` traversal, and symlinks escaping outside the root.
 */
async function resolveContainedPath(
  rootPath: string,
  relativePath: string,
  options: ResolveContainedPathOptions = {}
): Promise<ContainedPathResult> {
  const realRoot = await realpath(rootPath)
  const rootStat = await stat(realRoot)
  if (!rootStat.isDirectory()) {
    throw new Error('Workspace root must be a directory.')
  }

  if (relativePath.length === 0 || relativePath.includes('\0')) {
    throw new Error('Invalid workspace relative path.')
  }
  if (
    isAbsolute(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_RE.test(relativePath)
  ) {
    throw new Error('Workspace path must be relative.')
  }

  const segments = relativePath.split(/[/\\]/)
  if (segments.some((segment) => segment === '..')) {
    throw new Error('Path escapes workspace root.')
  }

  const posixNormalized = relativePath.replaceAll('\\', '/')
  const lexicalTarget = resolve(realRoot, posixNormalized)
  if (!isPathStrictlyInside(realRoot, lexicalTarget)) {
    throw new Error('Path escapes workspace root.')
  }

  const normalizedRel = toPosixRelative(realRoot, lexicalTarget)

  try {
    const realTarget = await realpath(lexicalTarget)
    if (!isPathStrictlyInside(realRoot, realTarget)) {
      throw new Error('Path escapes workspace root.')
    }
    return {
      realRoot,
      targetPath: realTarget,
      relativePath: normalizedRel,
      exists: true
    }
  } catch (error) {
    const isMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    if (!isMissing || !options.allowMissing) {
      throw error
    }
  }

  // Reject dangling symlinks even when missing targets (e.g. deleted git paths) are allowed.
  let isDanglingSymlink = false
  try {
    const linkStat = await lstat(lexicalTarget)
    if (linkStat.isSymbolicLink()) {
      isDanglingSymlink = true
    }
  } catch {
    // Target does not exist on disk at all.
  }
  if (isDanglingSymlink) {
    throw new Error('Path escapes workspace root.')
  }

  // Walk existing ancestors to ensure no intermediate directory is a symlink escaping realRoot.
  let cursor = dirname(lexicalTarget)
  while (isPathWithinOrEqual(realRoot, cursor)) {
    try {
      const realAncestor = await realpath(cursor)
      if (!isPathWithinOrEqual(realRoot, realAncestor)) {
        throw new Error('Path escapes workspace root.')
      }
      return {
        realRoot,
        targetPath: lexicalTarget,
        relativePath: normalizedRel,
        exists: false
      }
    } catch (error) {
      const isMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      if (!isMissing) throw error

      let ancestorIsSymlink = false
      try {
        const ancestorStat = await lstat(cursor)
        if (ancestorStat.isSymbolicLink()) {
          ancestorIsSymlink = true
        }
      } catch {
        // Ancestor directory also missing; continue walking up toward realRoot.
      }
      if (ancestorIsSymlink) {
        throw new Error('Path escapes workspace root.')
      }
      if (cursor === realRoot) break
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }

  throw new Error('Path escapes workspace root.')
}

function flattenPreorder(nodes: readonly MutableFileTreeNode[], out: WorkspaceFileEntry[]): void {
  for (const node of nodes) {
    out.push(node.entry)
    if (node.children.length > 0) {
      flattenPreorder(node.children, out)
    }
  }
}

/**
 * Lists files and directories under `rootPath` using bounded breadth-first discovery
 * (skipping noisy directories and symlinks) and returns them in depth-first preorder.
 */
async function listWorkspaceFiles(
  rootPath: string,
  options: ListWorkspaceFilesOptions = {}
): Promise<WorkspaceFileTreeResult> {
  const realRoot = await realpath(rootPath)
  const rootStat = await stat(realRoot)
  if (!rootStat.isDirectory()) {
    throw new Error('Workspace root must be a directory.')
  }

  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_FILE_ENTRIES)
  const query = options.query?.trim().toLowerCase()
  const paths = options.paths ? new Set(options.paths) : undefined
  const requestedDirectories = new Set<string>()
  for (const path of paths ?? []) {
    let slash = path.indexOf('/')
    while (slash !== -1) {
      requestedDirectories.add(path.slice(0, slash))
      slash = path.indexOf('/', slash + 1)
    }
  }
  const searching = Boolean(query || paths)
  const maxDepth = Math.max(0, options.maxDepth ?? (searching ? Infinity : DEFAULT_MAX_FILE_DEPTH))

  const rootChildren: MutableFileTreeNode[] = []
  type QueueItem = {
    readonly dirPath: string
    readonly depth: number
    readonly children: MutableFileTreeNode[]
  }
  const queue: QueueItem[] = [{ dirPath: realRoot, depth: 0, children: rootChildren }]
  let queueIndex = 0
  let collectedCount = 0
  let truncated = false
  let depthLimited = false

  while (queueIndex < queue.length) {
    const current = queue[queueIndex]
    queueIndex += 1

    let dirents
    try {
      dirents = await readdir(current.dirPath, { withFileTypes: true })
    } catch {
      continue
    }

    const candidates = dirents
      .filter((entry) => {
        if (IGNORED_WORKSPACE_NAMES.has(entry.name)) return false
        if (entry.isSymbolicLink()) return false
        return entry.isDirectory() || entry.isFile()
      })
      .sort((left, right) => {
        const leftIsDir = left.isDirectory() ? 0 : 1
        const rightIsDir = right.isDirectory() ? 0 : 1
        if (leftIsDir !== rightIsDir) return leftIsDir - rightIsDir
        return compareEntryNames(left.name, right.name)
      })

    if (!searching && collectedCount >= maxEntries) {
      if (candidates.length > 0) {
        truncated = true
        break
      }
      continue
    }

    for (const dirent of candidates) {
      const fullPath = join(current.dirPath, dirent.name)
      const relPath = toPosixRelative(realRoot, fullPath)
      if (searching) {
        if (dirent.isDirectory()) {
          if (paths && !requestedDirectories.has(relPath)) continue
          if (current.depth < maxDepth) {
            queue.push({ dirPath: fullPath, depth: current.depth + 1, children: rootChildren })
          } else depthLimited = true
          continue
        }
        if (query && !relPath.toLowerCase().includes(query)) continue
        if (paths && !paths.has(relPath)) continue
      }
      if (collectedCount >= maxEntries) {
        truncated = true
        break
      }

      if (dirent.isDirectory()) {
        const node: MutableFileTreeNode = {
          entry: {
            path: relPath,
            name: dirent.name,
            kind: 'directory',
            depth: current.depth
          },
          children: []
        }
        current.children.push(node)
        collectedCount += 1
        if (current.depth + 1 <= maxDepth) {
          queue.push({
            dirPath: fullPath,
            depth: current.depth + 1,
            children: node.children
          })
        } else depthLimited = true
      } else {
        let size: number | undefined
        try {
          const info = await lstat(fullPath)
          if (info.isSymbolicLink() || !info.isFile()) continue
          size = info.size
        } catch {
          continue
        }
        const entry: WorkspaceFileEntry = {
          path: relPath,
          name: dirent.name,
          kind: 'file',
          depth: current.depth,
          size
        }
        current.children.push({ entry, children: [] })
        collectedCount += 1
      }
    }

    if (truncated) break
  }

  const entries: WorkspaceFileEntry[] = []
  flattenPreorder(rootChildren, entries)
  return { entries, truncated: truncated || depthLimited }
}

async function readBoundedFileBytes(
  filePath: string,
  maxBytes: number
): Promise<BoundedFileBytesResult> {
  const handle = await open(filePath, 'r')
  try {
    const fileStat = await handle.stat()
    if (!fileStat.isFile()) {
      throw new Error('Path is not a regular file.')
    }
    const rawBytes = fileStat.size
    const readLimit = maxBytes + 1
    const chunkSize = Math.min(readLimit, Math.max(rawBytes, 1), 16_384)
    const scratch = Buffer.allocUnsafe(chunkSize)
    const chunks: Buffer[] = []
    let totalRead = 0
    while (totalRead < readLimit) {
      const toRead = Math.min(scratch.length, readLimit - totalRead)
      const { bytesRead } = await handle.read(scratch, 0, toRead, totalRead)
      if (bytesRead === 0) break
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
      totalRead += bytesRead
    }
    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    const truncated = totalRead > maxBytes || rawBytes > maxBytes
    return {
      buffer: combined.subarray(0, Math.min(combined.length, maxBytes)),
      rawBytes: Math.max(rawBytes, totalRead),
      truncated
    }
  } finally {
    await handle.close()
  }
}

/**
 * Reads a bounded, secret-redacted UTF-8 preview of a file strictly contained inside `rootPath`.
 */
async function readWorkspaceFilePreview(
  rootPath: string,
  relativePath: string
): Promise<WorkspaceFilePreview> {
  const contained = await resolveContainedPath(rootPath, relativePath, { allowMissing: false })
  const { buffer, rawBytes, truncated } = await readBoundedFileBytes(
    contained.targetPath,
    MAX_PREVIEW_BYTES
  )

  const sniffLength = Math.min(buffer.length, BINARY_SNIFF_BYTES)
  const isBinary = buffer.subarray(0, sniffLength).includes(0)
  if (isBinary) {
    return {
      path: contained.relativePath,
      text: '',
      rawBytes,
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    }
  }

  const rawText = decodeUtf8Clean(buffer, truncated)
  const redacted = redactSecrets(rawText)
  const language = inferLanguageFromPath(contained.relativePath)

  const preview: WorkspaceFilePreview = {
    path: contained.relativePath,
    text: redacted.text,
    rawBytes,
    truncated,
    isBinary: false,
    redactedSecretsCount: redacted.redactedCount
  }
  if (language !== undefined) {
    preview.language = language
  }
  return preview
}

async function isInsideGitWorkTree(realRoot: string): Promise<boolean> {
  try {
    const stdout = await execGit(['rev-parse', '--is-inside-work-tree'], realRoot)
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

async function hasGitHead(realRoot: string): Promise<boolean> {
  try {
    await execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], realRoot)
    return true
  } catch {
    return false
  }
}

function stripGitPrefix(rawPath: string, prefix: string): string | undefined {
  let mapped = rawPath
  if (prefix.length > 0) {
    if (!rawPath.startsWith(prefix)) return undefined
    mapped = rawPath.slice(prefix.length)
  }
  if (mapped.length === 0 || mapped.startsWith('/')) return undefined
  if (mapped.split('/').some((segment) => segment === '..')) return undefined
  return mapped
}

function classifyGitStatus(x: string, y: string): ClassifiedGitStatus {
  if (x === '?' && y === '?') {
    return { status: 'untracked', staged: false, unstaged: true }
  }
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return { status: 'conflicted', staged: false, unstaged: true }
  }
  const staged = x !== ' '
  const unstaged = y !== ' '
  if (x === 'R' || y === 'R') {
    return { status: 'renamed', staged, unstaged }
  }
  if (x === 'D' || y === 'D') {
    return { status: 'deleted', staged, unstaged }
  }
  if (x === 'A' || y === 'A' || x === 'C' || y === 'C') {
    return { status: 'added', staged, unstaged }
  }
  return { status: 'modified', staged, unstaged }
}

/**
 * Inspects git branch and working tree status for `rootPath` using hardened read-only git flags.
 */
async function getWorkspaceGitChanges(rootPath: string): Promise<WorkspaceGitChangesResult> {
  const realRoot = await realpath(rootPath)
  if (!(await isInsideGitWorkTree(realRoot))) {
    return { isGitRepo: false, branch: null, files: [], truncated: false }
  }

  const [prefixResult, branchResult, statusStdout] = await Promise.all([
    execGit(['rev-parse', '--show-prefix'], realRoot).catch(() => ''),
    execGit(['rev-parse', '--abbrev-ref', 'HEAD'], realRoot).catch(() => ''),
    execGit(['status', '--porcelain=v1', '-z', '-uall', '--', '.'], realRoot)
  ])

  const prefix = prefixResult.replace(/[\r\n]+$/, '')
  const trimmedBranch = branchResult.trim()
  const branch = trimmedBranch.length === 0 || trimmedBranch === 'HEAD' ? null : trimmedBranch

  const tokens = statusStdout.split('\0')
  const files: WorkspaceGitChange[] = []
  let truncated = false
  let index = 0

  while (index < tokens.length) {
    const record = tokens[index]
    index += 1
    if (record.length < 4 || record[2] !== ' ') continue

    const x = record[0]
    const y = record[1]
    const rawPath = record.slice(3)
    const hasOriginalPath = x === 'R' || x === 'C' || y === 'R' || y === 'C'
    let rawOriginalPath: string | undefined
    if (hasOriginalPath && index < tokens.length) {
      rawOriginalPath = tokens[index]
      index += 1
    }

    if (x === '!' && y === '!') continue
    const mappedPath = stripGitPrefix(rawPath, prefix)
    if (!mappedPath) continue

    if (files.length >= MAX_GIT_CHANGES) {
      truncated = true
      break
    }

    const classified = classifyGitStatus(x, y)
    const change: WorkspaceGitChange = {
      path: mappedPath,
      status: classified.status,
      staged: classified.staged,
      unstaged: classified.unstaged
    }
    if (rawOriginalPath !== undefined) {
      const mappedOriginal = stripGitPrefix(rawOriginalPath, prefix)
      if (mappedOriginal !== undefined) {
        change.originalPath = mappedOriginal
      }
    }
    files.push(change)
  }

  return {
    isGitRepo: true,
    branch,
    files,
    truncated
  }
}

function formatSyntheticUntrackedDiff(
  relativePath: string,
  text: string,
  maxBytes: number
): SyntheticDiffResult {
  const headerLines = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`
  ]
  if (text.length === 0) {
    const raw = `${headerLines.join('\n')}\n`
    const buf = Buffer.from(raw, 'utf8')
    if (buf.length > maxBytes) {
      return { diff: decodeUtf8Clean(buf.subarray(0, maxBytes), true), truncated: true }
    }
    return { diff: raw, truncated: false }
  }
  const endsWithNewline = text.endsWith('\n')
  const bodyText = endsWithNewline ? text.slice(0, -1) : text
  const lines = bodyText.split('\n')
  const diffLines = [
    ...headerLines,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`)
  ]
  if (!endsWithNewline) {
    diffLines.push('\\ No newline at end of file')
  }
  const raw = `${diffLines.join('\n')}\n`
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length > maxBytes) {
    return { diff: decodeUtf8Clean(buf.subarray(0, maxBytes), true), truncated: true }
  }
  return { diff: raw, truncated: false }
}

async function isFileUntracked(realRoot: string, relativePath: string): Promise<boolean> {
  try {
    const statusStdout = await execGit(
      ['status', '--porcelain=v1', '-z', '-uall', '--', relativePath],
      realRoot
    )
    const tokens = statusStdout.split('\0')
    return tokens.some((record) => record.startsWith('?? '))
  } catch {
    return false
  }
}

/**
 * Produces a bounded, secret-redacted unified git diff for a single workspace-contained path.
 */
async function getWorkspaceGitFileDiff(
  rootPath: string,
  relativePath: string
): Promise<WorkspaceGitFileDiff> {
  const contained = await resolveContainedPath(rootPath, relativePath, { allowMissing: true })
  if (!(await isInsideGitWorkTree(contained.realRoot))) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    }
  }

  let diffBuffer: Buffer
  let truncated: boolean

  if (await hasGitHead(contained.realRoot)) {
    const headDiff = await spawnGitBounded(
      ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
      contained.realRoot,
      MAX_DIFF_BYTES
    )
    diffBuffer = headDiff.buffer
    truncated = headDiff.truncated
  } else {
    const cachedDiff = await spawnGitBounded(
      ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
      contained.realRoot,
      MAX_DIFF_BYTES
    )
    diffBuffer = cachedDiff.buffer
    truncated = cachedDiff.truncated

    if (!truncated) {
      const remaining = MAX_DIFF_BYTES - diffBuffer.length
      const unstagedDiff = await spawnGitBounded(
        ['diff', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
        contained.realRoot,
        remaining
      )
      if (unstagedDiff.buffer.length > 0) {
        if (diffBuffer.length === 0) {
          diffBuffer = unstagedDiff.buffer
        } else {
          const needsSeparator = diffBuffer[diffBuffer.length - 1] !== 0x0a
          const parts = needsSeparator
            ? [diffBuffer, Buffer.from('\n', 'utf8'), unstagedDiff.buffer]
            : [diffBuffer, unstagedDiff.buffer]
          const combined = Buffer.concat(parts)
          if (combined.length > MAX_DIFF_BYTES) {
            diffBuffer = combined.subarray(0, MAX_DIFF_BYTES)
            truncated = true
          } else {
            diffBuffer = combined
          }
        }
      }
      if (unstagedDiff.truncated) {
        truncated = true
      }
    }
  }

  if (diffBuffer.length === 0 && contained.exists) {
    if (await isFileUntracked(contained.realRoot, contained.relativePath)) {
      const preview = await readWorkspaceFilePreview(contained.realRoot, contained.relativePath)
      if (preview.isBinary) {
        return {
          path: contained.relativePath,
          diff: '',
          truncated: false,
          isBinary: true,
          redactedSecretsCount: 0
        }
      }
      const synthetic = formatSyntheticUntrackedDiff(
        contained.relativePath,
        preview.text,
        MAX_DIFF_BYTES
      )
      return {
        path: contained.relativePath,
        diff: synthetic.diff,
        truncated: preview.truncated || synthetic.truncated,
        isBinary: false,
        redactedSecretsCount: preview.redactedSecretsCount
      }
    }
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    }
  }

  if (diffBuffer.includes(0)) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    }
  }

  const rawDiffText = decodeUtf8Clean(diffBuffer, truncated)
  if (BINARY_DIFF_MARKER_RE.test(rawDiffText)) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    }
  }

  const redacted = redactSecrets(rawDiffText)
  return {
    path: contained.relativePath,
    diff: redacted.text,
    truncated,
    isBinary: false,
    redactedSecretsCount: redacted.redactedCount
  }
}

export type {
  ContainedPathResult,
  ListWorkspaceFilesOptions,
  ResolveContainedPathOptions,
  WorkspaceFileTreeResult,
  WorkspaceGitChangesResult
}
export {
  DEFAULT_MAX_FILE_DEPTH,
  DEFAULT_MAX_FILE_ENTRIES,
  getWorkspaceGitChanges,
  getWorkspaceGitFileDiff,
  IGNORED_WORKSPACE_NAMES,
  listWorkspaceFiles,
  MAX_DIFF_BYTES,
  MAX_GIT_CHANGES,
  MAX_PREVIEW_BYTES,
  readWorkspaceFilePreview,
  resolveContainedPath
}
