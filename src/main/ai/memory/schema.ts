/**
 * Persistent document schema for user and project memory stores.
 *
 * Architectural rationale:
 * - Active records (`MAX_MEMORY_RECORDS = 200`) and deleted tombstones
 *   (`MAX_MEMORY_TOMBSTONES = 1_000`) carry independent quotas following
 *   `QuoteMem` and `evolving-profile`, so forgetting outdated lessons frees
 *   active capacity while retaining revision guards and `rejectedFingerprint`
 *   hashes to prevent silently relearning a previously rejected conclusion.
 * - Keeps `version: 1` and accepts legacy `deleted: true` entries inside
 *   `records` on read so older stores migrate cleanly into `tombstones` on the
 *   next write without breaking existing documents.
 */
import * as z from 'zod'
import { MemoryRememberInputSchema } from '@mico/coding-agent'

import { MAX_MEMORY_RECORDS } from '@shared/ipc/schemas/memory'
const MAX_MEMORY_TOMBSTONES = 1_000
const MAX_MEMORY_DOCUMENT_BYTES = 2 * 1024 * 1024
const MAX_MEMORY_PREFERENCES_BYTES = 8 * 1024

const lifecycle = {
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
}
const optionalMetadata = {
  createdAt: z.string().min(1).max(64).optional(),
  lastVerifiedAt: z.string().min(1).max(64).optional()
}
const ActiveRecordSchema = MemoryRememberInputSchema.pick({
  key: true,
  category: true,
  summary: true,
  content: true,
  evidence: true,
  provenance: true,
  verificationState: true
}).extend({ ...lifecycle, ...optionalMetadata, deleted: z.literal(false) })

const MemoryTombstoneSchema = MemoryRememberInputSchema.pick({ key: true }).extend({
  ...lifecycle,
  rejectedFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  deleted: z.literal(true)
})

const StoredRecordSchema = z.discriminatedUnion('deleted', [
  ActiveRecordSchema,
  MemoryTombstoneSchema
])

const MemoryDocumentSchema = z
  .strictObject({
    version: z.literal(1),
    records: z.array(StoredRecordSchema).max(MAX_MEMORY_RECORDS + MAX_MEMORY_TOMBSTONES),
    tombstones: z.array(MemoryTombstoneSchema).max(MAX_MEMORY_TOMBSTONES).optional()
  })
  .refine(
    (document) => document.records.filter((entry) => !entry.deleted).length <= MAX_MEMORY_RECORDS,
    {
      message: `Active memory records must not exceed ${MAX_MEMORY_RECORDS} per scope.`
    }
  )
  .refine(
    (document) =>
      document.records.filter((entry) => entry.deleted).length +
        (document.tombstones?.length ?? 0) <=
      MAX_MEMORY_TOMBSTONES,
    {
      message: `Memory tombstones must not exceed ${MAX_MEMORY_TOMBSTONES} per scope.`
    }
  )
  .refine(
    (document) => {
      const keys = [
        ...document.records.map(({ key }) => key),
        ...(document.tombstones ?? []).map(({ key }) => key)
      ]
      return new Set(keys).size === keys.length
    },
    {
      message: 'Memory keys must be unique across active records and tombstones within a scope.'
    }
  )

type ActiveRecord = z.infer<typeof ActiveRecordSchema>
type MemoryTombstone = z.infer<typeof MemoryTombstoneSchema>
type MemoryDocument = z.infer<typeof MemoryDocumentSchema>
type StoredRecord = z.infer<typeof StoredRecordSchema>

export {
  ActiveRecordSchema,
  MAX_MEMORY_DOCUMENT_BYTES,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_MEMORY_RECORDS,
  MAX_MEMORY_TOMBSTONES,
  MemoryDocumentSchema,
  MemoryTombstoneSchema
}
export type { ActiveRecord, MemoryDocument, MemoryTombstone, StoredRecord }
