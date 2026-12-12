import { join } from 'node:path'

// Discovery order and write approval must agree about sources of future instructions.
const INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'] as const
const PROJECT_SKILL_ROOTS = [
  { source: 'project-agents', directory: join('.agents', 'skills') },
  { source: 'project-claude', directory: join('.claude', 'skills') },
  { source: 'project-gemini', directory: join('.gemini', 'skills') },
  { source: 'project-cursor', directory: join('.cursor', 'skills') },
  { source: 'project-github', directory: join('.github', 'skills') },
  { source: 'project-skills', directory: 'skills' }
] as const

export { INSTRUCTION_FILES, PROJECT_SKILL_ROOTS }
