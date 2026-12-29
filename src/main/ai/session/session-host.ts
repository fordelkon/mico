import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Models } from '@main/ai/models'
import { CasBlobStore } from '@main/data/cas-blob-store'
import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { TelemetrySink } from '@mico/agent-core'
import type { ChatProvider, ChatProviderConfiguration } from '@mico/ai-providers'
import {
  type ApprovalGrantStorePort,
  type AutoClassifierPolicyRules,
  type AutoClassifierSandboxContext,
  type AutoPermissionClassifier,
  type ClassifierToolHistoryEntry,
  CodingAgent,
  type CodingAgentOptions,
  createAutoPermissionClassifier,
  discardRetainedWorktree,
  mergeRetainedWorktree,
  type OrchestrationRootEvidence,
  redactSecrets,
  resolveSandboxPosture,
  type SubagentSendResult,
  type SubagentStopResult,
  type SubagentWiringOptions,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import {
  type ApprovalGrant,
  type ApprovalMode,
  IpcError,
  isActiveSubagentState,
  type PermissionResponse,
  type SandboxContainmentStatus,
  type SandboxMode,
  type SessionSummary,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentStreamEvent,
  usesAutomaticReview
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
import * as z from 'zod'
import {
  buildDeniedReadPaths,
  buildSubagentPolicy,
  buildWorkerSandboxPolicy,
  createAgentPolicy,
  desktopSandboxOptions,
  reportWorkers
} from './agent-policy'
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
import {
  type ApprovalGrantsRepo,
  type CodeModeReplayRepo,
  type CodeModeStoreRepo,
  toProtocolApprovalGrant
} from './stores'
import { subagentTranscript } from './subagent-transcript'
import type { SessionTaskGraphStore } from './task-graph'
import { WorktreeManager } from './worktree-manager'

type AutoClassifierResolver = (
  sessionId: string,
  ownerId: string,
  config: AutoClassifySettings
) => ToolPermissionOptions['classifyPermission'] | undefined

type SessionExecutionModesPatch = {
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
}

interface SessionHostOptions
  extends Omit<
    CodingAgentOptions,
    'runtime' | 'requestApproval' | 'getProjectReferences' | 'resolveTurnPolicy' | 'models'
  > {
  models: CodingAgentOptions['models'] & Partial<Pick<Models, 'resolveFastModel'>>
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
  | 'updateExecutionModes'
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
  | 'subagentRuns'
  | 'codeModeStore'
  | 'codeModeReplay'
  | 'getCodeModeStore'
  | 'getCodeModeReplayStore'
  | 'recoverInterruptedRuns'
>

type SessionMetaRow = {
  cwd: string | null
  project_id: string | null
  sandbox_mode: SandboxMode
  approval_mode: ApprovalMode
}

type VisibleDecisionLedgerRow = {
  toolName: string
  decision: string
  intent: string | null
  reason: string
  argsBlobDigest: string | null
}

const ToolArgsSummarySchema = z.object({
  command: z.string().optional().catch(undefined),
  file_path: z.string().optional().catch(undefined),
  path: z.string().optional().catch(undefined),
  pattern: z.string().optional().catch(undefined),
  serverId: z.string().optional().catch(undefined),
  tool: z.string().optional().catch(undefined),
  role: z.string().optional().catch(undefined),
  scope: z.string().optional().catch(undefined),
  key: z.string().optional().catch(undefined),
  ownedPaths: z.array(z.string()).optional().catch(undefined)
})

const MAX_HISTORY_TARGET_CHARS = 160
const MAX_TOOL_TARGET_SUMMARY_CACHE = 512
const MAX_SUBAGENT_DETAIL_CACHE = 64

type CachedSubagentRunDetail = {
  readonly sessionId: string
  readonly versionKey: string
  readonly events: SubagentEventRecord[]
  readonly transcript: AgentsGetRunDetailResponse['transcript']
  readonly hasHistory: boolean
}

function sanitizeTargetFragment(value: string, maxChars = MAX_HISTORY_TARGET_CHARS): string {
  const collapsed = redactSecrets(value).text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function summarizeToolTargetFromArgs(toolName: string, argsText: string | null): string | null {
  if (!argsText) return null
  let parsedJson: z.infer<ReturnType<typeof z.json>>
  try {
    parsedJson = z.json().parse(JSON.parse(argsText))
  } catch {
    return null
  }
  const parsed = ToolArgsSummarySchema.safeParse(parsedJson)
  if (!parsed.success) return null
  const args = parsed.data

  if (toolName === 'Bash' && args.command?.trim()) {
    return `command: ${sanitizeTargetFragment(args.command)}`
  }
  if (toolName === 'CallMcpTool' && args.tool?.trim()) {
    const mcpTarget = args.serverId?.trim()
      ? `${args.serverId.trim()}:${args.tool.trim()}`
      : args.tool.trim()
    return `mcp: ${sanitizeTargetFragment(mcpTarget)}`
  }
  const filePath = args.file_path?.trim() || args.path?.trim()
  if (filePath && args.pattern?.trim()) {
    return `path: ${sanitizeTargetFragment(filePath, 96)}, pattern: ${sanitizeTargetFragment(args.pattern, 64)}`
  }
  if (filePath) {
    return `path: ${sanitizeTargetFragment(filePath)}`
  }
  if (args.pattern?.trim()) {
    return `pattern: ${sanitizeTargetFragment(args.pattern)}`
  }
  if (args.role?.trim()) {
    const owned = args.ownedPaths?.length
      ? ` paths=${sanitizeTargetFragment(args.ownedPaths.slice(0, 4).join(', '), 80)}`
      : ''
    return `role: ${sanitizeTargetFragment(args.role, 48)}${owned}`
  }
  if (args.scope?.trim() && args.key?.trim()) {
    return `memory: ${sanitizeTargetFragment(`${args.scope.trim()}/${args.key.trim()}`)}`
  }
  return null
}

function detectGitWorktree(cwd: string | null | undefined): boolean {
  if (!cwd) return false
  try {
    const gitPath = join(cwd, '.git')
    if (!statSync(gitPath).isFile()) return false
    const header = readFileSync(gitPath, 'utf8').trim()
    return header.startsWith('gitdir:') && /[/\\]worktrees[/\\]/i.test(header)
  } catch {
    return false
  }
}

function toClassifierProvider(
  provider: ChatProvider,
  configuration: ChatProviderConfiguration
): ChatProvider {
  return {
    provider: configuration.provider,
    modelId: configuration.modelId,
    getModelCapabilities: (signal) => provider.getModelCapabilities(signal),
    stream: (request) => provider.stream(request)
  }
}

function toPolicyRules(
  rules: AutoClassifySettings['rules']
): AutoClassifierPolicyRules | undefined {
  if (
    rules.environment.length === 0 &&
    rules.allow.length === 0 &&
    rules.softDeny.length === 0 &&
    rules.hardDeny.length === 0
  ) {
    return undefined
  }
  return {
    environment: [...rules.environment],
    allow: [...rules.allow],
    softDeny: [...rules.softDeny],
    hardDeny: [...rules.hardDeny]
  }
}

/** Desktop composition owns SQLite sessions, coding-agent execution, and window-scoped approvals. */
class SessionHost {
  readonly agent: CodingAgent
  readonly sessions: DesktopSessions
  readonly approvalGrants: ApprovalGrantsRepo
  readonly codeModeStore: CodeModeStoreRepo
  readonly codeModeReplay: CodeModeReplayRepo
  readonly authorizationLedger: AuthorizationLedger
  readonly auxiliaryUsage: AuxiliaryUsageStore
  readonly retainedIntents: RetainedUserIntentStore
  readonly taskGraph: SessionTaskGraphStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  readonly worktrees: WorktreeManager
  private readonly runtime: SqliteSessionStore
  private readonly database: SessionDatabase
  private readonly blobs: CasBlobStore
  private readonly models: SessionHostOptions['models']
  private readonly agentSettingsFn?: () => AgentSettings
  private readonly userDataDir?: string
  private readonly permissions: ToolApprovals
  private readonly sessionActions: SessionActions
  private readonly harnessExtensions?: HarnessExtensionCache
  private readonly autoClassifierResolver?: AutoClassifierResolver
  private readonly resolveBackgroundModelFn?: Models['resolveBackgroundModel']
  private readonly resolveFastModelFn?: Models['resolveFastModel']
  private readonly notifyingApprovalGrants: ApprovalGrantStorePort
  private readonly grantChangeListeners = new Set<(event: ApprovalGrantsChangedEvent) => void>()
  private readonly subagentEventListeners = new Set<
    (sessionId: string, event: SubagentStreamEvent) => void
  >()
  private unsubscribeAgentSubagentEvents?: () => void
  private readonly activeTurnModes = new Map<string, SessionExecutionModesPatch>()
  private readonly routedSubagentModels = new Map<
    string,
    { readonly providerId: string; readonly modelId: string }
  >()
  private readonly defaultAutoClassifiers = new Map<
    string,
    { readonly key: string; readonly instance: AutoPermissionClassifier }
  >()
  private readonly scheduledReadonlySessions = new Set<string>()
  private readonly toolTargetSummaryCache = new Map<string, string | null>()
  private readonly subagentDetailCache = new Map<string, CachedSubagentRunDetail>()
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
    this.database = database
    this.blobs = new CasBlobStore(database.connection)
    this.models = options.models
    this.agentSettingsFn = agentSettings
    this.userDataDir = userDataDir
    this.worktrees =
      worktrees ??
      new WorktreeManager({
        deniedReadPaths: buildDeniedReadPaths(userDataDir, []),
        now: this.nowFn
      })
    this.autoClassifierResolver = resolveAutoClassifier
    this.resolveBackgroundModelFn = resolveBackgroundModel
    const modelsRef = options.models
    this.resolveFastModelFn =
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
        for (const [cacheKey, detail] of this.subagentDetailCache.entries()) {
          if (detail.sessionId === sessionId) {
            this.subagentDetailCache.delete(cacheKey)
          }
        }
        for (const key of this.routedSubagentModels.keys()) {
          if (key.startsWith(`${sessionId}:`)) {
            this.routedSubagentModels.delete(key)
          }
        }
        const cachedClassifier = this.defaultAutoClassifiers.get(sessionId)
        if (cachedClassifier) {
          cachedClassifier.instance.dispose()
          this.defaultAutoClassifiers.delete(sessionId)
        }
        agent?.clearSessionState(sessionId)
      }
    })
    this.runtime = runtime
    this.notifyingApprovalGrants = {
      findMatchingGrant: (input) => runtime.approvalGrants.findMatchingGrant(input),
      createGrant: (input) => {
        const created = runtime.approvalGrants.createGrant(input)
        this.emitApprovalGrantsChanged({
          sessionId: created.sessionId,
          projectId: created.projectId,
          reason: 'created'
        })
        return created
      },
      recordUse: (grantId, timestamp) => runtime.approvalGrants.recordUse(grantId, timestamp),
      listGrants: (filter) => runtime.approvalGrants.listGrants(filter),
      revokeGrant: (grantId, reason, timestamp) => {
        const existing = runtime.approvalGrants.getGrant(grantId)
        const revoked = runtime.approvalGrants.revokeGrant(grantId, reason, timestamp)
        if (revoked) {
          this.emitApprovalGrantsChanged({
            sessionId: existing?.sessionId ?? null,
            projectId: existing?.projectId ?? null,
            reason: 'revoked'
          })
        }
        return revoked
      },
      revokeAllGrants: (input) => {
        const count = runtime.approvalGrants.revokeAllGrants(input)
        if (count > 0) {
          this.emitApprovalGrantsChanged({
            sessionId: input?.sessionId ?? null,
            projectId: input?.projectId ?? null,
            reason: 'revoked'
          })
        }
        return count
      },
      revokeBySchemaDrift: (matcherKind, matcherValue, currentSchemaDigest, timestamp) => {
        const count = runtime.approvalGrants.revokeBySchemaDrift(
          matcherKind,
          matcherValue,
          currentSchemaDigest,
          timestamp
        )
        if (count > 0) {
          this.emitApprovalGrantsChanged({
            sessionId: null,
            projectId: null,
            reason: 'schema_drift'
          })
        }
        return count
      }
    }
    const permissions = new ToolApprovals({ durableStore: runtime.durableApprovals })
    const harnessCache = agentSettings
      ? new HarnessExtensionCache({
          deniedReadPaths: buildDeniedReadPaths(userDataDir, []),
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
        const isScheduledReadonly =
          sessionId !== undefined && this.scheduledReadonlySessions.has(sessionId)
        const sessionMeta = sessionId ? this.readSessionMeta(sessionId) : null
        const turnModes = sessionId ? this.activeTurnModes.get(sessionId) : undefined
        const grantContext = sessionId ? this.buildGrantContext(sessionId, projectId) : undefined
        const branchId = grantContext?.branchId
        const getRootEvidence =
          sessionId && !isScheduledReadonly
            ? () => this.buildRootEvidence(sessionId, branchId)
            : undefined
        const onHumanApprovalConfirmed = sessionId
          ? () => {
              this.defaultAutoClassifiers
                .get(sessionId)
                ?.instance.breaker.resetOnHumanConfirmation()
            }
          : undefined

        if (!agentSettings && !isScheduledReadonly) {
          const defaultSettings = AgentSettingsSchema.parse({})
          const minimalPolicy: ReturnType<NonNullable<CodingAgentOptions['resolveTurnPolicy']>> = {
            ...network?.retry,
            approvalGrants: this.notifyingApprovalGrants
          }
          if (grantContext !== undefined) minimalPolicy.grantContext = grantContext
          if (onHumanApprovalConfirmed !== undefined) {
            minimalPolicy.onHumanApprovalConfirmed = onHumanApprovalConfirmed
          }
          const effectiveSandboxMode = turnModes?.sandboxMode ?? sessionMeta?.sandbox_mode
          const effectiveApprovalMode = turnModes?.approvalMode ?? sessionMeta?.approval_mode
          if (effectiveSandboxMode !== undefined) {
            minimalPolicy.sandboxMode = effectiveSandboxMode
          }
          if (effectiveApprovalMode !== undefined) {
            minimalPolicy.approvalMode = effectiveApprovalMode
          }
          minimalPolicy.subagents = buildSubagentPolicy(
            defaultSettings,
            effectiveSandboxMode ?? defaultSettings.defaultSandboxMode,
            buildDeniedReadPaths(userDataDir, []),
            {
              cwd: sessionMeta?.cwd,
              network,
              worktrees: this.worktrees,
              getRootEvidence
            },
            projectId
          )
          if (sessionId && usesAutomaticReview(effectiveApprovalMode)) {
            const defaultAutoClassify = defaultSettings.permissions.autoClassify
            const classifier = this.resolveAutoClassifier(
              sessionId,
              'window',
              defaultAutoClassify,
              effectiveApprovalMode
            )
            if (classifier) {
              minimalPolicy.classifyPermission = classifier
              minimalPolicy.classifyPermissionTimeoutMs = defaultAutoClassify.timeoutMs
            }
          }
          return minimalPolicy
        }

        const settings = agentSettings?.() ?? AgentSettingsSchema.parse({})
        const effectiveSandboxMode: SandboxMode = isScheduledReadonly
          ? 'read-only'
          : (turnModes?.sandboxMode ?? sessionMeta?.sandbox_mode ?? settings.defaultSandboxMode)
        const effectiveApprovalMode: ApprovalMode = isScheduledReadonly
          ? 'dont-ask'
          : (turnModes?.approvalMode ?? sessionMeta?.approval_mode ?? settings.defaultApprovalMode)
        const { roles } = settings.research
        const resolveSubagentProvider: SubagentWiringOptions['resolveProvider'] | undefined =
          !isScheduledReadonly && roles.some((role) => role.model)
            ? (profile) => {
                const role = roles.find((item) => item.id === profile.id)
                if (!role?.model) return undefined
                let selection: ReturnType<Models['resolveBackgroundModel']> | undefined
                try {
                  selection = resolveBackgroundModel?.(role.model)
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

        const base = createAgentPolicy(settings, projectId, {
          desktop: desktopSettings?.(),
          getAgentSettings: agentSettings,
          workspace: workspaceSettings?.(),
          network,
          userDataDir,
          cwd: sessionMeta?.cwd,
          worktrees: this.worktrees,
          getRootEvidence,
          resolveSubagentProvider,
          sandboxMode: effectiveSandboxMode,
          approvalMode: effectiveApprovalMode,
          sandboxModeOverride: isScheduledReadonly ? 'read-only' : undefined,
          approvalModeOverride: isScheduledReadonly ? 'dont-ask' : undefined,
          inWorktree: detectGitWorktree(sessionMeta?.cwd),
          approvalGrants: this.notifyingApprovalGrants,
          grantContext,
          onHumanApprovalConfirmed,
          classifyPermission:
            sessionId && !isScheduledReadonly
              ? this.resolveAutoClassifier(
                  sessionId,
                  'window',
                  settings.permissions.autoClassify,
                  effectiveApprovalMode
                )
              : undefined
        })
        if (isScheduledReadonly) {
          const remaining = this.sessionActions.remaining(sessionId)
          const reads = ['Read', 'Grep', 'Glob', 'ReadToolResult', 'SearchMemory']
          const maxSteps = Math.min(base.maxSteps ?? 12, 12, remaining.steps)
          const maxDurationMs = Math.min(base.maxDurationMs ?? 180000, 180000, remaining.duration)
          const subagents = remaining.continuous
            ? reportWorkers(settings, remaining.steps - maxSteps, maxDurationMs)
            : { enabled: false }
          if (subagents.enabled) reads.push('SpawnAgent')
          return {
            ...base,
            allowAutoApprovalClassifier: false,
            readOnly: true,
            sandboxModeOverride: 'read-only',
            approvalModeOverride: 'dont-ask',
            onlyBuiltInTools: reads.filter(
              (name) => !base.onlyBuiltInTools || base.onlyBuiltInTools.includes(name)
            ),
            codeMode: { loadout: 'off' },
            subagents: { ...subagents, ...network?.retry },
            classifyPermission: undefined,
            classifyPermissionTimeoutMs: undefined,
            autoAllowSafeCommands: false,
            protectSensitiveReads: true,
            blockDangerousCommands: true,
            maxSteps,
            maxDurationMs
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

    const rawStartTurn = agent.startTurn.bind(agent)
    agent.startTurn = (input, emit, onTitleUpdated, hooks) => {
      const { sessionId, sandboxMode, approvalMode } = input.request
      const hasTurnModes = sandboxMode !== undefined || approvalMode !== undefined
      const previousModes = this.activeTurnModes.get(sessionId)
      if (hasTurnModes) {
        const turnModes: SessionExecutionModesPatch = {}
        if (sandboxMode !== undefined) turnModes.sandboxMode = sandboxMode
        if (approvalMode !== undefined) turnModes.approvalMode = approvalMode
        this.activeTurnModes.set(sessionId, turnModes)
      }
      const wrappedEmit: typeof emit = (event) => {
        if (
          hasTurnModes &&
          (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled')
        ) {
          this.activeTurnModes.delete(sessionId)
        }
        emit(event)
      }
      try {
        rawStartTurn(input, wrappedEmit, onTitleUpdated, hooks)
      } catch (error) {
        if (hasTurnModes) {
          if (previousModes) this.activeTurnModes.set(sessionId, previousModes)
          else this.activeTurnModes.delete(sessionId)
        }
        throw error
      }
      if (input.request.source?.kind !== 'retry') {
        this.defaultAutoClassifiers.get(sessionId)?.instance.breaker.onTurnStart()
      }
    }

    this.agent = agent
    this.sessions = runtime
    this.approvalGrants = runtime.approvalGrants
    this.codeModeStore = runtime.codeModeStore
    this.codeModeReplay = runtime.codeModeReplay
    this.authorizationLedger = runtime.authorizationLedger
    this.auxiliaryUsage = runtime.auxiliaryUsage
    this.retainedIntents = runtime.retainedIntents
    this.taskGraph = runtime.taskGraph
    this.durableApprovals = runtime.durableApprovals
    this.goalRunner = runtime.goalRunner
    this.permissions = permissions
    this.sessionActions = new SessionActions(runtime, agent, this.scheduledReadonlySessions)
    this.unsubscribeAgentSubagentEvents = agent.subscribeSubagentEvents((sessionId, event) => {
      this.emitSubagentEvent(sessionId, event)
    })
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
    const existing = this.runtime.approvalGrants.getGrant(grantId)
    const revoked = this.runtime.approvalGrants.revokeGrant(grantId, reason)
    if (revoked) {
      this.emitApprovalGrantsChanged({
        sessionId: existing?.sessionId ?? null,
        projectId: existing?.projectId ?? null,
        reason: 'revoked'
      })
    }
    return revoked
  }

  revokeAllApprovalGrants(filter?: RevokeAllGrantsRequest): number {
    const revokedCount = this.runtime.approvalGrants.revokeAllGrants(filter ?? {})
    if (revokedCount > 0) {
      this.emitApprovalGrantsChanged({
        sessionId: filter?.sessionId ?? null,
        projectId: filter?.projectId ?? null,
        reason: 'revoked'
      })
    }
    return revokedCount
  }

  getContainmentStatus(input?: GetContainmentStatusRequest): SandboxContainmentStatus {
    const settings = this.getAgentSettings()
    const sessionMeta = input?.sessionId ? this.readSessionMeta(input.sessionId) : null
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
    this.subagentEventListeners.add(listener)
    return () => {
      this.subagentEventListeners.delete(listener)
    }
  }

  async listSubagentRuns(input: AgentsListRunsRequest): Promise<AgentsListRunsResponse> {
    const runs = await this.agent.listSubagentRuns(input.sessionId, {
      parentRunId: input.parentRunId,
      states: input.states
    })
    return [...runs]
  }

  async getSubagentRunDetail(
    input: AgentsGetRunDetailRequest
  ): Promise<AgentsGetRunDetailResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    const versionRow = prepareCached<
      [string],
      { updated_tx: number; last_event_seq: number; history_blob_digest: string | null }
    >(
      this.database.connection,
      'SELECT updated_tx, last_event_seq, history_blob_digest FROM subagent_runs WHERE id = ?'
    ).get(run.runId)
    const versionKey = versionRow
      ? `${versionRow.updated_tx}:${versionRow.last_event_seq}:${versionRow.history_blob_digest ?? ''}:${input.eventLimit ?? ''}:${input.afterTimestamp ?? ''}`
      : undefined
    const cached = versionKey ? this.subagentDetailCache.get(run.runId) : undefined
    if (cached && versionKey && cached.versionKey === versionKey) {
      return {
        run,
        events: cached.events,
        transcript: cached.transcript,
        hasHistory: cached.hasHistory,
        resumeUnavailableReason: cached.hasHistory
          ? this.agentMessageUnavailableReason(run)
          : undefined
      }
    }

    const rawEvents = await this.runtime.subagentRuns.listEvents(run.runId, {
      limit: input.eventLimit,
      afterTimestamp: input.afterTimestamp
    })
    const history = await this.runtime.subagentRuns.loadWorkerHistory(run.runId)
    const redactedEvents = rawEvents.map((event) =>
      event.kind === 'message_sent' && event.message
        ? { ...event, message: redactSecrets(event.message).text.slice(0, 4_096) }
        : event
    )
    const transcript = history
      ? subagentTranscript(
          history.messages,
          rawEvents.flatMap((event) =>
            event.kind === 'message_sent' && event.message ? [event.message] : []
          )
        )
      : []
    const hasHistory = history !== null

    if (versionKey) {
      this.subagentDetailCache.delete(run.runId)
      if (this.subagentDetailCache.size >= MAX_SUBAGENT_DETAIL_CACHE) {
        const oldestKey = this.subagentDetailCache.keys().next().value
        if (oldestKey !== undefined) this.subagentDetailCache.delete(oldestKey)
      }
      this.subagentDetailCache.set(run.runId, {
        sessionId: input.sessionId,
        versionKey,
        events: redactedEvents,
        transcript,
        hasHistory
      })
    }

    return {
      run,
      events: redactedEvents,
      transcript,
      hasHistory,
      resumeUnavailableReason: hasHistory ? this.agentMessageUnavailableReason(run) : undefined
    }
  }

  async steerSubagent(input: AgentsSteerRequest): Promise<AgentsSteerResponse> {
    const run = await this.requireAgentMessageTarget(input, 'steer')
    const outcome = await this.agent.controlSubagent({
      action: 'steer',
      sessionId: input.sessionId,
      runId: input.runId,
      assignmentId: run.assignmentId,
      replyTo: input.replyTo,
      message: input.message,
      wait: input.wait,
      timeoutMs: input.timeoutMs
    })
    if (outcome.action !== 'steer') {
      throw new IpcError('INTERNAL', 'Unexpected subagent steer response.')
    }
    return this.toSteerResponse(outcome.result)
  }

  async wrapUpSubagent(input: AgentsWrapUpRequest): Promise<AgentsStopResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.agent.controlSubagent({
        action: 'wrap_up',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      if (outcome.action !== 'wrap_up') {
        throw new IpcError('INTERNAL', 'Unexpected subagent wrap-up response.')
      }
      return this.toStopResponse(outcome.result)
    }
    const response: AgentsStopResponse = {
      runId: run.runId,
      workerId: run.workerId,
      mode: 'wrap_up',
      state: run.state
    }
    if (run.summary !== undefined) response.summary = run.summary
    return response
  }

  async abortSubagent(input: AgentsAbortRequest): Promise<AgentsStopResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.agent.controlSubagent({
        action: 'abort',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason,
        discardWorktree: input.discardWorktree
      })
      if (outcome.action !== 'abort') {
        throw new IpcError('INTERNAL', 'Unexpected subagent abort response.')
      }
      return this.toStopResponse(outcome.result)
    }
    if (input.discardWorktree === true) {
      const discarded = await this.discardSubagentWorktree({
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      const response: AgentsStopResponse = {
        runId: run.runId,
        workerId: run.workerId,
        mode: 'abort',
        state: discarded.run.state,
        worktreeDiscarded: discarded.discarded
      }
      if (discarded.run.summary !== undefined) response.summary = discarded.run.summary
      return response
    }
    const response: AgentsStopResponse = {
      runId: run.runId,
      workerId: run.workerId,
      mode: 'abort',
      state: run.state
    }
    if (run.summary !== undefined) response.summary = run.summary
    return response
  }

  async resumeSubagent(input: AgentsResumeRequest): Promise<AgentsSteerResponse> {
    const run = await this.requireAgentMessageTarget(input, 'resume')
    const outcome = await this.agent.controlSubagent({
      action: 'resume',
      sessionId: input.sessionId,
      runId: input.runId,
      assignmentId: run.assignmentId,
      message: input.message,
      wait: input.wait,
      timeoutMs: input.timeoutMs
    })
    if (outcome.action !== 'resume') {
      throw new IpcError('INTERNAL', 'Unexpected subagent resume response.')
    }
    return this.toSteerResponse(outcome.result)
  }

  async inspectSubagentWorktreeDiff(
    input: AgentsWorktreeDiffRequest
  ): Promise<AgentsWorktreeDiffResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.agent.getSubagentCoordinator(input.sessionId)) {
      const raw = await this.agent.inspectSubagentWorktreeDiff(input.sessionId, run.runId, {
        filePath: input.filePath,
        maxDiffBytes: input.maxDiffBytes
      })
      return {
        runId: raw.runId,
        workerId: raw.workerId,
        files: raw.files.map((file) => ({
          path: file.path,
          status: file.status,
          insertions: file.insertions,
          deletions: file.deletions,
          binary: file.binary
        })),
        diffStat: {
          filesChanged: raw.diffStat.filesChanged,
          insertions: raw.diffStat.insertions,
          deletions: raw.diffStat.deletions,
          paths: [...raw.diffStat.paths]
        },
        diffText: redactSecrets(raw.diffText).text
      }
    }
    const sessionMeta = this.readSessionMeta(input.sessionId)
    if (!sessionMeta?.cwd) {
      throw new IpcError(
        'NOT_FOUND',
        `No workspace directory found for session "${input.sessionId}".`
      )
    }
    const diff = await this.worktrees.diff(
      sessionMeta.cwd,
      run.workerId,
      input.filePath,
      input.maxDiffBytes
    )
    return {
      runId: run.runId,
      workerId: run.workerId,
      files: diff.files.map((file) => ({
        path: file.path,
        status: file.status,
        insertions: file.insertions,
        deletions: file.deletions,
        binary: file.binary
      })),
      diffStat: {
        filesChanged: diff.diffStat.filesChanged,
        insertions: diff.diffStat.insertions,
        deletions: diff.diffStat.deletions,
        paths: [...diff.diffStat.paths]
      },
      diffText: diff.diffText
    }
  }

  async mergeSubagentWorktree(
    input: AgentsMergeWorktreeRequest
  ): Promise<AgentsMergeWorktreeResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.agent.controlSubagent({
        action: 'merge_worktree',
        sessionId: input.sessionId,
        runId: input.runId,
        verifyCommand: input.verifyCommand,
        requiredChecks: input.requiredChecks
      })
      if (outcome.action !== 'merge_worktree') {
        throw new IpcError('INTERNAL', 'Unexpected subagent merge response.')
      }
      const { result } = outcome
      const response: AgentsMergeWorktreeResponse = {
        runId: result.runId,
        workerId: result.workerId,
        committed: result.committed,
        rolledBack: result.rolledBack,
        stage: result.stage,
        appliedFiles: [...result.appliedFiles],
        run: result.run
      }
      if (result.reason !== undefined) response.reason = redactSecrets(result.reason).text
      if (result.conflicts !== undefined) response.conflicts = [...result.conflicts]
      return response
    }

    const sessionMeta = this.readSessionMeta(input.sessionId)
    if (!sessionMeta?.cwd) {
      throw new IpcError(
        'NOT_FOUND',
        `No workspace directory found for session "${input.sessionId}".`
      )
    }
    const settings = this.getAgentSettings()
    const { patchTransaction } = buildWorkerSandboxPolicy(
      settings,
      buildDeniedReadPaths(this.userDataDir, settings.sandbox.deniedReadPaths),
      this.agentSettingsFn,
      sessionMeta.project_id
    )
    const result = await mergeRetainedWorktree({
      run,
      request: input,
      store: this.runtime.subagentRuns,
      pool: this.worktrees.forWorkspace(sessionMeta.cwd).worktreePool,
      now: this.nowFn,
      patchTransaction,
      redact: (reason) => redactSecrets(reason).text
    })
    await this.syncTaskNodeFromWorktreeDecision(input.sessionId, result.run)
    await this.recordAndEmitWorktreeEvent(result.run, {
      state: result.run.state,
      message:
        result.reason ??
        `Manually merged ${result.appliedFiles.length} file(s) into main workspace.`,
      timestamp: result.run.updatedAt
    })
    return {
      ...result,
      appliedFiles: [...result.appliedFiles],
      conflicts: result.conflicts ? [...result.conflicts] : undefined
    }
  }

  async discardSubagentWorktree(
    input: AgentsDiscardWorktreeRequest
  ): Promise<AgentsDiscardWorktreeResponse> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    if (this.agent.getSubagentCoordinator(input.sessionId)) {
      const outcome = await this.agent.controlSubagent({
        action: 'discard_worktree',
        sessionId: input.sessionId,
        runId: input.runId,
        reason: input.reason
      })
      if (outcome.action !== 'discard_worktree') {
        throw new IpcError('INTERNAL', 'Unexpected subagent discard response.')
      }
      return {
        runId: outcome.result.runId,
        workerId: outcome.result.workerId,
        discarded: outcome.result.discarded,
        run: outcome.result.run
      }
    }

    const sessionMeta = this.readSessionMeta(input.sessionId)
    if (!sessionMeta?.cwd)
      throw new IpcError('NOT_FOUND', 'No workspace is available for this worktree.')
    const result = await discardRetainedWorktree(
      {
        run,
        store: this.runtime.subagentRuns,
        pool: this.worktrees.forWorkspace(sessionMeta.cwd).worktreePool,
        now: this.nowFn
      },
      input.reason
    )
    await this.syncTaskNodeFromWorktreeDecision(input.sessionId, result.run)
    await this.recordAndEmitWorktreeEvent(result.run, {
      state: result.run.state,
      message: result.run.summary ?? 'Worktree discarded.',
      timestamp: result.run.updatedAt
    })
    return result
  }

  async dispose(): Promise<void> {
    this.unsubscribeAgentSubagentEvents?.()
    this.unsubscribeAgentSubagentEvents = undefined
    this.subagentEventListeners.clear()
    this.toolTargetSummaryCache.clear()
    this.subagentDetailCache.clear()
    for (const cached of this.defaultAutoClassifiers.values()) {
      cached.instance.dispose()
    }
    this.defaultAutoClassifiers.clear()
    this.agent.dispose()
    await this.worktrees.cleanupAll()
  }

  resolveAutoClassifier(
    sessionId: string,
    ownerId: string,
    config: AutoClassifySettings,
    approvalMode: ApprovalMode
  ): ToolPermissionOptions['classifyPermission'] | undefined {
    if (
      ownerId === 'scheduler' ||
      this.scheduledReadonlySessions.has(sessionId) ||
      !usesAutomaticReview(approvalMode)
    ) {
      return undefined
    }
    if (this.autoClassifierResolver) {
      return this.autoClassifierResolver(sessionId, ownerId, config)
    }
    const modelEntryId = config.model
    const stage1ModelEntryId = config.stage1Model
    const branchId = this.sessions.activeBranchId(sessionId)
    const cacheKey = JSON.stringify([
      branchId,
      modelEntryId,
      stage1ModelEntryId,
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
    const resolveFast = this.resolveFastModelFn
    const instance = createAutoPermissionClassifier({
      sessionId,
      resolveStage1Provider: () => {
        if (!resolveFast) return undefined
        const activeConfig = modelEntryId
          ? this.resolveBackgroundConfiguration(modelEntryId)
          : this.getActiveSessionChatConfiguration(sessionId)
        const resolved = resolveFast(stage1ModelEntryId, activeConfig)
        if (!resolved) return undefined
        return toClassifierProvider(resolved.provider, resolved.configuration)
      },
      resolveProvider: () => {
        if (modelEntryId) {
          if (!resolveBg) return undefined
          try {
            const { provider, configuration } = resolveBg(modelEntryId)
            return toClassifierProvider(provider, configuration)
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
        const settings = this.getAgentSettings()
        const sessionMeta = this.readSessionMeta(sessionId)
        const posture = this.resolveSessionSandboxPosture(sessionId, settings, sessionMeta)
        const sandboxContext: AutoClassifierSandboxContext = {
          inWorktree: posture.inWorktree,
          denyNetwork: posture.networkPolicy === 'deny',
          sandboxActive: posture.engine !== 'none' && posture.mode !== 'full-access',
          sandboxMode: posture.mode,
          networkPolicy: posture.networkPolicy,
          allowlistDomains: [...posture.allowlistDomains]
        }
        const liveRules = this.agentSettingsFn
          ? settings.permissions.autoClassify.rules
          : config.rules
        const policyRules = toPolicyRules(liveRules)
        const strippedToolHistory = this.listEnrichedToolHistory(sessionId)
        return {
          retainedIntents: retained.entries.map((entry) => ({
            seq: entry.seq,
            kind: entry.kind,
            content: entry.content,
            createdAt: entry.createdAt
          })),
          intentsTruncated: retained.truncated,
          strippedToolHistory,
          sandboxContext,
          policyRules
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
      cwd: input.cwd,
      sandboxMode: 'read-only',
      approvalMode: 'dont-ask'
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
              sandboxMode: 'read-only',
              approvalMode: 'dont-ask'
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

  private getAgentSettings(): AgentSettings {
    return this.agentSettingsFn?.() ?? AgentSettingsSchema.parse({})
  }

  private readSessionMeta(sessionId: string): SessionMetaRow | null {
    const row = prepareCached<[string], SessionMetaRow>(
      this.database.connection,
      'SELECT cwd, project_id, sandbox_mode, approval_mode FROM sessions WHERE id = ?'
    ).get(sessionId)
    return row ?? null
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

  private resolveSessionSandboxPosture(
    sessionId: string | undefined,
    settings: AgentSettings,
    sessionMeta: SessionMetaRow | null
  ) {
    const isScheduledReadonly =
      sessionId !== undefined && this.scheduledReadonlySessions.has(sessionId)
    const turnModes = sessionId ? this.activeTurnModes.get(sessionId) : undefined
    const sandboxMode: SandboxMode = isScheduledReadonly
      ? 'read-only'
      : (turnModes?.sandboxMode ?? sessionMeta?.sandbox_mode ?? settings.defaultSandboxMode)
    return resolveSandboxPosture({
      ...desktopSandboxOptions(settings.sandbox),
      sandboxMode,
      deniedReadPaths: this.userDataDir
        ? [this.userDataDir, ...settings.sandbox.deniedReadPaths]
        : settings.sandbox.deniedReadPaths,
      inWorktree: detectGitWorktree(sessionMeta?.cwd)
    })
  }

  private resolveBackgroundConfiguration(
    modelEntryId: string
  ): ChatProviderConfiguration | undefined {
    const resolveBg = this.resolveBackgroundModelFn
    if (!resolveBg) return undefined
    try {
      return resolveBg(modelEntryId).configuration
    } catch {
      return undefined
    }
  }

  private getActiveSessionChatConfiguration(
    sessionId: string
  ): ChatProviderConfiguration | undefined {
    try {
      const storedProfile = this.runtime.getDefaultProfile(sessionId)
      if (storedProfile) {
        return (
          this.models.getChatConfigurationForModelEntry(storedProfile.modelEntryId) ?? undefined
        )
      }
      return this.models.resolveForSession(null).configuration
    } catch {
      return undefined
    }
  }

  private listEnrichedToolHistory(sessionId: string): ClassifierToolHistoryEntry[] {
    const rows = prepareCached<[string, string], VisibleDecisionLedgerRow>(
      this.database.connection,
      `SELECT
         d.tool_name AS toolName,
         d.decision AS decision,
         d.intent AS intent,
         d.reason AS reason,
         (
           SELECT l.args_blob_digest
           FROM tool_ledger l
           WHERE l.session_id = d.session_id
             AND l.tool_call_id = d.tool_call_id
             AND (d.run_id IS NULL OR l.run_id = d.run_id)
           ORDER BY l.step_index DESC
           LIMIT 1
         ) AS argsBlobDigest
       FROM authorization_decisions d
       JOIN sessions s ON s.id = d.session_id
       WHERE d.session_id = ?
         AND (
           d.run_id IN (${visibleRuns})
           OR (d.run_id IS NULL AND s.active_branch_id = 'main')
         )
       ORDER BY d.tx_id DESC, d.rowid DESC
       LIMIT 24`
    )
      .all(sessionId, sessionId)
      .reverse()

    return rows.map((row) => {
      let targetSummary: string | null = null
      if (row.argsBlobDigest) {
        const summaryKey = `${row.toolName}\0${row.argsBlobDigest}`
        if (this.toolTargetSummaryCache.has(summaryKey)) {
          targetSummary = this.toolTargetSummaryCache.get(summaryKey) ?? null
        } else {
          let argsText: string | null
          try {
            argsText = this.blobs.getText(row.argsBlobDigest) ?? null
          } catch {
            argsText = null
          }
          targetSummary = summarizeToolTargetFromArgs(row.toolName, argsText)
          if (this.toolTargetSummaryCache.size >= MAX_TOOL_TARGET_SUMMARY_CACHE) {
            const oldestKey = this.toolTargetSummaryCache.keys().next().value
            if (oldestKey !== undefined) this.toolTargetSummaryCache.delete(oldestKey)
          }
          this.toolTargetSummaryCache.set(summaryKey, targetSummary)
        }
      }
      const fallback = row.intent
        ? `${row.intent}: ${sanitizeTargetFragment(row.reason)}`
        : sanitizeTargetFragment(row.reason)
      const summary = targetSummary
        ? row.intent
          ? `${targetSummary} (${row.intent})`
          : targetSummary
        : fallback
      return {
        toolName: row.toolName,
        decision: row.decision,
        summary
      }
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

  private emitSubagentEvent(sessionId: string, event: SubagentStreamEvent): void {
    for (const listener of Array.from(this.subagentEventListeners)) {
      try {
        listener(sessionId, event)
      } catch {
        // Listener failures must not disrupt subagent execution or sibling subscribers.
      }
    }
  }

  private buildRootEvidence(
    sessionId: string,
    expectedBranchId?: string
  ): OrchestrationRootEvidence | undefined {
    let activeBranchId: string
    try {
      activeBranchId = this.sessions.activeBranchId(sessionId)
    } catch {
      return undefined
    }
    if (expectedBranchId !== undefined && activeBranchId !== expectedBranchId) {
      return undefined
    }
    const retained = this.retainedIntents.list(sessionId, {
      maxEntries: 16,
      maxTotalChars: 8_000
    })
    if (retained.entries.length === 0) return undefined
    return {
      sessionId,
      branchId: activeBranchId,
      integrityValid: retained.integrityValid,
      truncated: retained.truncated,
      totalCount: retained.totalCount,
      intents: retained.entries.map((entry) => ({
        seq: entry.seq,
        kind: entry.kind,
        content: entry.content,
        createdAt: entry.createdAt
      }))
    }
  }

  private async requireOwnedSubagentRun(
    sessionId: string,
    runId: string
  ): Promise<SubagentRunRecord> {
    const run = await this.runtime.subagentRuns.getRun(runId)
    if (!run || run.sessionId !== sessionId) {
      throw new IpcError('NOT_FOUND', `Unknown subagent run "${runId}" for session "${sessionId}".`)
    }
    return run
  }

  private async requireAgentMessageTarget(
    input: AgentsSteerRequest | AgentsResumeRequest,
    action: 'steer' | 'resume'
  ): Promise<SubagentRunRecord> {
    const run = await this.requireOwnedSubagentRun(input.sessionId, input.runId)
    const reason = this.agentMessageUnavailableReason(run)
    if (reason) throw new IpcError('UNAVAILABLE', reason)
    if (input.assignmentId !== undefined && input.assignmentId !== run.assignmentId) {
      throw new IpcError('CONFLICT', 'This assignment has changed. Check the latest agent report.')
    }
    if (isActiveSubagentState(run.state) !== (action === 'steer') || run.state === 'wrapping_up') {
      throw new IpcError('CONFLICT', 'The agent state changed. Check its status and try again.')
    }
    return run
  }

  private agentMessageUnavailableReason(run: SubagentRunRecord): string | undefined {
    const { sessionId, worktree } = run
    if (this.scheduledReadonlySessions.has(sessionId)) {
      return 'Agent messages are unavailable during a scheduled read-only task.'
    }
    if (
      !isActiveSubagentState(run.state) &&
      run.isolationMode === 'worktree' &&
      (worktree?.state === 'ready_for_merge' || worktree?.state === 'conflict')
    ) {
      const cwd = this.readSessionMeta(sessionId)?.cwd
      const lease = cwd && this.worktrees.forWorkspace(cwd).worktreePool.get(run.workerId)
      if (!lease || lease.worktreePath !== worktree.worktreePath) {
        return 'The original worktree for this draft is unavailable. Start a new agent to check the current files.'
      }
    }
    const settings = this.getAgentSettings()
    if (!settings.research.enabled || settings.toolAccess !== 'default') {
      return 'Enable delegation and set available tools to Default to message this agent.'
    }
    if (!this.agent.getSubagentCoordinator(sessionId)) {
      return 'Send a message in the main chat to reconnect agents.'
    }
    return undefined
  }

  private async toSteerResponse(result: SubagentSendResult): Promise<AgentsSteerResponse> {
    const run = await this.runtime.subagentRuns.getRun(result.runId)
    const response: AgentsSteerResponse = {
      runId: result.runId,
      workerId: result.workerId,
      role: result.role,
      delivery: result.delivery,
      state: result.state
    }
    if (result.summary !== undefined) response.summary = result.summary
    if (result.error !== undefined) response.error = result.error
    if (run) response.run = run
    return response
  }

  private toStopResponse(result: SubagentStopResult): AgentsStopResponse {
    const response: AgentsStopResponse = {
      runId: result.runId,
      workerId: result.workerId,
      mode: result.mode,
      state: result.state
    }
    if (result.summary !== undefined) response.summary = result.summary
    if (result.worktreeDiscarded !== undefined) {
      response.worktreeDiscarded = result.worktreeDiscarded
    }
    return response
  }

  private async syncTaskNodeFromWorktreeDecision(
    sessionId: string,
    run: SubagentRunRecord
  ): Promise<void> {
    if (!run.taskNodeId) return
    const store = this.runtime.getTaskGraphStore(sessionId)
    try {
      for (let attempt = 0; attempt <= 3; attempt += 1) {
        const snapshot = await store.read()
        const node = snapshot.nodes.find((entry) => entry.nodeId === run.taskNodeId)
        if (!node) return
        const upsert =
          run.state === 'merged'
            ? {
                nodeId: node.nodeId,
                title: node.title,
                status: 'verified' as const,
                assignedRunId: run.runId,
                evidenceReceiptId: `subagent:${run.runId}`
              }
            : run.state === 'needs_decision' ||
                (run.state === 'waiting_merge' && run.worktree?.state === 'conflict')
              ? {
                  nodeId: node.nodeId,
                  title: node.title,
                  status: 'blocked' as const,
                  assignedRunId: run.runId,
                  notes:
                    run.state === 'needs_decision'
                      ? 'The agent needs a decision before work can continue.'
                      : 'Worktree merge conflict requires resolution.'
                }
              : run.state === 'discarded'
                ? {
                    nodeId: node.nodeId,
                    title: node.title,
                    status: 'failed' as const,
                    assignedRunId: run.runId,
                    notes: 'Worktree changes were discarded.'
                  }
                : null
        if (!upsert) return
        const applied = await store.update({
          expectedGraphRevision: snapshot.graphRevision,
          upsertNodes: [upsert]
        })
        if (applied.ok || applied.code !== 'revision_conflict') return
      }
    } catch {
      // Best-effort sync so task graph errors never lose worktree decisions.
    }
  }

  private async recordAndEmitWorktreeEvent(
    run: SubagentRunRecord,
    details: { state: SubagentRunRecord['state']; message: string; timestamp: number }
  ): Promise<void> {
    const event: SubagentEventRecord = {
      id: `evt_${this.createId().slice(0, 12)}`,
      runId: run.runId,
      sessionId: run.sessionId,
      workerId: run.workerId,
      role: run.role,
      kind: 'worktree_updated',
      state: details.state,
      message: details.message,
      timestamp: details.timestamp
    }
    try {
      await this.runtime.subagentRuns.appendEvent(event)
    } catch {
      // The worktree decision and its audit record have already committed.
      console.warn('Could not save the worktree activity event. The decision is already recorded.')
    }
    this.emitSubagentEvent(run.sessionId, { type: 'run_snapshot', run })
    this.emitSubagentEvent(run.sessionId, { type: 'event', event })
  }
}

export {
  type AutoClassifierResolver,
  type DesktopSessions,
  type SessionExecutionModesPatch,
  SessionHost,
  type SessionHostOptions
}
