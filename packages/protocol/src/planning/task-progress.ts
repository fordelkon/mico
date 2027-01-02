import type { MemoryScope } from '../knowledge/memory'

const RECORD_TASK_PROGRESS = 'RecordTaskProgress'

type TaskDependency = {
  file_path: string
  sha256?: string
  symbol?: string
  snippetSha256?: string
  size?: number
  mtimeMs?: number
}

type TaskMemoryDependency = {
  scope: MemoryScope
  key: string
  revision: number
}

type TaskProgress = {
  goal: string
  completed: string[]
  next: string[]
  blockers: string[]
  dependencies?: TaskDependency[]
  memoryDependencies?: TaskMemoryDependency[]
  gitHead?: string
  planRevision?: number
  replanCount?: number
  protectedScope?: string[]
}

export type { TaskDependency, TaskMemoryDependency, TaskProgress }
export { RECORD_TASK_PROGRESS }
