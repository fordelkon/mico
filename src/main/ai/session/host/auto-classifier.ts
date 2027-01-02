import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Models } from '@main/ai/models'
import type { ChatProvider, ChatProviderConfiguration } from '@mico/ai-providers'
import {
  type AutoClassifierPolicyRules,
  type AutoClassifierSandboxContext,
  type AutoPermissionClassifier,
  type ClassifierToolHistoryEntry,
  type CodingAgent,
  type CodingAgentOptions,
  createAutoPermissionClassifier,
  redactSecrets,
  type resolveSandboxPosture,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import { type ApprovalMode, sliceUtf16Safe, usesAutomaticReview } from '@mico/protocol'
import type { AgentSettings, AutoClassifySettings } from '@shared/ipc/schemas/agent-settings'
import * as z from 'zod'
import type { SessionMeta, SqliteSessionStore } from '../store/sqlite-session-store'

type AutoClassifierResolver = (
  sessionId: string,
  ownerId: string,
  config: AutoClassifySettings
) => ToolPermissionOptions['classifyPermission'] | undefined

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

function sanitizeTargetFragment(value: string, maxChars = MAX_HISTORY_TARGET_CHARS): string {
  const collapsed = redactSecrets(value).text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${sliceUtf16Safe(collapsed, Math.max(0, maxChars - 1)).trimEnd()}…`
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

interface AutoClassifierControllerDeps {
  readonly runtime: Pick<
    SqliteSessionStore,
    | 'activeBranchId'
    | 'authorizationLedger'
    | 'blobs'
    | 'getDefaultProfile'
    | 'getSessionMeta'
    | 'retainedIntents'
  >
  readonly agent: Pick<CodingAgent, 'getActiveTurnProvider' | 'getActiveTurnTelemetry'>
  readonly models: Pick<
    CodingAgentOptions['models'],
    'getChatConfigurationForModelEntry' | 'resolveForSession'
  >
  readonly getAgentSettings: () => AgentSettings
  readonly hasCustomAgentSettings: boolean
  readonly isReadonlySession: (sessionId: string) => boolean
  readonly resolveSandboxPosture: (
    sessionId: string,
    settings: AgentSettings,
    sessionMeta: SessionMeta | null
  ) => ReturnType<typeof resolveSandboxPosture>
  readonly resolveBackgroundModel?: Models['resolveBackgroundModel']
  readonly resolveFastModel?: Models['resolveFastModel']
  readonly resolveAutoClassifier?: AutoClassifierResolver
}

/**
 * Owns per-session auto-permission classifier caching, sandbox/policy/intent
 * context assembly, and redacted tool history projection for automatic review.
 */
class AutoClassifierController {
  private readonly defaultAutoClassifiers = new Map<
    string,
    { readonly key: string; readonly instance: AutoPermissionClassifier }
  >()
  private readonly toolTargetSummaryCache = new Map<string, string | null>()

  constructor(private readonly deps: AutoClassifierControllerDeps) {}

  resolve(
    sessionId: string,
    ownerId: string,
    config: AutoClassifySettings,
    approvalMode: ApprovalMode
  ): ToolPermissionOptions['classifyPermission'] | undefined {
    if (
      ownerId === 'scheduler' ||
      this.deps.isReadonlySession(sessionId) ||
      !usesAutomaticReview(approvalMode)
    ) {
      return undefined
    }
    if (this.deps.resolveAutoClassifier) {
      return this.deps.resolveAutoClassifier(sessionId, ownerId, config)
    }
    const modelEntryId = config.model
    const stage1ModelEntryId = config.stage1Model
    const branchId = this.deps.runtime.activeBranchId(sessionId)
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
      return existing.instance
    }
    if (existing) {
      existing.instance.dispose()
      this.defaultAutoClassifiers.delete(sessionId)
    }
    const resolveBg = this.deps.resolveBackgroundModel
    const resolveFast = this.deps.resolveFastModel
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
        return this.deps.agent.getActiveTurnProvider(sessionId)
      },
      getContext: () => {
        if (branchId !== this.deps.runtime.activeBranchId(sessionId)) {
          throw new Error('The conversation branch changed. Review this tool request manually.')
        }
        const retained = this.deps.runtime.retainedIntents.list(sessionId)
        if (!retained.integrityValid) {
          throw new Error(
            'Retained user intent integrity verification failed; escalating permission decision.'
          )
        }
        const settings = this.deps.getAgentSettings()
        const sessionMeta = this.deps.runtime.getSessionMeta(sessionId)
        const posture = this.deps.resolveSandboxPosture(sessionId, settings, sessionMeta)
        const sandboxContext: AutoClassifierSandboxContext = {
          inWorktree: posture.inWorktree,
          denyNetwork: posture.networkPolicy === 'deny',
          sandboxActive: posture.engine !== 'none' && posture.mode !== 'full-access',
          sandboxMode: posture.mode,
          networkPolicy: posture.networkPolicy,
          allowlistDomains: [...posture.allowlistDomains]
        }
        const liveRules = this.deps.hasCustomAgentSettings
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
      getTelemetry: () => this.deps.agent.getActiveTurnTelemetry(sessionId),
      timeoutMs: config.timeoutMs,
      circuitBreaker: {
        maxConsecutiveDenials: config.maxConsecutiveDenials,
        maxWindowDenials: config.maxWindowDenials
      }
    })
    this.defaultAutoClassifiers.set(sessionId, { key: cacheKey, instance })
    return instance
  }

  resetOnHumanConfirmation(sessionId: string): void {
    this.defaultAutoClassifiers.get(sessionId)?.instance.breaker.resetOnHumanConfirmation()
  }

  onTurnAccepted(sessionId: string, isRetry: boolean): void {
    if (!isRetry) {
      this.defaultAutoClassifiers.get(sessionId)?.instance.breaker.onTurnStart()
    }
  }

  clearSession(sessionId: string): void {
    const cached = this.defaultAutoClassifiers.get(sessionId)
    if (cached) {
      cached.instance.dispose()
      this.defaultAutoClassifiers.delete(sessionId)
    }
  }

  dispose(): void {
    this.toolTargetSummaryCache.clear()
    for (const cached of this.defaultAutoClassifiers.values()) {
      cached.instance.dispose()
    }
    this.defaultAutoClassifiers.clear()
  }

  private resolveBackgroundConfiguration(
    modelEntryId: string
  ): ChatProviderConfiguration | undefined {
    const resolveBg = this.deps.resolveBackgroundModel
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
      const storedProfile = this.deps.runtime.getDefaultProfile(sessionId)
      if (storedProfile) {
        return (
          this.deps.models.getChatConfigurationForModelEntry(storedProfile.modelEntryId) ??
          undefined
        )
      }
      return this.deps.models.resolveForSession(null).configuration
    } catch {
      return undefined
    }
  }

  private listEnrichedToolHistory(sessionId: string): ClassifierToolHistoryEntry[] {
    const rows = this.deps.runtime.authorizationLedger.listEnrichedVisibleDecisions(sessionId)
    return rows.map((row) => {
      let targetSummary: string | null = null
      if (row.argsBlobDigest) {
        const summaryKey = `${row.toolName}\0${row.argsBlobDigest}`
        if (this.toolTargetSummaryCache.has(summaryKey)) {
          targetSummary = this.toolTargetSummaryCache.get(summaryKey) ?? null
        } else {
          let argsText: string | null
          try {
            argsText = this.deps.runtime.blobs.getText(row.argsBlobDigest) ?? null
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
}

export type { AutoClassifierControllerDeps, AutoClassifierResolver }
export { AutoClassifierController, detectGitWorktree, toClassifierProvider }
