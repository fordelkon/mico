import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import { sendIpcEvent } from '../event-emitter'
import type { RendererSenderGate } from '../renderer-sender-gate'
import type { DomainHandlers, IpcServices } from './types'

type ApprovalsChannel =
  | IpcChannel.Approvals_ListGrants
  | IpcChannel.Approvals_RevokeGrant
  | IpcChannel.Approvals_RevokeAllGrants
  | IpcChannel.Approvals_GetContainmentStatus

type ApprovalsHandlerServices = Pick<IpcServices, 'sessionHost'> & {
  senderGate: RendererSenderGate
}

const APPROVALS_CLEANUP_KEY = 'approvals:grants-changed'

function createApprovalHandlers({
  senderGate,
  sessionHost
}: ApprovalsHandlerServices): DomainHandlers<ApprovalsChannel> {
  const activeSenders = new Set<number>()

  const ensureGrantsSubscription = (event: IpcMainInvokeEvent): void => {
    const subscribe = sessionHost.onApprovalGrantsChanged
    if (!subscribe) return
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
    unsubscribe = subscribe((payload) => {
      if (sender.isDestroyed() || senderFrame.isDestroyed()) {
        detach()
        return
      }
      try {
        const delivered = sendIpcEvent(sender, IpcChannel.Approvals_GrantsChanged, payload)
        if (!delivered && sender.isDestroyed()) {
          detach()
        }
      } catch {
        detach()
      }
    })
    unregisterGateCleanup = senderGate.registerCleanup(sender, APPROVALS_CLEANUP_KEY, detach)
  }

  return {
    [IpcChannel.Approvals_ListGrants]: (filter, { event }) => {
      if (!sessionHost.listApprovalGrants) {
        throw new IpcError('UNAVAILABLE', 'Approval grant listing is unavailable.')
      }
      ensureGrantsSubscription(event)
      return sessionHost.listApprovalGrants(filter ?? {})
    },
    [IpcChannel.Approvals_RevokeGrant]: ({ grantId, reason }, { event }) => {
      if (!sessionHost.revokeApprovalGrant) {
        throw new IpcError('UNAVAILABLE', 'Approval grant revocation is unavailable.')
      }
      ensureGrantsSubscription(event)
      return { revoked: sessionHost.revokeApprovalGrant(grantId, reason) }
    },
    [IpcChannel.Approvals_RevokeAllGrants]: (filter, { event }) => {
      if (!sessionHost.revokeAllApprovalGrants) {
        throw new IpcError('UNAVAILABLE', 'Approval grant revocation is unavailable.')
      }
      ensureGrantsSubscription(event)
      return { revokedCount: sessionHost.revokeAllApprovalGrants(filter ?? {}) }
    },
    [IpcChannel.Approvals_GetContainmentStatus]: (input, { event }) => {
      if (!sessionHost.getContainmentStatus) {
        throw new IpcError('UNAVAILABLE', 'Containment status is unavailable.')
      }
      ensureGrantsSubscription(event)
      return sessionHost.getContainmentStatus(input)
    }
  }
}

export { createApprovalHandlers }
