import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'

import type { RendererSenderGate } from '../transport/renderer-sender-gate'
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
  const ensureGrantsSubscription = (sender: IpcMainInvokeEvent['sender']): void => {
    senderGate.ensureSubscription(sender, APPROVALS_CLEANUP_KEY, ({ send }) =>
      sessionHost.onApprovalGrantsChanged((payload) => {
        send(IpcChannel.Approvals_GrantsChanged, payload)
      })
    )
  }

  return {
    [IpcChannel.Approvals_ListGrants]: (filter, { event }) => {
      ensureGrantsSubscription(event.sender)
      return sessionHost.listApprovalGrants(filter ?? {})
    },
    [IpcChannel.Approvals_RevokeGrant]: ({ grantId, reason }, { event }) => {
      ensureGrantsSubscription(event.sender)
      return { revoked: sessionHost.revokeApprovalGrant(grantId, reason) }
    },
    [IpcChannel.Approvals_RevokeAllGrants]: (filter, { event }) => {
      ensureGrantsSubscription(event.sender)
      return { revokedCount: sessionHost.revokeAllApprovalGrants(filter ?? {}) }
    },
    [IpcChannel.Approvals_GetContainmentStatus]: (input, { event }) => {
      ensureGrantsSubscription(event.sender)
      return sessionHost.getContainmentStatus(input)
    }
  }
}

export { createApprovalHandlers }
