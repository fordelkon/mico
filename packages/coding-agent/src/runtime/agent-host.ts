import { randomUUID } from 'node:crypto'
import {
  type AgentEvent,
  type AgentStep,
  type AggregatedUsage,
  addProviderUsage,
  emptyAggregatedUsage,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  type ChatUserMessage,
  type ContextMeasurement,
  type ExecutionProfileSnapshot,
  type ApprovalMode,
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  type SteeringReceipt,
  type SubagentStreamEvent,
  type TurnStartRequest,
  type TurnStreamEvent
} from '@mico/protocol'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import type { JsonlSessionStore } from '../session/jsonl-session-store'
import { InMemorySessionStore } from '../session/memory-session-store'
import type { BranchOptions, SessionTree } from '../session/session-tree'
import type {
  McpAnnotationGate,
  McpToolAnnotationLookup,
  SetActiveToolsOptions,
  ToolCallPredicate
} from '../tools/active-tools'
import { type WorkspaceSnapshotRecord, WorkspaceSnapshotStore } from '../workspace/snapshot'
import {
  CodingAgent,
  type CodingAgentOptions,
  type SubagentControlRequest,
  type SubagentControlResult
} from './coding-agent'
import {
  type CompactionAcceptedDetails,
  type CompactionFailureReason,
  CompactionRefused,
  type SessionCompactionOutcome
} from './compaction/compactor'
import type { SessionTitleUpdate } from './title-generator'

const MAX_WORKSPACE_CHECKPOINTS = 16
const DEFAULT_HOST_OWNER_ID = 'agent-host'

class CompactionFailedError extends Error {
  readonly kind: `compaction_${CompactionFailureReason}`
  readonly reason: CompactionFailureReason

  constructor(message: string, reason: CompactionFailureReason = 'failed') {
    super(message)
    this.name = 'CompactionFailedError'
    this.reason = reason
    this.kind = `compaction_${reason}`
  }
}

type AgentHostCommand =
  | {
      readonly type: 'turn.start'
      readonly sessionId: string
      readonly requestId?: string
      readonly ownerId?: string
      readonly text?: string
      readonly userMessage?: ChatUserMessage
      readonly approvalMode?: ApprovalMode
      readonly thinkingEffort?: ThinkingSelection
      readonly validateResponse?: (text: string) => string | null
    }
  | {
      readonly type: 'turn.steer'
      readonly sessionId: string
      readonly requestId: string
      readonly ownerId?: string
      readonly id?: string
      readonly text: string
    }
  | {
      readonly type: 'turn.abort'
      readonly sessionId?: string
      readonly requestId: string
      readonly ownerId?: string
    }
  | {
      readonly type: 'session.compact'
      readonly sessionId: string
      readonly customInstructions?: string
      readonly keepRecentTokens?: number
      readonly signal?: AbortSignal
    }
  | {
      readonly type: 'session.cancel_compact'
      readonly sessionId: string
    }
  | {
      readonly type: 'session.set_active_tools'
      readonly sessionId: string
      readonly names: readonly string[]
      readonly options?: SetActiveToolsOptions
    }
  | {
      readonly type: 'session.set_tool_predicate'
      readonly sessionId: string
      readonly predicate: ToolCallPredicate | null
      readonly notice?: string
    }
  | {
      readonly type: 'session.set_mcp_gate'
      readonly sessionId: string
      readonly gate: McpAnnotationGate | null
      readonly lookup?: McpToolAnnotationLookup
    }
  | {
      readonly type: 'session.set_model'
      readonly sessionId: string
      readonly modelEntryId: string
    }
  | {
      readonly type: 'session.set_thinking'
      readonly sessionId: string
      readonly thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
    }
  | ({
      readonly type: 'subagent.control'
    } & SubagentControlRequest)

type AgentHostSubmitResult =
  | { readonly type: 'turn.started'; readonly sessionId: string; readonly requestId: string }
  | { readonly type: 'turn.steered'; readonly receipt: SteeringReceipt }
  | { readonly type: 'turn.aborted'; readonly requestId: string }
  | { readonly type: 'session.compacted'; readonly outcome: SessionCompactionOutcome }
  | { readonly type: 'session.compact_cancelled'; readonly sessionId: string }
  | { readonly type: 'subagent.controlled'; readonly outcome: SubagentControlResult }
  | { readonly type: 'ok' }

type AgentHostEvent =
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'turn.stream'
      readonly sessionId: string
      readonly requestId: string
      readonly event: TurnStreamEvent
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'turn.agent_event'
      readonly sessionId: string
      readonly requestId: string
      readonly event: AgentEvent
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'subagent.event'
      readonly sessionId: string
      readonly event: SubagentStreamEvent
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'turn.title_updated'
      readonly sessionId: string
      readonly update: SessionTitleUpdate
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'session.compacted'
      readonly sessionId: string
      readonly outcome: SessionCompactionOutcome
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'host.shutdown_started'
    }
  | {
      readonly seq: number
      readonly timestamp: number
      readonly type: 'host.disposed'
    }

interface AgentSessionPromptOptions {
  signal?: AbortSignal
  approvalMode?: ApprovalMode
  thinkingEffort?: ThinkingSelection
  validateResponse?: (text: string) => string | null
}

interface AgentSessionTurnResult {
  text: string
  steps: AgentStep[]
  toolTraces: ToolExecutionTrace[]
  messages: ChatProviderMessage[]
  usage: AggregatedUsage
  events: AgentEvent[]
  aborted: boolean
}

interface AgentSessionCompactOptions {
  customInstructions?: string
  keepRecentTokens?: number
  signal?: AbortSignal
}

interface AgentSessionCompactionResult {
  compacted: boolean
  summary?: string
  tokensBefore: number
  readFiles: string[]
  modifiedFiles: string[]
  pinnedConstraints?: string[]
}

interface WorkspaceCheckpoint {
  readonly id: string
  readonly label?: string
  readonly leafId: string | null
  readonly createdAt: number
  readonly fileCount: number
  readonly backend?: 'shadow-git' | 'memory'
}

interface StoredWorkspaceCheckpoint {
  readonly meta: WorkspaceCheckpoint
  readonly snapshot: WorkspaceSnapshotRecord | null
}

interface OpenAgentSessionOptions {
  sessionId?: string
  cwd?: string | null
  projectId?: string | null
  title?: string
  tree?: SessionTree
  jsonlStore?: JsonlSessionStore
  approvalMode?: ApprovalMode
  thinkingEffort?: ThinkingSelection
  initialToolNames?: readonly string[]
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
  /** When true, disposing this session also shuts down and disposes the backing host. */
  ownsHost?: boolean
}

interface AgentSession {
  readonly sessionId: string
  prompt(text: string, options?: AgentSessionPromptOptions): Promise<AgentSessionTurnResult>
  steer(text: string): void
  followUp(text: string): void
  abort(): void
  waitForIdle(): Promise<void>
  reset(): void
  compact(options?: AgentSessionCompactOptions): Promise<AgentSessionCompactionResult>
  branch(targetId: string | null, options?: BranchOptions): void
  label(entryId: string, label: string): Promise<void>
  getTree(): SessionTree
  getMessages(): readonly ChatProviderMessage[]
  getTotalUsage(): AggregatedUsage
  checkpointWorkspace(label?: string): Promise<WorkspaceCheckpoint>
  rewindWorkspace(checkpointId: string, options?: BranchOptions): Promise<void>
  setActiveTools(names: readonly string[], options?: SetActiveToolsOptions): void
  getActiveTools(): readonly string[]
  setToolCallPredicate(predicate: ToolCallPredicate | null, notice?: string): void
  setMcpAnnotationGate(gate: McpAnnotationGate | null, lookup?: McpToolAnnotationLookup): void
  getMcpAnnotationGate(): McpAnnotationGate | null
  subscribe(listener: (event: AgentEvent) => void): () => void
  dispose(): Promise<void>
}

type AgentHostOptions =
  | {
      readonly agent: CodingAgent
      readonly store?: InMemorySessionStore
      readonly ownerId?: string
      readonly createId?: () => string
      readonly now?: () => number
    }
  | (Omit<CodingAgentOptions, 'runtime'> & {
      readonly runtime?: CodingAgentOptions['runtime']
      readonly store?: InMemorySessionStore
      readonly ownerId?: string
      readonly createId?: () => string
      readonly now?: () => number
    })

interface AgentHost {
  readonly agent: CodingAgent
  submit(command: AgentHostCommand): Promise<AgentHostSubmitResult>
  subscribe(listener: (event: AgentHostEvent) => void): () => void
  openSession(options?: OpenAgentSessionOptions): Promise<AgentSession>
  beginShutdown(): void
  drain(timeoutMs?: number): Promise<void>
  dispose(): Promise<void>
}

function extractStepText(step: AgentStep): string {
  return step.assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function hasExplicitAgent(options: AgentHostOptions): options is {
  readonly agent: CodingAgent
  readonly store?: InMemorySessionStore
  readonly ownerId?: string
  readonly createId?: () => string
  readonly now?: () => number
} {
  return 'agent' in options && options.agent !== undefined
}

/**
 * Creates a Codex-style in-process bidirectional protocol host wrapping ONE unified
 * `CodingAgent` instance with monotonic event sequencing and ergonomic `AgentSession` handles.
 */
function createAgentHost(options: AgentHostOptions): AgentHost {
  const createId = options.createId ?? randomUUID
  const now = options.now ?? (() => Date.now())
  const defaultOwnerId = options.ownerId ?? DEFAULT_HOST_OWNER_ID

  const listeners = new Set<(event: AgentHostEvent) => void>()
  const sessionEventListeners = new Map<string, Set<(event: AgentEvent) => void>>()
  const openedSessions = new Set<AgentSession>()
  let seq = 0
  let disposed = false

  const emitHostEvent = (event: AgentHostEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // Subscriber errors must never disrupt host execution.
      }
    }
  }

  const nextSeq = (): number => {
    seq += 1
    return seq
  }

  const emitSessionAgentEvent = (sessionId: string, event: AgentEvent): void => {
    const bucket = sessionEventListeners.get(sessionId)
    if (!bucket) return
    for (const listener of bucket) {
      try {
        listener(event)
      } catch {
        // Subscriber errors must never disrupt turn execution.
      }
    }
  }

  let memoryStore: InMemorySessionStore | undefined
  let agent: CodingAgent

  if (hasExplicitAgent(options)) {
    agent = options.agent
    memoryStore = options.store
  } else {
    const {
      runtime,
      store,
      ownerId: _ownerId,
      createId: _createId,
      now: _now,
      onAgentEvent: upstreamOnAgentEvent,
      ...agentOptions
    } = options
    memoryStore =
      store ??
      (runtime instanceof InMemorySessionStore
        ? runtime
        : runtime === undefined
          ? new InMemorySessionStore({ createId, now })
          : undefined)
    const effectiveRuntime = runtime ?? memoryStore
    if (!effectiveRuntime) {
      throw new Error('AgentHost requires a SessionStore runtime.')
    }
    agent = new CodingAgent({
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      ...agentOptions,
      runtime: effectiveRuntime,
      onAgentEvent: (sessionId, requestId, event) => {
        upstreamOnAgentEvent?.(sessionId, requestId, event)
        emitSessionAgentEvent(sessionId, event)
        emitHostEvent({
          seq: nextSeq(),
          timestamp: now(),
          type: 'turn.agent_event',
          sessionId,
          requestId,
          event
        })
      }
    })
  }

  const unsubscribeSubagentEvents = agent.subscribeSubagentEvents((sessionId, event) => {
    emitHostEvent({
      seq: nextSeq(),
      timestamp: now(),
      type: 'subagent.event',
      sessionId,
      event
    })
  })

  const ensureMemoryStore = (): InMemorySessionStore => {
    if (!memoryStore) {
      throw new Error(
        'openSession requires an InMemorySessionStore-backed AgentHost (pass `store` or construct via createAgentHost without a custom external runtime).'
      )
    }
    return memoryStore
  }

  const assertNotDisposed = (): void => {
    if (disposed) {
      throw new Error('AgentHost has been disposed.')
    }
  }

  const host: AgentHost = {
    agent,

    subscribe(listener: (event: AgentHostEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async submit(command: AgentHostCommand): Promise<AgentHostSubmitResult> {
      assertNotDisposed()
      switch (command.type) {
        case 'turn.start': {
          const ownerId = command.ownerId ?? defaultOwnerId
          const requestId = command.requestId ?? createId()
          const userMessage: ChatUserMessage = command.userMessage ?? {
            role: 'user',
            parts: [{ type: 'text', text: command.text ?? '' }]
          }
          const request: TurnStartRequest = {
            sessionId: command.sessionId,
            requestId,
            userMessage
          }
          if (command.approvalMode !== undefined) {
            request.approvalMode = command.approvalMode
          }
          if (command.thinkingEffort !== undefined) {
            request.thinkingEffort = command.thinkingEffort
          }
          agent.startTurn(
            { ownerId, request },
            (event) => {
              emitHostEvent({
                seq: nextSeq(),
                timestamp: now(),
                type: 'turn.stream',
                sessionId: command.sessionId,
                requestId,
                event
              })
            },
            (update) => {
              emitHostEvent({
                seq: nextSeq(),
                timestamp: now(),
                type: 'turn.title_updated',
                sessionId: command.sessionId,
                update
              })
            },
            command.validateResponse ? { validateResponse: command.validateResponse } : undefined
          )
          return { type: 'turn.started', sessionId: command.sessionId, requestId }
        }

        case 'turn.steer': {
          const receipt = agent.steerTurn({
            ownerId: command.ownerId ?? defaultOwnerId,
            request: {
              sessionId: command.sessionId,
              requestId: command.requestId,
              id: command.id ?? createId(),
              text: command.text
            }
          })
          return { type: 'turn.steered', receipt }
        }

        case 'turn.abort': {
          await agent.abortTurn({
            ownerId: command.ownerId ?? defaultOwnerId,
            requestId: command.requestId
          })
          return { type: 'turn.aborted', requestId: command.requestId }
        }

        case 'session.compact': {
          const outcome = await agent.compact(command.sessionId, {
            trigger: 'manual',
            customInstructions: command.customInstructions,
            keepRecentTokens: command.keepRecentTokens,
            signal: command.signal
          })
          emitHostEvent({
            seq: nextSeq(),
            timestamp: now(),
            type: 'session.compacted',
            sessionId: command.sessionId,
            outcome
          })
          return { type: 'session.compacted', outcome }
        }

        case 'session.cancel_compact': {
          await agent.cancelCompaction(command.sessionId)
          return { type: 'session.compact_cancelled', sessionId: command.sessionId }
        }

        case 'session.set_active_tools': {
          agent.setActiveTools(command.sessionId, command.names, command.options)
          return { type: 'ok' }
        }

        case 'session.set_tool_predicate': {
          agent.setToolCallPredicate(command.sessionId, command.predicate, command.notice)
          return { type: 'ok' }
        }

        case 'session.set_mcp_gate': {
          agent.setMcpAnnotationGate(command.sessionId, command.gate, command.lookup)
          return { type: 'ok' }
        }

        case 'session.set_model': {
          agent.setSessionModelEntry(command.sessionId, command.modelEntryId)
          return { type: 'ok' }
        }

        case 'session.set_thinking': {
          agent.setSessionThinkingEffort(command.sessionId, command.thinkingEffort)
          return { type: 'ok' }
        }

        case 'subagent.control': {
          const { type: _type, ...controlRequest } = command
          const outcome = await agent.controlSubagent(controlRequest)
          return { type: 'subagent.controlled', outcome }
        }
      }
    },

    async openSession(sessionOptions: OpenAgentSessionOptions = {}): Promise<AgentSession> {
      assertNotDisposed()
      const store = ensureMemoryStore()
      const fixedSessionId = sessionOptions.sessionId !== undefined
      const cwd = sessionOptions.cwd ?? null
      const created = store.createSession({
        id: sessionOptions.sessionId,
        cwd,
        projectId: sessionOptions.projectId ?? (cwd ? 'workspace' : null),
        title: sessionOptions.title,
        tree: sessionOptions.tree,
        jsonlStore: sessionOptions.jsonlStore
      })

      let currentSessionId = created.id
      const initialToolNames = sessionOptions.initialToolNames
        ? [...sessionOptions.initialToolNames]
        : []
      const defaultApprovalMode = sessionOptions.approvalMode
      const defaultThinkingEffort = sessionOptions.thinkingEffort
      const ownsHost = sessionOptions.ownsHost === true

      const snapshotStore = cwd
        ? new WorkspaceSnapshotStore(
            cwd,
            sessionOptions.jsonlStore
              ? { excludedPaths: [sessionOptions.jsonlStore.filePath] }
              : undefined
          )
        : null
      const checkpoints = new Map<string, StoredWorkspaceCheckpoint>()

      let sessionDisposed = false
      let totalUsage = emptyAggregatedUsage()
      let stepMeasurementCount = 0
      let activeTurnPromise: Promise<void> | null = null
      let activeRequestId: string | null = null
      let steeringReady = false
      let abortRequested = false
      const queuedSteering: string[] = []
      const queuedFollowUps: string[] = []
      const localListeners = new Set<(event: AgentEvent) => void>()

      const attachSessionListenerBucket = (sid: string): void => {
        sessionEventListeners.set(sid, localListeners)
      }
      attachSessionListenerBucket(currentSessionId)

      const assertSessionOpen = (): void => {
        if (sessionDisposed || disposed) {
          throw new Error('AgentSession has been disposed.')
        }
      }

      const assertIdle = (operation: string): void => {
        if (activeTurnPromise !== null || agent.isSessionActive(currentSessionId)) {
          throw new Error(`Cannot ${operation} while the session is running.`)
        }
      }

      const sendSteering = (requestId: string, text: string): void => {
        agent.steerTurn({
          ownerId: defaultOwnerId,
          request: { sessionId: currentSessionId, requestId, id: createId(), text }
        })
      }

      const abortPrompt = (): void => {
        abortRequested = true
        queuedSteering.length = 0
        queuedFollowUps.length = 0
        if (activeRequestId !== null) {
          void agent.abortTurn({ ownerId: defaultOwnerId, requestId: activeRequestId })
        }
      }

      const runSingleTurn = async (
        text: string,
        promptOptions?: AgentSessionPromptOptions
      ): Promise<{
        text: string
        steps: AgentStep[]
        toolTraces: ToolExecutionTrace[]
        usage: AggregatedUsage
        events: AgentEvent[]
        aborted: boolean
      }> => {
        const requestId = createId()
        activeRequestId = requestId

        const collectedEvents: AgentEvent[] = []
        const collectedSteps: AgentStep[] = []
        const collectedTraces: ToolExecutionTrace[] = []
        let turnUsage = emptyAggregatedUsage()
        let lastStepText = ''
        let capturedError: Error | undefined

        const settled = Promise.withResolvers<{ aborted: boolean; errorMessage?: string }>()

        const request: TurnStartRequest = {
          sessionId: currentSessionId,
          requestId,
          userMessage: {
            role: 'user',
            parts: [{ type: 'text', text }]
          }
        }
        const approvalMode = promptOptions?.approvalMode ?? defaultApprovalMode
        if (approvalMode !== undefined) {
          request.approvalMode = approvalMode
        }
        const thinkingEffort = promptOptions?.thinkingEffort ?? defaultThinkingEffort
        if (thinkingEffort !== undefined) {
          request.thinkingEffort = thinkingEffort
        }

        try {
          agent.startTurn(
            { ownerId: defaultOwnerId, request },
            (event) => {
              emitHostEvent({
                seq: nextSeq(),
                timestamp: now(),
                type: 'turn.stream',
                sessionId: currentSessionId,
                requestId,
                event
              })
              if (event.type === 'context-measurement' && sessionOptions.onStepContextMeasurement) {
                stepMeasurementCount += 1
                try {
                  sessionOptions.onStepContextMeasurement(event.measurement, stepMeasurementCount)
                } catch {
                  // Telemetry observer errors must not disrupt execution.
                }
              }
              if (event.type === 'finish') {
                settled.resolve({ aborted: false })
              } else if (event.type === 'cancelled') {
                settled.resolve({ aborted: true })
              } else if (event.type === 'error') {
                settled.resolve({ aborted: false, errorMessage: event.message })
              }
            },
            (update) => {
              emitHostEvent({
                seq: nextSeq(),
                timestamp: now(),
                type: 'turn.title_updated',
                sessionId: currentSessionId,
                update
              })
            },
            {
              validateResponse: promptOptions?.validateResponse,
              onTurnError: (error) => {
                capturedError = error
              },
              onAgentEvent: (event) => {
                collectedEvents.push(event)
                if (event.type === 'agent_start') {
                  steeringReady = true
                  for (const text of queuedSteering.splice(0)) sendSteering(requestId, text)
                } else if (event.type === 'tool_execution_end') {
                  collectedTraces.push(event.execution.trace)
                } else if (event.type === 'step_end') {
                  collectedSteps.push(event.step)
                  turnUsage = addProviderUsage(turnUsage, event.usage)
                  totalUsage = addProviderUsage(totalUsage, event.usage)
                  lastStepText = extractStepText(event.step)
                }
              }
            }
          )

          if (abortRequested) {
            void agent.abortTurn({ ownerId: defaultOwnerId, requestId })
          }

          const outcome = await settled.promise
          if (outcome.aborted) {
            // Ensure cancellation settlement completes before returning so tree & hooks are flushed.
            await agent.abortTurn({ ownerId: defaultOwnerId, requestId })
            await store.flush(currentSessionId).catch(() => {})
            return {
              text: lastStepText,
              steps: collectedSteps,
              toolTraces: collectedTraces,
              usage: turnUsage,
              events: collectedEvents,
              aborted: true
            }
          }
          if (outcome.errorMessage !== undefined) {
            throw capturedError ?? new Error(outcome.errorMessage)
          }
          await store.flush(currentSessionId)
          return {
            text: lastStepText,
            steps: collectedSteps,
            toolTraces: collectedTraces,
            usage: turnUsage,
            events: collectedEvents,
            aborted: false
          }
        } finally {
          if (activeRequestId === requestId) {
            steeringReady = false
            activeRequestId = null
          }
        }
      }

      const session: AgentSession = {
        get sessionId(): string {
          return currentSessionId
        },

        async prompt(
          text: string,
          promptOptions?: AgentSessionPromptOptions
        ): Promise<AgentSessionTurnResult> {
          assertSessionOpen()
          assertIdle('prompt')
          // Cancellation belongs to the whole prompt, including flushes before and between turns.
          abortRequested = promptOptions?.signal?.aborted ?? false
          promptOptions?.signal?.addEventListener('abort', abortPrompt, { once: true })

          const turnWork = (async (): Promise<AgentSessionTurnResult> => {
            const allSteps: AgentStep[] = []
            const allTraces: ToolExecutionTrace[] = []
            const allEvents: AgentEvent[] = []
            let combinedUsage = emptyAggregatedUsage()
            let finalText = ''
            let wasAborted = false

            let nextPromptText: string | undefined = text
            while (nextPromptText !== undefined) {
              await store.flush(currentSessionId)
              if (abortRequested) {
                wasAborted = true
                break
              }
              const single = await runSingleTurn(nextPromptText, promptOptions)
              allSteps.push(...single.steps)
              allTraces.push(...single.toolTraces)
              allEvents.push(...single.events)
              combinedUsage = {
                inputTokens: combinedUsage.inputTokens + single.usage.inputTokens,
                cachedInputTokens: combinedUsage.cachedInputTokens + single.usage.cachedInputTokens,
                cacheWriteTokens: combinedUsage.cacheWriteTokens + single.usage.cacheWriteTokens,
                outputTokens: combinedUsage.outputTokens + single.usage.outputTokens,
                reasoningTokens: combinedUsage.reasoningTokens + single.usage.reasoningTokens,
                totalTokens: combinedUsage.totalTokens + single.usage.totalTokens,
                stepsWithUsage: combinedUsage.stepsWithUsage + single.usage.stepsWithUsage
              }
              finalText = single.text
              wasAborted = single.aborted
              if (wasAborted) break
              nextPromptText = queuedFollowUps.shift()
            }

            return {
              text: finalText,
              steps: allSteps,
              toolTraces: allTraces,
              messages: store.getTree(currentSessionId).buildReplayMessages(),
              usage: combinedUsage,
              events: allEvents,
              aborted: wasAborted
            }
          })()

          const tracked = turnWork.then(
            () => undefined,
            () => undefined
          )
          activeTurnPromise = tracked
          try {
            return await turnWork
          } finally {
            promptOptions?.signal?.removeEventListener('abort', abortPrompt)
            queuedSteering.length = 0
            queuedFollowUps.length = 0
            if (activeTurnPromise === tracked) {
              activeTurnPromise = null
            }
          }
        },

        steer(text: string): void {
          assertSessionOpen()
          const correction = text.trim()
          if (!correction || correction.length > MAX_STEERING_LENGTH) {
            throw new Error(`Enter a correction of 1 to ${MAX_STEERING_LENGTH} characters.`)
          }
          if (activeRequestId !== null && steeringReady) {
            // A rejection from a running turn must never be retried against another request.
            sendSteering(activeRequestId, correction)
            return
          }
          if (queuedSteering.length >= MAX_STEERING_UPDATES) {
            throw new Error('This reply has reached its update limit. Queue a follow-up instead.')
          }
          queuedSteering.push(correction)
        },

        followUp(text: string): void {
          assertSessionOpen()
          queuedFollowUps.push(text)
        },

        abort: abortPrompt,

        async waitForIdle(): Promise<void> {
          if (activeTurnPromise !== null) {
            await activeTurnPromise
          }
        },

        reset(): void {
          assertSessionOpen()
          assertIdle('reset')
          queuedSteering.length = 0
          queuedFollowUps.length = 0
          totalUsage = emptyAggregatedUsage()
          stepMeasurementCount = 0
          const previousSessionId = currentSessionId
          const nextSessionId = store.resetSession(previousSessionId, {
            preserveId: fixedSessionId
          })
          if (nextSessionId !== previousSessionId) {
            sessionEventListeners.delete(previousSessionId)
            agent.clearSessionState(previousSessionId)
            currentSessionId = nextSessionId
            attachSessionListenerBucket(currentSessionId)
          } else {
            agent.resetSessionState(currentSessionId)
          }
        },

        async compact(
          compactOptions?: AgentSessionCompactOptions
        ): Promise<AgentSessionCompactionResult> {
          assertSessionOpen()
          assertIdle('compact')
          await store.flush(currentSessionId)

          const existingMessages = store.getTree(currentSessionId).buildReplayMessages()
          if (existingMessages.length === 0) {
            return {
              compacted: false,
              tokensBefore: 0,
              readFiles: [],
              modifiedFiles: []
            }
          }
          const estimatedBefore =
            estimatePreparedContextTokens(existingMessages).estimatedInputTokens

          let acceptedDetails: CompactionAcceptedDetails | undefined
          try {
            const outcome = await agent.compact(currentSessionId, {
              trigger: 'manual',
              customInstructions: compactOptions?.customInstructions,
              keepRecentTokens: compactOptions?.keepRecentTokens ?? 0,
              thinkingEffort: defaultThinkingEffort,
              signal: compactOptions?.signal,
              onAccepted: (details) => {
                acceptedDetails = details
              }
            })
            emitHostEvent({
              seq: nextSeq(),
              timestamp: now(),
              type: 'session.compacted',
              sessionId: currentSessionId,
              outcome
            })
            if (outcome.status === 'cancelled') {
              return {
                compacted: false,
                tokensBefore: estimatedBefore,
                readFiles: [],
                modifiedFiles: []
              }
            }
            if (outcome.status === 'failed') {
              throw new CompactionFailedError(outcome.message, outcome.reason ?? 'failed')
            }
            await store.flush(currentSessionId)
            return {
              compacted: true,
              summary: acceptedDetails?.summary,
              tokensBefore: acceptedDetails?.tokensBefore ?? estimatedBefore,
              readFiles: acceptedDetails?.readFiles ?? [],
              modifiedFiles: acceptedDetails?.modifiedFiles ?? [],
              pinnedConstraints: acceptedDetails?.pinnedConstraints
            }
          } catch (error) {
            if (error instanceof CompactionRefused) {
              return {
                compacted: false,
                tokensBefore: estimatedBefore,
                readFiles: [],
                modifiedFiles: []
              }
            }
            throw error
          }
        },

        branch(targetId: string | null, branchOptions?: BranchOptions): void {
          assertSessionOpen()
          assertIdle('branch')
          store.branchSession(currentSessionId, targetId, branchOptions)
          agent.invalidateWorkspaceState(currentSessionId)
        },

        async label(entryId: string, label: string): Promise<void> {
          assertSessionOpen()
          await store.labelSession(currentSessionId, entryId, label)
        },

        getTree(): SessionTree {
          return store.getTree(currentSessionId)
        },

        getMessages(): readonly ChatProviderMessage[] {
          return store.getTree(currentSessionId).buildReplayMessages()
        },

        getTotalUsage(): AggregatedUsage {
          return { ...totalUsage }
        },

        async checkpointWorkspace(label?: string): Promise<WorkspaceCheckpoint> {
          assertSessionOpen()
          assertIdle('checkpoint workspace')
          await store.flush(currentSessionId)
          const currentTree = store.getTree(currentSessionId)
          const snapshot = snapshotStore ? await snapshotStore.capture() : null
          const baseMeta: WorkspaceCheckpoint = {
            id: `ckpt-${createId().slice(0, 12)}`,
            leafId: currentTree.leafId,
            createdAt: now(),
            fileCount: snapshot?.fileCount ?? 0
          }
          const withLabel: WorkspaceCheckpoint =
            label !== undefined ? { ...baseMeta, label } : baseMeta
          const meta: WorkspaceCheckpoint =
            snapshot !== null ? { ...withLabel, backend: snapshot.backend } : withLabel
          if (checkpoints.size >= MAX_WORKSPACE_CHECKPOINTS) {
            const oldest = checkpoints.keys().next().value
            if (oldest !== undefined) checkpoints.delete(oldest)
          }
          checkpoints.set(meta.id, { meta, snapshot })
          return meta
        },

        async rewindWorkspace(checkpointId: string, rewindOptions?: BranchOptions): Promise<void> {
          assertSessionOpen()
          assertIdle('rewind workspace')
          const stored = checkpoints.get(checkpointId)
          if (!stored) {
            throw new Error(`Workspace checkpoint does not exist: ${checkpointId}`)
          }
          await store.flush(currentSessionId)
          store.branchSession(currentSessionId, stored.meta.leafId, rewindOptions)
          await store.flush(currentSessionId)
          if (snapshotStore && stored.snapshot) {
            await snapshotStore.restore(stored.snapshot)
          }
          agent.invalidateWorkspaceState(currentSessionId)
        },

        setActiveTools(names: readonly string[], setOptions?: SetActiveToolsOptions): void {
          assertSessionOpen()
          agent.setActiveTools(currentSessionId, names, setOptions)
        },

        getActiveTools(): readonly string[] {
          return agent.getActiveTools(currentSessionId, initialToolNames)
        },

        setToolCallPredicate(predicate: ToolCallPredicate | null, notice?: string): void {
          assertSessionOpen()
          agent.setToolCallPredicate(currentSessionId, predicate, notice)
        },

        setMcpAnnotationGate(
          gate: McpAnnotationGate | null,
          lookup?: McpToolAnnotationLookup
        ): void {
          assertSessionOpen()
          agent.setMcpAnnotationGate(currentSessionId, gate, lookup)
        },

        getMcpAnnotationGate(): McpAnnotationGate | null {
          return agent.getMcpAnnotationGate(currentSessionId)
        },

        subscribe(listener: (event: AgentEvent) => void): () => void {
          localListeners.add(listener)
          return () => {
            localListeners.delete(listener)
          }
        },

        async dispose(): Promise<void> {
          if (sessionDisposed) return
          sessionDisposed = true
          checkpoints.clear()
          abortPrompt()
          openedSessions.delete(session)
          try {
            if (activeTurnPromise !== null) {
              await activeTurnPromise
            }
            if (ownsHost) {
              await host.dispose()
            } else {
              await store.flush(currentSessionId)
            }
          } finally {
            sessionEventListeners.delete(currentSessionId)
            localListeners.clear()
            await snapshotStore?.dispose()
          }
        }
      }

      openedSessions.add(session)
      return session
    },

    beginShutdown(): void {
      if (disposed) return
      agent.beginShutdown()
      emitHostEvent({
        seq: nextSeq(),
        timestamp: now(),
        type: 'host.shutdown_started'
      })
    },

    async drain(timeoutMs?: number): Promise<void> {
      await agent.drain(timeoutMs)
      if (memoryStore) {
        await memoryStore.flush()
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      agent.beginShutdown()
      for (const session of openedSessions) {
        await session.dispose()
      }
      try {
        await agent.drain()
      } finally {
        unsubscribeSubagentEvents()
        agent.dispose()
        emitHostEvent({
          seq: nextSeq(),
          timestamp: now(),
          type: 'host.disposed'
        })
        listeners.clear()
        sessionEventListeners.clear()
      }
    }
  }

  return host
}

export type {
  AgentHost,
  AgentHostCommand,
  AgentHostEvent,
  AgentHostOptions,
  AgentHostSubmitResult,
  AgentSession,
  AgentSessionCompactionResult,
  AgentSessionCompactOptions,
  AgentSessionPromptOptions,
  AgentSessionTurnResult,
  CompactionFailureReason,
  OpenAgentSessionOptions,
  WorkspaceCheckpoint
}
export { CompactionFailedError, createAgentHost }
