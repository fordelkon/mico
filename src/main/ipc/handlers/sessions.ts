import type { SessionExecutionModesPatch } from '@main/ai/session'
import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'

import type { RendererSenderGate } from '../renderer-sender-gate'
import type { DomainHandlers, IpcServices } from './types'

type SessionChannel =
  | IpcChannel.Sessions_SetThinkingEffort
  | IpcChannel.Sessions_SetModelEntry
  | IpcChannel.Sessions_SetExecutionModes
  | IpcChannel.Sessions_Compact
  | IpcChannel.Sessions_CancelCompact
  | IpcChannel.Sessions_Manage
  | IpcChannel.Sessions_ToolRecovery
  | IpcChannel.Sessions_List
  | IpcChannel.Sessions_Create
  | IpcChannel.Sessions_Delete
  | IpcChannel.Sessions_Load
  | IpcChannel.Sessions_Diagnostics
  | IpcChannel.Sessions_CacheDiagnostics
  | IpcChannel.Sessions_ContextProjections
  | IpcChannel.Sessions_ContextProjectionDetail
  | IpcChannel.Sessions_ReadArtifactPreview
  | IpcChannel.Sessions_PlanState
  | IpcChannel.Sessions_FollowUps
  | IpcChannel.Sessions_Rename

type SessionHandlerServices = Pick<IpcServices, 'preferences' | 'sessionHost' | 'workspace'> & {
  senderGate: RendererSenderGate
}

function createSessionHandlers({
  preferences,
  senderGate,
  sessionHost,
  workspace
}: SessionHandlerServices): DomainHandlers<SessionChannel> {
  return {
    [IpcChannel.Sessions_SetThinkingEffort]: ({ sessionId, thinkingEffort }) => {
      sessionHost.agent.setSessionThinkingEffort(sessionId, thinkingEffort)
      if (preferences.patchDesktop) {
        void preferences
          .patchDesktop((current) =>
            current.lastThinkingEffort === thinkingEffort
              ? current
              : { ...current, lastThinkingEffort: thinkingEffort }
          )
          .catch(() => undefined)
      }
    },
    [IpcChannel.Sessions_SetModelEntry]: ({ sessionId, modelEntryId }) =>
      sessionHost.agent.setSessionModelEntry(sessionId, modelEntryId),
    [IpcChannel.Sessions_SetExecutionModes]: ({ sessionId, sandboxMode, approvalMode }) => {
      const patch: SessionExecutionModesPatch = {}
      if (sandboxMode !== undefined) patch.sandboxMode = sandboxMode
      if (approvalMode !== undefined) patch.approvalMode = approvalMode
      if (sessionHost.updateExecutionModes) {
        return sessionHost.updateExecutionModes(sessionId, patch)
      }
      if (sessionHost.sessions.updateExecutionModes) {
        return sessionHost.sessions.updateExecutionModes(sessionId, patch)
      }
      throw new IpcError('UNAVAILABLE', 'Session execution mode controls are unavailable.')
    },
    [IpcChannel.Sessions_Compact]: (request, { event }) =>
      senderGate.runCompaction(event, request, () => sessionHost.agent.compact(request.sessionId)),
    [IpcChannel.Sessions_CancelCompact]: (request, { event }) =>
      senderGate.cancelCompaction(event, request),
    [IpcChannel.Sessions_Manage]: (request) => {
      if (!sessionHost.manageSession) {
        throw new IpcError('UNAVAILABLE', 'Session controls are unavailable.')
      }
      return sessionHost.manageSession(request)
    },
    [IpcChannel.Sessions_ToolRecovery]: (request) => {
      if (!sessionHost.sessions.toolRecovery) {
        throw new IpcError('UNAVAILABLE', 'Tool recovery is unavailable.')
      }
      return sessionHost.sessions.toolRecovery(request)
    },
    [IpcChannel.Sessions_List]: () => sessionHost.sessions.listSessions(),
    [IpcChannel.Sessions_Create]: ({ title, projectId, sandboxMode, approvalMode }) => {
      const context = projectId
        ? workspace.getActiveProjectContext(projectId)
        : workspace.getDefaultWorkspaceContext()

      const createInput: Parameters<IpcServices['sessionHost']['sessions']['createSession']>[0] = {
        title,
        defaultProfile: null,
        projectId: context.projectId,
        cwd: context.rootPath
      }
      if (sandboxMode !== undefined) createInput.sandboxMode = sandboxMode
      if (approvalMode !== undefined) createInput.approvalMode = approvalMode
      return sessionHost.sessions.createSession(createInput)
    },
    [IpcChannel.Sessions_Delete]: (sessionId) => sessionHost.sessions.deleteSession(sessionId),
    [IpcChannel.Sessions_Load]: (sessionId) => sessionHost.sessions.loadSession(sessionId),
    [IpcChannel.Sessions_Diagnostics]: (id) => sessionHost.sessions.getSessionDiagnostics(id),
    [IpcChannel.Sessions_CacheDiagnostics]: (id) => {
      if (!sessionHost.sessions.getSessionCacheDiagnostics) {
        throw new IpcError('UNAVAILABLE', 'Session cache diagnostics are unavailable.')
      }
      return sessionHost.sessions.getSessionCacheDiagnostics(id)
    },
    [IpcChannel.Sessions_ContextProjections]: (id) => {
      if (!sessionHost.sessions.getSessionContextProjections) {
        throw new IpcError('UNAVAILABLE', 'Session context projections are unavailable.')
      }
      return sessionHost.sessions.getSessionContextProjections(id)
    },
    [IpcChannel.Sessions_ContextProjectionDetail]: (input) => {
      if (!sessionHost.sessions.getStepContextProjectionDetail) {
        throw new IpcError('UNAVAILABLE', 'Step context projection details are unavailable.')
      }
      return sessionHost.sessions.getStepContextProjectionDetail(input)
    },
    [IpcChannel.Sessions_ReadArtifactPreview]: (input) => {
      if (!sessionHost.sessions.readArtifactPreview) {
        throw new IpcError('UNAVAILABLE', 'Session artifact preview is unavailable.')
      }
      return sessionHost.sessions.readArtifactPreview(input)
    },
    [IpcChannel.Sessions_PlanState]: (sessionId) => {
      if (!sessionHost.sessions.getSessionPlanState) {
        throw new IpcError('UNAVAILABLE', 'Session plan state is unavailable.')
      }
      return sessionHost.sessions.getSessionPlanState(sessionId)
    },
    [IpcChannel.Sessions_FollowUps]: (input) => sessionHost.sessions.updateFollowUps(input),
    [IpcChannel.Sessions_Rename]: ({ sessionId, title }) =>
      sessionHost.sessions.renameSession(sessionId, title)
  }
}

export { createSessionHandlers }
