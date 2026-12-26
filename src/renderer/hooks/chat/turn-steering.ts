import { MAX_STEERING_UPDATES, type SteeringReceipt } from '@mico/protocol'
import { desktopApi } from '@renderer/api'

type SteeringView = {
  receipts: readonly SteeringReceipt[]
  submit?: (text: string, onRecovered?: () => void) => Promise<boolean>
  error?: string
  refresh: () => Promise<void>
  dismiss?: () => void
}

// The event can arrive before the invoke result. Keep terminal receipts monotonic,
// even across a renderer abort (which unsubscribes before main has settled).
class TurnSteering {
  private requestId?: string
  private receipts: readonly SteeringReceipt[]
  private unconfirmed?: { id: string; recover?: () => void }
  private error?: string
  private readonly statuses = new Map<string, SteeringReceipt['status']>()
  private readonly listeners = new Set<() => void>()
  private view: SteeringView

  constructor(
    private readonly sessionId: string,
    initial: SteeringReceipt[]
  ) {
    this.receipts = initial
    for (const item of initial) this.statuses.set(item.id, item.status)
    this.view = this.snapshot()
  }

  private snapshot(): SteeringView {
    const target = this.requestId
    return {
      receipts: this.receipts,
      submit: target ? (text, recover) => this.submit(target, text, recover) : undefined,
      error: this.error,
      refresh: this.refresh,
      dismiss:
        this.unconfirmed ||
        this.receipts.some((item) => item.status === 'pending' && item.requestId !== target)
          ? undefined
          : () => {
              this.error = undefined
              this.publish()
            }
    }
  }

  getSnapshot = (): SteeringView => this.view

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(): void {
    this.view = this.snapshot()
    for (const listener of this.listeners) listener()
  }

  setRequest = (id: string | undefined): void => {
    if (this.requestId === id) return
    this.requestId = id
    this.publish()
  }

  receive = (receipt: SteeringReceipt): void => {
    if (receipt.sessionId !== this.sessionId) return
    const previous = this.statuses.get(receipt.id)
    if (previous && (previous !== 'pending' || receipt.status === 'pending')) return
    this.statuses.set(receipt.id, receipt.status)
    this.receipts = previous
      ? this.receipts.map((item) => (item.id === receipt.id ? receipt : item))
      : [...this.receipts, receipt]
    if (this.unconfirmed?.id === receipt.id) {
      const { recover } = this.unconfirmed
      this.unconfirmed = undefined
      this.error = undefined
      recover?.()
    }
    this.publish()
  }

  private async submit(target: string, text: string, recover?: () => void): Promise<boolean> {
    if (this.unconfirmed) {
      await this.refresh()
      return false
    }
    if (this.requestId !== target) {
      this.error = 'That reply has ended. Review your draft before sending it again.'
      this.publish()
      return false
    }
    if (this.receipts.filter((item) => item.requestId === target).length >= MAX_STEERING_UPDATES) {
      this.error = 'This reply has reached its correction limit. Queue a follow-up instead.'
      this.publish()
      return false
    }
    const id = crypto.randomUUID()
    this.error = undefined
    this.publish()
    try {
      this.receive(
        await desktopApi.chat.steerTurn({ sessionId: this.sessionId, requestId: target, text, id })
      )
    } catch {
      if (!this.statuses.has(id)) {
        this.unconfirmed = { id }
        await this.refresh()
        if (this.unconfirmed?.id === id) this.unconfirmed.recover = recover
      }
    }
    if (this.statuses.get(id) === 'pending' && this.requestId !== target) await this.refresh()
    return this.statuses.has(id)
  }

  reconcile(): void {
    if (this.unconfirmed || this.receipts.some((item) => item.status === 'pending'))
      void this.refresh()
  }

  refresh = async (): Promise<void> => {
    const uncertain = this.unconfirmed
    try {
      const receipts = await desktopApi.chat.listSteering(this.sessionId)
      if (uncertain === this.unconfirmed) this.error = undefined
      for (const receipt of receipts) this.receive(receipt)
      if (uncertain && this.unconfirmed === uncertain) {
        this.unconfirmed = undefined
        this.error = 'The correction was not saved. Review your draft and try again.'
      }
    } catch {
      if (this.unconfirmed || this.receipts.some((item) => item.status === 'pending'))
        this.error = 'Could not confirm the correction. Check its status before sending it again.'
    } finally {
      this.publish()
    }
  }
}

export { TurnSteering, type SteeringView }
