import type { SessionDatabase } from '@main/data/session-database'
import { CodingAgent, type CodingAgentOptions } from '@mico/coding-agent'
import type { PermissionResponse } from '@mico/coding-agent/contracts'
import { SessionRuntimeService } from './runtime'
import { PermissionRequests } from './tool-approvals'

interface ConversationsOptions extends Omit<CodingAgentOptions, 'runtime' | 'requestApproval'> {
  database: SessionDatabase
  createId?: () => string
  now?: () => number
}

type DesktopSessions = Pick<
  SessionRuntimeService,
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
class Conversations {
  readonly agent: CodingAgent
  readonly sessions: DesktopSessions
  private readonly permissions: PermissionRequests

  constructor({ database, createId, now, ...options }: ConversationsOptions) {
    let agent: CodingAgent | undefined
    const runtime = new SessionRuntimeService({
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
    const permissions = new PermissionRequests()
    agent = new CodingAgent({
      ...options,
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

export { Conversations, type ConversationsOptions, type DesktopSessions }
