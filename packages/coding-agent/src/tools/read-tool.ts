import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

import * as z from 'zod'

import {
  defineAgentTool,
  emitToolOutputDelta,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  type AgentTool
} from './contract'
import { resolveWorkspacePath } from './path-policy'

const ReadInputSchema = z.strictObject({
  file_path: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'))
    .describe('Path of the UTF-8 text file inside the workspace; prefer an absolute path.'),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(MAX_READ_LINES).optional()
})
type ReadInput = z.infer<typeof ReadInputSchema>

/** Scan for the requested offset without retaining skipped bytes or decoding partial lines. */
async function readWindow(file: FileHandle, offset: number, limit: number, signal: AbortSignal) {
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

function decodeWindow(buffer: Buffer, end: number, offset: number, next?: number): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: offset !== 1 }).decode(
      buffer.subarray(0, end)
    )
  } catch {
    throw new Error('Selected lines are not valid UTF-8 text.')
  }
  return next === undefined ? text : `${text}\n\n[More content available. Use offset=${next}.]`
}

function createReadTool(): AgentTool<ReadInput> {
  return defineAgentTool({
    name: 'Read',
    description:
      'Read a window of complete UTF-8 lines in the workspace. Use 1-based offset and limit (up to 2,000 lines or 256 KiB). Follow the returned offset to continue.',
    // Pure read with no side effects: always safe to run alongside other reads.
    isConcurrencySafe: () => true,
    operation: ({ file_path }) => ({ kind: 'file-read', path: file_path }),
    inputSchema: ReadInputSchema,
    async execute({ file_path, offset = 1, limit = MAX_READ_LINES }, context) {
      context.signal.throwIfAborted()
      const target = await resolveWorkspacePath(context.cwd, file_path)
      const file = await open(target.path, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        await target.revalidate()
        const output = await readWindow(file, offset, limit, context.signal)
        emitToolOutputDelta(context, { stream: 'preview', delta: output })
        return { output }
      } finally {
        await file.close()
      }
    }
  })
}

export { createReadTool }
