import * as z from 'zod'

export const RECORD_TASK_PROGRESS = 'RecordTaskProgress'

const note = z.string().trim().min(1).max(400)
const TaskDependencySchema = z.strictObject({
  file_path: z.string().trim().min(1).max(400),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
})
const TaskProgressSchema = z.strictObject({
  goal: note,
  completed: z.array(note).max(12),
  next: z.array(note).max(12),
  blockers: z.array(note).max(6),
  dependencies: z.array(TaskDependencySchema).max(16).optional()
})
type TaskDependency = z.infer<typeof TaskDependencySchema>
type TaskProgress = z.infer<typeof TaskProgressSchema>

export { TaskDependencySchema, TaskProgressSchema, type TaskDependency, type TaskProgress }
