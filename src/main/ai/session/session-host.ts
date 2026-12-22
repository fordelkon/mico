import type { SessionDatabase } from '@main/data/sessions/database'
import { CodingAgent, type CodingAgentOptions } from '@mico/coding-agent'
import type { PermissionResponse } from '@mico/coding-agent/contracts'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import { createAgentPolicy } from './agent-policy'
import { projectReferences } from './project-references'
import { SqliteSessionStore } from './sqlite-session-store'
import { ToolApprovals } from './approvals'

interface SessionHostOptions
  extends Omit<
    CodingAgentOptions,
    'runtime' | 'requestApproval' | 'getProjectReferences' | 'resolveTurnPolicy'
  > {
  agentSettings?: () => AgentSettings
  workspaceSettings?: () => WorkspacePreferences
  database: SessionDatabase
  createId?: () => string
  now?: () => number
}

type DesktopSessions = Pick<
  SqliteSessionStore,
  | 'createSession'
  | 'listSessions'
  | 'loadSession'
  | 'updateFollowUps'
  | 'listSteering'
  | 'getSessionDiagnostics'
  | 'getSessionCacheDiagnostics'
  | 'renameSession'
  | 'deleteSession'
  | 'recoverInterruptedRuns'
>

/** Desktop composition owns SQLite sessions, coding-agent execution, and window-scoped approvals. */
class SessionHost {
  readonly agent: CodingAgent
  readonly sessions: DesktopSessions
  private readonly permissions: ToolApprovals

  constructor({
    database,
    createId,
    now,
    workspaceSettings,
    agentSettings,
    ...options
  }: SessionHostOptions) {
    let agent: CodingAgent | undefined
    const runtime = new SqliteSessionStore({
      database,
      createId,
      now,
      assertSessionIdle: (sessionId) => {
        if (agent?.isSessionActive(sessionId))
          throw new Error('Session has an active request. Wait for it to settle before continuing.')
      },
      onSessionDeleted: (sessionId) => {
        agent?.clearSessionState(sessionId)
      }
    })
    const permissions = new ToolApprovals()
    agent = new CodingAgent({
      ...options,
      resolveTurnPolicy: agentSettings
        ? (projectId) => createAgentPolicy(agentSettings(), projectId)
        : undefined,
      getProjectReferences: workspaceSettings
        ? (projectId) => projectReferences(workspaceSettings(), projectId)
        : undefined,
      runtime,
      requestApproval: permissions.request
    })
    this.agent = agent
    this.sessions = runtime
    this.permissions = permissions
  }

  respondToPermission(ownerId: string, response: PermissionResponse): void {
    this.permissions.respond(ownerId, response)
  }
}

export { SessionHost, type SessionHostOptions, type DesktopSessions }
