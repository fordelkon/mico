import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { rgPath } from '@vscode/ripgrep'

import { MAX_READ_BYTES, MAX_WRITE_BYTES } from '../core/contract'
import { assertEditSize } from '../filesystem/edit-size'
import { scrubbedParentEnv } from './process/child'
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

/** Check the opened handle before reading or truncating, including on platforms without O_NOFOLLOW. */
async function verifyRegularFile(
  handle: FileHandle,
  targetPath: string,
  operation: 'Read' | 'Edit' | 'Write' | 'Rollback'
): Promise<number> {
  const info = await handle.stat({ bigint: true })
  if (!info.isFile()) {
    const kind = operation === 'Read' || operation === 'Edit' ? 'UTF-8 text file' : 'file target'
    throw new Error(`${operation} requires a regular ${kind}.`)
  }
  const pathStat = await lstat(targetPath, { bigint: true })
  if (info.dev !== pathStat.dev || info.ino !== pathStat.ino) {
    const suffix = operation === 'Rollback' ? '' : ' The operation was not executed.'
    throw new Error(
      `The file target changed while opening for ${operation.toLowerCase()}.${suffix}`
    )
  }
  return Number(info.size)
}

async function readRegularFileNoFollow(targetPath: string): Promise<string> {
  const handle = await openNoFollow(targetPath, constants.O_RDONLY | O_NONBLOCK_FLAG)
  try {
    const size = await verifyRegularFile(handle, targetPath, 'Edit')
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

async function writeRegularFileBytes(
  targetPath: string,
  buffer: Buffer,
  operation: 'Write' | 'Rollback'
): Promise<void> {
  const handle = await openNoFollow(
    targetPath,
    constants.O_WRONLY | constants.O_CREAT | O_NONBLOCK_FLAG,
    0o666
  )
  try {
    await verifyRegularFile(handle, targetPath, operation)
    await handle.truncate(0)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset)
      if (bytesWritten === 0) {
        const action = operation === 'Rollback' ? 'Rollback write' : 'Write'
        throw new Error(`${action} failed to make progress on target file.`)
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
  size: number,
  offset: number,
  limit: number,
  signal: AbortSignal
): Promise<ReadWindowResult> {
  const buffer = Buffer.alloc(Math.min(size, MAX_READ_BYTES + 1))
  let position = 0
  let line = 1
  let used = 0
  let lastBreak = -1
  while (position < size && used < buffer.length) {
    if (position) signal.throwIfAborted()
    const length = Math.min(size - position, buffer.length - used)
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
    if (offset === 1 && used === size && size <= MAX_WRITE_BYTES) {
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
      const size = await verifyRegularFile(file, canonical, 'Read')
      return await readFileHandleWindow(file, size, offset, limit, signal)
    } finally {
      await file.close()
    }
  }
}

function writeRegularFile(targetPath: string, content: string): Promise<void> {
  return writeRegularFileBytes(targetPath, Buffer.from(content, 'utf8'), 'Write')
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
  writeFile: writeRegularFile
}

const defaultEditOperations: EditOperations = {
  readFile: readRegularFileNoFollow,
  writeFile: writeRegularFile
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
  writeRegularFileBytes,
  type LocalSearchOperationsOptions
}
