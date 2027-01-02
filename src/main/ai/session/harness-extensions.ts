import { createHash } from 'node:crypto'
import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'
import {
  createExtensionRunner,
  createFrontierHarnessExtensions,
  type ExtensionRunner,
  type FrontierHarnessExtensionOptions
} from '@mico/coding-agent'
import type { AgentSettings } from '@shared/ipc/schemas/agent-settings'

const MAX_CACHED_RUNNERS = 8

type HarnessRunnerKey = {
  harness: AgentSettings['harness']
  deniedReadPaths: readonly string[]
  maxMinutes: number
  maxSteps: number
}

interface HarnessExtensionCacheOptions {
  deniedReadPaths?: readonly string[]
  resolveSpecCriticProvider: (
    modelEntryId: string | null,
    sessionId: string
  ) => ChatProvider | undefined
  resolveSpecCriticTelemetry?: (sessionId: string) => TelemetryContext | undefined
}

/**
 * Caches ExtensionRunner instances keyed by normalized harness settings so
 * `local-context-snapshot` preserves its per-session workspace snapshot map
 * across turns (protecting cross-turn KV prompt cache hits).
 */
class HarnessExtensionCache {
  private readonly runners = new Map<string, Promise<ExtensionRunner>>()

  constructor(private readonly options: HarnessExtensionCacheOptions) {}

  getRunner(settings: AgentSettings): Promise<ExtensionRunner> | undefined {
    const { harness, maxMinutes, maxSteps } = settings
    const anyEnabled =
      harness.localContextSnapshot ||
      harness.editFeedback ||
      harness.verificationGate.enabled ||
      harness.reasoningSandwich.enabled ||
      harness.specCritic.enabled
    if (!anyEnabled) return undefined

    const deniedReadPaths = [
      ...(this.options.deniedReadPaths ?? []),
      ...settings.sandbox.deniedReadPaths
    ]
    const keyPayload: HarnessRunnerKey = { harness, maxMinutes, maxSteps, deniedReadPaths }
    const key = createHash('sha256').update(JSON.stringify(keyPayload)).digest('hex')
    const existing = this.runners.get(key)
    if (existing) {
      this.runners.delete(key)
      this.runners.set(key, existing)
      return existing
    }

    const vg = harness.verificationGate
    const rs = harness.reasoningSandwich
    const sc = harness.specCritic
    const frontierOptions: FrontierHarnessExtensionOptions = {
      // A host Git subprocess cannot enforce the active turn's sandbox policy.
      localContext: harness.localContextSnapshot
        ? { includeGitStatus: false, deniedReadPaths }
        : false,
      editFeedback: harness.editFeedback ? {} : false,
      verificationGate: vg.enabled
        ? {
            maxUnverifiedNudges: vg.maxUnverifiedNudges,
            detectAntiCheat: vg.detectAntiCheat,
            maxAntiCheatBlocks: vg.maxAntiCheatBlocks,
            verifyCitations: vg.verifyCitations,
            requireSpecAudit: vg.requireSpecAudit,
            stallRepeatThreshold: vg.stallRepeatThreshold,
            detectOscillation: vg.detectOscillation,
            readDriftThreshold: vg.readDriftThreshold,
            budgetMs: maxMinutes > 0 ? maxMinutes * 60_000 : undefined
          }
        : false,
      reasoningSandwich: rs.enabled
        ? {
            planningEffort: rs.planningEffort,
            implementationEffort: rs.implementationEffort,
            verificationEffort: rs.verificationEffort,
            planningSteps: rs.planningSteps,
            escalationEffort: rs.escalationEffort,
            escalateAfterVerifyFailures:
              rs.escalateAfterVerifyFailures === 0 ? false : rs.escalateAfterVerifyFailures,
            allowBudgetMode: rs.allowBudgetMode
          }
        : false,
      specCritic: sc.enabled
        ? {
            resolveProvider: (sessionId) =>
              this.options.resolveSpecCriticProvider(sc.model, sessionId),
            resolveTelemetry: this.options.resolveSpecCriticTelemetry,
            thinkingEffort: sc.thinkingEffort,
            preferDiff: sc.preferDiff,
            criticTimeoutMs: sc.criticTimeoutSeconds * 1_000,
            budgetMs: maxMinutes > 0 ? maxMinutes * 60_000 : undefined,
            maxSteps: maxSteps > 0 ? maxSteps : undefined
          }
        : false
    }

    const extensions = createFrontierHarnessExtensions(frontierOptions)
    if (extensions.length === 0) return undefined
    const pending = createExtensionRunner(
      extensions,
      sc.enabled
        ? { hookTimeoutMs: Math.max(10_000, sc.criticTimeoutSeconds * 1_000 + 5_000) }
        : undefined
    )
    if (this.runners.size >= MAX_CACHED_RUNNERS) {
      const oldest = this.runners.keys().next().value
      if (oldest !== undefined) this.runners.delete(oldest)
    }
    this.runners.set(key, pending)
    return pending
  }

  clear(): void {
    this.runners.clear()
  }
}

export { HarnessExtensionCache, type HarnessExtensionCacheOptions }
