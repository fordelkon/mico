import { join } from 'node:path'

// Discovery order and write approval must agree about recognized project skill roots.
const PROJECT_SKILL_ROOTS = [
  { source: 'project-agents', directory: join('.agents', 'skills') },
  { source: 'project-claude', directory: join('.claude', 'skills') },
  { source: 'project-gemini', directory: join('.gemini', 'skills') },
  { source: 'project-cursor', directory: join('.cursor', 'skills') },
  { source: 'project-github', directory: join('.github', 'skills') },
  { source: 'project-skills', directory: 'skills' }
] as const

export { PROJECT_SKILL_ROOTS }
