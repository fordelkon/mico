import * as z from 'zod'

const MAX_REFERENCE_CHARS = 16_384
const MAX_REFERENCES = 12
const MAX_PROMPTS = 64
const RESERVED_PROMPT_NAMES = new Set(['compact', 'context'])

const prompt = z.strictObject({
  id: z.uuid(),
  name: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_-]{0,39}$/)
    .refine((name) => !RESERVED_PROMPT_NAMES.has(name), 'This slash command name is reserved.'),
  description: z.string().trim().max(160),
  content: z.string().trim().min(1).max(8_192),
  projectId: z.string().min(1).max(512).nullable()
})
const reference = z.strictObject({
  name: z.string().trim().min(1).max(255),
  content: z.string().trim().min(1).max(MAX_REFERENCE_CHARS)
})
const git = z.strictObject({
  language: z.string().trim().max(64),
  format: z.enum(['auto', 'conventional', 'plain']),
  instructions: z.string().trim().max(1024)
})
const project = z.strictObject({
  id: z.string().min(1).max(512),
  references: z
    .array(reference)
    .max(MAX_REFERENCES)
    .refine(
      (items) => items.reduce((n, item) => n + item.content.length, 0) <= MAX_REFERENCE_CHARS
    ),
  git: git.optional(),
  discoverGuidance: z.boolean().optional()
})

const projectsField = z
  .array(project)
  .max(128)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length)

const promptsField = z
  .array(prompt)
  .max(MAX_PROMPTS)
  .refine(
    (items) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      new Set(items.map((item) => JSON.stringify([item.projectId, item.name]))).size ===
        items.length
  )

const WorkspaceSettingsSchema = z.strictObject({
  discoverGuidance: z.boolean().default(true),
  git: git.default({ language: '', format: 'auto', instructions: '' }),
  projects: projectsField.default([]),
  prompts: promptsField.default([])
})

const WorkspaceSettingsPatchSchema = z.strictObject({
  discoverGuidance: z.boolean().optional(),
  git: git.optional(),
  projects: projectsField.optional(),
  prompts: promptsField.optional()
})

type WorkspacePreferences = z.infer<typeof WorkspaceSettingsSchema>
type GitPreferences = z.infer<typeof git>
type PromptTemplate = z.infer<typeof prompt>
type PinnedReference = z.infer<typeof reference>

export type { GitPreferences, PinnedReference, PromptTemplate, WorkspacePreferences }
export {
  MAX_PROMPTS,
  MAX_REFERENCE_CHARS,
  MAX_REFERENCES,
  RESERVED_PROMPT_NAMES,
  WorkspaceSettingsPatchSchema,
  WorkspaceSettingsSchema
}
