import * as z from 'zod'

import { MAX_SKILL_DOCUMENT_BYTES } from '../skills/files'
import type { SkillSnapshot } from '../skills/snapshot'
import { type AgentTool, defineAgentTool } from './contract'

const SkillInputSchema = z.strictObject({
  skill_id: z.string().min(1).max(512).describe('Registered skill ID or exact skill name.')
})
const ResourceInputSchema = SkillInputSchema.extend({
  relative_path: z
    .string()
    .min(1)
    .max(4096)
    .describe('Resource path relative to the loaded skill base directory.')
})
type SkillInput = z.infer<typeof SkillInputSchema>
type ResourceInput = z.infer<typeof ResourceInputSchema>

const SkillSearchInput = z.strictObject({
  query: z.string().trim().max(256).optional(),
  offset: z.number().int().nonnegative().optional()
})

function createSearchSkillsTool(snapshot: SkillSnapshot) {
  const catalog = snapshot.skills
    .filter((skill) => !skill.disableModelInvocation)
    .map(({ id, name, description }) => ({ id, name, description }))
  return defineAgentTool({
    name: 'SearchSkills',
    description:
      'Find available skills by name, ID or description. Omit query to browse. Continue with nextOffset as offset and the same query. Use LoadSkill for instructions.',
    inputSchema: SkillSearchInput,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ query = '', offset = 0 }, { signal }) {
      signal.throwIfAborted()
      const key = query.toLowerCase()
      const terms = key.split(/\s+/)
      const matches = catalog.filter((skill) => {
        const text = `${skill.id} ${skill.name} ${skill.description}`.toLowerCase()
        return terms.every((term) => text.includes(term))
      })
      const exact = matches.findIndex(({ id, name }) => id === key || name === key)
      if (exact > 0) matches.unshift(...matches.splice(exact, 1))
      const skills: typeof catalog = []
      // Reserve the JSON envelope, commas and continuation offset.
      let remaining = 16 * 1024 - 64
      for (const skill of matches.slice(offset)) {
        remaining -= Buffer.byteLength(JSON.stringify(skill)) + 1
        if (remaining < 0)
          return { output: JSON.stringify({ skills, nextOffset: offset + skills.length }) }
        skills.push(skill)
      }
      return { output: JSON.stringify({ skills }) }
    }
  })
}

function assertModelAccess(
  snapshot: SkillSnapshot,
  idOrName: string,
  authorizedIds: readonly string[]
): void {
  const skill = snapshot.skills.find(({ id, name }) => id === idOrName || name === idOrName)
  if (skill?.disableModelInvocation && !authorizedIds.includes(skill.id)) {
    throw new Error(`Skill "${skill.name}" requires an explicit user invocation in this turn.`)
  }
}

function createLoadSkillTool(
  snapshot: SkillSnapshot,
  authorizedIds: readonly string[] = []
): AgentTool<SkillInput> {
  return defineAgentTool({
    name: 'LoadSkill',
    description:
      'Load registered skill instructions by ID or exact name. Read the complete instructions before applying the skill.',
    maxHistoryOutputBytes: MAX_SKILL_DOCUMENT_BYTES,
    inputSchema: SkillInputSchema,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ skill_id }, context) {
      context.signal.throwIfAborted()
      assertModelAccess(snapshot, skill_id, authorizedIds)
      return { output: await snapshot.load(skill_id) }
    }
  })
}

function createReadSkillResourceTool(
  snapshot: SkillSnapshot,
  authorizedIds: readonly string[] = []
): AgentTool<ResourceInput> {
  return defineAgentTool({
    name: 'ReadSkillResource',
    description:
      'Read a UTF-8 reference inside a registered skill directory using its ID or exact name and a relative path. This tool cannot run scripts or read outside that skill.',
    maxHistoryOutputBytes: MAX_SKILL_DOCUMENT_BYTES,
    inputSchema: ResourceInputSchema,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ skill_id, relative_path }, context) {
      context.signal.throwIfAborted()
      assertModelAccess(snapshot, skill_id, authorizedIds)
      return { output: await snapshot.readResource(skill_id, relative_path) }
    }
  })
}

export { createLoadSkillTool, createReadSkillResourceTool, createSearchSkillsTool }
