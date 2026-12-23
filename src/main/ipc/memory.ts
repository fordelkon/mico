import type { Memories } from '@main/ai/memory'
import type { Workspaces } from '@main/ai/workspace'
import type { MemoryRequest, MemoryResult } from '@shared/ipc/schemas/memory'

function manageMemory(
  memories: Pick<Memories, 'manage'>,
  workspace: Pick<Workspaces, 'getActiveProjectContext'>,
  request: MemoryRequest
): Promise<MemoryResult> {
  const project = request.projectId
    ? workspace.getActiveProjectContext(request.projectId)
    : undefined
  return memories.manage(request, project?.rootPath)
}

export { manageMemory }
