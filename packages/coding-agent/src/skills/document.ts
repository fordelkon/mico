import { parseDocument } from 'yaml'
import { z } from 'zod'
import { MAX_SKILL_DESCRIPTION_LENGTH } from '../contracts/skills'

// Compatibility with agents that allow dots, underscores, and leading digits in
// skill names; the pattern still bounds the name to 1-64 lowercase characters.
const skillNamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
const allowedToolsSchema = z.union([z.string(), z.array(z.string())]).optional()
const optionalClauseSchema = z
  .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(32)])
  .optional()
const optionalStringListSchema = z
  .union([z.string().trim().min(1).max(256), z.array(z.string().trim().min(1).max(256)).max(32)])
  .optional()
const optionalTagListSchema = z
  .union([z.string().trim().min(1).max(64), z.array(z.string().trim().min(1).max(64)).max(32)])
  .optional()

const skillMetadataSchema = z.object({
  name: z.string().min(1).max(64).regex(skillNamePattern),
  description: z.string().trim().min(1),
  // Tool hints from other clients never grant permissions in Mico.
  'allowed-tools': z.unknown().optional(),
  'disable-model-invocation': z.boolean().optional().default(false),
  'user-invocable': z.boolean().optional().default(true),
  'when-to-use': optionalClauseSchema,
  whenToUse: optionalClauseSchema,
  'when-not-to-use': optionalClauseSchema,
  whenNotToUse: optionalClauseSchema,
  excludes: optionalStringListSchema,
  domain: z.string().trim().min(1).max(64).optional(),
  tags: optionalTagListSchema
})

interface ParsedSkillDocument {
  readonly name: string
  readonly description: string
  readonly rawDescriptionLength: number
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
  readonly whenToUse?: string
  readonly whenNotToUse?: string
  readonly excludes?: readonly string[]
  readonly domain?: string
  readonly tags?: readonly string[]
  readonly body: string
  readonly bodyOffset: number
  readonly bodyLines: number
  readonly warnings: readonly string[]
}

function catalogDescription(description: string): string {
  if (description.length <= MAX_SKILL_DESCRIPTION_LENGTH) return description
  // Reserve one UTF-16 unit for the ellipsis and keep surrogate pairs intact.
  const end = MAX_SKILL_DESCRIPTION_LENGTH - 1
  const last = description.charCodeAt(end - 1)
  return description.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end).trimEnd() + '…'
}

function derivedDescription(body: string): string {
  return body.split(/\r?\n/).find((line) => line.trim()) ?? 'No description provided.'
}

type MutableParsedSkillDocument = {
  name: string
  description: string
  rawDescriptionLength: number
  disableModelInvocation: boolean
  userInvocable: boolean
  whenToUse?: string
  whenNotToUse?: string
  excludes?: readonly string[]
  domain?: string
  tags?: readonly string[]
  body: string
  bodyOffset: number
  bodyLines: number
  warnings: readonly string[]
}

function isStringArray(value: string | readonly string[]): value is readonly string[] {
  return Array.isArray(value)
}

function normalizeClause(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  const joined = isStringArray(value) ? value.join('; ') : value
  const trimmed = joined.trim()
  if (!trimmed) return undefined
  return catalogDescription(trimmed)
}

function normalizeList(
  value: string | readonly string[] | undefined,
  maxItems: number
): readonly string[] | undefined {
  if (value === undefined) return undefined
  const items = (isStringArray(value) ? value : [value])
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (items.length === 0) return undefined
  return [...new Set(items)].slice(0, maxItems)
}

function countBodyLines(body: string): number {
  if (body.length === 0) return 0
  return body.split(/\r?\n/).length
}

function parseSkillDocument(text: string, fallbackName: string): ParsedSkillDocument {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) {
    // A document that opens with the delimiter but never closes it is a broken
    // frontmatter attempt, not a frontmatter-less document; deriving metadata
    // from it would feed the raw YAML to the model as instructions.
    if (/^---\r?\n/.test(text))
      throw new Error('SKILL.md frontmatter is missing its closing --- delimiter.')
    // Documents without frontmatter stay discoverable through derived metadata;
    // documents with frontmatter keep the strict parsing below.
    const rawDesc = derivedDescription(text)
    const derived = skillMetadataSchema.safeParse({
      name: fallbackName,
      description: rawDesc
    })
    if (!derived.success) throw new Error(`Invalid skill metadata: ${derived.error.message}`)
    return {
      name: derived.data.name,
      description: catalogDescription(derived.data.description),
      rawDescriptionLength: derived.data.description.length,
      disableModelInvocation: false,
      userInvocable: true,
      body: text,
      bodyOffset: 0,
      bodyLines: countBodyLines(text),
      warnings: [
        'SKILL.md has no YAML frontmatter; metadata was derived from the directory name and document body.'
      ]
    }
  }
  const document = parseDocument(match[1], { schema: 'core', uniqueKeys: true })
  const problem = document.errors[0] ?? document.warnings[0]
  if (problem) throw new Error(`Invalid skill YAML: ${problem.message}`)
  const parsed = skillMetadataSchema.safeParse(document.toJS({ maxAliasCount: 0 }))
  if (!parsed.success) throw new Error(`Invalid skill metadata: ${parsed.error.message}`)
  const unsupported = ['context', 'agent', 'hooks', 'model', 'effort']
  const warnings = unsupported
    .filter((key) => document.has(key))
    .map(
      (key) =>
        `Skill field "${key}" is unsupported; this service only loads instructions and reads resources.`
    )
  if (!allowedToolsSchema.safeParse(parsed.data['allowed-tools']).success)
    warnings.push('Use a string or a list of strings for "allowed-tools" in SKILL.md.')

  const bodyOffset = match[0].length
  const body = text.slice(bodyOffset)
  const whenToUse = normalizeClause(parsed.data['when-to-use'] ?? parsed.data.whenToUse)
  const whenNotToUse = normalizeClause(parsed.data['when-not-to-use'] ?? parsed.data.whenNotToUse)
  const excludes = normalizeList(parsed.data.excludes, 32)
  const domain = parsed.data.domain?.toLowerCase()
  const tags = normalizeList(parsed.data.tags, 32)?.map((tag) => tag.toLowerCase())

  const result: MutableParsedSkillDocument = {
    name: parsed.data.name,
    description: catalogDescription(parsed.data.description),
    rawDescriptionLength: parsed.data.description.length,
    disableModelInvocation: parsed.data['disable-model-invocation'],
    userInvocable: parsed.data['user-invocable'],
    body,
    bodyOffset,
    bodyLines: countBodyLines(body),
    warnings
  }
  if (whenToUse !== undefined) result.whenToUse = whenToUse
  if (whenNotToUse !== undefined) result.whenNotToUse = whenNotToUse
  if (excludes !== undefined) result.excludes = excludes
  if (domain !== undefined) result.domain = domain
  if (tags !== undefined) result.tags = tags
  return result
}

export { catalogDescription, parseSkillDocument }
export type { ParsedSkillDocument }
