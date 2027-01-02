import { randomUUID } from 'node:crypto'
import type { Models } from '@main/ai/models'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { TelemetrySink } from '@mico/agent-core'
import {
  type ApprovalGrantStorePort,
  CodingAgent,
  type CodingAgentOptions,
  resolveSandboxPosture,
  type SubagentWiringOptions,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import type {
  ApprovalGrant,
  ApprovalMode,
  PermissionResponse,
  SandboxContainmentStatus,
  SandboxMode,
  SessionSummary,
  SubagentStreamEvent
} from '@mico/protocol'
import {
  type AgentSettings,
  AgentSettingsSchema,
  type AutoClassifySettings
} from '@shared/ipc/schemas/agent-settings'
import type {
  AgentsAbortRequest,
  AgentsDiscardWorktreeRequest,
  AgentsDiscardWorktreeResponse,
  AgentsGetRunDetailRequest,
  AgentsGetRunDetailResponse,
  AgentsListRunsRequest,
  AgentsListRunsResponse,
  AgentsMergeWorktreeRequest,
  AgentsMergeWorktreeResponse,
  AgentsResumeRequest,
  AgentsSteerRequest,
  AgentsSteerResponse,
  AgentsStopResponse,
  AgentsWorktreeDiffRequest,
  AgentsWorktreeDiffResponse,
  AgentsWrapUpRequest
} from '@shared/ipc/schemas/agents'
import type {
  ApprovalGrantsChangedEvent,
  GetContainmentStatusRequest,
  ListApprovalGrantsRequest,
  RevokeAllGrantsRequest
} from '@shared/ipc/schemas/approvals'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type { SessionAction, SessionOverview } from '@shared/ipc/schemas/session-actions'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import type { GoalRunner } from '../goals'
import { type ApprovalGrantsRepo, toProtocolApprovalGrant } from '../governance/approval-grants'
import { ToolApprovals } from '../governance/approvals'
import type { AuthorizationLedger } from '../governance/authorization-ledger'
import type { DurableApprovalStore } from '../governance/durable-approvals'
import type { RetainedUserIntentStore } from '../governance/retained-intents'
import {
  type AuxiliaryUsageStore,
  createTelemetryUsageSink
} from '../observability/auxiliary-usage'
import { type SessionMeta, SqliteSessionStore } from '../store/sqlite-session-store'
import { WorktreeManager } from '../subagents/worktree-manager'
import {
  buildDeniedReadPaths,
  createAgentPolicy,
  desktopSandboxOptions,
  projectReferences
} from './agent-policy'
import {
  AutoClassifierController,
  type AutoClassifierResolver,
  detectGitWorktree,
  toClassifierProvider
} from './auto-classifier'
import { HarnessExtensionCache } from './harness-extensions'
import { SessionActions } from './session-actions'
import { SubagentController } from './subagent-control'

type SessionExecutionModesPatch = {
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
}

interface SessionHostOptions
  extends Omit<
    CodingAgentOptions,
    | 'runtime'
    | 'requestApproval'
    | 'getProjectReferences'
    | 'resolveTurnPolicy'
    | 'onTurnLifecycle'
    | 'models'
  > {
  models: CodingAgentOptions['models'] &
    Partial<Pick<Models, 'resolveBackgroundModel' | 'resolveFastModel'>>
  desktopSettings?: () => DesktopSettings
  agentSettings?: () => AgentSettings
  workspaceSettings?: () => WorkspacePreferences
  networkSettings?: () => NetworkPreferences
  userDataDir?: string
  resolveBackgroundModel?: Models['resolveBackgroundModel']
  resolveFastModel?: Models['resolveFastModel']
  resolveAutoClassifier?: AutoClassifierResolver
  database: SessionDatabase
  worktrees?: WorktreeManager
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

function createNotifyingApprovalGrants(
  grants: ApprovalGrantsRepo,
  emitChanged: (event: ApprovalGrantsChangedEvent) => void
) {
  return {
    findMatchingGrant: (input: Parameters<ApprovalGrantStorePort['findMatchingGrant']>[0]) =>
      grants.findMatchingGrant(input),
    createGrant: (input: Parameters<ApprovalGrantStorePort['createGrant']>[0]) => {
      const created = grants.createGrant(input)
      emitChanged({
        sessionId: created.sessionId,
        projectId: created.projectId,
        reason: 'created'
      })
      return created
    },
    recordUse: (grantId: string, timestamp?: number) => grants.recordUse(grantId, timestamp),
    listGrants: (filter?: Parameters<ApprovalGrantStorePort['listGrants']>[0]) =>
      grants.listGrants(filter),
    revokeGrant: (grantId: string, reason?: string, timestamp?: number): boolean => {
      const existing = grants.getGrant(grantId)
      const revoked = grants.revokeGrant(grantId, reason, timestamp)
      if (revoked) {
        emitChanged({
          sessionId: existing?.sessionId ?? null,
          projectId: existing?.projectId ?? null,
          reason: 'revoked'
        })
      }
      return revoked
    },
    revokeAllGrants: (input?: Parameters<ApprovalGrantStorePort['revokeAllGrants']>[0]): number => {
      const count = grants.revokeAllGrants(input)
      if (count > 0) {
        emitChanged({
          sessionId: input?.sessionId ?? null,
          projectId: input?.projectId ?? null,
          reason: 'revoked'
        })
      }
      return count
    },
    revokeBySchemaDrift: (
      matcherKind: Parameters<ApprovalGrantStorePort['revokeBySchemaDrift']>[0],
      matcherValue: string,
      currentSchemaDigest: string,
      timestamp?: number
    ): number => {
      const count = grants.revokeBySchemaDrift(
        matcherKind,
        matcherValue,
        currentSchemaDigest,
        timestamp
      )
      if (count > 0) {
        emitChanged({
          sessionId: null,
          projectId: null,
          reason: 'schema_drift'
        })
      }
      return count
    }
  } satisfies ApprovalGrantStorePort
}

type NotifyingApprovalGrants = ReturnType<typeof createNotifyingApprovalGrants>

/** Desktop composition owns SQLite sessions, coding-agent execution, and window-scoped approvals. */
class SessionHost {
  readonly agent: CodingAgent
  readonly sessions: DesktopSessions
  readonly approvalGrants: ApprovalGrantsRepo
  readonly authorizationLedger: AuthorizationLedger
  readonly auxiliaryUsage: AuxiliaryUsageStore
  readonly retainedIntents: RetainedUserIntentStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  readonly worktrees: WorktreeManager
  private readonly runtime: SqliteSessionStore
  private readonly agentSettingsFn?: () => AgentSettings
  private readonly userDataDir?: string
  private readonly permissions: ToolApprovals
  private readonly sessionActions: SessionActions
  private readonly autoClassifier: AutoClassifierController
  private readonly subagentControl: SubagentController
  private readonly notifyingApprovalGrants: NotifyingApprovalGrants
  private readonly grantChangeListeners = new Set<(event: ApprovalGrantsChangedEvent) => void>()
  private readonly activeTurnModes = new Map<string, SessionExecutionModesPatch>()
  private readonly routedSubagentModels = new Map<
    string,
    { readonly providerId: string; readonly modelId: string }
  >()
  private readonly scheduledReadonlySessions = new Set<string>()
  private readonly createId: () => string
  private readonly nowFn: () => number

  constructor({
    database,
    worktrees,
    createId,
    now,
    desktopSettings,
    workspaceSettings,
    agentSettings,
    networkSettings,
    userDataDir,
    resolveBackgroundModel,
    resolveFastModel,
    resolveAutoClassifier,
    ...options
  }: SessionHostOptions) {
    this.createId = createId ?? randomUUID
    this.nowFn = now ?? Date.now
    this.agentSettingsFn = agentSettings
    this.userDataDir = userDataDir
    this.worktrees =
      worktrees ??
      new WorktreeManager({
        deniedReadPaths: buildDeniedReadPaths(userDataDir, []),
        now: this.nowFn
      })
    const modelsRef = options.models
    const defaultResolveBackgroundModel = modelsRef.resolveBackgroundModel
    const resolveBackgroundModelFn: Models['resolveBackgroundModel'] | undefined =
      resolveBackgroundModel ??
      (defaultResolveBackgroundModel
        ? (entryId) => defaultResolveBackgroundModel.call(modelsRef, entryId)
        : undefined)
    const resolveFastModelFn =
      resolveFastModel ??
      (modelsRef.resolveFastModel
        ? (preferredEntryId, activeConfig) =>
            modelsRef.resolveFastModel?.(preferredEntryId, activeConfig)
        : undefined)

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
        runtime.approvalGrants.invalidateCache()
        this.activeTurnModes.delete(sessionId)
        this.subagentControl.clearSession(sessionId)
        for (const key of this.routedSubagentModels.keys()) {
          if (key.startsWith(`${sessionId}:`)) {
            this.routedSubagentModels.delete(key)
          }
        }
        this.autoClassifier.clearSession(sessionId)
        agent?.clearSessionState(sessionId)
      }
    })
    this.runtime = runtime
    this.notifyingApprovalGrants = createNotifyingApprovalGrants(runtime.approvalGrants, (event) =>
      this.emitApprovalGrantsChanged(event)
    )
    const permissions = new ToolApprovals({ durableStore: runtime.durableApprovals })
    const harnessCache = agentSettings
      ? new HarnessExtensionCache({
          deniedReadPaths: buildDeniedReadPaths(userDataDir, []),
          resolveSpecCriticProvider: (modelEntryId, sessionId) => {
            if (modelEntryId) {
              try {
                return resolveBackgroundModelFn?.(modelEntryId).provider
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

    const customTelemetrySinkFactory = options.createTelemetrySink
    agent = new CodingAgent({
      ...options,
      createTelemetrySink: (telemetryInput) => {
        const forwarded = customTelemetrySinkFactory?.(telemetryInput)
        let inner: TelemetrySink | undefined
        const subagentTurnModels = new Map<
          string,
          { readonly providerId: string; readonly modelId: string }
        >()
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
          onSpanStart: (span) => {
            if (span.kind === 'turn' && span.parentSpanId?.startsWith('subagent:')) {
              const role = span.parentSpanId.split(':')[1]
              if (role) {
                const routed = this.routedSubagentModels.get(`${telemetryInput.sessionId}:${role}`)
                if (routed) {
                  subagentTurnModels.set(span.spanId, routed)
                }
              }
            }
            resolveInner().onSpanStart?.(span)
          },
          onSpanEnd: (span) => {
            if (span.kind === 'model_step' && span.modelId === undefined && span.parentSpanId) {
              const routed = subagentTurnModels.get(span.parentSpanId)
              if (routed) {
                resolveInner().onSpanEnd?.({
                  ...span,
                  providerId: span.providerId ?? routed.providerId,
                  modelId: routed.modelId
                })
                return
              }
            }
            if (span.kind === 'turn') {
              subagentTurnModels.delete(span.spanId)
            }
            resolveInner().onSpanEnd?.(span)
          },
          onRetry: (event) => resolveInner().onRetry?.(event)
        }
      },
      getExtensionRunner:
        options.getExtensionRunner ??
        (harnessCache && agentSettings ? () => harnessCache.getRunner(agentSettings()) : undefined),
      resolveTurnPolicy: (projectId, sessionId) => {
        const network = networkSettings?.()
        const sessionMeta = sessionId ? this.runtime.getSessionMeta(sessionId) : null
        const modes = this.sessionModes(sessionId, sessionMeta)
        const grantContext = sessionId ? this.buildGrantContext(sessionId, projectId) : undefined
        const onHumanApprovalConfirmed = sessionId
          ? () => {
              this.autoClassifier.resetOnHumanConfirmation(sessionId)
            }
          : undefined

        const settings = agentSettings?.()
        const roles = settings?.research.roles
        const resolveSubagentProvider: SubagentWiringOptions['resolveProvider'] | undefined =
          !modes.report && roles?.some((role) => role.model)
            ? (profile) => {
                const role = roles.find((item) => item.id === profile.id)
                if (!role?.model) return undefined
                let selection: ReturnType<Models['resolveBackgroundModel']> | undefined
                try {
                  selection = resolveBackgroundModelFn?.(role.model)
                } catch {
                  selection = undefined
                }
                if (!selection) {
                  throw new Error('The assigned research profile or its model is unavailable.')
                }
                if (sessionId) {
                  this.routedSubagentModels.set(`${sessionId}:${profile.id}`, {
                    providerId: selection.configuration.provider,
                    modelId: selection.configuration.modelId
                  })
                }
                // Two endpoints can expose identical protocol and model names. An explicit
                // route must never inherit the conversation's cached message prefix.
                return {
                  provider: toClassifierProvider(selection.provider, selection.configuration),
                  modelKey: 'profile:' + selection.modelEntryId
                }
              }
            : undefined

        return createAgentPolicy(settings, projectId, {
          ...modes,
          desktopSettings,
          getAgentSettings: agentSettings,
          workspaceSettings,
          network,
          userDataDir,
          cwd: sessionMeta?.cwd,
          worktrees: this.worktrees,
          resolveSubagentProvider,
          isInWorktree: () => detectGitWorktree(sessionMeta?.cwd),
          approvalGrants: this.notifyingApprovalGrants,
          grantContext,
          onHumanApprovalConfirmed,
          resolveAutoClassifier: sessionId
            ? (config, mode) => this.resolveAutoClassifier(sessionId, 'window', config, mode)
            : undefined
        })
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
      },
      onTurnLifecycle: {
        onStart: ({ request }) => {
          const { sessionId, sandboxMode, approvalMode } = request
          const hasTurnModes = sandboxMode !== undefined || approvalMode !== undefined
          if (!hasTurnModes) return
          const previousModes = this.activeTurnModes.get(sessionId)
          const turnModes: SessionExecutionModesPatch = {}
          if (sandboxMode !== undefined) turnModes.sandboxMode = sandboxMode
          if (approvalMode !== undefined) turnModes.approvalMode = approvalMode
          this.activeTurnModes.set(sessionId, turnModes)
          return (outcome) => {
            if (outcome === 'rejected') {
              if (previousModes) this.activeTurnModes.set(sessionId, previousModes)
              else this.activeTurnModes.delete(sessionId)
            } else {
              this.activeTurnModes.delete(sessionId)
            }
          }
        },
        onAccepted: ({ request }) => {
          this.autoClassifier.onTurnAccepted(request.sessionId, request.source?.kind === 'retry')
        }
      }
    })

    this.agent = agent
    this.sessions = runtime
    this.approvalGrants = runtime.approvalGrants
    this.authorizationLedger = runtime.authorizationLedger
    this.auxiliaryUsage = runtime.auxiliaryUsage
    this.retainedIntents = runtime.retainedIntents
    this.durableApprovals = runtime.durableApprovals
    this.goalRunner = runtime.goalRunner
    this.permissions = permissions
    this.autoClassifier = new AutoClassifierController({
      runtime,
      agent,
      models: options.models,
      getAgentSettings: () => this.getAgentSettings(),
      hasCustomAgentSettings: Boolean(agentSettings),
      isReadonlySession: (sessionId) => this.scheduledReadonlySessions.has(sessionId),
      resolveSandboxPosture: (sessionId, settings, sessionMeta) =>
        this.resolveSessionSandboxPosture(sessionId, settings, sessionMeta),
      resolveBackgroundModel: resolveBackgroundModelFn,
      resolveFastModel: resolveFastModelFn,
      resolveAutoClassifier
    })
    this.subagentControl = new SubagentController({
      runtime,
      agent,
      worktrees: this.worktrees,
      getAgentSettings: () => this.getAgentSettings(),
      agentSettingsFn: agentSettings,
      userDataDir,
      isReadonlySession: (sessionId) => this.scheduledReadonlySessions.has(sessionId),
      createId: this.createId,
      now: this.nowFn
    })
    this.sessionActions = new SessionActions(runtime, agent, (sessionId, fn) =>
      this.runReadonlySession(sessionId, fn)
    )
  }

  manageSession(request: SessionAction): Promise<SessionOverview> {
    return this.sessionActions.manage(request)
  }

  updateExecutionModes(sessionId: string, patch: SessionExecutionModesPatch): SessionSummary {
    return this.runtime.updateExecutionModes(sessionId, { ...patch, actor: 'user' })
  }

  listApprovalGrants(filter?: ListApprovalGrantsRequest): ApprovalGrant[] {
    return this.runtime.approvalGrants.listGrants(filter ?? {}).map(toProtocolApprovalGrant)
  }

  revokeApprovalGrant(grantId: string, reason?: string): boolean {
    return this.notifyingApprovalGrants.revokeGrant(grantId, reason)
  }

  revokeAllApprovalGrants(filter?: RevokeAllGrantsRequest): number {
    return this.notifyingApprovalGrants.revokeAllGrants(filter ?? {})
  }

  getContainmentStatus(input?: GetContainmentStatusRequest): SandboxContainmentStatus {
    const settings = this.getAgentSettings()
    const sessionMeta = input?.sessionId ? this.runtime.getSessionMeta(input.sessionId) : null
    const posture = this.resolveSessionSandboxPosture(input?.sessionId, settings, sessionMeta)
    const active = posture.engine !== 'none' && posture.mode !== 'full-access'
    const status: SandboxContainmentStatus = {
      backend: posture.engine,
      active,
      networkPolicy: active ? posture.networkPolicy : 'unrestricted'
    }
    if (active && posture.mode === 'read-only') {
      status.writableRoots = []
    } else if (active && sessionMeta?.cwd) {
      status.writableRoots = [sessionMeta.cwd]
    }
    if (posture.mode === 'full-access') {
      status.degradedReason = 'Sandbox disabled because session is in full-access mode.'
    } else if (settings.sandbox.mode === 'none') {
      status.degradedReason = 'OS sandbox is disabled in Permissions settings.'
    } else if (posture.engine === 'none' && posture.failClosed && posture.unavailableBackend) {
      status.degradedReason = 'Commands are blocked because the required OS sandbox is unavailable.'
    } else if (posture.engine === 'none') {
      status.degradedReason =
        'The selected OS sandbox is unavailable. Commands run without workspace or network limits.'
    }
    return status
  }

  onApprovalGrantsChanged(listener: (event: ApprovalGrantsChangedEvent) => void): () => void {
    this.grantChangeListeners.add(listener)
    return () => {
      this.grantChangeListeners.delete(listener)
    }
  }

  subscribeSubagentEvents(
    listener: (sessionId: string, event: SubagentStreamEvent) => void
  ): () => void {
    return this.subagentControl.subscribeSubagentEvents(listener)
  }

  listSubagentRuns(input: AgentsListRunsRequest): Promise<AgentsListRunsResponse> {
    return this.subagentControl.listSubagentRuns(input)
  }

  getSubagentRunDetail(input: AgentsGetRunDetailRequest): Promise<AgentsGetRunDetailResponse> {
    return this.subagentControl.getSubagentRunDetail(input)
  }

  steerSubagent(input: AgentsSteerRequest): Promise<AgentsSteerResponse> {
    return this.subagentControl.steerSubagent(input)
  }

  wrapUpSubagent(input: AgentsWrapUpRequest): Promise<AgentsStopResponse> {
    return this.subagentControl.wrapUpSubagent(input)
  }

  abortSubagent(input: AgentsAbortRequest): Promise<AgentsStopResponse> {
    return this.subagentControl.abortSubagent(input)
  }

  resumeSubagent(input: AgentsResumeRequest): Promise<AgentsSteerResponse> {
    return this.subagentControl.resumeSubagent(input)
  }

  inspectSubagentWorktreeDiff(
    input: AgentsWorktreeDiffRequest
  ): Promise<AgentsWorktreeDiffResponse> {
    return this.subagentControl.inspectSubagentWorktreeDiff(input)
  }

  mergeSubagentWorktree(input: AgentsMergeWorktreeRequest): Promise<AgentsMergeWorktreeResponse> {
    return this.subagentControl.mergeSubagentWorktree(input)
  }

  discardSubagentWorktree(
    input: AgentsDiscardWorktreeRequest
  ): Promise<AgentsDiscardWorktreeResponse> {
    return this.subagentControl.discardSubagentWorktree(input)
  }

  async dispose(): Promise<void> {
    this.subagentControl.dispose()
    this.autoClassifier.dispose()
    this.agent.dispose()
    await this.worktrees.cleanupAll()
  }

  resolveAutoClassifier(
    sessionId: string,
    ownerId: string,
    config: AutoClassifySettings,
    approvalMode: ApprovalMode
  ): ToolPermissionOptions['classifyPermission'] | undefined {
    return this.autoClassifier.resolve(sessionId, ownerId, config, approvalMode)
  }

  respondToPermission(ownerId: string, response: PermissionResponse): void {
    this.permissions.respond(ownerId, response)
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
      cwd: input.cwd,
      sandboxMode: 'read-only',
      approvalMode: 'dont-ask'
    })
    const requestId = `scheduled:${this.createId()}`
    await this.runReadonlySession(
      session.id,
      () =>
        new Promise<void>((resolve, reject) => {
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
                sandboxMode: 'read-only',
                approvalMode: 'dont-ask'
              }
            },
            (event) => {
              if (event.type === 'finish') resolve()
              else if (event.type === 'error') reject(new Error(event.message))
              else if (event.type === 'cancelled')
                reject(new Error('Scheduled task was cancelled.'))
            }
          )
        })
    )
    return { sessionId: session.id }
  }

  private async runReadonlySession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const alreadyReadonly = this.scheduledReadonlySessions.has(sessionId)
    this.scheduledReadonlySessions.add(sessionId)
    try {
      return await fn()
    } finally {
      if (!alreadyReadonly) {
        this.scheduledReadonlySessions.delete(sessionId)
      }
    }
  }

  private getAgentSettings(): AgentSettings {
    return this.agentSettingsFn?.() ?? AgentSettingsSchema.parse({})
  }

  private buildGrantContext(sessionId: string, projectId: string | null) {
    let branchId: string | undefined
    try {
      branchId = this.sessions.activeBranchId(sessionId)
    } catch {
      branchId = undefined
    }
    const context: NonNullable<ToolPermissionOptions['grantContext']> =
      projectId !== null
        ? branchId !== undefined
          ? { sessionId, branchId, projectId }
          : { sessionId, projectId }
        : branchId !== undefined
          ? { sessionId, branchId }
          : { sessionId }
    return context
  }

  private sessionModes(sessionId: string | undefined, sessionMeta: SessionMeta | null) {
    const turn = sessionId ? this.activeTurnModes.get(sessionId) : undefined
    return {
      sandboxMode: turn?.sandboxMode ?? sessionMeta?.sandboxMode,
      approvalMode: turn?.approvalMode ?? sessionMeta?.approvalMode,
      report:
        sessionId !== undefined && this.scheduledReadonlySessions.has(sessionId)
          ? { remaining: () => this.sessionActions.remaining(sessionId) }
          : undefined
    }
  }

  private resolveSessionSandboxPosture(
    sessionId: string | undefined,
    settings: AgentSettings,
    sessionMeta: SessionMeta | null
  ) {
    const modes = this.sessionModes(sessionId, sessionMeta)
    const sandboxMode = modes.report
      ? 'read-only'
      : (modes.sandboxMode ?? settings.defaultSandboxMode)
    return resolveSandboxPosture({
      ...desktopSandboxOptions(settings.sandbox),
      sandboxMode,
      deniedReadPaths: this.userDataDir
        ? [this.userDataDir, ...settings.sandbox.deniedReadPaths]
        : settings.sandbox.deniedReadPaths,
      inWorktree: detectGitWorktree(sessionMeta?.cwd)
    })
  }

  private emitApprovalGrantsChanged(event: ApprovalGrantsChangedEvent): void {
    for (const listener of Array.from(this.grantChangeListeners)) {
      try {
        listener(event)
      } catch {
        // Listener failures must not disrupt grant persistence or sibling subscribers.
      }
    }
  }
}

export {
  type AutoClassifierResolver,
  type DesktopSessions,
  type SessionExecutionModesPatch,
  SessionHost,
  type SessionHostOptions
}
