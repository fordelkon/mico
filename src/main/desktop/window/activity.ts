import type { TurnStreamEvent } from '@mico/protocol'
import { ToolPermissionDataSchema } from '@mico/protocol/schemas'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import { type BrowserWindow, Notification, powerSaveBlocker } from 'electron'

/** Each active request releases its own sleep lock, including on renderer teardown. */
class DesktopActivity {
  private readonly running = new Map<number, Set<string>>()
  private blocker?: number
  constructor(private readonly read: () => DesktopSettings) {}

  sync(): void {
    const awake = this.running.size > 0 && this.read().keepAwake
    if (awake && this.blocker === undefined)
      this.blocker = powerSaveBlocker.start('prevent-app-suspension')
    if (!awake && this.blocker !== undefined) {
      powerSaveBlocker.stop(this.blocker)
      this.blocker = undefined
    }
  }

  begin(window: BrowserWindow, requestId: string): void {
    const owner = window.webContents.id
    const requests = this.running.get(owner) ?? new Set<string>()
    requests.add(requestId)
    this.running.set(owner, requests)
    this.sync()
  }

  end(owner: number, requestId?: string): void {
    const requests = this.running.get(owner)
    if (requestId) requests?.delete(requestId)
    if (!requestId || !requests?.size) this.running.delete(owner)
    this.sync()
  }

  dispose(): void {
    this.running.clear()
    if (this.blocker !== undefined) {
      powerSaveBlocker.stop(this.blocker)
      this.blocker = undefined
    }
  }

  observe(window: BrowserWindow, owner: number, event: TurnStreamEvent): void {
    if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
      this.end(owner, event.requestId)
      if (event.type !== 'cancelled') this.notify(window, event.type)
    } else if (
      event.type === 'chunk' &&
      event.chunk.type === 'data-tool-permission' &&
      ToolPermissionDataSchema.safeParse(event.chunk.data).data?.state === 'pending'
    ) {
      this.notify(window, 'approval')
    }
  }
  private notify(window: BrowserWindow, kind: 'finish' | 'error' | 'approval'): void {
    const prefs = this.read().notifications
    if (
      !prefs[kind] ||
      window.isDestroyed() ||
      (prefs.background && window.isFocused()) ||
      !Notification.isSupported()
    )
      return
    const body = {
      finish: 'A reply is ready.',
      error: 'A reply failed. Open Mico to review it.',
      approval: 'A tool needs your approval.'
    }[kind]
    const notification = new Notification({ title: 'Mico', body, silent: !prefs.sound })
    notification.on('click', () => {
      if (!window.isDestroyed()) {
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
      }
    })
    notification.show()
  }
}
export { DesktopActivity }
