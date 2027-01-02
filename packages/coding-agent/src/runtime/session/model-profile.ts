import {
  type ChatProvider,
  type ChatProviderConfiguration,
  type ModelReasoningCapabilities,
  resolveThinkingSelection
} from '@mico/ai-providers'
import { type ExecutionProfileSnapshot, resolveModelInputLimit } from '@mico/protocol'
import type { SessionProfileStore } from '../../ports/session-store'

/** The provider and connection configuration selected for one model step. */
type ModelSelection = {
  provider: ChatProvider
  configuration: ChatProviderConfiguration
  modelEntryId: string
}

/** No enabled model backs the requested profile or the global selection. */
class ModelSelectionError extends Error {
  constructor(message = 'Select an enabled model in Settings before chatting.') {
    super(message)
    this.name = 'ModelSelectionError'
  }
}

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
    return this.dependencies.models.resolveForSession(this.getStoredProfile(sessionId))
  }

  resolveForProfile(profile: ExecutionProfileSnapshot): ModelSelection {
    return this.dependencies.models.resolveForProfile(profile)
  }

  getCapabilities(sessionId?: string): Promise<ModelReasoningCapabilities | null> {
    const modelEntryId = sessionId ? this.getStoredProfile(sessionId)?.modelEntryId : undefined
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

  updateSessionThinkingEffort(
    sessionId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): void {
    const profile = this.getStoredProfile(sessionId)
    if (!profile)
      throw new ModelSelectionError('Select an enabled model for this session before chatting.')
    this.#updateProfile(sessionId, profile.modelEntryId, thinkingEffort)
  }

  updateSessionModelEntry(sessionId: string, modelEntryId: string): void {
    this.#updateProfile(sessionId, modelEntryId)
  }

  #updateProfile(
    sessionId: string,
    modelEntryId: string,
    thinkingEffort?: ExecutionProfileSnapshot['thinkingEffort']
  ): void {
    const configuration = this.dependencies.models.getChatConfigurationForModelEntry(modelEntryId)
    if (!configuration) throw new ModelSelectionError()
    const effort = thinkingEffort ?? this.getStoredProfile(sessionId)?.thinkingEffort ?? 'default'
    this.dependencies.runtime.updateDefaultProfile(
      sessionId,
      this.toProfile(configuration, modelEntryId, effort)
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
  return resolveModelInputLimit(contextWindow, maxTokens)
}

export {
  modelInputBudget,
  ModelSelectionError,
  resolveEffectiveThinkingEffort,
  SessionModelProfile
}
export type { ModelSelection, SessionModels }
