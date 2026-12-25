import { randomUUID } from 'node:crypto'
import type { TelemetrySink } from '@mico/agent-core'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { Models } from '@main/ai/models'
import { CodingAgent, type CodingAgentOptions } from '@mico/coding-agent'
import type { PermissionResponse } from '@mico/coding-agent/contracts'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import { createAgentPolicy } from './agent-policy'
import { ToolApprovals } from './approvals'
import type { AuthorizationLedger } from './authorization-ledger'
import { createTelemetryUsageSink, type AuxiliaryUsageStore } from './auxiliary-usage'
import type { DurableApprovalStore } from './durable-approvals'
import type { GoalRunner } from './goal-runner'
import { HarnessExtensionCache } from './harness-extensions'
import { projectReferences } from './project-references'
import { SqliteSessionStore } from './sqlite-session-store'
import type { SessionTaskGraphStore } from './task-graph'

interface SessionHostOptions
  extends Omit<
    CodingAgentOptions,
    'runtime' | 'requestApproval' | 'getProjectReferences' | 'resolveTurnPolicy'
  > {
  desktopSettings?: () => DesktopSettings
  agentSettings?: () => AgentSettings
  workspaceSettings?: () => WorkspacePreferences
  networkSettings?: () => NetworkPreferences
  userDataDir?: string
  resolveBackgroundModel?: Models['resolveBackgroundModel']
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
  | 'getSessionContextProjections'
  | 'getStepContextProjectionDetail'
  | 'getSessionPlanState'
  | 'readArtifactPreview'
  | 'renameSession'
  | 'deleteSession'
  | 'recoverInterruptedRuns'
>

/** Desktop composition owns SQLite sessions, coding-agent execution, and window-scoped approvals. */
class SessionHost {
  readonly agent: CodingAgent
  readonly sessions: DesktopSessions
  readonly authorizationLedger: AuthorizationLedger
  readonly auxiliaryUsage: AuxiliaryUsageStore
  readonly taskGraph: SessionTaskGraphStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  private readonly permissions: ToolApprovals
  private readonly harnessExtensions?: HarnessExtensionCache
  private readonly scheduledReadonlySessions = new Set<string>()
  private readonly createId: () => string

  constructor({
    database,
    createId,
    now,
    desktopSettings,
    workspaceSettings,
    agentSettings,
    networkSettings,
    userDataDir,
    resolveBackgroundModel,
    ...options
  }: SessionHostOptions) {
    this.createId = createId ?? randomUUID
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
    const permissions = new ToolApprovals({ durableStore: runtime.durableApprovals })
    const harnessCache = agentSettings
      ? new HarnessExtensionCache({
          resolveSpecCriticProvider: (modelEntryId, sessionId) => {
            if (modelEntryId && resolveBackgroundModel) {
              try {
                return resolveBackgroundModel(modelEntryId).provider
              } catch {
                return agent?.getActiveTurnProvider(sessionId)
              }
            }
            return agent?.getActiveTurnProvider(sessionId)
          },
          resolveSpecCriticTelemetry: (sessionId) => agent?.getActiveTurnTelemetry(sessionId)
        })
      : undefined
    this.harnessExtensions = harnessCache

    const customTelemetrySinkFactory = options.createTelemetrySink
    agent = new CodingAgent({
      ...options,
      createTelemetrySink: (telemetryInput) => {
        const forwarded = customTelemetrySinkFactory?.(telemetryInput)
        let inner: TelemetrySink | undefined
        const resolveInner = (): TelemetrySink => {
          inner ??= createTelemetryUsageSink({
            store: runtime.auxiliaryUsage,
            sessionId: telemetryInput.sessionId,
            runId: telemetryInput.getRunId() ?? null,
            providerId: telemetryInput.providerId,
            modelId: telemetryInput.modelId,
            forwardTo: forwarded
          })
          return inner
        }
        return {
          onSpanStart: (span) => resolveInner().onSpanStart?.(span),
          onSpanEnd: (span) => resolveInner().onSpanEnd?.(span),
          onRetry: (event) => resolveInner().onRetry?.(event)
        }
      },
      getExtensionRunner:
        options.getExtensionRunner ??
        (harnessCache && agentSettings ? () => harnessCache.getRunner(agentSettings()) : undefined),
      resolveTurnPolicy: agentSettings
        ? (projectId, sessionId) => {
            const base = createAgentPolicy(agentSettings(), projectId, {
              desktop: desktopSettings?.(),
              workspace: workspaceSettings?.(),
              network: networkSettings?.(),
              userDataDir
            })
            if (sessionId !== undefined && this.scheduledReadonlySessions.has(sessionId)) {
              // Enforce strict read-only guardrails only for the scheduled background session
              // so concurrent interactive user turns keep their full authorized tool policy.
              return {
                ...base,
                defaultPermissionMode: 'default',
                onlyBuiltInTools: ['Read', 'Grep', 'Glob', 'ReadToolResult', 'SearchMemory'],
                disableResearch: true,
                autoAllowSafeCommands: false,
                protectSensitiveReads: true,
                blockDangerousCommands: true,
                classifyPermission: undefined,
                maxSteps: Math.min(base.maxSteps ?? 12, 12),
                maxDurationMs: Math.min(base.maxDurationMs ?? 3 * 60_000, 3 * 60_000)
              }
            }
            return base
          }
        : undefined,
      getProjectReferences: workspaceSettings
        ? (projectId) => projectReferences(workspaceSettings(), projectId)
        : undefined,
      runtime,
      requestApproval: (request, signal, emit) => {
        // Fail closed for unattended non-window runs (e.g. scheduled read-only tasks).
        if (request.ownerId === 'scheduler') return Promise.resolve(false)
        return permissions.requestOutcome(request, signal, emit)
      }
    })
    this.agent = agent
    this.sessions = runtime
    this.authorizationLedger = runtime.authorizationLedger
    this.auxiliaryUsage = runtime.auxiliaryUsage
    this.taskGraph = runtime.taskGraph
    this.durableApprovals = runtime.durableApprovals
    this.goalRunner = runtime.goalRunner
    this.permissions = permissions
  }

  respondToPermission(ownerId: string, response: PermissionResponse): void {
    this.permissions.respond(ownerId, response)
  }

  clearExtensionCache(): void {
    this.harnessExtensions?.clear()
  }

  async runScheduledReadonlyTurn(input: {
    projectId: string
    cwd: string
    title: string
    prompt: string
  }): Promise<{ sessionId: string }> {
    const session = this.sessions.createSession({
      title: input.title.slice(0, 50),
      defaultProfile: null,
      projectId: input.projectId,
      cwd: input.cwd
    })
    const requestId = `scheduled:${this.createId()}`
    this.scheduledReadonlySessions.add(session.id)
    try {
      await new Promise<void>((resolve, reject) => {
        this.agent.startTurn(
          {
            ownerId: 'scheduler',
            request: {
              sessionId: session.id,
              requestId,
              userMessage: {
                role: 'user',
                parts: [{ type: 'text', text: input.prompt }]
              },
              permissionMode: 'default'
            }
          },
          (event) => {
            if (event.type === 'finish') resolve()
            else if (event.type === 'error') reject(new Error(event.message))
            else if (event.type === 'cancelled') reject(new Error('Scheduled task was cancelled.'))
          }
        )
      })
      return { sessionId: session.id }
    } finally {
      this.scheduledReadonlySessions.delete(session.id)
    }
  }
}

export { SessionHost, type SessionHostOptions, type DesktopSessions }
