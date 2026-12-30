import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { rgPath } from '@vscode/ripgrep'

import { MAX_READ_BYTES, MAX_WRITE_BYTES } from '../contract'
import { assertEditSize } from '../filesystem/edit-size'
import { scrubbedParentEnv } from './process'
import type {
  EditOperations,
  ReadOperations,
  ReadWindowResult,
  SearchOperations,
  WriteOperations
} from './types'

const MAX_SEARCH_OUTPUT_BYTES = 1024 * 1024
const SEARCH_TIMEOUT_MS = 30_000
const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0
const O_NONBLOCK_FLAG = constants.O_NONBLOCK ?? 0
const localReadFullBaselines = new WeakMap<ReadWindowResult, string>()

function getLocalReadFullBaseline(window: ReadWindowResult): string | undefined {
  return localReadFullBaselines.get(window)
}

function isUnsupportedNoFollowError(error: Error): boolean {
  return 'code' in error && (error.code === 'EINVAL' || error.code === 'ENOSYS')
}

async function openNoFollow(targetPath: string, flags: number, mode?: number): Promise<FileHandle> {
  if (O_NOFOLLOW_FLAG === 0) {
    return open(targetPath, flags, mode)
  }
  try {
    return await open(targetPath, flags | O_NOFOLLOW_FLAG, mode)
  } catch (error) {
    if (error instanceof Error && isUnsupportedNoFollowError(error)) {
      return open(targetPath, flags, mode)
    }
    throw error
  }
}

async function readRegularFileNoFollow(targetPath: string): Promise<string> {
  const handle = await openNoFollow(targetPath, constants.O_RDONLY | O_NONBLOCK_FLAG)
  try {
    const handleStat = await handle.stat({ bigint: true })
    if (!handleStat.isFile()) {
      throw new Error('Edit requires a regular UTF-8 text file.')
    }
    const pathStat = await lstat(targetPath, { bigint: true })
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw new Error(
        'The file target changed while opening for edit. The operation was not executed.'
      )
    }
    const size = Number(handleStat.size)
    assertEditSize(size, 'File', 'inspection')
    // The extra byte detects growth without letting a growing file bypass the allocation cap.
    const buffer = Buffer.alloc(size + 1)
    let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used)
      if (bytesRead === 0) break
      used += bytesRead
    }
    if (used !== size) throw new Error('File size changed during the edit. Re-read it and retry.')
    try {
      // Keep the BOM in the edit baseline and reject lossy decoding before any rewrite.
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, used)
      )
    } catch {
      throw new Error('File contains invalid UTF-8. Check its encoding before editing.')
    }
  } finally {
    await handle.close()
  }
}

async function writeRegularFileNoFollow(targetPath: string, content: string): Promise<void> {
  const handle = await openNoFollow(
    targetPath,
    constants.O_WRONLY | constants.O_CREAT | O_NONBLOCK_FLAG,
    0o666
  )
  try {
    const handleStat = await handle.stat({ bigint: true })
    if (!handleStat.isFile()) {
      throw new Error('Write requires a regular file target.')
    }
    const pathStat = await lstat(targetPath, { bigint: true })
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw new Error(
        'The file target changed while opening for write. The operation was not executed.'
      )
    }
    await handle.truncate(0)
    const buffer = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset)
      if (bytesWritten === 0) {
        throw new Error('Write failed to make progress on target file.')
      }
      offset += bytesWritten
    }
  } finally {
    await handle.close()
  }
}

function countReturnedLines(text: string): number {
  if (text.length === 0) return 0
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text
  if (normalized.length === 0) return 1
  let lines = 1
  for (let index = 0; index < normalized.length; index++) {
    if (normalized.charCodeAt(index) === 10) lines++
  }
  return lines
}

function decodeWindow(
  buffer: Buffer,
  end: number,
  offset: number,
  next?: number
): ReadWindowResult {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: offset !== 1 }).decode(
      buffer.subarray(0, end)
    )
  } catch {
    throw new Error('Selected lines are not valid UTF-8 text.')
  }
  if (next === undefined) {
    return {
      text,
      linesReturned: countReturnedLines(text),
      hasMore: false
    }
  }
  return {
    text,
    linesReturned: Math.max(0, next - offset),
    hasMore: true,
    nextOffset: next
  }
}

/** Scan for the requested offset without retaining skipped bytes or decoding partial lines. */
async function readFileHandleWindow(
  file: FileHandle,
  offset: number,
  limit: number,
  signal: AbortSignal
): Promise<ReadWindowResult> {
  const stats = await file.stat()
  if (!stats.isFile()) throw new Error('Read requires a regular UTF-8 text file.')
  const buffer = Buffer.alloc(Math.min(stats.size, MAX_READ_BYTES + 1))
  let position = 0
  let line = 1
  let used = 0
  let lastBreak = -1
  while (position < stats.size && used < buffer.length) {
    if (position) signal.throwIfAborted()
    const length = Math.min(stats.size - position, buffer.length - used)
    const { bytesRead } = await file.read(buffer, used, length, position)
    if (!bytesRead) break
    position += bytesRead
    let cursor = used
    used += bytesRead
    if (line < offset) {
      const chunk = buffer.subarray(0, used)
      while (line < offset && cursor < used) {
        const next = chunk.indexOf(10, cursor)
        if (next === -1) {
          cursor = used
          break
        }
        line++
        cursor = next + 1
      }
      buffer.copyWithin(0, cursor, used)
      used -= cursor
      cursor = 0
    }
    const window = buffer.subarray(0, used)
    while (cursor < used) {
      const next = window.indexOf(10, cursor)
      if (next === -1) break
      lastBreak = next
      line++
      if (line - offset === limit) return decodeWindow(buffer, next, offset, line)
      cursor = next + 1
    }
  }
  if (line < offset) throw new Error(`Offset ${offset} is beyond the end of the file.`)
  if (used <= MAX_READ_BYTES) {
    const result = decodeWindow(buffer, used, offset)
    if (offset === 1 && used === stats.size && stats.size <= MAX_WRITE_BYTES) {
      const hasUtf8Bom = used >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
      localReadFullBaselines.set(result, hasUtf8Bom ? `\uFEFF${result.text}` : result.text)
    }
    return result
  }
  if (lastBreak < 0)
    throw new Error(
      `Line ${offset} exceeds the ${MAX_READ_BYTES / 1024} KiB read limit. Use offset=${offset + 1} to skip it.`
    )
  return decodeWindow(buffer, lastBreak, offset, line)
}

const defaultReadOperations: ReadOperations = {
  async readWindow(targetPath, offset, limit, signal, revalidate) {
    signal.throwIfAborted()
    const canonical = await realpath(targetPath)
    const file = await openNoFollow(canonical, constants.O_RDONLY | O_NONBLOCK_FLAG)
    try {
      await revalidate?.()
      const handleStat = await file.stat({ bigint: true })
      if (!handleStat.isFile()) throw new Error('Read requires a regular UTF-8 text file.')
      const pathStat = await lstat(canonical, { bigint: true })
      if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
        throw new Error(
          'The file target changed while opening for read. The operation was not executed.'
        )
      }
      return await readFileHandleWindow(file, offset, limit, signal)
    } finally {
      await file.close()
    }
  }
}

const defaultWriteOperations: WriteOperations = {
  async exists(targetPath) {
    try {
      await access(targetPath)
      return true
    } catch {
      return false
    }
  },
  async mkdir(dirPath) {
    await mkdir(dirPath, { recursive: true })
  },
  async writeFile(targetPath, content) {
    await writeRegularFileNoFollow(targetPath, content)
  }
}

const defaultEditOperations: EditOperations = {
  readFile: (targetPath) => readRegularFileNoFollow(targetPath),
  writeFile: (targetPath, content) => writeRegularFileNoFollow(targetPath, content)
}

interface LocalSearchOperationsOptions {
  /** Optional explicit ripgrep binary path (lets hosts inject unpacked paths without ASAR heuristics). */
  readonly rgPath?: string
}

function createLocalSearchOperations(options: LocalSearchOperationsOptions = {}): SearchOperations {
  const executable = options.rgPath ?? rgPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  return {
    async runRipgrep(args, cwd, signal) {
      signal.throwIfAborted()
      const output = await new Promise<string>((resolve, reject) => {
        execFile(
          executable,
          ['--no-config', '--color', 'never', '--no-follow', ...args],
          {
            cwd,
            env: scrubbedParentEnv(),
            signal,
            windowsHide: true,
            timeout: SEARCH_TIMEOUT_MS,
            maxBuffer: MAX_SEARCH_OUTPUT_BYTES,
            encoding: 'utf8'
          },
          (error, stdout, stderr) => {
            if (error && error.code !== 1) {
              reject(
                new Error(
                  `Search failed: ${stderr.trim() || error.message}. Narrow the path or pattern and retry.`
                )
              )
            } else resolve(stdout)
          }
        )
      })
      return output.trimEnd() ? output.trimEnd().split(/\r?\n/) : []
    },
    async isDirectory(targetPath) {
      return (await stat(targetPath)).isDirectory()
    }
  }
}

const defaultSearchOperations: SearchOperations = createLocalSearchOperations()

export {
  createLocalSearchOperations,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  getLocalReadFullBaseline,
  type LocalSearchOperationsOptions
}
