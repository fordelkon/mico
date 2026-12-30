/**
 * `@mico/coding-agent` — The minimal 6-concept agent harness kernel:
 *   1. `createSession` / `AgentSession`
 *   2. `SessionStore` (7-method port + `createMemorySessionStore` / `createJsonlSessionStore`)
 *   3. `defineTool` / `KernelToolRegistry` (3-stage pipeline + 4 core tools)
 *   4. `PolicyGate` (`resolvePolicyGate` / `composePolicyGate`)
 *   5. `KernelContextPipeline` (prefix-immutable Ring 1 + safe cut-point compaction)
 *   6. `definePlugin` / `defineStateKey` / `adaptLegacyExtension` (`AgentPlugin` + typed session state)
 */
export { KernelContextPipeline } from './context'
export {
  adaptLegacyExtension,
  definePlugin,
  defineStateKey,
  PluginHost,
  SessionStateBag
} from './plugin'
export {
  AUTO_APPROVE_POLICY,
  composePolicyGate,
  DENY_ALL_POLICY,
  resolvePolicyGate
} from './policy'
export { createSession } from './session'
export {
  createJsonlSessionStore,
  createMemorySessionStore,
  type MemorySessionStoreOptions
} from './store'
export {
  createCoreWorkspaceTools,
  defineTool,
  KernelToolRegistry,
  type KernelToolRegistryOptions
} from './tools'
export type {
  AfterCompactEvent,
  AfterStepDecision,
  AfterStepEvent,
  AfterToolResultEvent,
  AfterToolResultPatch,
  AfterTurnEvent,
  AgentPlugin,
  ApprovalPolicyPreset,
  BeforeCompactDecision,
  BeforeCompactEvent,
  BeforeStepEvent,
  BeforeStepPatch,
  BeforeToolCallDecision,
  BeforeToolCallEvent,
  BeforeTurnEvent,
  BeginCompactionInput,
  BeginTurnInput,
  BranchEvent,
  CompactionHandle,
  CoreToolPreset,
  CreateSessionOptions,
  KernelAgentSession,
  KernelAgentSession as Session,
  KernelCompactionResult,
  KernelCompactOptions,
  KernelContextOptions,
  KernelLimits,
  KernelPromptOptions,
  KernelPromptResult,
  KernelSessionEntry,
  KernelSessionStore,
  KernelSessionStore as SessionStore,
  KernelToolOptions,
  KernelUserMessage,
  KernelWorkspaceCheckpoint,
  PluginAPI,
  PluginContext,
  PluginErrorEvent,
  PolicyAuthorizationContext,
  PolicyAuthorizationRequest,
  PolicyDecision,
  PolicyGate,
  PolicyWrapper,
  ProviderResolver,
  SessionEvent,
  SessionSnapshot,
  SessionTreeView,
  StateKey,
  TurnHandle,
  TurnSteeringPort
} from './types'
export type { ToolOperation } from '../ports/tool-contract'
export type { WorkspaceOperations } from '../tools/operations/types'
