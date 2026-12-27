import { desktopApi } from '@renderer/api'
import { FOLLOW_UP_LIMIT, FOLLOW_UP_TEXT_LIMIT } from '@shared/ipc/constants/follow-ups'
import type { FollowUp, FollowUpRequest } from '@shared/ipc/schemas/follow-ups'

type FollowUpQueueView = {
  items: readonly FollowUp[]
  paused: boolean
  busy: boolean
  editingId?: string
  editingDraft?: { read: () => string; write: (text: string) => void }
  error?: string
  add: (text: string, onRecovered?: () => void) => Promise<boolean>
  edit: (id?: string) => void
  save: (id: string, text: string) => Promise<void>
  remove: (id: string) => Promise<void>
  swap: (firstId: string, secondId: string) => Promise<void>
  setPaused: (paused: boolean) => void
  refresh: () => Promise<void>
}

/** SQLite owns pending text. Only this live conversation may authorize automatic delivery. */
class FollowUpQueue {
  private items: FollowUp[]
  private paused: boolean
  private busy = false
  private editingId?: string
  private editingDraft?: FollowUpQueueView['editingDraft']
  private error?: string
  private sending?: string
  private needsRefresh = false
  private pendingAdd?: { item: FollowUp; onRecovered?: () => void }

  constructor(
    private readonly sessionId: string,
    initial: FollowUp[],
    private readonly publish: (view: FollowUpQueueView) => void
  ) {
    this.items = initial
    this.paused = initial.length > 0
  }

  private readonly add = async (text: string, onRecovered?: () => void): Promise<boolean> => {
    if (this.error) return false
    if (this.busy) throw new Error('Wait for the queue to finish updating.')
    if (this.items.length >= FOLLOW_UP_LIMIT)
      throw new Error('The queue is full. Remove a message before adding another.')
    const trimmed = text.trim()
    if (trimmed.length > FOLLOW_UP_TEXT_LIMIT)
      throw new Error('Shorten the message to 65,536 characters to queue it.')
    const item =
      this.pendingAdd?.item.text === trimmed
        ? this.pendingAdd.item
        : { id: crypto.randomUUID(), text: trimmed }
    this.pendingAdd = { item, onRecovered }
    if (!this.items.length) this.paused = false
    return this.update({ sessionId: this.sessionId, action: 'add', ...item })
  }

  private readonly edit = (id?: string): void => {
    if (this.busy || this.editingId === id) return
    const item = this.items.find((item) => item.id === id)
    if (id !== undefined && !item) return
    this.editingId = id
    // The session outlives the editor. Keep unsaved text here without publishing
    // a workspace update on every keystroke or writing to the durable queue.
    let draft = item?.text ?? ''
    this.editingDraft = item
      ? {
          read: () => draft,
          write: (text) => {
            draft = text
          }
        }
      : undefined
    this.notify()
  }

  private readonly save = async (id: string, text: string): Promise<void> => {
    if (this.editingId !== id) return
    await this.update({ sessionId: this.sessionId, action: 'edit', id, text })
  }

  private readonly remove = async (id: string): Promise<void> => {
    await this.update({ sessionId: this.sessionId, action: 'remove', id })
  }

  private readonly swap = async (firstId: string, secondId: string): Promise<void> => {
    // Dispatch removes the admitting item synchronously, before IPC returns.
    // Never let an old view move that item or pick a different neighbor.
    const index = this.items.findIndex(({ id }) => id === firstId)
    if (this.editingId || index < 0 || this.items[index + 1]?.id !== secondId) return
    await this.update({ sessionId: this.sessionId, action: 'swap', firstId, secondId })
  }

  private readonly setPaused = (paused: boolean): void => {
    if (!paused && (this.busy || this.error || this.editingId)) return
    if (this.paused === paused) return
    this.paused = paused
    this.notify()
  }

  private readonly refreshView = (): Promise<void> => this.refresh()

  snapshot(): FollowUpQueueView {
    return {
      items: this.items,
      paused: this.paused,
      busy: this.busy,
      editingId: this.editingId,
      editingDraft: this.editingDraft,
      error: this.error,
      add: this.add,
      edit: this.edit,
      save: this.save,
      remove: this.remove,
      swap: this.swap,
      setPaused: this.setPaused,
      refresh: this.refreshView
    }
  }

  next(): FollowUp | undefined {
    return this.busy || this.paused || this.editingId || this.error || this.sending
      ? undefined
      : this.items[0]
  }

  dispatch(id: string): void {
    this.sending = id
    this.items = this.items.slice(1)
    this.notify()
  }

  finish(): void {
    this.sending = undefined
  }

  pause(): void {
    this.paused = true
    this.notify()
  }

  // Cancellation and admission failure can land on either side of the host transaction.
  reconcile(): boolean {
    this.pause()
    if (!this.sending) return false
    this.sending = undefined
    void this.refresh()
    return true
  }

  private notify(): void {
    this.publish(this.snapshot())
  }

  private async refresh(): Promise<void> {
    if (this.busy) {
      this.needsRefresh = true
      return
    }
    await this.update({ sessionId: this.sessionId, action: 'list' })
  }

  private async update(request: FollowUpRequest): Promise<boolean> {
    if (this.busy || (this.error && request.action !== 'list')) return false
    this.busy = true
    this.error = undefined
    this.notify()
    const sending = this.sending
    try {
      const items = await desktopApi.sessions.followUps(request)
      this.items = items.filter((item) => item.id !== sending)
      const pending = this.pendingAdd
      const saved = pending && items.find(({ id }) => id === pending.item.id)
      if (pending && saved) {
        this.pendingAdd = undefined
        if (request.action === 'list' && saved.text === pending.item.text) pending.onRecovered?.()
      }
      if (request.action === 'add' && saved?.text !== request.text) {
        this.error = 'Could not confirm the new message. Refresh the queue before sending it again.'
        this.paused = true
        return false
      }
      if (request.action === 'edit' || !this.items.some((item) => item.id === this.editingId)) {
        this.editingId = undefined
        this.editingDraft = undefined
      }
      return true
    } catch {
      this.error = 'Could not confirm the queue. Refresh it before continuing.'
      this.paused = true
      return false
    } finally {
      this.busy = false
      if (this.needsRefresh) {
        this.needsRefresh = false
        void this.refresh()
      } else this.notify()
    }
  }
}

export { FollowUpQueue, type FollowUpQueueView }
