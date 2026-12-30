import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'
import {
  prepareEditArguments,
  type SingleEditHunk,
  SingleEditHunkSchema
} from '@mico/protocol/schemas'

import {
  defineAgentTool,
  emitToolOutputDelta,
  ToolExecutionFailureError,
  type AgentTool
} from '../contract'
import {
  applyEditHunks,
  detectLineEnding,
  findClosestEditLine,
  findEditMatches,
  findLineNumberAtOffset,
  formatNumberedSnippet,
  generateWindowedDiff,
  splitBom
} from './edit-diff'
import { assertEditSize } from './edit-size'
import {
  computeContentHash,
  shortContentHash,
  verifyFileContent,
  type FileContentTracker
} from './file-content-tracker'
import { withFileMutationQueue } from './file-mutation-queue'
import { fileMutationResult } from './file-mutation-result'
import { defaultEditOperations } from '../operations/filesystem'
import type { EditOperations } from '../operations/types'
import { resolveWorkspacePath } from '../../workspace/fs/path-policy'

const EXPECTED_HASH_SCHEMA = z
  .string()
  .regex(
    /^[a-fA-F0-9]{16,64}$/,
    'expected_hash must be a 16-64 character hexadecimal SHA-256 prefix or digest.'
  )
  .optional()
  .describe(
    'Optional 16-64 hex SHA-256 prefix or full digest of the expected file contents for optimistic compare-and-swap.'
  )

const EditInputSchema = z.strictObject({
  file_path: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'))
    .describe('Path of the file to edit inside the workspace; prefer an absolute path.'),
  old_string: z
    .string()
    .min(1)
    .describe(
      'Exact text to replace, including whitespace. Must match uniquely unless replace_all is true.'
    ),
  new_string: z
    .string()
    .describe(
      'Replacement text, different from old_string. Use an empty string to delete the matched text.'
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence of old_string. Defaults to false.'),
  additional_edits: z
    .array(SingleEditHunkSchema)
    .max(19)
    .optional()
    .describe(
      'Optional extra non-overlapping replacements matched against the original file and applied atomically with old_string -> new_string. Omit when making a single replacement.'
    ),
  expected_hash: EXPECTED_HASH_SCHEMA
})
type EditInput = z.infer<typeof EditInputSchema>

const EditOutputSchema = z.object({
  path: z.string(),
  contentHash: z.string(),
  replacements: z.number().int(),
  matchMode: z.enum(['exact', 'fuzzy']),
  firstChangedLine: z.number().int().nullable(),
  addedLines: z.number().int(),
  removedLines: z.number().int(),
  diff: z.string(),
  editsApplied: z.number().int().optional(),
  syntaxError: z.string().optional()
})
type EditOutput = z.infer<typeof EditOutputSchema>

type EditSyntaxChecker = (
  filePath: string,
  content: string,
  signal: AbortSignal
) => Promise<string | null>

type EditToolOptions = {
  operations?: EditOperations
  contentTracker?: FileContentTracker
  checkSyntax?: EditSyntaxChecker
}

function resolveHunks(input: EditInput): SingleEditHunk[] {
  const first: SingleEditHunk = {
    old_string: input.old_string,
    new_string: input.new_string,
    replace_all: input.replace_all
  }
  return input.additional_edits && input.additional_edits.length > 0
    ? [first, ...input.additional_edits]
    : [first]
}

function formatEditConflictMessage(
  filePath: string,
  reason: 'expected_hash_mismatch' | 'stale_since_read',
  expectedHash: string,
  actualHash: string,
  sourceLf: string,
  firstOldString: string
): string {
  const expectedPrefix = shortContentHash(expectedHash)
  const currentPrefix = shortContentHash(actualHash)
  const firstBeforeLf = firstOldString.replaceAll('\r\n', '\n')
  const liveMatches = findEditMatches(sourceLf, firstBeforeLf)
  const snippetLine =
    liveMatches.spans.length > 0
      ? findLineNumberAtOffset(sourceLf, liveMatches.spans[0].start)
      : (findClosestEditLine(sourceLf, firstBeforeLf) ?? (sourceLf.length > 0 ? 1 : null))
  const snippetBlock =
    snippetLine !== null
      ? `\nLive file near line ${snippetLine}:\n${formatNumberedSnippet(sourceLf, snippetLine)}`
      : ''

  if (reason === 'expected_hash_mismatch') {
    return (
      `Edit conflict on ${filePath}: expected_hash (${expectedPrefix}) does not match current file hash (${currentPrefix}).` +
      `${snippetBlock}\nRe-read ${filePath} or retry Edit with expected_hash="${currentPrefix}".`
    )
  }

  return (
    `Edit conflict on ${filePath}: file changed on disk since it was last read or written (expected ${expectedPrefix}, current hash ${currentPrefix}).` +
    `${snippetBlock}\nRe-read ${filePath} to inspect the latest contents, or retry Edit with expected_hash="${currentPrefix}".`
  )
}

function createEditTool(options: EditToolOptions = {}): AgentTool<EditInput, EditOutput> {
  const operations = options.operations ?? defaultEditOperations
  const isLocalOperations = options.operations === undefined
  return defineAgentTool({
    name: 'Edit',
    description:
      'Edit an existing UTF-8 workspace file by exact string replacement. Source and result must each fit in 1 MiB. Read the file first. Supply file_path, old_string and new_string (and optional additional_edits for multiple atomic replacements in one file). Use replace_all only when every occurrence should change. Use Write to create or fully replace a file.',
    promptSnippet:
      'Make targeted single or multi-hunk replacements in an existing workspace file while preserving BOM and line endings.',
    promptGuidelines: [
      'Read the file before calling Edit and include enough surrounding context for old_string to match uniquely.',
      'Use replace_all only when every occurrence in the file should change.'
    ],
    prepareArguments: prepareEditArguments,
    inputSchema: EditInputSchema,
    outputSchema: EditOutputSchema,
    codeMode: { namespace: 'tools', method: 'edit' },
    operation: ({ file_path }) => ({ kind: 'file-write', path: file_path, allowMissing: false }),
    async validateInput({ old_string, new_string, additional_edits }) {
      if (old_string === new_string) {
        return {
          message:
            'Edit old_string and new_string are identical. Re-read the file and provide an actual change.'
        }
      }
      if (additional_edits !== undefined) {
        for (let index = 0; index < additional_edits.length; index += 1) {
          if (additional_edits[index].old_string === additional_edits[index].new_string) {
            return {
              message: `Edit additional_edits[${index}] old_string and new_string are identical. Re-read the file and provide an actual change.`
            }
          }
        }
      }
      return null
    },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const { file_path, expected_hash } = input
      const hunks = resolveHunks(input)
      const target = await resolveWorkspacePath(context.cwd, file_path)
      return withFileMutationQueue(
        target.path,
        async () => {
          context.signal.throwIfAborted()
          await target.revalidate()
          const original = await operations.readFile(target.canonical)
          assertEditSize(Buffer.byteLength(original, 'utf8'), 'File')
          const { bom, content: withoutBom } = splitBom(original)
          const lineEnding = detectLineEnding(withoutBom)
          const sourceLf = withoutBom.replaceAll('\r\n', '\n')

          const verification = verifyFileContent(
            options.contentTracker,
            target.canonical,
            original,
            expected_hash
          )
          if (!verification.ok) {
            const expectedPrefix = shortContentHash(verification.expectedHash)
            const currentPrefix = shortContentHash(verification.actualHash)
            throw new ToolExecutionFailureError(
              formatEditConflictMessage(
                file_path,
                verification.reason,
                verification.expectedHash,
                verification.actualHash,
                sourceLf,
                hunks[0].old_string
              ),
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

          const applied = applyEditHunks(sourceLf, hunks)
          const finalContent =
            bom + (lineEnding === '\r\n' ? applied.nextLf.replaceAll('\n', '\r\n') : applied.nextLf)
          assertEditSize(Buffer.byteLength(finalContent, 'utf8'), 'Edited content')

          const summary = generateWindowedDiff(sourceLf, applied.nextLf)
          context.signal.throwIfAborted()
          await target.revalidate()
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: applied.previewLines.join('\n')
          })
          await operations.writeFile(target.canonical, finalContent)

          const contentHash = shortContentHash(
            options.contentTracker
              ? options.contentTracker.record(target.canonical, finalContent).sha256
              : computeContentHash(finalContent)
          )

          const syntaxError =
            isLocalOperations && options.checkSyntax !== undefined
              ? await options.checkSyntax(target.path, finalContent, context.signal)
              : null

          const baseOutput =
            hunks.length > 1
              ? `Successfully applied ${hunks.length} edit(s) (${applied.totalReplacements} replacement(s)) in ${file_path}.`
              : `Successfully replaced ${applied.totalReplacements} occurrence(s) in ${file_path}.`
          const details: JsonObject = {
            path: file_path,
            subject: { path: file_path },
            contentHash,
            replacements: applied.totalReplacements,
            matchMode: applied.matchMode,
            firstChangedLine: summary.firstChangedLine,
            addedLines: summary.addedLines,
            removedLines: summary.removedLines,
            diff: summary.diff
          }
          if (hunks.length > 1) details.editsApplied = hunks.length
          const structuredContent: JsonObject = {
            path: file_path,
            contentHash,
            replacements: applied.totalReplacements,
            matchMode: applied.matchMode,
            firstChangedLine: summary.firstChangedLine,
            addedLines: summary.addedLines,
            removedLines: summary.removedLines,
            diff: summary.diff
          }
          if (hunks.length > 1) structuredContent.editsApplied = hunks.length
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

export { createEditTool, prepareEditArguments, type EditSyntaxChecker, type EditToolOptions }
