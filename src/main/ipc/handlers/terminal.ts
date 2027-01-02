import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import type { RendererSenderGate } from '../transport/renderer-sender-gate'
import type { DomainHandlers, IpcServices } from './types'

type TerminalChannel =
  | IpcChannel.Terminal_List
  | IpcChannel.Terminal_Create
  | IpcChannel.Terminal_Attach
  | IpcChannel.Terminal_Write
  | IpcChannel.Terminal_Resize
  | IpcChannel.Terminal_Kill
  | IpcChannel.Terminal_Restart

type TerminalHandlerServices = Pick<IpcServices, 'terminal' | 'workspace'> & {
  senderGate: RendererSenderGate
}

const TERMINAL_CLEANUP_KEY = 'terminal:events'

function createTerminalHandlers({
  senderGate,
  terminal,
  workspace
}: TerminalHandlerServices): DomainHandlers<TerminalChannel> {
  const ensureTerminalSubscription = (sender: IpcMainInvokeEvent['sender']): void => {
    senderGate.ensureSubscription(sender, TERMINAL_CLEANUP_KEY, ({ send }) =>
      terminal.subscribe((terminalEvent) => {
        send(IpcChannel.Terminal_Event, terminalEvent)
      })
    )
  }

  return {
    [IpcChannel.Terminal_List]: (projectId, { event }) => {
      ensureTerminalSubscription(event.sender)
      return { sessions: [...terminal.list(projectId)] }
    },
    [IpcChannel.Terminal_Create]: (request, { event }) => {
      ensureTerminalSubscription(event.sender)
      const context = workspace.getActiveProjectContext(request.projectId)
      return terminal.create({
        projectId: context.projectId,
        cwd: context.rootPath,
        name: request.name,
        cols: request.cols,
        rows: request.rows
      })
    },
    [IpcChannel.Terminal_Attach]: (sessionId, { event }) => {
      ensureTerminalSubscription(event.sender)
      return terminal.attach(sessionId)
    },
    [IpcChannel.Terminal_Write]: ({ sessionId, data }) => {
      terminal.write(sessionId, data)
    },
    [IpcChannel.Terminal_Resize]: ({ sessionId, cols, rows }) => {
      terminal.resize(sessionId, cols, rows)
    },
    [IpcChannel.Terminal_Kill]: (sessionId) => {
      terminal.kill(sessionId)
    },
    [IpcChannel.Terminal_Restart]: (sessionId, { event }) => {
      ensureTerminalSubscription(event.sender)
      return terminal.restart(sessionId)
    }
  }
}

export { createTerminalHandlers }
