import { IpcChannel } from '@shared/IpcChannel'

import type { DomainHandlers, IpcServices } from './types'

type TaskChannel = IpcChannel.Tasks_Manage

function createTaskHandlers({ tasks }: Pick<IpcServices, 'tasks'>): DomainHandlers<TaskChannel> {
  return {
    [IpcChannel.Tasks_Manage]: (request) => tasks.manage(request)
  }
}

export { createTaskHandlers }
