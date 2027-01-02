import type { ChatSkillInvocationPart } from '../knowledge/skills'
import type { ProviderMetadata } from '../primitives/json'
import type { ChatToolTracePart } from '../tools/trace'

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

type ChatMessageRole = (typeof CHAT_MESSAGE_ROLES)[number]
type ChatTextPart = { type: 'text'; text: string }
type ChatDocumentPart = { type: 'document'; name: string; text: string }
type ChatReasoningPart = {
  type: 'reasoning'
  text: string
  providerMetadata?: ProviderMetadata
}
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
  ChatReasoningPart,
  ChatUserMessage,
  SteeringMarkerPart
}
export {
  CHAT_MESSAGE_ROLES,
  CodeDocumentExtensions,
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes
}
