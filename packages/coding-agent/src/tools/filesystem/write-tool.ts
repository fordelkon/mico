import { dirname } from 'node:path'

import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import {
  defineAgentTool,
  emitToolOutputDelta,
  MAX_WRITE_BYTES,
  ToolExecutionFailureError,
  type AgentTool
} from '../contract'
import {
  computeContentHash,
  shortContentHash,
  verifyFileContent,
  type FileContentTracker
} from './file-content-tracker'
import { withFileMutationQueue } from './file-mutation-queue'
import { fileMutationResult } from './file-mutation-result'
import { defaultEditOperations, defaultWriteOperations } from '../operations/filesystem'
import type { WriteOperations } from '../operations/types'
import { resolveWorkspacePath } from '../../workspace/fs/path-policy'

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
    .refine(
      (value) =>
        value.length * 3 <= MAX_WRITE_BYTES || Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES
    )
    .describe('Complete UTF-8 file content. An empty string creates or clears an empty file.'),
  expected_hash: z
    .string()
    .regex(
      /^[a-fA-F0-9]{16,64}$/,
      'expected_hash must be a 16-64 character hexadecimal SHA-256 prefix or digest.'
    )
    .optional()
    .describe(
      'Optional 16-64 hex SHA-256 prefix or full digest of the expected existing file contents for optimistic compare-and-swap.'
    )
})
type WriteInput = z.infer<typeof WriteInputSchema>

const WriteOutputSchema = z.object({
  path: z.string(),
  operation: z.enum(['created', 'replaced']),
  bytesWritten: z.number().int(),
  contentHash: z.string(),
  syntaxError: z.string().optional()
})
type WriteOutput = z.infer<typeof WriteOutputSchema>

type WriteToolOperations = WriteOperations & {
  readFile?: (targetPath: string) => Promise<string>
}

type WriteSyntaxChecker = (
  filePath: string,
  content: string,
  signal: AbortSignal
) => Promise<string | null>

type WriteToolOptions = {
  operations?: WriteToolOperations
  contentTracker?: FileContentTracker
  checkSyntax?: WriteSyntaxChecker
}

async function readExistingForWrite(
  operations: WriteToolOperations,
  isLocalOperations: boolean,
  targetPath: string
): Promise<string | null> {
  if (operations.readFile) return operations.readFile(targetPath)
  if (isLocalOperations) return defaultEditOperations.readFile(targetPath)
  return null
}

function createWriteTool(options: WriteToolOptions = {}): AgentTool<WriteInput, WriteOutput> {
  const operations: WriteToolOperations = options.operations ?? defaultWriteOperations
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
    outputSchema: WriteOutputSchema,
    codeMode: { namespace: 'tools', method: 'write' },
    operation: ({ file_path }) => ({ kind: 'file-write', path: file_path, allowMissing: true }),
    async execute({ file_path, content, expected_hash }, context) {
      context.signal.throwIfAborted()
      const target = await resolveWorkspacePath(context.cwd, file_path, {
        allowMissing: true
      })
      return withFileMutationQueue(
        target.path,
        async () => {
          context.signal.throwIfAborted()
          await target.revalidate()
          const existed = await operations.exists(target.canonical)

          if (!existed && expected_hash !== undefined) {
            const expectedPrefix = shortContentHash(expected_hash.trim().toLowerCase())
            throw new ToolExecutionFailureError(
              `Write conflict on ${file_path}: expected_hash (${expectedPrefix}) was provided, but ${file_path} does not exist on disk.`,
              {
                details: {
                  path: file_path,
                  subject: { path: file_path },
                  conflictReason: 'expected_hash_mismatch',
                  expectedHash: expectedPrefix
                }
              }
            )
          }

          const hasTrackedBaseline = options.contentTracker?.get(target.canonical) !== undefined
          if (existed && (expected_hash !== undefined || hasTrackedBaseline)) {
            const currentDisk = await readExistingForWrite(
              operations,
              isLocalOperations,
              target.canonical
            )
            if (currentDisk === null) {
              if (expected_hash !== undefined) {
                throw new ToolExecutionFailureError(
                  `Write cannot verify expected_hash on ${file_path} because the configured WriteOperations does not provide readFile.`
                )
              }
            } else {
              const verification = verifyFileContent(
                options.contentTracker,
                target.canonical,
                currentDisk,
                expected_hash
              )
              if (!verification.ok) {
                const expectedPrefix = shortContentHash(verification.expectedHash)
                const currentPrefix = shortContentHash(verification.actualHash)
                const reasonText =
                  verification.reason === 'expected_hash_mismatch'
                    ? `expected_hash (${expectedPrefix}) does not match current file hash (${currentPrefix})`
                    : `file changed on disk since it was last read or written (expected ${expectedPrefix}, current hash ${currentPrefix})`
                throw new ToolExecutionFailureError(
                  `Write conflict on ${file_path}: ${reasonText}. Re-read ${file_path} or retry Write with expected_hash="${currentPrefix}".`,
                  {
                    details: {
                      path: file_path,
                      subject: { path: file_path },
                      conflictReason: verification.reason,
                      expectedHash: expectedPrefix,
                      currentHash: currentPrefix
                    }
                  }
                )
              }
            }
          }

          // This is a preview of the already validated input, not a claim that the
          // file has been written. The final tool result remains the commit signal.
          emitToolOutputDelta(context, { stream: 'preview', delta: content })
          await operations.mkdir(dirname(target.canonical))
          context.signal.throwIfAborted()
          await target.revalidate()
          await operations.writeFile(target.canonical, content)
          const contentHash = shortContentHash(
            options.contentTracker
              ? options.contentTracker.record(target.canonical, content).sha256
              : computeContentHash(content)
          )
          const bytesWritten = Buffer.byteLength(content, 'utf8')
          const syntaxError =
            isLocalOperations && options.checkSyntax !== undefined
              ? await options.checkSyntax(target.path, content, context.signal)
              : null
          const baseOutput = `${existed ? 'Replaced' : 'Created'} ${file_path}.`
          const details: JsonObject = {
            path: file_path,
            subject: { path: file_path },
            operation: existed ? 'replaced' : 'created',
            bytesWritten,
            contentHash
          }
          const structuredContent: JsonObject = {
            path: file_path,
            operation: existed ? 'replaced' : 'created',
            bytesWritten,
            contentHash
          }
          if (syntaxError !== null) structuredContent.syntaxError = syntaxError
          return {
            ...fileMutationResult(file_path, baseOutput, details, syntaxError),
            structuredContent
          }
        },
        { canonicalPath: target.canonical }
      )
    }
  })
}

export { createWriteTool, type WriteSyntaxChecker, type WriteToolOperations, type WriteToolOptions }
