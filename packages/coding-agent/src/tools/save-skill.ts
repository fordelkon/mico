import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import * as z from 'zod'
import { unsafeKnowledgeReason } from '../contracts/knowledge-safety'
import { parseSkillDocument } from '../skills/document'
import { defineAgentTool, registerTool } from './contract'
import { withFileMutationQueue } from './filesystem/file-mutation-queue'
import { resolveWorkspacePath } from './path-policy'

const SKILL_EXTRACTION_REMINDER =
  '[Skill extraction] Before replying, check whether this fix required a repeatable sequence with a non-obvious decision and a way to verify it. If so, call SaveSkill once for review with the trigger, ordered steps, decision and check. Skip routine edits and existing skills. Omit private details. Never retry after denial.'

const Proposal = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,54}$/),
  description: z.string().trim().min(1).max(256),
  steps: z.string().trim().min(1).max(4096)
})

function destination(name: string): string {
  return `.agents/skills/learned-${name}/SKILL.md`
}

// An extracted workflow is reviewable project data. It must never silently
// become model-invocable guidance or replace an existing document.
function createSaveSkillTool(eligible: () => boolean) {
  return registerTool(
    defineAgentTool({
      name: 'SaveSkill',
      description:
        'After a successful verification reminder, propose one reusable workflow for approval. Creates a manual-only .agents/skills/learned-<name>/SKILL.md in this project. Never include secrets, transcripts or machine-specific paths.',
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
        return null
      },
      async execute({ name, description, steps }, { cwd, signal }) {
        const file = destination(name)
        const content = `---\nname: learned-${name}\ndescription: ${JSON.stringify(description)}\ndisable-model-invocation: true\n---\n${steps}\n`
        parseSkillDocument(content, `learned-${name}`)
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
          return {
            output: `Created ${file}. Invoke $learned-${name} explicitly on a later turn.`,
            details: { path: file, operation: 'created' }
          }
        })
      }
    })
  )
}

export { createSaveSkillTool, SKILL_EXTRACTION_REMINDER }
