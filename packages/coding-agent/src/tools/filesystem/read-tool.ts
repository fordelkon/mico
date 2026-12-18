import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { defineAgentTool, emitToolOutputDelta, MAX_READ_LINES, type AgentTool } from '../contract'
import { defaultReadOperations, type ReadOperations } from '../operations'
import { resolveWorkspacePath } from '../path-policy'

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

type ReadToolOptions = {
  operations?: ReadOperations
}

function createReadTool(options: ReadToolOptions = {}): AgentTool<ReadInput> {
  const operations = options.operations ?? defaultReadOperations
  return defineAgentTool({
    name: 'Read',
    description:
      'Read a window of complete UTF-8 lines in the workspace. Use 1-based offset and limit (up to 2,000 lines or 256 KiB). Follow the returned offset to continue.',
    promptSnippet:
      'Read UTF-8 text files in bounded line windows (up to 2,000 lines or 256 KiB per call).',
    promptGuidelines: [
      'Prefer Read over Bash (cat/head/tail) for inspecting workspace files.',
      'Read a file before editing or overwriting it, and follow the returned offset when content is truncated.'
    ],
    // Pure read with no side effects: always safe to run alongside other reads.
    isConcurrencySafe: () => true,
    operation: ({ file_path }) => ({ kind: 'file-read', path: file_path }),
    inputSchema: ReadInputSchema,
    async execute({ file_path, offset = 1, limit = MAX_READ_LINES }, context) {
      context.signal.throwIfAborted()
      const target = await resolveWorkspacePath(context.cwd, file_path)
      const window = await operations.readWindow(
        target.path,
        offset,
        limit,
        context.signal,
        target.revalidate
      )
      const output =
        window.hasMore && window.nextOffset !== undefined
          ? `${window.text}\n\n[More content available. Use offset=${window.nextOffset}.]`
          : window.text
      emitToolOutputDelta(context, { stream: 'preview', delta: output })
      const details: JsonObject = {
        path: file_path,
        offset,
        limit,
        linesReturned: window.linesReturned,
        hasMore: window.hasMore
      }
      if (window.nextOffset !== undefined) details.nextOffset = window.nextOffset
      return { output, details }
    }
  })
}

export { createReadTool, type ReadToolOptions }
