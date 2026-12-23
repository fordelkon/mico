import { parseDocument } from 'yaml'
import { z } from 'zod'
import { MAX_SKILL_DESCRIPTION_LENGTH } from '../contracts/skills'

// Compatibility with agents that allow dots, underscores, and leading digits in
// skill names; the pattern still bounds the name to 1-64 lowercase characters.
const skillNamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/
const allowedToolsSchema = z.union([z.string(), z.array(z.string())]).optional()

const skillMetadataSchema = z.object({
  name: z.string().min(1).max(64).regex(skillNamePattern),
  description: z.string().trim().min(1).transform(catalogDescription),
  // Tool hints from other clients never grant permissions in Mico.
  'allowed-tools': z.unknown().optional(),
  'disable-model-invocation': z.boolean().optional().default(false),
  'user-invocable': z.boolean().optional().default(true)
})

interface ParsedSkillDocument {
  name: string
  description: string
  disableModelInvocation: boolean
  userInvocable: boolean
  body: string
  warnings: readonly string[]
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
    const derived = skillMetadataSchema.safeParse({
      name: fallbackName,
      description: derivedDescription(text)
    })
    if (!derived.success) throw new Error(`Invalid skill metadata: ${derived.error.message}`)
    return {
      name: derived.data.name,
      description: derived.data.description,
      disableModelInvocation: false,
      userInvocable: true,
      body: text,
      warnings: [
        'SKILL.md has no YAML frontmatter; metadata was derived from the directory name and document body.'
      ]
    }
  }
  const document = parseDocument(match[1], { schema: 'core', uniqueKeys: true })
  const problem = document.errors[0] ?? document.warnings[0]
  if (problem) throw new Error(`Invalid skill YAML: ${problem.message}`)
  const metadata: unknown = document.toJS({ maxAliasCount: 0 })
  const parsed = skillMetadataSchema.safeParse(metadata)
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
  return {
    name: parsed.data.name,
    description: parsed.data.description,
    disableModelInvocation: parsed.data['disable-model-invocation'],
    userInvocable: parsed.data['user-invocable'],
    body: text.slice(match[0].length),
    warnings
  }
}

export { parseSkillDocument }
