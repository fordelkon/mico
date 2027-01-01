import * as z from 'zod'

import { type SkillTrustGrade, SkillTrustGradeSchema } from '@mico/protocol/schemas'
import { searchHybridBm25 } from '../../search/hybrid-bm25'
import { type AgentTool, defineAgentTool } from '../core/contract'
import { MAX_SKILL_DOCUMENT_BYTES } from '../../skills/files'
import type { SkillMetadata, SkillSnapshot } from '../../skills/snapshot'

const SKILL_APPLICABILITY_GATE_REMINDER =
  "Check scope/preconditions; apply only steps relevant to the user's task and skip unrelated optional checklists."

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
  offset: z.number().int().nonnegative().optional(),
  scope: z.enum(['project', 'user']).optional(),
  domain: z.string().trim().min(1).max(64).optional(),
  trustGrade: SkillTrustGradeSchema.optional()
})

type SkillSearchEntry = {
  id: string
  name: string
  description: string
  domain?: string
  trustGrade?: SkillTrustGrade
}

type SkillSearchPage = {
  skills: SkillSearchEntry[]
  nextOffset?: number
  abstained?: boolean
  corpusMissing?: boolean
  unmatchedTerms?: string[]
  disambiguationHints?: string[]
}

const SearchSkillsOutputSchema = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      domain: z.string().optional(),
      trustGrade: SkillTrustGradeSchema.optional()
    })
  ),
  nextOffset: z.number().int().optional(),
  abstained: z.boolean().optional(),
  corpusMissing: z.boolean().optional(),
  unmatchedTerms: z.array(z.string()).optional(),
  disambiguationHints: z.array(z.string()).optional()
})

const LoadSkillOutputSchema = z.object({
  skillId: z.string(),
  content: z.string()
})

const ReadSkillResourceOutputSchema = z.object({
  skillId: z.string(),
  relativePath: z.string(),
  content: z.string()
})

function toSearchEntry(skill: SkillMetadata): SkillSearchEntry {
  const entry: SkillSearchEntry = {
    id: skill.id,
    name: skill.name,
    description: skill.description
  }
  if (skill.domain !== undefined) entry.domain = skill.domain
  if (skill.trustGrade !== undefined) entry.trustGrade = skill.trustGrade
  return entry
}

function matchesScope(skill: SkillMetadata, scope?: 'project' | 'user'): boolean {
  if (!scope) return true
  return scope === 'project'
    ? skill.source.startsWith('project-')
    : !skill.source.startsWith('project-')
}

function matchesDomain(skill: SkillMetadata, domain?: string): boolean {
  if (!domain) return true
  const needle = domain.toLowerCase()
  if (skill.domain?.toLowerCase() === needle) return true
  if (skill.tags?.some((tag) => tag.toLowerCase() === needle)) return true
  const prefix = skill.name.split(/[-._]/)[0]?.toLowerCase()
  return prefix === needle
}

function createSearchSkillsTool(snapshot: SkillSnapshot) {
  const catalog = snapshot.skills.filter((skill) => !skill.disableModelInvocation)
  return defineAgentTool({
    name: 'SearchSkills',
    description:
      'Find available skills by name, ID, description, or facets (scope, domain, trustGrade). Omit query to browse. Continue with nextOffset as offset and the same query. Use LoadSkill for instructions.',
    inputSchema: SkillSearchInput,
    outputSchema: SearchSkillsOutputSchema,
    codeMode: { namespace: 'tools', method: 'searchSkills', readOnly: true },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ query = '', offset = 0, scope, domain, trustGrade }, { signal }) {
      signal.throwIfAborted()
      const filtered = catalog.filter(
        (skill) =>
          matchesScope(skill, scope) &&
          matchesDomain(skill, domain) &&
          (trustGrade === undefined || skill.trustGrade === trustGrade)
      )

      const trimmedQuery = query.trim()
      let ordered: SkillMetadata[]
      let abstained = false
      let corpusMissing = false
      let unmatchedTerms: readonly string[] = []
      let disambiguationHints: readonly string[] = []

      if (trimmedQuery) {
        const result = searchHybridBm25(
          filtered.map((skill) => ({
            item: skill,
            id: skill.id,
            name: skill.name,
            identifiers: [skill.domain, ...(skill.tags ?? [])],
            description: skill.description,
            whenToUse: skill.whenToUse,
            whenNotToUse: skill.whenNotToUse,
            excludes: skill.excludes
          })),
          trimmedQuery
        )
        ordered = result.ranked.map((hit) => hit.item)
        abstained = result.abstained
        corpusMissing = result.corpusMissing
        unmatchedTerms = result.unmatchedTerms
        disambiguationHints = result.disambiguationHints
      } else {
        ordered = filtered
      }

      const envelopeMeta: Omit<SkillSearchPage, 'skills' | 'nextOffset'> = {}
      if (abstained) {
        envelopeMeta.abstained = true
        envelopeMeta.corpusMissing = corpusMissing
      }
      if (unmatchedTerms.length > 0) envelopeMeta.unmatchedTerms = [...unmatchedTerms]
      if (disambiguationHints.length > 0)
        envelopeMeta.disambiguationHints = [...disambiguationHints]

      const skills: SkillSearchEntry[] = []
      // Reserve the JSON envelope, optional abstention metadata, commas and continuation offset.
      const baseOverhead =
        Buffer.byteLength(JSON.stringify({ skills: [], ...envelopeMeta }), 'utf8') + 32
      let remaining = 16 * 1024 - baseOverhead

      for (const skill of ordered.slice(offset)) {
        const entry = toSearchEntry(skill)
        remaining -= Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
        if (remaining < 0) {
          const page: SkillSearchPage = {
            skills,
            nextOffset: offset + skills.length,
            ...envelopeMeta
          }
          return { output: JSON.stringify(page), structuredContent: page }
        }
        skills.push(entry)
      }
      const page: SkillSearchPage = { skills, ...envelopeMeta }
      return { output: JSON.stringify(page), structuredContent: page }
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
    outputSchema: LoadSkillOutputSchema,
    codeMode: { namespace: 'tools', method: 'loadSkill', readOnly: true },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ skill_id }, context) {
      context.signal.throwIfAborted()
      assertModelAccess(snapshot, skill_id, authorizedIds)
      const content = await snapshot.load(skill_id)
      return {
        output: `${SKILL_APPLICABILITY_GATE_REMINDER}\n\n${content}`,
        structuredContent: { skillId: skill_id, content }
      }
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
    outputSchema: ReadSkillResourceOutputSchema,
    codeMode: { namespace: 'tools', method: 'readSkillResource', readOnly: true },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ skill_id, relative_path }, context) {
      context.signal.throwIfAborted()
      assertModelAccess(snapshot, skill_id, authorizedIds)
      const content = await snapshot.readResource(skill_id, relative_path)
      return {
        output: content,
        structuredContent: { skillId: skill_id, relativePath: relative_path, content }
      }
    }
  })
}

export {
  SKILL_APPLICABILITY_GATE_REMINDER,
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
}
