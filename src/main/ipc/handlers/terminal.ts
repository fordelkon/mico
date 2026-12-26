import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import { sendIpcEvent } from '../event-emitter'
import type { RendererSenderGate } from '../renderer-sender-gate'
import type { DomainHandlers, IpcServices, WorkspaceTerminalService } from './types'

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
  const activeSenders = new Set<number>()

  const requireTerminal = (): WorkspaceTerminalService => {
    if (!terminal) {
      throw new IpcError('UNAVAILABLE', 'Workspace terminal is unavailable.')
    }
    return terminal
  }

  const ensureTerminalSubscription = (event: IpcMainInvokeEvent): void => {
    if (!terminal) return
    const { sender, senderFrame } = event
    if (!senderFrame || sender.isDestroyed() || senderFrame.isDestroyed()) return
    if (activeSenders.has(sender.id)) return

    let unsubscribe: (() => void) | undefined
    let unregisterGateCleanup: (() => void) | undefined

    const detach = (): void => {
      if (!activeSenders.delete(sender.id)) return
      const unregister = unregisterGateCleanup
      unregisterGateCleanup = undefined
      unregister?.()
      const stop = unsubscribe
      unsubscribe = undefined
      stop?.()
    }

    activeSenders.add(sender.id)
    unsubscribe = terminal.subscribe((terminalEvent) => {
      if (sender.isDestroyed() || senderFrame.isDestroyed()) {
        detach()
        return
      }
      try {
        const delivered = sendIpcEvent(sender, IpcChannel.Terminal_Event, terminalEvent)
        if (!delivered && sender.isDestroyed()) {
          detach()
        }
      } catch {
        detach()
      }
    })
    unregisterGateCleanup = senderGate.registerCleanup(sender, TERMINAL_CLEANUP_KEY, detach)
  }

  return {
    [IpcChannel.Terminal_List]: (projectId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return { sessions: [...terminalManager.list(projectId)] }
    },
    [IpcChannel.Terminal_Create]: (request, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      const context = workspace.getActiveProjectContext(request.projectId)
      return terminalManager.create({
        projectId: context.projectId,
        cwd: context.rootPath,
        name: request.name,
        cols: request.cols,
        rows: request.rows
      })
    },
    [IpcChannel.Terminal_Attach]: (sessionId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return terminalManager.attach(sessionId)
    },
    [IpcChannel.Terminal_Write]: ({ sessionId, data }) => {
      requireTerminal().write(sessionId, data)
    },
    [IpcChannel.Terminal_Resize]: ({ sessionId, cols, rows }) => {
      requireTerminal().resize(sessionId, cols, rows)
    },
    [IpcChannel.Terminal_Kill]: (sessionId) => {
      requireTerminal().kill(sessionId)
    },
    [IpcChannel.Terminal_Restart]: (sessionId, { event }) => {
      const terminalManager = requireTerminal()
      ensureTerminalSubscription(event)
      return terminalManager.restart(sessionId)
    }
  }
}

export { createTerminalHandlers }
