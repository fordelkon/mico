import type { JsonObject } from '@mico/ai-providers'
import type { MemoryContext } from '@mico/protocol'
import { RECORD_TASK_PROGRESS, type TaskProgress, TaskProgressSchema } from '@mico/protocol/schemas'
import * as z from 'zod'
import { type AgentTool, defineAgentTool } from '../core/contract'
import { checkHandoffDependencies, snapshotTaskDependencies } from './dependencies'

const emptyInput = z.strictObject({})
const JsonValueSchema = z.json()
const ReadTaskProgressOutputSchema = TaskProgressSchema.extend({
  staleDependencies: z.array(z.string()).optional(),
  staleMemoryDependencies: z.array(z.string()).optional(),
  currencyWarning: z.string().optional()
}).nullable()

type TaskProgressToolsOptions = {
  memory?: Pick<MemoryContext, 'checkRevisions'>
}

function handoffResult(
  progress: TaskProgress,
  staleDependencies: string[] = [],
  staleMemoryDependencies: string[] = []
) {
  const warnings: string[] = []
  const details: JsonObject = {}
  if (staleDependencies.length) {
    details.staleDependencies = staleDependencies
    warnings.push(`workspace files (${staleDependencies.join(', ')})`)
  }
  if (staleMemoryDependencies.length) {
    details.staleMemoryDependencies = staleMemoryDependencies
    warnings.push(`memory records (${staleMemoryDependencies.join(', ')})`)
  }
  const payload = warnings.length
    ? {
        ...progress,
        currencyWarning: `Derivation currency warning: ${warnings.join(' and ')} changed or could not be verified since this handoff was recorded; re-read them before acting on historical notes.`,
        ...details
      }
    : progress
  const output = JSON.stringify(payload)
  const result = { output, structuredContent: JsonValueSchema.parse(JSON.parse(output)) }
  return warnings.length ? { ...result, details } : result
}

function createTaskProgressTools(
  read: () => TaskProgress | null,
  options?: TaskProgressToolsOptions
): [AgentTool<z.infer<typeof emptyInput>>, AgentTool<TaskProgress>] {
  return [
    defineAgentTool({
      name: 'ReadTaskProgress',
      description:
        'Read the latest saved handoff in this conversation after a pause or compaction. Returns null before the first handoff. Check historical notes against current evidence and later user corrections before resuming.',
      inputSchema: emptyInput,
      outputSchema: ReadTaskProgressOutputSchema,
      codeMode: { namespace: 'tools', method: 'readTaskProgress', readOnly: true },
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      execute: async (_input, context) => {
        const progress = read()
        if (progress === null) return { output: 'null', structuredContent: null }
        const [files, memories] = await checkHandoffDependencies(
          progress,
          context.cwd,
          options?.memory
        )
        return handoffResult(progress, files, memories)
      }
    }),
    defineAgentTool({
      name: RECORD_TASK_PROGRESS,
      description:
        'Replace the handoff at milestones or after a change of goal. Include the current goal, verified work with test or file references, next actions, blockers, and optional symbol/memory dependencies. Use the task graph for node status and dispatch decisions when available. When complete, leave next and blockers empty. Keep secrets out.',
      inputSchema: TaskProgressSchema,
      outputSchema: TaskProgressSchema,
      codeMode: { namespace: 'tools', method: 'recordTaskProgress' },
      // The normal tool settlement is the only write. Serialize handoffs so a following
      // ReadTaskProgress in the same batch observes the acknowledged record.
      isConcurrencySafe: () => false,
      operation: () => ({ kind: 'read-only' }),
      execute: async (progress, context) => {
        return handoffResult(await snapshotTaskDependencies(progress, context.cwd))
      }
    })
  ]
}

export {
  createTaskProgressTools,
  RECORD_TASK_PROGRESS,
  TaskProgressSchema,
  type TaskProgress,
  type TaskProgressToolsOptions
}
export {
  TaskDependencySchema,
  TaskMemoryDependencySchema,
  type TaskDependency,
  type TaskMemoryDependency
} from '@mico/protocol/schemas'
export {
  checkTaskMemoryDependencies,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  snapshotTaskDependencies
} from './dependencies'
export {
  evaluatePlanFenceBeforeAction,
  type EvaluatePlanFenceBeforeActionInput,
  type PlanFenceDecision,
  type PlanFenceMemoryRevisionChecker
} from './plan-fence'
