import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { rgPath } from '@vscode/ripgrep'

import { MAX_READ_BYTES } from '../contract'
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
  if (used <= MAX_READ_BYTES) return decodeWindow(buffer, used, offset)
  if (lastBreak < 0)
    throw new Error(
      `Line ${offset} exceeds the ${MAX_READ_BYTES / 1024} KiB read limit. Use offset=${offset + 1} to skip it.`
    )
  return decodeWindow(buffer, lastBreak, offset, line)
}

const defaultReadOperations: ReadOperations = {
  async readWindow(targetPath, offset, limit, signal, revalidate) {
    signal.throwIfAborted()
    const file = await open(targetPath, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      await revalidate?.()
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
    await writeFile(targetPath, content, 'utf8')
  }
}

const defaultEditOperations: EditOperations = {
  readFile: (targetPath) => readFile(targetPath, 'utf8'),
  writeFile: (targetPath, content) => writeFile(targetPath, content, 'utf8')
}

const defaultSearchOperations: SearchOperations = {
  async runRipgrep(args, cwd, signal) {
    signal.throwIfAborted()
    // Executables must live outside Electron's ASAR archive.
    const executable = rgPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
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

export {
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations
}
