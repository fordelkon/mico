import type { Stats } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

import { redactSecrets } from '@mico/coding-agent/knowledge'

import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileTree
} from '@shared/ipc/schemas/workspace-inspector'

import { resolveContainedPath, toPosixRelative } from '../paths'

const DEFAULT_MAX_FILE_ENTRIES = 600
const DEFAULT_MAX_FILE_DEPTH = 6
export const MAX_PREVIEW_BYTES = 64 * 1024
const BINARY_SNIFF_BYTES = 8 * 1024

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

export type ListWorkspaceFilesOptions = {
  readonly maxEntries?: number
  readonly maxDepth?: number
  readonly query?: string
  readonly paths?: readonly string[]
}

type WorkspaceFileTreeResult = Omit<WorkspaceFileTree, 'projectId'>

type MutableFileTreeNode = {
  readonly entry: WorkspaceFileEntry
  readonly children: MutableFileTreeNode[]
}

type BoundedFileBytesResult = {
  readonly buffer: Buffer
  readonly rawBytes: number
  readonly truncated: boolean
}

function compareEntryNames(left: string, right: string): number {
  const lowerLeft = left.toLowerCase()
  const lowerRight = right.toLowerCase()
  if (lowerLeft !== lowerRight) return lowerLeft < lowerRight ? -1 : 1
  if (left !== right) return left < right ? -1 : 1
  return 0
}

function inferLanguageFromPath(relativePath: string): string | undefined {
  const fileName = basename(relativePath).toLowerCase()
  const byName = BASENAME_TO_LANGUAGE.get(fileName)
  if (byName !== undefined) return byName
  const ext = extname(fileName).slice(1)
  if (!ext) return undefined
  return EXTENSION_TO_LANGUAGE.get(ext)
}

function flattenPreorder(nodes: readonly MutableFileTreeNode[], out: WorkspaceFileEntry[]): void {
  for (const node of nodes) {
    out.push(node.entry)
    if (node.children.length > 0) {
      flattenPreorder(node.children, out)
    }
  }
}

export function decodeUtf8Clean(buffer: Buffer, truncated: boolean): string {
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

/**
 * Lists files and directories under `rootPath` using bounded breadth-first discovery
 * (skipping noisy directories and symlinks) and returns them in depth-first preorder.
 */
export async function listWorkspaceFiles(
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

    type PreparedCandidate =
      | {
          readonly kind: 'search-dir'
          readonly fullPath: string
        }
      | {
          readonly kind: 'dir'
          readonly name: string
          readonly fullPath: string
          readonly relPath: string
        }
      | {
          readonly kind: 'file'
          readonly name: string
          readonly fullPath: string
          readonly relPath: string
        }

    const preparedCandidates: PreparedCandidate[] = []
    const filePathsToStat: string[] = []
    for (const dirent of candidates) {
      const fullPath = join(current.dirPath, dirent.name)
      const relPath = toPosixRelative(realRoot, fullPath)
      if (searching) {
        if (dirent.isDirectory()) {
          if (paths && !requestedDirectories.has(relPath)) continue
          preparedCandidates.push({ kind: 'search-dir', fullPath })
          continue
        }
        if (query && !relPath.toLowerCase().includes(query)) continue
        if (paths && !paths.has(relPath)) continue
      }
      if (dirent.isDirectory()) {
        preparedCandidates.push({ kind: 'dir', name: dirent.name, fullPath, relPath })
      } else {
        preparedCandidates.push({ kind: 'file', name: dirent.name, fullPath, relPath })
        filePathsToStat.push(fullPath)
      }
    }

    const statsByPath = new Map<string, Stats | null>()
    if (filePathsToStat.length > 0) {
      const maxNeededFileStats = Math.max(1, maxEntries - collectedCount + 4)
      const batchPaths =
        filePathsToStat.length <= maxNeededFileStats
          ? filePathsToStat
          : filePathsToStat.slice(0, maxNeededFileStats)
      const batchResults = await Promise.all(
        batchPaths.map((targetPath) => lstat(targetPath).catch(() => null))
      )
      for (let i = 0; i < batchPaths.length; i += 1) {
        statsByPath.set(batchPaths[i], batchResults[i])
      }
    }

    for (const item of preparedCandidates) {
      if (item.kind === 'search-dir') {
        if (current.depth < maxDepth) {
          queue.push({ dirPath: item.fullPath, depth: current.depth + 1, children: rootChildren })
        } else {
          depthLimited = true
        }
        continue
      }
      if (collectedCount >= maxEntries) {
        truncated = true
        break
      }

      if (item.kind === 'dir') {
        const node: MutableFileTreeNode = {
          entry: {
            path: item.relPath,
            name: item.name,
            kind: 'directory',
            depth: current.depth
          },
          children: []
        }
        current.children.push(node)
        collectedCount += 1
        if (current.depth + 1 <= maxDepth) {
          queue.push({
            dirPath: item.fullPath,
            depth: current.depth + 1,
            children: node.children
          })
        } else {
          depthLimited = true
        }
      } else {
        const info = statsByPath.has(item.fullPath)
          ? statsByPath.get(item.fullPath)
          : await lstat(item.fullPath).catch(() => null)
        if (!info || info.isSymbolicLink() || !info.isFile()) continue
        const entry: WorkspaceFileEntry = {
          path: item.relPath,
          name: item.name,
          kind: 'file',
          depth: current.depth,
          size: info.size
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
export async function readWorkspaceFilePreview(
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
