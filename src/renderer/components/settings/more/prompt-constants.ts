import { type PromptTemplate, RESERVED_PROMPT_NAMES } from '@shared/ipc/schemas/workspace-settings'

const ALL_SCOPES = '__all__'
const MAX_NAME_LENGTH = 40
const MAX_DESCRIPTION_LENGTH = 160
const MAX_CONTENT_LENGTH = 8_192
const PROMPTS_VISIBLE_CAP = 10
const PROMPT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/

const VARIABLE_SUGGESTIONS = ['selection', 'file', 'workspace', 'branch', 'diff', 'input'] as const
const EMPTY_PROMPTS: readonly PromptTemplate[] = []

interface StarterPrompt {
  name: string
  description: string
  content: string
}

const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    name: 'review',
    description: 'Review changes for bugs, edge cases, and maintainability.',
    content:
      'Review the following changes carefully for correctness, edge cases, and clarity. Cite affected files and line numbers.\n\n{{diff}}'
  },
  {
    name: 'commit',
    description: 'Draft a concise Conventional Commit message from the diff.',
    content:
      'Write a concise Conventional Commit message for the changes on {{branch}}.\n\n{{diff}}'
  },
  {
    name: 'explain',
    description: 'Explain how a file or code selection works step by step.',
    content: 'Explain how {{file}} works in clear, plain language, focusing on:\n\n{{selection}}'
  }
]

type PromptEditorDraft = {
  editingId?: string
  name: string
  description: string
  content: string
  projectId: string | null
}

function validatePromptName(
  rawName: string,
  projectId: string | null,
  existingPrompts: readonly PromptTemplate[],
  editingId?: string
): string | undefined {
  const trimmed = rawName.trim()
  if (!trimmed) return undefined
  if (RESERVED_PROMPT_NAMES.has(trimmed)) {
    return `The name "${trimmed}" is reserved for a built-in command.`
  }
  if (!PROMPT_NAME_PATTERN.test(trimmed)) {
    return 'Start with a lowercase letter. Use only lowercase letters, numbers, hyphens, or underscores.'
  }
  const duplicate = existingPrompts.some(
    (prompt) => prompt.id !== editingId && prompt.projectId === projectId && prompt.name === trimmed
  )
  if (duplicate) {
    return projectId
      ? 'A prompt with this name already exists in this workspace.'
      : 'A global prompt with this name already exists.'
  }
  return undefined
}

export {
  ALL_SCOPES,
  EMPTY_PROMPTS,
  MAX_CONTENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  type PromptEditorDraft,
  PROMPTS_VISIBLE_CAP,
  STARTER_PROMPTS,
  type StarterPrompt,
  validatePromptName,
  VARIABLE_SUGGESTIONS
}
