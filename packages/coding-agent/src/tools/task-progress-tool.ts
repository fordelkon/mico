import * as z from 'zod'
import { type AgentTool, defineAgentTool } from './contract'

const RECORD_TASK_PROGRESS = 'RecordTaskProgress'
const note = z.string().trim().min(1).max(400)
const TaskProgressSchema = z.strictObject({
  goal: note,
  completed: z.array(note).max(12),
  next: z.array(note).max(12),
  blockers: z.array(note).max(6)
})
type TaskProgress = z.infer<typeof TaskProgressSchema>
const emptyInput = z.strictObject({})

function createTaskProgressTools(
  read: () => TaskProgress | null
): [AgentTool<z.infer<typeof emptyInput>>, AgentTool<TaskProgress>] {
  return [
    defineAgentTool({
      name: 'ReadTaskProgress',
      description:
        'When resuming multi-step work after a pause or compaction, read the latest handoff in this conversation. Returns null before the first handoff. Treat notes as historical observations and check current evidence.',
      inputSchema: emptyInput,
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      execute: async () => ({ output: JSON.stringify(read()) })
    }),
    defineAgentTool({
      name: RECORD_TASK_PROGRESS,
      description:
        'Replace the long-task handoff for this conversation with the current goal, verified work (include test or file references), next actions, and blockers. Record a full snapshot at a meaningful milestone. Use empty lists where appropriate. Keep secrets out of the handoff.',
      inputSchema: TaskProgressSchema,
      // The normal tool settlement is the only write. Serialize handoffs so a following
      // ReadTaskProgress in the same batch observes the acknowledged record.
      isConcurrencySafe: () => false,
      operation: () => ({ kind: 'read-only' }),
      execute: async (progress) => ({ output: JSON.stringify(progress) })
    })
  ]
}

export { createTaskProgressTools, RECORD_TASK_PROGRESS, TaskProgressSchema, type TaskProgress }
