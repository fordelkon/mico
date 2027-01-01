import * as z from 'zod'
import { MAX_CODE_PROGRAM_CHARS } from '../types/code-mode'
import {
  type StoredToolTrace,
  TOOL_ERROR_KINDS,
  type ToolTraceEditEntry,
  type ToolTraceInput,
  type ToolTraceSourceInput
} from '../types/tool-trace'
import { ChatToolTraceInputSchema, ChatToolTracePresentationSchema } from './chat'
import { MAX_EDITS_PER_FILE, prepareEditArguments, SingleEditHunkSchema } from './edit-arguments'
import { mcpTraceFields } from './mcp'

const ToolErrorKindSchema = z.enum(TOOL_ERROR_KINDS)

const StoredToolTraceSchema = z.object({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(64),
  input: ChatToolTraceInputSchema,
  presentation: ChatToolTracePresentationSchema.optional(),
  status: z.enum(['completed', 'failed']),
  summary: z.string().trim().min(1).max(500),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative(),
  errorKind: ToolErrorKindSchema.optional(),
  durationMs: z.number().int().nonnegative().optional()
}) satisfies z.ZodType<StoredToolTrace>

const SourceInputSchema = z.object({
  query: z.string().optional(),
  // Accepts both Grep modes ('files' | 'content') and DelegateResearch modes ('isolated' | 'fork').
  mode: z.enum(['files', 'content', 'isolated', 'fork']).optional(),
  glob: z.string().optional(),
  command: z.string().optional(),
  code: z.string().optional(),
  content: z.string().optional(),
  expected_hash: z.string().optional(),
  file_path: z.string().optional(),
  pattern: z.string().optional(),
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  replace_all: z.boolean().optional(),
  additional_edits: z
    .array(SingleEditHunkSchema)
    .max(MAX_EDITS_PER_FILE - 1)
    .optional(),
  path: z.string().optional(),
  skill_id: z.string().optional(),
  relative_path: z.string().optional()
})

const ExtendedTraceInputSchema = SourceInputSchema.extend({
  tool: mcpTraceFields.tool,
  command: z
    .string()
    .max(64 * 1024)
    .optional(),
  code: z.string().max(MAX_CODE_PROGRAM_CHARS).optional(),
  path: z.string().max(4_096).optional(),
  __micoPresentation: ChatToolTracePresentationSchema.optional()
})

function normalizeTraceFields(
  input: z.infer<typeof SourceInputSchema>
): Pick<ToolTraceSourceInput, 'mode' | 'path' | 'query' | 'edits'> {
  // ChatToolTraceInput.mode displays Grep modes ('files' | 'content'); DelegateResearch modes
  // ('isolated' | 'fork') are accepted at validation and reported via trace.details.mode.
  const mode: 'files' | 'content' | undefined =
    input.mode === 'files' || input.mode === 'content' ? input.mode : undefined
  return {
    mode,
    path:
      input.file_path ??
      input.path ??
      (input.skill_id ? `${input.skill_id}/${input.relative_path ?? 'SKILL.md'}` : undefined),
    query: input.pattern ?? input.query,
    edits:
      input.old_string !== undefined || input.new_string !== undefined
        ? [input, ...(input.additional_edits ?? [])].map((edit) => {
            const change: ToolTraceEditEntry = {
              oldText: edit.old_string ?? '',
              newText: edit.new_string ?? ''
            }
            if (edit.replace_all) change.replaceAll = true
            return change
          })
        : undefined
  }
}

function normalizeSourceInput(input: z.infer<typeof SourceInputSchema>): ToolTraceSourceInput {
  return { ...input, ...normalizeTraceFields(input) }
}

function normalizeTraceInput(input: z.infer<typeof ExtendedTraceInputSchema>): ToolTraceInput {
  return { ...input, ...normalizeTraceFields(input) }
}

// The tool registry keeps the original wire input for audit and replay. Match the
// execution normalizer before projecting its proposed edits in either UI path.
function prepareTraceInput(raw: Parameters<typeof prepareEditArguments>[0]) {
  if (
    raw &&
    ['old_string', 'oldText', 'old_text', 'additional_edits'].some((key) => Object.hasOwn(raw, key))
  ) {
    return prepareEditArguments(raw)
  }
  return raw
}

// Execution traces retain full input until the persistence boundary applies its budget.
const ToolTraceSourceInputSchema = z
  .preprocess(prepareTraceInput, SourceInputSchema)
  .transform(normalizeSourceInput)

const ToolTraceInputSchema = z
  .preprocess(prepareTraceInput, ExtendedTraceInputSchema)
  .transform(normalizeTraceInput)

export {
  StoredToolTraceSchema,
  ToolErrorKindSchema,
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema
}
