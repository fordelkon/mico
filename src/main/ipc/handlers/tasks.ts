import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcServices } from './types'

type TaskChannel = IpcChannel.Tasks_Manage

function createTaskHandlers({ tasks }: Pick<IpcServices, 'tasks'>): DomainHandlers<TaskChannel> {
  return {
    [IpcChannel.Tasks_Manage]: (request) => {
      if (!tasks) {
        throw new IpcError('UNAVAILABLE', 'Scheduled tasks are unavailable.')
      }
      return tasks.manage(request)
    }
  }
}

export { createTaskHandlers }
