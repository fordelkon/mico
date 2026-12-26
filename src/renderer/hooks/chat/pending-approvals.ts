import type { PermissionResponse, ToolPermissionData } from '@mico/protocol'
import { desktopApi } from '@renderer/api'

type PendingApprovalsView = {
  readonly pending: readonly ToolPermissionData[]
  readonly respond: (response: PermissionResponse) => Promise<void>
}

type PendingApprovalStoreOptions = {
  respondToPermission?: (response: PermissionResponse) => Promise<void>
  onHasPendingChange?: (hasPending: boolean) => void
}

const EMPTY_PENDING: readonly ToolPermissionData[] = []

function defaultRespondToPermission(response: PermissionResponse): Promise<void> {
  return desktopApi.chat.respondToPermission(response)
}

/** Per-session FIFO queue of live tool approvals awaiting a user decision. */
class PendingApprovalStore {
  private readonly entries = new Map<string, ToolPermissionData>()
  private readonly listeners = new Set<() => void>()
  private readonly onHasPendingChange?: (hasPending: boolean) => void
  private readonly respond: (response: PermissionResponse) => Promise<void>
  private view: PendingApprovalsView

  constructor({
    respondToPermission = defaultRespondToPermission,
    onHasPendingChange
  }: PendingApprovalStoreOptions = {}) {
    this.onHasPendingChange = onHasPendingChange
    this.respond = (response) => respondToPermission(response)
    this.view = { pending: EMPTY_PENDING, respond: this.respond }
  }

  getSnapshot = (): PendingApprovalsView => this.view

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private publish(hadPending: boolean): void {
    const pending = this.entries.size ? [...this.entries.values()] : EMPTY_PENDING
    this.view = { pending, respond: this.respond }
    const hasPending = this.entries.size > 0
    if (hadPending !== hasPending) this.onHasPendingChange?.(hasPending)
    for (const listener of this.listeners) listener()
  }

  receive = (permission: ToolPermissionData): void => {
    const hadPending = this.entries.size > 0
    if (permission.state === 'pending') {
      this.entries.set(permission.approvalId, permission)
    } else if (!this.entries.delete(permission.approvalId)) {
      return
    }
    this.publish(hadPending)
  }

  settleToolCall = (toolCallId: string): void => {
    const hadPending = this.entries.size > 0
    let removed = false
    for (const [approvalId, permission] of this.entries) {
      if (permission.toolCallId !== toolCallId) continue
      this.entries.delete(approvalId)
      removed = true
    }
    if (removed) this.publish(hadPending)
  }

  clear = (): void => {
    if (!this.entries.size) return
    this.entries.clear()
    this.publish(true)
  }
}

export { PendingApprovalStore, type PendingApprovalStoreOptions, type PendingApprovalsView }
