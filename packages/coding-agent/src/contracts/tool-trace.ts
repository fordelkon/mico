import * as z from 'zod'
import { prepareEditArguments, SingleEditHunkSchema } from './edit-arguments'
import { mcpTraceFields } from './mcp'

import { type ChatToolTracePresentation, ChatToolTracePresentationSchema } from './chat'

const SourceInputSchema = z.object({
  query: z.string().optional(),
  // Accepts both Grep modes ('files' | 'content') and DelegateResearch modes ('isolated' | 'fork').
  mode: z.enum(['files', 'content', 'isolated', 'fork']).optional(),
  glob: z.string().optional(),
  command: z.string().optional(),
  content: z.string().optional(),
  expected_hash: z.string().optional(),
  file_path: z.string().optional(),
  pattern: z.string().optional(),
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  replace_all: z.boolean().optional(),
  additional_edits: z.array(SingleEditHunkSchema).max(19).optional(),
  path: z.string().optional(),
  skill_id: z.string().optional(),
  relative_path: z.string().optional()
})

function normalizeInput<T extends z.infer<typeof SourceInputSchema>>(input: T) {
  // ChatToolTraceInput.mode displays Grep modes ('files' | 'content'); DelegateResearch modes
  // ('isolated' | 'fork') are accepted at validation and reported via trace.details.mode.
  const mode: 'files' | 'content' | undefined =
    input.mode === 'files' || input.mode === 'content' ? input.mode : undefined
  return {
    ...input,
    mode,
    path:
      input.file_path ??
      input.path ??
      (input.skill_id ? `${input.skill_id}/${input.relative_path ?? 'SKILL.md'}` : undefined),
    query: input.pattern ?? input.query,
    edits:
      input.old_string !== undefined || input.new_string !== undefined
        ? [input, ...(input.additional_edits ?? [])].map((edit) => {
            const change: Extract<ChatToolTracePresentation, { type: 'edit' }>['edits'][number] = {
              oldText: edit.old_string ?? '',
              newText: edit.new_string ?? ''
            }
            if (edit.replace_all) change.replaceAll = true
            return change
          })
        : undefined
  }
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
  .transform(normalizeInput)
const ToolTraceInputSchema = z
  .preprocess(
    prepareTraceInput,
    SourceInputSchema.extend({
      tool: mcpTraceFields.tool,
      command: z
        .string()
        .max(64 * 1024)
        .optional(),
      path: z.string().max(4_096).optional(),
      __micoPresentation: ChatToolTracePresentationSchema.optional()
    })
  )
  .transform(normalizeInput)

type ToolTraceInput = z.infer<typeof ToolTraceInputSchema>

function getWriteOperation(output: string | undefined): 'created' | 'replaced' | 'unknown' {
  if (output?.startsWith('Created ')) return 'created'
  if (output?.startsWith('Replaced ')) return 'replaced'
  return 'unknown'
}

function getToolTracePresentation(
  toolName: string,
  input: ToolTraceInput | undefined,
  output: string | undefined
): ChatToolTracePresentation | undefined {
  if (input?.__micoPresentation) return input.__micoPresentation
  if (!input) return undefined
  if ((toolName === 'Glob' || toolName === 'Grep') && output !== undefined)
    return { content: output, isTruncated: false, type: 'search' }
  if (
    output !== undefined &&
    [
      'Read',
      'ReadToolResult',
      'SearchSkills',
      'LoadSkill',
      'ReadSkillResource',
      'SearchMcpTools',
      'CallMcpTool',
      'RunToolProgram',
      'RunCodeProgram',
      'DelegateResearch',
      'DelegateTask',
      'ReadTaskProgress',
      'RecordTaskProgress',
      'ReadTaskGraph',
      'UpdateTaskGraph',
      'FoldContext'
    ].includes(toolName)
  )
    return { content: output, isTruncated: false, type: 'read' }
  if (toolName === 'Bash' && (input.command || output !== undefined))
    return { content: output ?? '', isTruncated: false, type: 'bash' }
  if (toolName === 'Write' && input.content !== undefined)
    return {
      content: input.content,
      isTruncated: false,
      operation: getWriteOperation(output),
      type: 'write'
    }
  if (toolName === 'Edit' && input.edits)
    return { edits: input.edits, isTruncated: false, type: 'edit' }
  return undefined
}

export {
  getToolTracePresentation,
  getWriteOperation,
  type ToolTraceInput,
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema
}
