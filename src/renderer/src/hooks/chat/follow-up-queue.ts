import {
  FOLLOW_UP_LIMIT,
  FOLLOW_UP_TEXT_LIMIT,
  type FollowUp,
  type FollowUpRequest
} from '@shared/ipc/schemas/follow-ups'

type FollowUpQueueView = {
  items: readonly FollowUp[]
  paused: boolean
  busy: boolean
  editing?: FollowUp
  error?: string
  add: (text: string) => Promise<boolean>
  edit: (item?: FollowUp) => void
  save: () => Promise<void>
  remove: (id: string) => Promise<void>
  setPaused: (paused: boolean) => void
  refresh: () => Promise<void>
}

/** SQLite owns pending text. Only this live conversation may authorize automatic delivery. */
class FollowUpQueue {
  private items: FollowUp[]
  private paused: boolean
  private busy = false
  private editing?: FollowUp
  private error?: string
  private sending?: string
  private needsRefresh = false
  private pendingAdd?: FollowUp

  constructor(
    private readonly sessionId: string,
    initial: FollowUp[],
    private readonly publish: (view: FollowUpQueueView) => void
  ) {
    this.items = initial
    this.paused = initial.length > 0
  }

  snapshot(): FollowUpQueueView {
    return {
      items: this.items,
      paused: this.paused,
      busy: this.busy,
      editing: this.editing,
      error: this.error,
      add: async (text) => {
        if (this.busy) return false
        if (this.items.length >= FOLLOW_UP_LIMIT)
          throw new Error('The queue is full. Remove a message before adding another.')
        if (text.length > FOLLOW_UP_TEXT_LIMIT)
          throw new Error('Shorten the message to 65,536 characters to queue it.')
        const item =
          this.pendingAdd?.text === text ? this.pendingAdd : { id: crypto.randomUUID(), text }
        this.pendingAdd = item
        if (!this.items.length) this.paused = false
        return this.update({ sessionId: this.sessionId, action: 'add', ...item })
      },
      edit: (item) => {
        this.editing = item
        this.notify()
      },
      save: async () => {
        if (this.editing)
          await this.update({ sessionId: this.sessionId, action: 'edit', ...this.editing })
      },
      remove: async (id) => {
        await this.update({ sessionId: this.sessionId, action: 'remove', id })
      },
      setPaused: (paused) => {
        this.paused = paused
        this.notify()
      },
      refresh: () => this.refresh()
    }
  }

  next(): FollowUp | undefined {
    return this.busy || this.paused || this.editing || this.error || this.sending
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
    if (this.busy) return false
    this.busy = true
    this.error = undefined
    this.notify()
    const sending = this.sending
    try {
      const items = await window.api.sessions.followUps(request)
      this.items = items.filter((item) => item.id !== sending)
      if (items.some((item) => item.id === this.pendingAdd?.id)) this.pendingAdd = undefined
      if (
        request.action === 'add' &&
        !items.some((item) => item.id === request.id && item.text === request.text.trim())
      ) {
        this.pendingAdd = undefined
        this.error = 'This message could not be queued. Review the queue and try again.'
        this.paused = true
        return false
      }
      if (request.action === 'edit' || !this.items.some((item) => item.id === this.editing?.id))
        this.editing = undefined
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
