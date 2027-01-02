import * as z from 'zod'
import { utf8ByteLength } from '../primitives/text'
import { MAX_CODE_PROGRAM_CHARS } from './code-mode'
import { MAX_EDITS_PER_FILE, prepareEditArguments } from './edit-arguments'
import { SingleEditHunkSchema } from './edit-arguments.schema'
import { TOOL_ERROR_KINDS, type ToolErrorKind } from './error-kind'
import { mcpTraceFields } from './mcp.schema'
import {
  type ChatToolTraceInput,
  type ChatToolTracePart,
  type ChatToolTracePresentation,
  type StoredToolTrace,
  TOOL_TRACE_PRESENTATION_MAX_BYTES,
  type ToolTraceEditEntry,
  type ToolTraceInput,
  type ToolTraceSourceInput
} from './trace'

const ToolErrorKindSchema = z.enum(TOOL_ERROR_KINDS) satisfies z.ZodType<ToolErrorKind>

const ChatToolTraceInputSchema = z.object({
  ...mcpTraceFields,
  query: z.string().min(1).max(512).optional(),
  mode: z.enum(['files', 'content']).optional(),
  glob: z.string().min(1).max(512).optional(),
  command: z.string().trim().min(1).max(240).optional(),
  code: z.string().min(1).max(MAX_CODE_PROGRAM_CHARS).optional(),
  editCount: z.number().int().positive().max(100).optional(),
  path: z.string().trim().min(1).max(4_096).optional()
}) satisfies z.ZodType<ChatToolTraceInput>

const isBoundedToolPresentationText = (text: string): boolean =>
  utf8ByteLength(text) <= TOOL_TRACE_PRESENTATION_MAX_BYTES

const ChatToolTracePresentationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.enum(['bash', 'read', 'search', 'code-program']),
    content: z.string().refine(isBoundedToolPresentationText),
    isTruncated: z.boolean()
  }),
  z.object({
    type: z.literal('write'),
    content: z.string().refine(isBoundedToolPresentationText),
    isTruncated: z.boolean(),
    operation: z.enum(['created', 'replaced', 'unknown'])
  }),
  z.object({
    type: z.literal('edit'),
    edits: z
      .array(
        z.object({ oldText: z.string(), newText: z.string(), replaceAll: z.boolean().optional() })
      )
      .max(100),
    isTruncated: z.boolean()
  })
]) satisfies z.ZodType<ChatToolTracePresentation>

const ChatToolTracePartBaseSchema = z.object({
  type: z.literal('tool-trace'),
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(64),
  input: ChatToolTraceInputSchema,
  presentation: ChatToolTracePresentationSchema.optional()
})

const ChatToolTracePartSchema = z.discriminatedUnion('state', [
  ChatToolTracePartBaseSchema.extend({
    state: z.literal('output-available'),
    output: z.string().trim().min(1).max(500)
  }),
  ChatToolTracePartBaseSchema.extend({
    state: z.literal('output-error'),
    errorText: z.string().trim().min(1).max(500)
  })
]) satisfies z.ZodType<ChatToolTracePart>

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
  ChatToolTraceInputSchema,
  ChatToolTracePartSchema,
  ChatToolTracePresentationSchema,
  StoredToolTraceSchema,
  ToolErrorKindSchema,
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema
}
