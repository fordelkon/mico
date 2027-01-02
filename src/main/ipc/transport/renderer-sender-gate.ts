import type { TurnStreamEvent } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { EventChannel, IpcEventPayload } from '@shared/ipc/contracts'
import type { CompactionOutcome } from '@shared/ipc/schemas/sessions'
import type { IpcMainInvokeEvent } from 'electron'

import { sendIpcEvent } from './event-emitter'

type TurnSenderConnection = {
  emitTurnEvent: (turnEvent: TurnStreamEvent) => void
  emitTitleUpdate: (titleUpdate: IpcEventPayload<IpcChannel.Sessions_TitleUpdated>) => void
}

type RendererSenderGateCallbacks = {
  abortAllTurns: (ownerId: string) => void
  cancelCompaction: (sessionId: string) => Promise<void>
}

type CompactionOperation = {
  ownerId: number
  requestId: string
}

type SenderSubscriptionContext = {
  readonly isAlive: () => boolean
  readonly detach: () => void
  readonly send: <C extends EventChannel>(channel: C, payload: NoInfer<IpcEventPayload<C>>) => void
}

/**
 * Owns renderer sender liveness and per-window work teardown for active chat
 * turns, manual compactions, and keyed sender cleanups (such as push stream
 * subscriptions and turn stream coalescers). Attaches `'render-process-gone'`,
 * main-frame cross-document `'did-start-navigation'`, and `'destroyed'` once
 * per sender so crashes, navigations, and window closes cleanly tear down all
 * attached resources.
 */
class RendererSenderGate {
  private readonly trackedSenders = new Set<number>()
  private readonly turnSenders = new Set<number>()
  private readonly activeCompactions = new Map<string, CompactionOperation>()
  private readonly senderCleanups = new Map<number, Map<string, () => void>>()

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

  /**
   * Idempotently attaches a per-sender push subscription keyed by `key`.
   * Skips already-attached or destroyed senders/main frames, routes deliveries
   * through liveness + error-detach guards, and tears down cleanly on renderer
   * crash, cross-document navigation, or destruction.
   */
  ensureSubscription(
    sender: IpcMainInvokeEvent['sender'],
    key: string,
    attach: (context: SenderSubscriptionContext) => () => void
  ): void {
    const senderFrame = sender.mainFrame
    if (!senderFrame || sender.isDestroyed() || senderFrame.isDestroyed()) return
    if (this.senderCleanups.get(sender.id)?.has(key)) return

    let detached = false
    let teardown: (() => void) | undefined
    let unregisterCleanup: (() => void) | undefined

    const detach = (): void => {
      if (detached) return
      detached = true
      const unregister = unregisterCleanup
      unregisterCleanup = undefined
      unregister?.()
      const stop = teardown
      teardown = undefined
      stop?.()
    }

    const isAlive = (): boolean => !detached && !sender.isDestroyed() && !senderFrame.isDestroyed()

    const send = <C extends EventChannel>(
      channel: C,
      payload: NoInfer<IpcEventPayload<C>>
    ): void => {
      if (!isAlive()) {
        detach()
        return
      }
      try {
        const delivered = sendIpcEvent(sender, channel, payload)
        if (!delivered && sender.isDestroyed()) {
          detach()
        }
      } catch {
        detach()
      }
    }

    unregisterCleanup = this.registerCleanup(sender, key, detach)
    try {
      const stop = attach({ isAlive, detach, send })
      if (detached) {
        stop()
      } else {
        teardown = stop
      }
    } catch (error) {
      detach()
      throw error
    }
  }

  registerCleanup(
    sender: IpcMainInvokeEvent['sender'],
    key: string,
    cleanup: () => void
  ): () => void {
    if (sender.isDestroyed()) {
      cleanup()
      return () => undefined
    }

    this.trackSender(sender)
    let cleanups = this.senderCleanups.get(sender.id)
    if (!cleanups) {
      cleanups = new Map<string, () => void>()
      this.senderCleanups.set(sender.id, cleanups)
    }
    const previous = cleanups.get(key)
    if (previous && previous !== cleanup) {
      previous()
    }
    cleanups.set(key, cleanup)

    return () => {
      const current = this.senderCleanups.get(sender.id)
      if (current?.get(key) !== cleanup) return
      current.delete(key)
      if (current.size === 0) {
        this.senderCleanups.delete(sender.id)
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

  private runSenderCleanups(senderId: number): void {
    const cleanups = this.senderCleanups.get(senderId)
    if (!cleanups) return
    this.senderCleanups.delete(senderId)
    for (const cleanup of Array.from(cleanups.values())) {
      try {
        cleanup()
      } catch (error) {
        console.error('Could not run renderer sender cleanup during teardown.', error)
      }
    }
  }

  private trackSender(sender: IpcMainInvokeEvent['sender']): void {
    if (this.trackedSenders.has(sender.id)) return
    this.trackedSenders.add(sender.id)

    const teardown = (): void => {
      const ownerId = String(sender.id)
      try {
        if (this.turnSenders.has(sender.id)) this.callbacks.abortAllTurns(ownerId)
      } finally {
        try {
          this.runSenderCleanups(sender.id)
        } finally {
          for (const [sessionId, pending] of this.activeCompactions) {
            if (pending.ownerId !== sender.id) continue
            void this.callbacks.cancelCompaction(sessionId).catch((error: Error) => {
              console.error(
                'Could not settle a conversation summary after renderer teardown.',
                error
              )
            })
          }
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

export { RendererSenderGate }
