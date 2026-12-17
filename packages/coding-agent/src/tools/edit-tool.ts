import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { defineAgentTool, emitToolOutputDelta, MAX_WRITE_BYTES, type AgentTool } from './contract'
import {
  detectLineEnding,
  findClosestEditLine,
  findEditMatches,
  findLineNumberAtOffset,
  formatMultiMatchPreview,
  formatNumberedSnippet,
  generateWindowedDiff,
  splitBom
} from './edit-diff'
import { withFileMutationQueue } from './file-mutation-queue'
import { defaultEditOperations, type EditOperations } from './operations'
import { resolveWorkspacePath } from './path-policy'
import { checkWrittenFileSyntax } from './syntax-check'

const SingleEditHunkSchema = z.strictObject({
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
    .describe('Replace every occurrence of old_string. Defaults to false.')
})
type SingleEditHunk = z.infer<typeof SingleEditHunkSchema>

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
      'Optional extra sequential replacements applied atomically after old_string -> new_string. Omit when making a single replacement.'
    )
})
type EditInput = z.infer<typeof EditInputSchema>

type EditToolOptions = {
  operations?: EditOperations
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

type AppliedHunkResult = {
  nextLf: string
  replacements: number
  mode: 'exact' | 'fuzzy'
  beforeLf: string
  afterLf: string
}

function applySingleHunk(
  sourceLf: string,
  hunk: SingleEditHunk,
  hunkLabel: string
): AppliedHunkResult {
  const beforeLf = hunk.old_string.replaceAll('\r\n', '\n')
  const afterLf = hunk.new_string.replaceAll('\r\n', '\n')
  const replaceAll = hunk.replace_all ?? false

  const matchResult = findEditMatches(sourceLf, beforeLf)
  if (matchResult.spans.length === 0) {
    const hintLine = findClosestEditLine(sourceLf, beforeLf)
    const locationHint =
      hintLine !== null
        ? ` Closest candidate starts near line ${hintLine}:\n${formatNumberedSnippet(sourceLf, hintLine)}\nCheck exact indentation and surrounding lines.`
        : ' Read the file again and copy the exact text to replace.'
    throw new Error(`${hunkLabel}old_string was not found.${locationHint}`)
  }

  if (!replaceAll) {
    const hasOverlap =
      matchResult.spans.length > 1 ||
      (matchResult.mode === 'exact'
        ? sourceLf.indexOf(beforeLf, matchResult.spans[0].start + 1) >= 0
        : findEditMatches(sourceLf.slice(matchResult.spans[0].start + 1), beforeLf).spans.length >
          0)
    if (hasOverlap) {
      const lineNumbers = matchResult.spans
        .slice(0, 6)
        .map((span) => findLineNumberAtOffset(sourceLf, span.start))
      const locations =
        matchResult.spans.length > 1
          ? ` Found ${matchResult.spans.length} matches at line(s) ${lineNumbers.join(', ')}:\n${formatMultiMatchPreview(sourceLf, matchResult.spans)}\n`
          : ' '
      throw new Error(
        `${hunkLabel}old_string must match exactly once.${locations}Include more surrounding text, or set replace_all=true to change every occurrence.`
      )
    }
  }

  const selectedSpans = replaceAll ? matchResult.spans : [matchResult.spans[0]]
  let nextLf = ''
  let cursor = 0
  for (const span of selectedSpans) {
    nextLf += sourceLf.slice(cursor, span.start) + afterLf
    cursor = span.end
  }
  nextLf += sourceLf.slice(cursor)

  if (nextLf === sourceLf) {
    throw new Error(
      `${hunkLabel}produced no change. Re-read the file and provide an actual change.`
    )
  }

  return {
    nextLf,
    replacements: selectedSpans.length,
    mode: matchResult.mode,
    beforeLf,
    afterLf
  }
}

function createEditTool(options: EditToolOptions = {}): AgentTool<EditInput> {
  const operations = options.operations ?? defaultEditOperations
  const isLocalOperations = options.operations === undefined
  return defineAgentTool({
    name: 'Edit',
    description:
      'Edit an existing workspace file by exact string replacement. Read the file first. Supply file_path, old_string and new_string (and optional additional_edits for multiple atomic replacements in one file). Use replace_all only when every occurrence should change. This is not a regex or patch tool; use Write to create or fully replace a file.',
    promptSnippet:
      'Make targeted single or multi-hunk replacements in an existing workspace file while preserving BOM and line endings.',
    promptGuidelines: [
      'Read the file before calling Edit and include enough surrounding context for old_string to match uniquely.',
      'Use replace_all only when every occurrence in the file should change.'
    ],
    inputSchema: EditInputSchema,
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
      const { file_path } = input
      const hunks = resolveHunks(input)
      const { path: target, canonical } = await resolveWorkspacePath(context.cwd, file_path)
      return withFileMutationQueue(
        target,
        async () => {
          context.signal.throwIfAborted()
          const original = await operations.readFile(target)
          if (Buffer.byteLength(original, 'utf8') > MAX_WRITE_BYTES) {
            throw new Error(
              `File exceeds the ${MAX_WRITE_BYTES / 1024} KiB Edit size limit. Narrow edits or use a targeted script.`
            )
          }
          const { bom, content: withoutBom } = splitBom(original)
          const lineEnding = detectLineEnding(withoutBom)
          const sourceLf = withoutBom.replaceAll('\r\n', '\n')

          let currentLf = sourceLf
          let totalReplacements = 0
          let matchMode: 'exact' | 'fuzzy' = 'exact'
          const previewLines: string[] = []

          for (let index = 0; index < hunks.length; index += 1) {
            const label = hunks.length > 1 ? `Edit[${index}] ` : 'Edit '
            const applied = applySingleHunk(currentLf, hunks[index], label)
            currentLf = applied.nextLf
            totalReplacements += applied.replacements
            if (applied.mode === 'fuzzy') matchMode = 'fuzzy'
            previewLines.push(
              ...applied.beforeLf.split('\n').map((line) => `- ${line}`),
              ...applied.afterLf.split('\n').map((line) => `+ ${line}`)
            )
          }

          if (currentLf === sourceLf) {
            throw new Error(
              'Edit produced no change. Re-read the file and provide an actual change.'
            )
          }

          const summary = generateWindowedDiff(sourceLf, currentLf)
          context.signal.throwIfAborted()
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: previewLines.join('\n')
          })
          const finalContent =
            bom + (lineEnding === '\r\n' ? currentLf.replaceAll('\n', '\r\n') : currentLf)
          await operations.writeFile(target, finalContent)

          const syntaxError = isLocalOperations
            ? await checkWrittenFileSyntax(target, finalContent, context.signal)
            : null

          const baseOutput =
            hunks.length > 1
              ? `Successfully applied ${hunks.length} edit(s) (${totalReplacements} replacement(s)) in ${file_path}.`
              : `Successfully replaced ${totalReplacements} occurrence(s) in ${file_path}.`
          const output = syntaxError
            ? `${baseOutput}\n\n[Syntax error detected in ${file_path}]\n${syntaxError}`
            : baseOutput

          const details: JsonObject = {
            path: file_path,
            replacements: totalReplacements,
            matchMode,
            firstChangedLine: summary.firstChangedLine,
            addedLines: summary.addedLines,
            removedLines: summary.removedLines,
            diff: summary.diff
          }
          if (hunks.length > 1) details.editsApplied = hunks.length
          if (syntaxError) details.syntaxError = syntaxError

          return { output, details }
        },
        { canonicalPath: canonical }
      )
    }
  })
}

export { createEditTool, type EditToolOptions }
