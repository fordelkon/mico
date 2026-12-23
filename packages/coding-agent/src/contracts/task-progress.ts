import * as z from 'zod'

export const RECORD_TASK_PROGRESS = 'RecordTaskProgress'

const note = z.string().trim().min(1).max(400)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)

const TaskDependencySchema = z.strictObject({
  file_path: z.string().trim().min(1).max(400),
  sha256: sha256Hex.optional(),
  symbol: z.string().trim().min(1).max(128).optional(),
  snippetSha256: sha256Hex.optional(),
  size: z.number().int().nonnegative().optional(),
  mtimeMs: z.number().nonnegative().finite().optional()
})

const TaskMemoryDependencySchema = z.strictObject({
  scope: z.enum(['user', 'project']),
  key: z.string().trim().min(1).max(64),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
})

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
})

type TaskDependency = z.infer<typeof TaskDependencySchema>
type TaskMemoryDependency = z.infer<typeof TaskMemoryDependencySchema>
type TaskProgress = z.infer<typeof TaskProgressSchema>

export {
  TaskDependencySchema,
  TaskMemoryDependencySchema,
  TaskProgressSchema,
  type TaskDependency,
  type TaskMemoryDependency,
  type TaskProgress
}
