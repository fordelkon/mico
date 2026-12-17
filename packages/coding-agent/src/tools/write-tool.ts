import { dirname } from 'node:path'

import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { defineAgentTool, emitToolOutputDelta, MAX_WRITE_BYTES, type AgentTool } from './contract'
import { withFileMutationQueue } from './file-mutation-queue'
import { defaultWriteOperations, type WriteOperations } from './operations'
import { resolveWorkspacePath } from './path-policy'
import { checkWrittenFileSyntax } from './syntax-check'

const WriteInputSchema = z.strictObject({
  file_path: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'))
    .describe(
      'Path of the file to create or overwrite inside the workspace; prefer an absolute path.'
    ),
  content: z
    .string()
    .refine((value) => new TextEncoder().encode(value).byteLength <= MAX_WRITE_BYTES)
    .describe('Complete UTF-8 file content. An empty string creates or clears an empty file.')
})
type WriteInput = z.infer<typeof WriteInputSchema>

type WriteToolOptions = {
  operations?: WriteOperations
}

function createWriteTool(options: WriteToolOptions = {}): AgentTool<WriteInput> {
  const operations = options.operations ?? defaultWriteOperations
  const isLocalOperations = options.operations === undefined
  return defineAgentTool({
    name: 'Write',
    description:
      'Create or overwrite a workspace file with complete UTF-8 content. Requires file_path and content. Creates parent directories. Read existing files before overwriting; prefer Edit for targeted replacements.',
    promptSnippet:
      'Create or overwrite a workspace file with complete UTF-8 content, creating parent directories as needed.',
    promptGuidelines: [
      'Use Write for new files or complete rewrites; prefer Edit for targeted changes to existing files.',
      'Read an existing file before overwriting it with Write.'
    ],
    inputSchema: WriteInputSchema,
    operation: ({ file_path }) => ({ kind: 'file-write', path: file_path, allowMissing: true }),
    async execute({ file_path, content }, context) {
      context.signal.throwIfAborted()
      const { path: target, canonical } = await resolveWorkspacePath(context.cwd, file_path, {
        allowMissing: true
      })
      return withFileMutationQueue(
        target,
        async () => {
          context.signal.throwIfAborted()
          const existed = await operations.exists(target)
          // This is a preview of the already validated input, not a claim that the
          // file has been written. The final tool result remains the commit signal.
          emitToolOutputDelta(context, { stream: 'preview', delta: content })
          await operations.mkdir(dirname(target))
          context.signal.throwIfAborted()
          await operations.writeFile(target, content)
          const bytesWritten = Buffer.byteLength(content, 'utf8')
          const syntaxError = isLocalOperations
            ? await checkWrittenFileSyntax(target, content, context.signal)
            : null
          const baseOutput = `${existed ? 'Replaced' : 'Created'} ${file_path}.`
          const output = syntaxError
            ? `${baseOutput}\n\n[Syntax error detected in ${file_path}]\n${syntaxError}`
            : baseOutput
          const details: JsonObject = {
            path: file_path,
            operation: existed ? 'replaced' : 'created',
            bytesWritten
          }
          if (syntaxError) details.syntaxError = syntaxError
          return { output, details }
        },
        { canonicalPath: canonical }
      )
    }
  })
}

export { createWriteTool, type WriteToolOptions }
