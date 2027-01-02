import { IpcChannel } from '@shared/IpcChannel'
import { ipcMain, type WebContents } from 'electron'

type CloseEvent = {
  preventDefault: () => void
}

interface AppWithQuitEvents {
  quit: () => void
  on(event: 'before-quit', listener: (event: CloseEvent) => void): void
}

interface WindowWithLifecycleEvents {
  close: () => void
  hide: () => void
  isDestroyed: () => boolean
  webContents: {
    id: number
  }
  on(event: 'close', listener: (event: CloseEvent) => void): void
  on(event: 'closed', listener: () => void): void
}

interface IpcMainListenerRegistrar {
  on(channel: string, listener: (event: { sender: Pick<WebContents, 'id'> }) => void): void
}

interface DraftFlushContents extends Pick<WebContents, 'id' | 'isDestroyed' | 'send'> {
  once(event: 'destroyed', listener: () => void): void
  removeListener(event: 'destroyed', listener: () => void): void
}

interface DraftFlushWindow {
  isDestroyed: () => boolean
  webContents: DraftFlushContents
}

const DRAFT_FLUSH_TIMEOUT_MS = 1_000

/** Keeps native Quit behind the renderer drain while allowing the resumed Quit through. */
function registerAppQuitHandler({
  app,
  confirm,
  dispose,
  prepareToQuit
}: {
  app: AppWithQuitEvents
  confirm?: () => boolean
  dispose: () => void | Promise<void>
  prepareToQuit: () => Promise<void>
}): void {
  let isDraining = false
  let isReadyToQuit = false
  app.on('before-quit', (event) => {
    if (isReadyToQuit) return
    event.preventDefault()
    if (isDraining || (confirm && !confirm())) return
    isDraining = true
    void (async () => {
      try {
        await prepareToQuit()
      } catch (error) {
        console.error('Failed to drain provider drafts before quitting', error)
      }
      try {
        await dispose()
      } catch (error) {
        console.error('Failed to dispose application resources before quitting', error)
      } finally {
        isReadyToQuit = true
        app.quit()
      }
    })()
  })
}

function registerWindowClosingHandlers<TWindow extends WindowWithLifecycleEvents>({
  closingWindowIds,
  confirmClose,
  flushProviderDraft,
  shouldKeepWindowOpen,
  window
}: {
  closingWindowIds: Set<number>
  confirmClose?: () => boolean
  flushProviderDraft: (window: TWindow) => Promise<void>
  shouldKeepWindowOpen: () => boolean
  window: TWindow
}): void {
  const windowId = window.webContents.id
  let isClosing = false

  window.on('close', (event) => {
    if (closingWindowIds.has(windowId)) return
    event.preventDefault()
    if (shouldKeepWindowOpen()) {
      window.hide()
      return
    }
    if (isClosing) return
    if (confirmClose && !confirmClose()) return
    isClosing = true
    // A repeated native close must keep the renderer alive until its drain settles.
    void (async () => {
      try {
        await flushProviderDraft(window)
      } catch (error) {
        console.error('Failed to drain provider drafts before closing the window', error)
      }
      if (window.isDestroyed()) return
      closingWindowIds.add(windowId)
      window.close()
    })()
  })
  window.on('closed', () => closingWindowIds.delete(windowId))
}

/**
 * Registers the renderer acknowledgement before any window exists. Concurrent
 * close and Quit requests share one bounded save attempt for the same renderer.
 * An acknowledgement means the attempt settled, including a failed save.
 */
function registerProviderDraftFlush(
  registrar: IpcMainListenerRegistrar = ipcMain
): (window: DraftFlushWindow) => Promise<void> {
  const pending = new Map<number, { promise: Promise<void>; complete: () => void }>()
  registrar.on(IpcChannel.Providers_DraftFlushed, (event) => {
    pending.get(event.sender.id)?.complete()
  })

  return (window: DraftFlushWindow): Promise<void> => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve()

    const contents = window.webContents
    const webContentsId = contents.id
    const existing = pending.get(webContentsId)
    if (existing) return existing.promise

    const { promise, resolve } = Promise.withResolvers<void>()
    const complete = (): void => {
      clearTimeout(timeout)
      contents.removeListener('destroyed', complete)
      pending.delete(webContentsId)
      resolve()
    }
    const timeout = setTimeout(() => {
      console.error('Timed out draining provider drafts before closing', {
        webContentsId
      })
      complete()
    }, DRAFT_FLUSH_TIMEOUT_MS)
    pending.set(webContentsId, { promise, complete })
    contents.once('destroyed', complete)
    try {
      contents.send(IpcChannel.Providers_FlushDraft)
    } catch (error) {
      console.error('Failed to request provider draft drain before closing', {
        error,
        webContentsId
      })
      complete()
    }
    return promise
  }
}

export { registerAppQuitHandler, registerProviderDraftFlush, registerWindowClosingHandlers }
