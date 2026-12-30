import type { ProviderMetadata } from './json'
import type { McpCallInput } from './mcp'
import type { ChatSkillInvocationPart } from './skills'
import type { ToolProgramStep } from './tool-program'

const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

type ThinkingEffort = (typeof THINKING_EFFORTS)[number]

const THINKING_SELECTIONS = [
  'default',
  'none',
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const

const CHAT_MESSAGE_ROLES = ['system', 'user', 'assistant'] as const

const CodeDocumentExtensions = [
  '.c',
  '.cc',
  '.cpp',
  '.cs',
  '.css',
  '.go',
  '.h',
  '.hpp',
  '.html',
  '.java',
  '.js',
  '.json',
  '.jsx',
  '.md',
  '.py',
  '.rs',
  '.sh',
  '.sql',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml'
] as const

const CodeDocumentMaxNameLength = 200
const CodeDocumentMaxTextBytes = 256 * 1024
const CodeDocumentsMaxTextBytes = 1024 * 1024
const TOOL_TRACE_PRESENTATION_MAX_BYTES = 64 * 1024

type ThinkingSelection = (typeof THINKING_SELECTIONS)[number]
type ChatMessageRole = (typeof CHAT_MESSAGE_ROLES)[number]

type ModelReasoningCapabilities = {
  availability?: 'supported' | 'unknown'
  selectableEfforts: ThinkingSelection[]
  defaultEffort: ThinkingSelection
}

type ChatTextPart = { type: 'text'; text: string }
type ChatDocumentPart = { type: 'document'; name: string; text: string }
type ChatReasoningPart = {
  type: 'reasoning'
  text: string
  providerMetadata?: ProviderMetadata
}
type ChatToolTraceInput = Partial<McpCallInput> & {
  steps?: ToolProgramStep[]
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
type SteeringMarkerPart = {
  type: 'data-steering'
  data: string
}
type ChatMessageMetadata = { completionState?: 'complete' | 'stopped' }
type ChatMessage = {
  role: ChatMessageRole
  parts: Array<
    | ChatTextPart
    | ChatDocumentPart
    | ChatReasoningPart
    | ChatToolTracePart
    | ChatSkillInvocationPart
    | SteeringMarkerPart
  >
  metadata?: ChatMessageMetadata
  providerMetadata?: ProviderMetadata
}
type ChatUserMessage = Omit<ChatMessage, 'role'> & { role: 'user' }

export type {
  ChatDocumentPart,
  ChatMessage,
  ChatMessageMetadata,
  ChatMessageRole,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolTraceInput,
  ChatToolTracePart,
  ChatToolTracePresentation,
  ChatUserMessage,
  ModelReasoningCapabilities,
  SteeringMarkerPart,
  ThinkingEffort,
  ThinkingSelection
}
export {
  CHAT_MESSAGE_ROLES,
  CodeDocumentExtensions,
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes,
  THINKING_EFFORTS,
  THINKING_SELECTIONS,
  TOOL_TRACE_PRESENTATION_MAX_BYTES
}
