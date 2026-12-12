import * as z from 'zod'

const note = z.string().trim().min(1).max(400)
const TaskProgressSchema = z.strictObject({
  goal: note,
  completed: z.array(note).max(12),
  next: z.array(note).max(12),
  blockers: z.array(note).max(6)
})
type TaskProgress = z.infer<typeof TaskProgressSchema>

export { TaskProgressSchema, type TaskProgress }
