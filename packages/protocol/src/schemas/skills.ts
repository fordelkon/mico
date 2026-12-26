import * as z from 'zod'
import {
  type ChatSkillInvocationPart,
  MAX_SKILL_DESCRIPTION_LENGTH,
  SKILL_LINT_SEVERITIES,
  SKILL_SOURCES,
  SKILL_TRUST_GRADES,
  type SkillCatalog,
  type SkillCatalogRequest,
  type SkillCollision,
  type SkillDocument,
  type SkillDocumentRequest,
  type SkillLintWarning,
  type SkillTrustFinding
} from '../types/skills'

const encoder = new TextEncoder()

const SkillSourceSchema = z.enum(SKILL_SOURCES)
const SkillIdSchema = z.string().trim().min(1).max(512)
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
    arguments: z.string().refine((value) => encoder.encode(value).byteLength <= 64 * 1024, {
      message: 'Skill arguments must not exceed 64 KiB.'
    })
  })
}) satisfies z.ZodType<ChatSkillInvocationPart>

const SkillCatalogRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1).optional()
}) satisfies z.ZodType<SkillCatalogRequest>

const SkillDocumentRequestSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  skillId: SkillIdSchema
}) satisfies z.ZodType<SkillDocumentRequest>

const SkillDocumentSchema = z.strictObject({
  content: z.string(),
  body: z.string()
}) satisfies z.ZodType<SkillDocument>

const SkillTrustGradeSchema = z.enum(SKILL_TRUST_GRADES)

const SkillTrustFindingSchema = z.object({
  rule: z.string().min(1).max(64),
  severity: SkillTrustGradeSchema,
  message: z.string().min(1).max(512)
}) satisfies z.ZodType<SkillTrustFinding>

const SkillLintSeveritySchema = z.enum(SKILL_LINT_SEVERITIES)

const SkillLintWarningSchema = z.object({
  rule: z.string().min(1).max(64),
  severity: SkillLintSeveritySchema,
  message: z.string().min(1).max(512)
}) satisfies z.ZodType<SkillLintWarning>

const SkillCollisionSchema = z.object({
  otherSkillId: SkillIdSchema,
  otherSkillName: SkillNameSchema,
  similarity: z.number().min(0).max(1)
}) satisfies z.ZodType<SkillCollision>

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
}) satisfies z.ZodType<SkillCatalog>

export {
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
