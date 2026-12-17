import * as z from 'zod'

import { defineAgentTool, emitToolOutputDelta, MAX_WRITE_BYTES, type AgentTool } from './contract'
import {
  detectLineEnding,
  findClosestEditLine,
  findEditMatches,
  findLineNumberAtOffset,
  generateWindowedDiff,
  splitBom
} from './edit-diff'
import { withFileMutationQueue } from './file-mutation-queue'
import { defaultEditOperations, type EditOperations } from './operations'
import { resolveWorkspacePath } from './path-policy'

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
    .describe('Replace every occurrence of old_string. Defaults to false.')
})
type EditInput = z.infer<typeof EditInputSchema>

type EditToolOptions = {
  operations?: EditOperations
}

function createEditTool(options: EditToolOptions = {}): AgentTool<EditInput> {
  const operations = options.operations ?? defaultEditOperations
  return defineAgentTool({
    name: 'Edit',
    description:
      'Edit an existing workspace file by exact string replacement. Read the file first. Supply file_path, old_string and new_string. Use replace_all only when every occurrence should change. This is not a regex or patch tool; use Write to create a file.',
    promptSnippet:
      'Make targeted replacements in an existing workspace file while preserving BOM and line endings.',
    promptGuidelines: [
      'Read the file before calling Edit and include enough surrounding context for old_string to match uniquely.',
      'Use replace_all only when every occurrence in the file should change.'
    ],
    inputSchema: EditInputSchema,
    operation: ({ file_path }) => ({ kind: 'file-write', path: file_path, allowMissing: false }),
    async validateInput({ old_string, new_string }) {
      return old_string === new_string
        ? {
            message:
              'Edit old_string and new_string are identical. Re-read the file and provide an actual change.'
          }
        : null
    },
    async execute({ file_path, old_string, new_string, replace_all = false }, context) {
      context.signal.throwIfAborted()
      const { path: target } = await resolveWorkspacePath(context.cwd, file_path)
      return withFileMutationQueue(target, async () => {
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
        const beforeLf = old_string.replaceAll('\r\n', '\n')
        const afterLf = new_string.replaceAll('\r\n', '\n')

        const matchResult = findEditMatches(sourceLf, beforeLf)
        if (matchResult.spans.length === 0) {
          const hintLine = findClosestEditLine(sourceLf, beforeLf)
          const locationHint =
            hintLine !== null
              ? ` Closest candidate starts near line ${hintLine}; check indentation and surrounding lines.`
              : ''
          throw new Error(
            `Edit old_string was not found.${locationHint} Read the file again and copy the exact text to replace.`
          )
        }

        if (!replace_all) {
          const hasOverlap =
            matchResult.spans.length > 1 ||
            (matchResult.mode === 'exact'
              ? sourceLf.indexOf(beforeLf, matchResult.spans[0].start + 1) >= 0
              : findEditMatches(sourceLf.slice(matchResult.spans[0].start + 1), beforeLf).spans
                  .length > 0)
          if (hasOverlap) {
            const lineNumbers = matchResult.spans
              .slice(0, 6)
              .map((span) => findLineNumberAtOffset(sourceLf, span.start))
            const locations =
              matchResult.spans.length > 1
                ? ` Found ${matchResult.spans.length} matches at line(s) ${lineNumbers.join(', ')}.`
                : ''
            throw new Error(
              `Edit old_string must match exactly once.${locations} Include more surrounding text, or set replace_all=true to change every occurrence.`
            )
          }
        }

        const selectedSpans = replace_all ? matchResult.spans : [matchResult.spans[0]]
        let nextLf = ''
        let cursor = 0
        for (const span of selectedSpans) {
          nextLf += sourceLf.slice(cursor, span.start) + afterLf
          cursor = span.end
        }
        nextLf += sourceLf.slice(cursor)

        if (nextLf === sourceLf)
          throw new Error('Edit produced no change. Re-read the file and provide an actual change.')

        const summary = generateWindowedDiff(sourceLf, nextLf)
        context.signal.throwIfAborted()
        emitToolOutputDelta(context, {
          stream: 'preview',
          delta: [
            ...beforeLf.split('\n').map((line) => `- ${line}`),
            ...afterLf.split('\n').map((line) => `+ ${line}`)
          ].join('\n')
        })
        const finalContent =
          bom + (lineEnding === '\r\n' ? nextLf.replaceAll('\n', '\r\n') : nextLf)
        await operations.writeFile(target, finalContent)
        return {
          output: `Successfully replaced ${selectedSpans.length} occurrence(s) in ${file_path}.`,
          details: {
            path: file_path,
            replacements: selectedSpans.length,
            matchMode: matchResult.mode,
            firstChangedLine: summary.firstChangedLine,
            addedLines: summary.addedLines,
            removedLines: summary.removedLines,
            diff: summary.diff
          }
        }
      })
    }
  })
}

export { createEditTool, type EditToolOptions }
