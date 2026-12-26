import { join } from 'node:path'
import type { SkillSource } from '@mico/protocol'

// Discovery order and write approval must agree about recognized project skill roots.
const PROJECT_SKILL_ROOTS = [
  { source: 'project-agents', directory: join('.agents', 'skills') },
  { source: 'project-claude', directory: join('.claude', 'skills') },
  { source: 'project-gemini', directory: join('.gemini', 'skills') },
  { source: 'project-cursor', directory: join('.cursor', 'skills') },
  { source: 'project-github', directory: join('.github', 'skills') },
  { source: 'project-skills', directory: 'skills' }
] as const

interface SkillRootDescriptor {
  readonly source: SkillSource
  readonly scope: 'project' | 'user'
  readonly directory: string
  readonly displayPath: string
  readonly writable: boolean
}

const PROJECT_SCOPE = 'project' as const
const USER_SCOPE = 'user' as const

/** All 12 recognized skill roots in exact shadow-precedence order. */
const SKILL_ROOTS: readonly SkillRootDescriptor[] = Object.freeze([
  ...PROJECT_SKILL_ROOTS.map(({ source, directory }) =>
    Object.freeze({
      source,
      scope: PROJECT_SCOPE,
      directory,
      displayPath: directory.replaceAll('\\', '/'),
      writable: source === 'project-agents'
    })
  ),
  Object.freeze({
    source: 'user-agents',
    scope: USER_SCOPE,
    directory: join('.agents', 'skills'),
    displayPath: '~/.agents/skills',
    writable: true
  }),
  Object.freeze({
    source: 'user-claude',
    scope: USER_SCOPE,
    directory: join('.claude', 'skills'),
    displayPath: '~/.claude/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-config-agents',
    scope: USER_SCOPE,
    directory: join('.config', 'agents', 'skills'),
    displayPath: '~/.config/agents/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-codex',
    scope: USER_SCOPE,
    directory: join('.codex', 'skills'),
    displayPath: '~/.codex/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-cursor',
    scope: USER_SCOPE,
    directory: join('.cursor', 'skills'),
    displayPath: '~/.cursor/skills',
    writable: false
  }),
  Object.freeze({
    source: 'user-gemini',
    scope: USER_SCOPE,
    directory: join('.gemini', 'skills'),
    displayPath: '~/.gemini/skills',
    writable: false
  })
])

function skillScope(source: SkillSource): 'project' | 'user' {
  return source.startsWith('project-') ? 'project' : 'user'
}

export { PROJECT_SKILL_ROOTS, SKILL_ROOTS, skillScope }
export type { SkillRootDescriptor }
