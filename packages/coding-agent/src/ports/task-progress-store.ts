import type {
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult,
  TaskProgress
} from '@mico/protocol'

interface SessionTaskGraphPort {
  read(): TaskGraphSnapshot | Promise<TaskGraphSnapshot>
  update(input: TaskGraphUpdateInput): TaskGraphUpdateResult | Promise<TaskGraphUpdateResult>
}

/** Optional persistence port for task progress handoffs and structured branch-scoped task DAGs. */
interface TaskProgressStore {
  /** Latest acknowledged handoff in this session, including after a checkpoint or restart. */
  readTaskProgress?(sessionId: string): TaskProgress | null
  /** Optional durable branch-scoped structured Task DAG store. */
  getTaskGraphStore?(sessionId: string): SessionTaskGraphPort
}

export type { SessionTaskGraphPort, TaskProgressStore }
