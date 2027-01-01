import { join } from 'node:path'
import { PROJECT_SKILL_ROOT_SPECS, type SkillSource } from '@mico/protocol'

interface SkillRootDescriptor {
  readonly source: SkillSource
  readonly scope: 'project' | 'user'
  readonly directory: string
  readonly displayPath: string
  readonly writable: boolean
}

function skillScope(source: SkillSource): 'project' | 'user' {
  return source.startsWith('project-') ? 'project' : 'user'
}

function skillRoot(source: SkillSource, directory: string): SkillRootDescriptor {
  const scope = skillScope(source)
  return Object.freeze({
    source,
    scope,
    directory: join(...directory.split('/')),
    displayPath: scope === 'project' ? directory : `~/${directory}`,
    writable: source === 'project-agents' || source === 'user-agents'
  })
}

/** All 12 recognized skill roots in exact shadow-precedence order. */
const SKILL_ROOTS: readonly SkillRootDescriptor[] = Object.freeze([
  ...PROJECT_SKILL_ROOT_SPECS.map(({ source, directory }) => skillRoot(source, directory)),
  skillRoot('user-agents', '.agents/skills'),
  skillRoot('user-claude', '.claude/skills'),
  skillRoot('user-config-agents', '.config/agents/skills'),
  skillRoot('user-codex', '.codex/skills'),
  skillRoot('user-cursor', '.cursor/skills'),
  skillRoot('user-gemini', '.gemini/skills')
])

export { SKILL_ROOTS, skillScope }
export type { SkillRootDescriptor }
