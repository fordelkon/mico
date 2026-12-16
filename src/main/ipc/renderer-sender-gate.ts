import type { SessionTitleUpdate } from '@mico/coding-agent'
import type { TurnStreamEvent } from '@mico/coding-agent/contracts'
import { IpcChannel } from '@shared/IpcChannel'
import type { CompactionOutcome } from '@shared/ipc/schemas/sessions'
import type { IpcMainInvokeEvent } from 'electron'

import { sendIpcEvent } from './define-channel'

type TurnSenderConnection = {
  emitTurnEvent: (turnEvent: TurnStreamEvent) => void
  emitTitleUpdate: (titleUpdate: SessionTitleUpdate) => void
}

type RendererSenderGateCallbacks = {
  abortAllTurns: (ownerId: string) => void
  cancelCompaction: (sessionId: string) => Promise<void>
}

type CompactionOperation = {
  ownerId: number
  requestId: string
}

/**
 * Owns renderer sender liveness and per-window work teardown for both active
 * chat turns and manual compactions. Attaches `'render-process-gone'`,
 * main-frame cross-document `'did-start-navigation'`, and `'destroyed'` once
 * per sender so crashes, navigations, and window closes cleanly abort both.
 */
class RendererSenderGate {
  private readonly trackedSenders = new Set<number>()
  private readonly turnSenders = new Set<number>()
  private readonly activeCompactions = new Map<string, CompactionOperation>()

  constructor(private readonly callbacks: RendererSenderGateCallbacks) {}

  connectTurn(event: IpcMainInvokeEvent): TurnSenderConnection {
    const ownerId = String(event.sender.id)
    const senderFrame = event.senderFrame
    this.turnSenders.add(event.sender.id)
    this.trackSender(event.sender)

    return {
      emitTurnEvent: (turnEvent) => {
        // A renderer crash can dispose its frame before the owning WebContents emits 'destroyed'.
        if (!senderFrame || event.sender.isDestroyed() || senderFrame.isDestroyed()) {
          this.callbacks.abortAllTurns(ownerId)
          return
        }

        try {
          sendIpcEvent(event.sender, IpcChannel.Chat_TurnEvent, turnEvent)
        } catch {
          this.callbacks.abortAllTurns(ownerId)
        }
      },
      emitTitleUpdate: (titleUpdate) => {
        if (!senderFrame || event.sender.isDestroyed() || senderFrame.isDestroyed()) return

        try {
          sendIpcEvent(event.sender, IpcChannel.Sessions_TitleUpdated, titleUpdate)
        } catch {
          // A title update is auxiliary metadata; a failed delivery must not stop the chat.
        }
      }
    }
  }

  async runCompaction(
    event: IpcMainInvokeEvent,
    request: { sessionId: string; requestId: string },
    run: () => Promise<CompactionOutcome>
  ): Promise<CompactionOutcome> {
    if (this.activeCompactions.has(request.sessionId))
      throw new Error('A summary is already running for this session.')
    const operation: CompactionOperation = {
      ownerId: event.sender.id,
      requestId: request.requestId
    }
    this.activeCompactions.set(request.sessionId, operation)
    this.trackSender(event.sender)
    try {
      return await run()
    } finally {
      if (this.activeCompactions.get(request.sessionId) === operation)
        this.activeCompactions.delete(request.sessionId)
    }
  }

  async cancelCompaction(
    event: IpcMainInvokeEvent,
    request: { sessionId: string; requestId: string }
  ): Promise<void> {
    const operation = this.activeCompactions.get(request.sessionId)
    if (!operation || operation.requestId !== request.requestId) return
    if (operation.ownerId !== event.sender.id)
      throw new Error('This summary belongs to another window. Cancel it in that window.')
    await this.callbacks.cancelCompaction(request.sessionId)
  }

  private trackSender(sender: IpcMainInvokeEvent['sender']): void {
    if (this.trackedSenders.has(sender.id)) return
    this.trackedSenders.add(sender.id)

    const teardown = (): void => {
      const ownerId = String(sender.id)
      try {
        if (this.turnSenders.has(sender.id)) this.callbacks.abortAllTurns(ownerId)
      } finally {
        for (const [sessionId, pending] of this.activeCompactions) {
          if (pending.ownerId !== sender.id) continue
          void this.callbacks.cancelCompaction(sessionId).catch((error: Error) => {
            console.error('Could not settle a conversation summary after renderer teardown.', error)
          })
        }
      }
    }

    sender.on('render-process-gone', teardown)
    sender.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) teardown()
    })
    sender.once('destroyed', () => {
      this.trackedSenders.delete(sender.id)
      try {
        teardown()
      } finally {
        this.turnSenders.delete(sender.id)
      }
    })
  }
}

export { RendererSenderGate, type RendererSenderGateCallbacks, type TurnSenderConnection }
