import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import * as z from 'zod'
import { unsafeKnowledgeReason } from '@mico/protocol'
import { parseSkillDocument } from '../../knowledge/skills/document'
import {
  checkSkillCollisionAgainstCatalog,
  DEFAULT_SKILL_COLLISION_THRESHOLD,
  lintSkillDocument,
  type CollisionCandidate
} from '../../knowledge/skills/lint'
import { createSkillSnapshot } from '../../knowledge/skills/snapshot'
import { gradeSkillTrust } from '../../knowledge/skills/trust'
import { defineAgentTool, registerTool } from '../contract/contract'
import { withFileMutationQueue } from '../operations/file-mutation-queue'
import { resolveWorkspacePath } from '../../governance/path-policy'

const SKILL_EXTRACTION_REMINDER =
  '[Skill extraction] Decide BEFORE writing the final reply: SKIP SaveSkill for routine, cosmetic, or single-step edits (typos, spelling, wording, formatting, or tasks already covered by a skill). CALL SaveSkill once now (even when asked for a brief summary) if the verified fix used a reusable multi-step or domain-specific procedure (reproduce with a fixture or test, apply a non-obvious rule or fix, and verify with a check). Omit private paths/secrets; never retry after denial; then give the requested reply.'

const Proposal = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,54}$/),
  description: z.string().trim().min(1).max(256),
  steps: z.string().trim().min(1).max(4096)
})

interface SaveSkillToolOptions {
  readonly existingSkills?: () => readonly CollisionCandidate[]
  readonly collisionThreshold?: number
}

function destination(name: string): string {
  return `.agents/skills/learned-${name}/SKILL.md`
}

function buildSkillMarkdown(name: string, description: string, steps: string): string {
  return `---\nname: learned-${name}\ndescription: ${JSON.stringify(description)}\ndisable-model-invocation: true\n---\n${steps}\n`
}

// An extracted workflow is reviewable project data. It must never silently
// become model-invocable guidance or replace an existing document.
function createSaveSkillTool(eligible: () => boolean, options: SaveSkillToolOptions = {}) {
  const collisionThreshold = options.collisionThreshold ?? DEFAULT_SKILL_COLLISION_THRESHOLD
  return registerTool(
    defineAgentTool({
      name: 'SaveSkill',
      description:
        'Only after a skill extraction reminder, propose one verified, non-routine bug-fix or operational procedure (never for typos, spelling, or formatting edits) for approval. Creates a manual-only .agents/skills/learned-<name>/SKILL.md in this project. Never include secrets, transcripts or machine-specific paths.',
      inputSchema: Proposal,
      operation: ({ name }) => ({
        kind: 'file-write',
        path: destination(name),
        allowMissing: true
      }),
      async validateInput({ name, description, steps }, { cwd }) {
        if (!eligible())
          return { message: 'Skill extraction requires a newly verified change in this turn.' }
        const reason = unsafeKnowledgeReason([description, steps])
        if (reason) return { message: `Skill write blocked. ${reason}` }
        const file = destination(name)
        const target = await resolveWorkspacePath(cwd, file, { allowMissing: true })
        if (!target.isProtected || target.canonical !== resolve(await realpath(cwd), file))
          return {
            message: 'The project skill path is redirected. Choose a local skill directory.'
          }

        const skillName = `learned-${name}`
        const content = buildSkillMarkdown(name, description, steps)
        const parsed = parseSkillDocument(content, skillName)

        const trust = gradeSkillTrust(content)
        if (trust.grade === 'REJECT') {
          const findings = trust.findings
            .filter((finding) => finding.severity === 'reject')
            .map((finding) => `${finding.rule}: ${finding.message}`)
            .join('; ')
          return { message: `Skill write blocked by trust grading (REJECT). ${findings}` }
        }

        const lintWarnings = lintSkillDocument(parsed, {
          folderName: skillName,
          rawDescriptionLength: description.length
        })
        const blockingLint = lintWarnings.filter((warning) => warning.severity === 'error')
        if (blockingLint.length > 0) {
          return {
            message: `Skill write blocked by linter. ${blockingLint.map((w) => `[${w.rule}] ${w.message}`).join(' ')}`
          }
        }

        let existing: readonly CollisionCandidate[]
        if (options.existingSkills) {
          existing = options.existingSkills()
        } else {
          try {
            // Check against project skills only so user home catalogs do not interfere with local save checks.
            const snapshot = await createSkillSnapshot(cwd, cwd, undefined, { lazyBody: true })
            existing = snapshot.skills.map((skill) => ({
              id: skill.id,
              name: skill.name,
              description: skill.description,
              whenToUse: skill.whenToUse
            }))
          } catch {
            existing = []
          }
        }
        const collisions = checkSkillCollisionAgainstCatalog(
          { id: `project-agents:${skillName}`, name: skillName, description },
          existing,
          collisionThreshold
        )
        if (collisions.length > 0) {
          const top = collisions[0]
          return {
            message: `Skill write blocked due to description collision with existing skill "${top.otherSkillName}" (${top.otherSkillId}, similarity ${top.similarity}). Reuse that skill or narrow this description with distinct scope and negative triggers.`
          }
        }
        return null
      },
      async execute({ name, description, steps }, { cwd, signal }) {
        const file = destination(name)
        const skillName = `learned-${name}`
        const content = buildSkillMarkdown(name, description, steps)
        const parsed = parseSkillDocument(content, skillName)
        const lintWarnings = lintSkillDocument(parsed, {
          folderName: skillName,
          rawDescriptionLength: description.length
        })
        const path = resolve(await realpath(cwd), file)
        return withFileMutationQueue(path, async () => {
          signal.throwIfAborted()
          const target = await resolveWorkspacePath(cwd, file, { allowMissing: true })
          if (!eligible() || target.canonical !== path)
            throw new Error('The project or verification changed. Check the changes again.')
          await mkdir(dirname(path), { recursive: true })
          await target.revalidate()
          signal.throwIfAborted()
          await writeFile(path, content, { flag: 'wx', mode: 0o600 })
          const lintSummary =
            lintWarnings.length > 0
              ? ` Lint notes: ${lintWarnings.map((w) => w.rule).join(', ')}.`
              : ''
          return {
            output: `Created ${file}. Invoke $learned-${name} explicitly on a later turn.${lintSummary}`,
            details: {
              path: file,
              operation: 'created',
              lintWarnings: lintWarnings.map(({ rule, severity, message }) => ({
                rule,
                severity,
                message
              }))
            }
          }
        })
      }
    })
  )
}

export { createSaveSkillTool, SKILL_EXTRACTION_REMINDER }
export type { SaveSkillToolOptions }
