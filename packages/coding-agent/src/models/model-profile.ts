import {
  type ChatProvider,
  type ChatProviderConfiguration,
  type ModelReasoningCapabilities,
  resolveThinkingSelection
} from '@mico/ai-providers'
import type { ExecutionProfileSnapshot } from '../contracts'
import { DEFAULT_COMPACTION_RESERVE_TOKENS } from '../context/compaction/cut-point'
import { ModelSelectionError, type ModelSelection } from './model-selection'
import type { SessionProfileStore } from '../session/session-store'

interface SessionModels {
  resolveForSession(profile: ExecutionProfileSnapshot | null): ModelSelection
  resolveForProfile(profile: ExecutionProfileSnapshot): ModelSelection
  getCapabilities(modelEntryId?: string): Promise<ModelReasoningCapabilities | null>
  getChatConfigurationForModelEntry(modelEntryId: string): ChatProviderConfiguration | null
  toProfile(
    configuration: ChatProviderConfiguration,
    modelEntryId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): ExecutionProfileSnapshot
}

type SessionModelProfileDependencies = {
  models: SessionModels
  runtime: SessionProfileStore
}

/** Owns session profile persistence; model selection and configuration identity belong to Models. */
class SessionModelProfile {
  constructor(private readonly dependencies: SessionModelProfileDependencies) {}

  resolveForSession(sessionId: string): ModelSelection {
    return this.dependencies.models.resolveForSession(
      this.dependencies.runtime.getDefaultProfile(sessionId)
    )
  }

  resolveForProfile(profile: ExecutionProfileSnapshot): ModelSelection {
    return this.dependencies.models.resolveForProfile(profile)
  }

  getCapabilities(sessionId?: string): Promise<ModelReasoningCapabilities | null> {
    const modelEntryId = sessionId
      ? this.dependencies.runtime.getDefaultProfile(sessionId)?.modelEntryId
      : undefined
    return this.dependencies.models.getCapabilities(modelEntryId)
  }

  toProfile(
    configuration: ChatProviderConfiguration,
    modelEntryId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): ExecutionProfileSnapshot {
    return this.dependencies.models.toProfile(configuration, modelEntryId, thinkingEffort)
  }

  getStoredProfile(sessionId: string): ExecutionProfileSnapshot | null {
    return this.dependencies.runtime.getDefaultProfile(sessionId)
  }

  acceptSessionProfile(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): void {
    this.dependencies.runtime.updateDefaultProfileIfCurrent(sessionId, expected, profile)
  }

  persistSessionProfile(sessionId: string, profile: ExecutionProfileSnapshot): void {
    this.dependencies.runtime.updateDefaultProfile(sessionId, profile)
  }

  updateSessionThinkingEffort(
    sessionId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): void {
    const profile = this.dependencies.runtime.getDefaultProfile(sessionId)
    if (!profile)
      throw new ModelSelectionError('Select an enabled model for this session before chatting.')
    const configuration = this.dependencies.models.getChatConfigurationForModelEntry(
      profile.modelEntryId
    )
    if (!configuration) throw new ModelSelectionError()
    this.persistSessionProfile(
      sessionId,
      this.toProfile(configuration, profile.modelEntryId, thinkingEffort)
    )
  }

  updateSessionModelEntry(sessionId: string, modelEntryId: string): void {
    const configuration = this.dependencies.models.getChatConfigurationForModelEntry(modelEntryId)
    if (!configuration) throw new ModelSelectionError()
    const thinkingEffort =
      this.dependencies.runtime.getDefaultProfile(sessionId)?.thinkingEffort ?? 'default'
    this.persistSessionProfile(
      sessionId,
      this.toProfile(configuration, modelEntryId, thinkingEffort)
    )
  }
}

async function resolveEffectiveThinkingEffort(
  provider: ChatProvider,
  requestedThinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
): Promise<ExecutionProfileSnapshot['thinkingEffort']> {
  try {
    return resolveThinkingSelection(requestedThinkingEffort, await provider.getModelCapabilities())
  } catch {
    return 'default'
  }
}

/** Reserve a quarter of smaller windows when a model has no explicit output limit. */
function modelInputBudget(configuration: ChatProviderConfiguration): number | undefined {
  const { contextWindow, maxTokens } = configuration.parameters ?? {}
  if (contextWindow === undefined) return undefined
  const reserve =
    maxTokens ?? Math.min(DEFAULT_COMPACTION_RESERVE_TOKENS, Math.ceil(contextWindow / 4))
  return Math.max(1, contextWindow - reserve)
}

export { modelInputBudget, resolveEffectiveThinkingEffort, SessionModelProfile }
export type { SessionModels }
