import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcServices } from './types'

type MemoryChannel = IpcChannel.Memory_Manage | IpcChannel.Memory_Source

function createMemoryHandlers({
  memories,
  sessionHost,
  workspace
}: Pick<IpcServices, 'memories' | 'sessionHost' | 'workspace'>): DomainHandlers<MemoryChannel> {
  return {
    [IpcChannel.Memory_Manage]: (request) => {
      const project = request.projectId
        ? workspace.getActiveProjectContext(request.projectId)
        : undefined
      return memories.manage(request, project?.rootPath)
    },
    [IpcChannel.Memory_Source]: (request) => {
      if (request.projectId) workspace.getActiveProjectContext(request.projectId)
      const anchor = memories.getSourceAnchor(request)
      return anchor ? sessionHost.sessions.getMemorySource(anchor, request.projectId ?? null) : null
    }
  }
}

export { createMemoryHandlers }
