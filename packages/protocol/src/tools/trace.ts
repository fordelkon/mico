import type { SingleEditHunk } from './edit-arguments'
import type { ToolErrorKind } from './error-kind'
import type { McpCallInput } from './mcp'

const TOOL_TRACE_PRESENTATION_MAX_BYTES = 64 * 1024

type ChatToolTraceInput = Partial<McpCallInput> & {
  command?: string
  code?: string
  editCount?: number
  path?: string
  query?: string
  mode?: 'files' | 'content'
  glob?: string
}

type ChatToolTracePresentation =
  | { content: string; isTruncated: boolean; type: 'bash' | 'read' | 'search' | 'code-program' }
  | {
      content: string
      isTruncated: boolean
      operation: 'created' | 'replaced' | 'unknown'
      type: 'write'
    }
  | {
      edits: Array<{ newText: string; oldText: string; replaceAll?: boolean }>
      isTruncated: boolean
      type: 'edit'
    }

type ChatToolTracePartBase = {
  type: 'tool-trace'
  toolCallId: string
  toolName: string
  input: ChatToolTraceInput
  presentation?: ChatToolTracePresentation
}

type ChatToolTracePart =
  | (ChatToolTracePartBase & { state: 'output-available'; output: string })
  | (ChatToolTracePartBase & { state: 'output-error'; errorText: string })

type ToolTraceEditEntry = Extract<ChatToolTracePresentation, { type: 'edit' }>['edits'][number]

interface ToolTraceSourceInput {
  query: string | undefined
  mode: 'files' | 'content' | undefined
  glob?: string
  command?: string
  code?: string
  content?: string
  expected_hash?: string
  file_path?: string
  pattern?: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  additional_edits?: SingleEditHunk[]
  path: string | undefined
  skill_id?: string
  relative_path?: string
  edits: ToolTraceEditEntry[] | undefined
}

interface ToolTraceInput extends ToolTraceSourceInput {
  tool?: string
  __micoPresentation?: ChatToolTracePresentation
}

type StoredToolTrace = {
  toolCallId: string
  toolName: string
  input: ChatToolTraceInput
  presentation?: ChatToolTracePresentation
  status: 'completed' | 'failed'
  summary: string
  startedAt: number
  finishedAt: number
  errorKind?: ToolErrorKind
  durationMs?: number
}

function getWriteOperation(output: string | undefined): 'created' | 'replaced' | 'unknown' {
  if (output?.startsWith('Created ')) return 'created'
  if (output?.startsWith('Replaced ')) return 'replaced'
  return 'unknown'
}

const READ_PRESENTATION_TOOLS: readonly string[] = [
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
  'SpawnAgent',
  'SendAgent',
  'WaitAgents',
  'StopAgent',
  'ReadTaskProgress',
  'RecordTaskProgress',
  'ReadTaskGraph',
  'UpdateTaskGraph',
  'FoldContext'
]

function getToolTracePresentation(
  toolName: string,
  input: ToolTraceInput | undefined,
  output: string | undefined
): ChatToolTracePresentation | undefined {
  if (input?.__micoPresentation) return input.__micoPresentation
  if (!input) return undefined
  if ((toolName === 'Glob' || toolName === 'Grep') && output !== undefined)
    return { content: output, isTruncated: false, type: 'search' }
  if (output !== undefined && READ_PRESENTATION_TOOLS.includes(toolName))
    return { content: output, isTruncated: false, type: 'read' }
  if (toolName === 'Bash' && (input.command || output !== undefined))
    return { content: output ?? '', isTruncated: false, type: 'bash' }
  if (toolName === 'RunCode' && (input.code || output !== undefined))
    return { content: output ?? '', isTruncated: false, type: 'code-program' }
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

export type {
  ChatToolTraceInput,
  ChatToolTracePart,
  ChatToolTracePresentation,
  StoredToolTrace,
  ToolTraceEditEntry,
  ToolTraceInput,
  ToolTraceSourceInput
}
export { getToolTracePresentation, getWriteOperation, TOOL_TRACE_PRESENTATION_MAX_BYTES }
