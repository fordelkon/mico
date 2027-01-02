import * as z from 'zod'
import { Sha256HexSchema } from '../primitives/ids.schema'
import { MemoryScopeSchema } from '../knowledge/memory.schema'
import type { TaskDependency, TaskMemoryDependency, TaskProgress } from './task-progress'

const note = z.string().trim().min(1).max(400)

const TaskDependencySchema = z.strictObject({
  file_path: z.string().trim().min(1).max(400),
  sha256: Sha256HexSchema.optional(),
  symbol: z.string().trim().min(1).max(128).optional(),
  snippetSha256: Sha256HexSchema.optional(),
  size: z.number().int().nonnegative().optional(),
  mtimeMs: z.number().nonnegative().finite().optional()
}) satisfies z.ZodType<TaskDependency>

const TaskMemoryDependencySchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: z.string().trim().min(1).max(64),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
}) satisfies z.ZodType<TaskMemoryDependency>

const TaskProgressSchema = z.strictObject({
  goal: note,
  completed: z.array(note).max(12),
  next: z.array(note).max(12),
  blockers: z.array(note).max(6),
  dependencies: z.array(TaskDependencySchema).max(16).optional(),
  memoryDependencies: z.array(TaskMemoryDependencySchema).max(16).optional(),
  gitHead: z.string().trim().min(1).max(128).optional(),
  planRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  replanCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  protectedScope: z.array(z.string().trim().min(1).max(400)).max(32).optional()
}) satisfies z.ZodType<TaskProgress>

export { TaskProgressSchema }
