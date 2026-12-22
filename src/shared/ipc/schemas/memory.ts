import * as z from 'zod'
import { WorkspaceProjectIdSchema } from '../../data/schemas/workspace'

const MAX_MEMORY_RECORDS = 200
const MAX_RECALLED_TOPICS = 3
const MemorySettingsSchema = z.strictObject({
  automatic: z.boolean(),
  project: z.boolean(),
  topics: z.number().int().min(0).max(MAX_RECALLED_TOPICS)
})
const MemoryCategorySchema = z.enum(['user', 'feedback', 'project', 'reference'])
const projectId = WorkspaceProjectIdSchema.max(512).optional()
const identity = {
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  scope: z.enum(['user', 'project'])
}
const fields = {
  ...identity,
  summary: z.string().trim().min(1).max(160),
  content: z.string().min(1).max(4096),
  category: MemoryCategorySchema
}
const revision = z.number().int().positive()
const MemoryRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), projectId }),
  z.strictObject({ action: z.literal('preview'), projectId, query: z.string().max(4096) }),
  z.strictObject({ action: z.literal('configure'), projectId, settings: MemorySettingsSchema }),
  z.strictObject({
    action: z.literal('save'),
    projectId,
    ...fields,
    expectedRevision: z.number().int().nonnegative()
  }),
  z.strictObject({
    action: z.literal('forget'),
    projectId,
    ...identity,
    expectedRevision: revision
  })
])
const MemoryPreviewItemSchema = z.object({ ...identity, summary: z.string() })
const MemoryPreviewSchema = z.array(MemoryPreviewItemSchema)
const MemoryViewSchema = z.object({
  settings: MemorySettingsSchema,
  records: z
    .array(
      z.object({
        ...fields,
        revision,
        updatedAt: z.number().int().nonnegative(),
        evidence: z
          .array(z.object({ filePath: z.string(), symbol: z.string().optional() }))
          .optional(),
        provenance: z
          .object({
            sourceKind: z.enum(['user', 'assistant']).optional(),
            sourceSessionId: z.string().optional()
          })
          .optional(),
        verificationState: z.enum(['verified', 'unverified', 'rejected']).optional()
      })
    )
    .max(2 * MAX_MEMORY_RECORDS),
  preview: MemoryPreviewSchema.optional()
})
type MemoryRequest = z.output<typeof MemoryRequestSchema>
type MemoryView = z.output<typeof MemoryViewSchema>
type MemoryItem = MemoryView['records'][number]

export {
  MAX_MEMORY_RECORDS,
  MAX_RECALLED_TOPICS,
  MemoryCategorySchema,
  MemoryPreviewItemSchema,
  MemoryPreviewSchema,
  MemoryRequestSchema,
  MemorySettingsSchema,
  MemoryViewSchema,
  type MemoryItem,
  type MemoryRequest,
  type MemoryView
}
