import { randomUUID } from 'node:crypto'
import type { Models } from '@main/ai/models'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { TelemetrySink } from '@mico/agent-core'
import {
  CodingAgent,
  type CodingAgentOptions,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import {
  type AutoPermissionClassifier,
  createAutoPermissionClassifier
} from '@mico/coding-agent/auto-classifier'
import type { PermissionResponse } from '@mico/protocol'
import {
  type AgentSettings,
  AgentSettingsSchema,
  type AutoClassifySettings
} from '@shared/ipc/schemas/agent-settings'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type { SessionAction, SessionOverview } from '@shared/ipc/schemas/session-actions'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import { createAgentPolicy } from './agent-policy'
import { ToolApprovals } from './approvals'
import type { AuthorizationLedger } from './authorization-ledger'
import { type AuxiliaryUsageStore, createTelemetryUsageSink } from './auxiliary-usage'
import type { DurableApprovalStore } from './durable-approvals'
import type { GoalRunner } from './goal-runner'
import { HarnessExtensionCache } from './harness-extensions'
import { projectReferences } from './project-references'
import type { RetainedUserIntentStore } from './retained-intents'
import { SessionActions } from './session-actions'
import { SqliteSessionStore } from './sqlite-session-store'
import type { SessionTaskGraphStore } from './task-graph'

type AutoClassifierResolver = (
  sessionId: string,
  ownerId: string,
  config: AutoClassifySettings
) => ToolPermissionOptions['classifyPermission'] | undefined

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
  resolveAutoClassifier?: AutoClassifierResolver
  database: SessionDatabase
  createId?: () => string
  now?: () => number
}

type DesktopSessions = Pick<
  SqliteSessionStore,
  | 'activeBranchId'
  | 'countSessions'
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
  | 'toolRecovery'
  | 'readArtifactPreview'
  | 'getMemorySource'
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
  readonly retainedIntents: RetainedUserIntentStore
  readonly taskGraph: SessionTaskGraphStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  private readonly permissions: ToolApprovals
  private readonly sessionActions: SessionActions
  private readonly harnessExtensions?: HarnessExtensionCache
  private readonly autoClassifierResolver?: AutoClassifierResolver
  private readonly resolveBackgroundModelFn?: Models['resolveBackgroundModel']
  private readonly defaultAutoClassifiers = new Map<
    string,
    { readonly key: string; readonly instance: AutoPermissionClassifier }
  >()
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
    resolveAutoClassifier,
    ...options
  }: SessionHostOptions) {
    this.createId = createId ?? randomUUID
    this.autoClassifierResolver = resolveAutoClassifier
    this.resolveBackgroundModelFn = resolveBackgroundModel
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
        const cachedClassifier = this.defaultAutoClassifiers.get(sessionId)
        if (cachedClassifier) {
          cachedClassifier.instance.dispose()
          this.defaultAutoClassifiers.delete(sessionId)
        }
        agent?.clearSessionState(sessionId)
      }
    })
    const permissions = new ToolApprovals({ durableStore: runtime.durableApprovals })
    const harnessCache = agentSettings
      ? new HarnessExtensionCache({
          resolveSpecCriticProvider: (modelEntryId, sessionId) => {
            if (modelEntryId) {
              try {
                return resolveBackgroundModel?.(modelEntryId).provider
              } catch {
                // Never route review material to a different provider without user consent.
                return undefined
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
      resolveTurnPolicy: (projectId, sessionId) => {
        const isScheduledReadonly =
          sessionId !== undefined && this.scheduledReadonlySessions.has(sessionId)
        if (!agentSettings && !isScheduledReadonly) return {}
        const settings = agentSettings?.() ?? AgentSettingsSchema.parse({})
        const base = createAgentPolicy(settings, projectId, {
          desktop: desktopSettings?.(),
          workspace: workspaceSettings?.(),
          network: networkSettings?.(),
          userDataDir,
          classifyPermission:
            sessionId && !isScheduledReadonly
              ? this.resolveAutoClassifier(sessionId, 'window', settings.permissions.autoClassify)
              : undefined
        })
        if (isScheduledReadonly) {
          const remaining = this.sessionActions.remaining(sessionId)
          const reads = ['Read', 'Grep', 'Glob', 'ReadToolResult', 'SearchMemory']
          return {
            ...base,
            allowAutoApprovalClassifier: false,
            readOnly: true,
            permissionModeOverride: 'default',
            defaultPermissionMode: 'default',
            onlyBuiltInTools: reads.filter(
              (name) => !base.onlyBuiltInTools || base.onlyBuiltInTools.includes(name)
            ),
            codeMode: undefined,
            delegateTask: undefined,
            disableResearch: true,
            classifyPermission: undefined,
            classifyPermissionTimeoutMs: undefined,
            autoAllowSafeCommands: false,
            protectSensitiveReads: true,
            blockDangerousCommands: true,
            maxSteps: Math.min(base.maxSteps ?? 12, 12, remaining.steps),
            maxDurationMs: Math.min(base.maxDurationMs ?? 180000, 180000, remaining.duration)
          }
        }
        const { roles, selected } = settings.research
        if (roles.some((role) => role.model)) {
          base.resolveResearchProvider = (roleId) => {
            const target = roleId ?? selected
            if (!target) return undefined
            const profile = roles.find((role) => role.id === target)
            if (!profile) throw new Error('Unknown research profile.')
            if (!profile.model) return undefined
            const selection = resolveBackgroundModel?.(profile.model)
            if (!selection) throw new Error('Research model unavailable.')
            // Two endpoints can expose identical protocol and model names. An explicit
            // route must never inherit the conversation's cached message prefix.
            return {
              provider: selection.provider,
              modelKey: 'profile:' + selection.modelEntryId,
              providerId: selection.configuration.provider,
              modelId: selection.configuration.modelId
            }
          }
        }
        return base
      },
      getProjectReferences: workspaceSettings
        ? (projectId) => projectReferences(workspaceSettings(), projectId)
        : undefined,
      runtime,
      requestApproval: (request, signal, emit) => {
        // Fail closed for unattended non-window runs (e.g. scheduled read-only tasks).
        if (
          this.scheduledReadonlySessions.has(request.sessionId) ||
          request.ownerId === 'scheduler'
        ) {
          return Promise.resolve(false)
        }
        return permissions.requestOutcome(request, signal, emit)
      }
    })
    this.agent = agent
    this.sessions = runtime
    this.authorizationLedger = runtime.authorizationLedger
    this.auxiliaryUsage = runtime.auxiliaryUsage
    this.retainedIntents = runtime.retainedIntents
    this.taskGraph = runtime.taskGraph
    this.durableApprovals = runtime.durableApprovals
    this.goalRunner = runtime.goalRunner
    this.permissions = permissions
    this.sessionActions = new SessionActions(runtime, agent, this.scheduledReadonlySessions)
  }

  manageSession(request: SessionAction): Promise<SessionOverview> {
    return this.sessionActions.manage(request)
  }

  resolveAutoClassifier(
    sessionId: string,
    ownerId: string,
    config: AutoClassifySettings
  ): ToolPermissionOptions['classifyPermission'] | undefined {
    if (
      ownerId === 'scheduler' ||
      this.scheduledReadonlySessions.has(sessionId) ||
      !config.enabled
    ) {
      return undefined
    }
    if (this.autoClassifierResolver) {
      return this.autoClassifierResolver(sessionId, ownerId, config)
    }
    const modelEntryId = config.model
    const branchId = this.sessions.activeBranchId(sessionId)
    const cacheKey = JSON.stringify([
      branchId,
      modelEntryId,
      config.timeoutMs,
      config.maxConsecutiveDenials,
      config.maxWindowDenials
    ])
    const existing = this.defaultAutoClassifiers.get(sessionId)
    if (existing && existing.key === cacheKey) {
      return existing.instance.classifyPermission
    }
    if (existing) {
      existing.instance.dispose()
      this.defaultAutoClassifiers.delete(sessionId)
    }
    const resolveBg = this.resolveBackgroundModelFn
    const instance = createAutoPermissionClassifier({
      sessionId,
      resolveProvider: () => {
        if (modelEntryId) {
          if (!resolveBg) return undefined
          try {
            const { provider, configuration } = resolveBg(modelEntryId)
            return {
              provider: configuration.provider,
              modelId: configuration.modelId,
              getModelCapabilities: (signal) => provider.getModelCapabilities(signal),
              stream: (request) => provider.stream(request)
            }
          } catch {
            return undefined
          }
        }
        return this.agent.getActiveTurnProvider(sessionId)
      },
      getContext: () => {
        if (branchId !== this.sessions.activeBranchId(sessionId)) {
          throw new Error('The conversation branch changed. Review this tool request manually.')
        }
        const retained = this.retainedIntents.list(sessionId)
        if (!retained.integrityValid) {
          throw new Error(
            'Retained user intent integrity verification failed; escalating permission decision.'
          )
        }
        const strippedToolHistory = this.authorizationLedger
          .listVisibleDecisions(sessionId)
          .map((entry) => ({
            toolName: entry.toolName,
            decision: entry.decision,
            summary: entry.intent ? `${entry.intent}: ${entry.reason}` : entry.reason
          }))
        return {
          retainedIntents: retained.entries.map((entry) => ({
            seq: entry.seq,
            kind: entry.kind,
            content: entry.content,
            createdAt: entry.createdAt
          })),
          intentsTruncated: retained.truncated,
          strippedToolHistory
        }
      },
      getTelemetry: () => this.agent.getActiveTurnTelemetry(sessionId),
      timeoutMs: config.timeoutMs,
      circuitBreaker: {
        maxConsecutiveDenials: config.maxConsecutiveDenials,
        maxWindowDenials: config.maxWindowDenials
      }
    })
    this.defaultAutoClassifiers.set(sessionId, { key: cacheKey, instance })
    return instance.classifyPermission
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

export { type AutoClassifierResolver, type DesktopSessions, SessionHost, type SessionHostOptions }
