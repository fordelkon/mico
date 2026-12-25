import * as z from 'zod'

const SkillSourceSchema = z.enum([
  'project-agents',
  'project-claude',
  'project-gemini',
  'project-cursor',
  'project-github',
  'project-skills',
  'user-agents',
  'user-claude',
  'user-config-agents',
  'user-codex',
  'user-cursor',
  'user-gemini'
])
const SkillIdSchema = z.string().trim().min(1).max(512)
const MAX_SKILL_DESCRIPTION_LENGTH = 1024
// Compatibility with agents that allow dots, underscores, and leading digits.
const SkillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
const ChatSkillInvocationPartSchema = z.strictObject({
  type: z.literal('data-skill-invocation'),
  data: z.strictObject({
    skillId: SkillIdSchema,
    name: SkillNameSchema,
    arguments: z
      .string()
      .refine((value) => new TextEncoder().encode(value).byteLength <= 64 * 1024, {
        message: 'Skill arguments must not exceed 64 KiB.'
      })
  })
})
const SkillCatalogRequestSchema = z.strictObject({ projectId: z.string().trim().min(1).optional() })
const SkillDocumentRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  skillId: SkillIdSchema
})
const SkillDocumentSchema = z.strictObject({ content: z.string(), body: z.string() })
const SkillTrustGradeSchema = z.enum(['SAFE', 'CAUTION', 'UNSAFE', 'REJECT'])
const SkillTrustFindingSchema = z.object({
  rule: z.string().min(1).max(64),
  severity: SkillTrustGradeSchema,
  message: z.string().min(1).max(512)
})
const SkillLintSeveritySchema = z.enum(['warning', 'error'])
const SkillLintWarningSchema = z.object({
  rule: z.string().min(1).max(64),
  severity: SkillLintSeveritySchema,
  message: z.string().min(1).max(512)
})
const SkillCollisionSchema = z.object({
  otherSkillId: SkillIdSchema,
  otherSkillName: SkillNameSchema,
  similarity: z.number().min(0).max(1)
})

const SkillCatalogSchema = z.object({
  skills: z.array(
    z.object({
      id: SkillIdSchema,
      name: SkillNameSchema,
      description: z.string().min(1).max(MAX_SKILL_DESCRIPTION_LENGTH),
      source: SkillSourceSchema,
      userInvocable: z.boolean(),
      disableModelInvocation: z.boolean(),
      whenToUse: z.string().max(MAX_SKILL_DESCRIPTION_LENGTH).optional(),
      whenNotToUse: z.string().max(MAX_SKILL_DESCRIPTION_LENGTH).optional(),
      excludes: z.array(z.string().min(1).max(256)).max(32).optional(),
      domain: z.string().min(1).max(64).optional(),
      tags: z.array(z.string().min(1).max(64)).max(32).optional(),
      trustGrade: SkillTrustGradeSchema.optional(),
      trustFindings: z.array(SkillTrustFindingSchema).max(32).optional(),
      lintWarnings: z.array(SkillLintWarningSchema).optional(),
      collisions: z.array(SkillCollisionSchema).optional(),
      bodyLines: z.number().int().nonnegative().optional()
    })
  ),
  diagnostics: z.array(
    z.object({
      path: z.string(),
      message: z.string().min(1),
      source: SkillSourceSchema
    })
  )
})

type ChatSkillInvocationPart = z.infer<typeof ChatSkillInvocationPartSchema>
type SkillCatalog = z.infer<typeof SkillCatalogSchema>
type SkillSource = z.infer<typeof SkillSourceSchema>
type SkillDocument = z.infer<typeof SkillDocumentSchema>
type SkillTrustGrade = z.infer<typeof SkillTrustGradeSchema>
type SkillTrustFinding = z.infer<typeof SkillTrustFindingSchema>
type SkillLintSeverity = z.infer<typeof SkillLintSeveritySchema>
type SkillLintWarning = z.infer<typeof SkillLintWarningSchema>
type SkillCollision = z.infer<typeof SkillCollisionSchema>

export type {
  ChatSkillInvocationPart,
  SkillCatalog,
  SkillCollision,
  SkillDocument,
  SkillLintSeverity,
  SkillLintWarning,
  SkillSource,
  SkillTrustFinding,
  SkillTrustGrade
}
export {
  MAX_SKILL_DESCRIPTION_LENGTH,
  ChatSkillInvocationPartSchema,
  SkillCatalogRequestSchema,
  SkillCatalogSchema,
  SkillCollisionSchema,
  SkillDocumentRequestSchema,
  SkillDocumentSchema,
  SkillIdSchema,
  SkillLintSeveritySchema,
  SkillLintWarningSchema,
  SkillNameSchema,
  SkillSourceSchema,
  SkillTrustFindingSchema,
  SkillTrustGradeSchema
}
