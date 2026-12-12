import * as z from 'zod'
import { TaskProgressSchema, type TaskProgress } from '../contracts/task-progress'
import { type AgentTool, defineAgentTool } from './contract'

const RECORD_TASK_PROGRESS = 'RecordTaskProgress'
const emptyInput = z.strictObject({})

function createTaskProgressTools(
  read: () => TaskProgress | null
): [AgentTool<z.infer<typeof emptyInput>>, AgentTool<TaskProgress>] {
  return [
    defineAgentTool({
      name: 'ReadTaskProgress',
      description:
        'Read the latest saved handoff in this conversation after a pause or compaction. Returns null before the first handoff. Check historical notes against current evidence and later user corrections before resuming.',
      inputSchema: emptyInput,
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      execute: async () => ({ output: JSON.stringify(read()) })
    }),
    defineAgentTool({
      name: RECORD_TASK_PROGRESS,
      description:
        'Replace the handoff at milestones or after a change of goal. Include the current goal, verified work with test or file references, next actions and blockers. Remove superseded plans. When complete, leave next and blockers empty. Keep secrets out.',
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
