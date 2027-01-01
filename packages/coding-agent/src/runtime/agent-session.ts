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
  type ApprovalMode,
  type ContextMeasurement,
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  type TurnTerminalEvent
} from '@mico/protocol'
import { estimatePreparedContextTokens } from '../context/budget/estimator'
import type { JsonlSessionStore } from '../session/jsonl-session-store'
import type { BranchOptions, SessionTree } from '../session/session-tree'
import { type WorkspaceSnapshotRecord, WorkspaceSnapshotStore } from '../workspace/snapshot'
import type { InMemorySessionStore } from '../session/memory-session-store'
import type {
  McpAnnotationGate,
  McpToolAnnotationLookup,
  SetActiveToolsOptions,
  ToolCallPredicate
} from '../tools/core/active-tools'
import type { CodingAgent } from './coding-agent'
import {
  type CompactionAcceptedDetails,
  type CompactionFailureReason,
  CompactionRefused
} from './compaction/compactor'

const MAX_WORKSPACE_CHECKPOINTS = 16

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

interface AgentSessionPromptOptions {
  signal?: AbortSignal
  approvalMode?: ApprovalMode
  thinkingEffort?: ThinkingSelection
  validateResponse?: (text: string) => string | null
}

/** A prompt includes any follow-ups processed before returning the last reply. */
interface PromptResult {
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
  agent: CodingAgent
  store: InMemorySessionStore
  sessionId?: string
  cwd: string | null
  projectId?: string | null
  tree?: SessionTree
  jsonlStore?: JsonlSessionStore
  approvalMode?: ApprovalMode
  thinkingEffort?: ThinkingSelection
  initialToolNames: () => readonly string[]
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
}

/** Read-only navigation. Entries are detached so callers cannot change replay history. */
type AgentSessionTree = Pick<
  SessionTree,
  'header' | 'leafId' | 'size' | 'getEntry' | 'getBranch' | 'getChildren' | 'getLeaves' | 'getLabel'
>

function readSessionTree(tree: SessionTree): AgentSessionTree {
  return {
    get header() {
      return tree.header
    },
    get leafId() {
      return tree.leafId
    },
    get size() {
      return tree.size
    },
    getEntry: (id) => structuredClone(tree.getEntry(id)),
    getBranch: (leafId) => structuredClone(tree.getBranch(leafId)),
    getChildren: (parentId) => structuredClone(tree.getChildren(parentId)),
    getLeaves: () => structuredClone(tree.getLeaves()),
    getLabel: (id) => tree.getLabel(id)
  }
}

interface AgentSession {
  readonly sessionId: string
  prompt(text: string, options?: AgentSessionPromptOptions): Promise<PromptResult>
  steer(text: string): void
  followUp(text: string): void
  /** Signal cancellation immediately. Await settlement before issuing another prompt. */
  abort(): Promise<void>
  reset(): void
  getTotalUsage(): AggregatedUsage
  subscribe(listener: (event: AgentEvent) => void): () => void
  dispose(): Promise<void>

  readonly history: {
    readonly tree: AgentSessionTree
    messages(): readonly ChatProviderMessage[]
    compact(options?: AgentSessionCompactOptions): Promise<AgentSessionCompactionResult>
    branch(targetId: string | null, options?: BranchOptions): void
    label(entryId: string, label: string): Promise<void>
  }
  readonly tools: {
    list(): readonly string[]
    setActive(names: readonly string[], options?: SetActiveToolsOptions): void
    setPredicate(predicate: ToolCallPredicate | null, notice?: string): void
    setMcpAnnotationGate(gate: McpAnnotationGate | null, lookup?: McpToolAnnotationLookup): void
    getMcpAnnotationGate(): McpAnnotationGate | null
  }
  readonly workspace: {
    checkpoint(label?: string): Promise<WorkspaceCheckpoint>
    rewind(checkpointId: string, options?: BranchOptions): Promise<void>
  }
}

function extractStepText(step: AgentStep): string {
  return step.assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function openAgentSession(sessionOptions: OpenAgentSessionOptions): AgentSession {
  const { agent, store, cwd, initialToolNames } = sessionOptions
  const ownerId = 'headless'
  const fixedSessionId = sessionOptions.sessionId !== undefined
  const created = store.createSession({
    id: sessionOptions.sessionId,
    cwd,
    projectId: sessionOptions.projectId ?? (cwd ? 'workspace' : null),
    tree: sessionOptions.tree,
    jsonlStore: sessionOptions.jsonlStore
  })

  let currentSessionId = created.id
  const defaultApprovalMode = sessionOptions.approvalMode
  const defaultThinkingEffort = sessionOptions.thinkingEffort

  const snapshotStore = cwd
    ? new WorkspaceSnapshotStore(
        cwd,
        sessionOptions.jsonlStore
          ? { excludedPaths: [sessionOptions.jsonlStore.filePath] }
          : undefined
      )
    : null
  const checkpoints = new Map<string, StoredWorkspaceCheckpoint>()

  let disposal: Promise<void> | undefined
  let totalUsage = emptyAggregatedUsage()
  let stepMeasurementCount = 0
  let activeTurnPromise: Promise<void> | null = null
  let activeRequestId: string | null = null
  let steeringReady = false
  let abortRequested = false
  const queuedSteering: string[] = []
  const queuedFollowUps: string[] = []
  const localListeners = new Set<(event: AgentEvent) => void>()

  const assertSessionOpen = (): void => {
    if (disposal) {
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
      ownerId,
      request: { sessionId: currentSessionId, requestId, id: randomUUID(), text }
    })
  }

  const abortPrompt = (): void => {
    abortRequested = true
    queuedSteering.length = 0
    queuedFollowUps.length = 0
    if (activeRequestId !== null) {
      void agent.abortTurn({ ownerId, requestId: activeRequestId })
    }
  }

  const shutdown = async (): Promise<void> => {
    checkpoints.clear()
    abortPrompt()
    agent.beginShutdown()
    try {
      if (activeTurnPromise !== null) await activeTurnPromise
      await agent.drain()
      await store.flush(currentSessionId)
    } finally {
      localListeners.clear()
      agent.dispose()
      await snapshotStore?.dispose()
    }
  }

  const runSingleTurn = async (
    text: string,
    result: PromptResult,
    promptOptions?: AgentSessionPromptOptions
  ): Promise<void> => {
    const requestId = randomUUID()
    activeRequestId = requestId
    result.text = ''
    let capturedError: Error | undefined
    const settled = Promise.withResolvers<TurnTerminalEvent>()
    try {
      agent.startTurn(
        {
          ownerId,
          request: {
            sessionId: currentSessionId,
            requestId,
            userMessage: { role: 'user', parts: [{ type: 'text', text }] },
            approvalMode: promptOptions?.approvalMode ?? defaultApprovalMode,
            thinkingEffort: promptOptions?.thinkingEffort ?? defaultThinkingEffort
          }
        },
        (event) => {
          if (event.type === 'context-measurement' && sessionOptions.onStepContextMeasurement) {
            stepMeasurementCount += 1
            try {
              sessionOptions.onStepContextMeasurement(event.measurement, stepMeasurementCount)
            } catch {
              // Telemetry observer errors must not disrupt execution.
            }
          }
          if (event.type === 'finish' || event.type === 'cancelled' || event.type === 'error') {
            settled.resolve(event)
          }
        },
        undefined,
        {
          validateResponse: promptOptions?.validateResponse,
          onTurnError: (error) => {
            capturedError = error
          },
          onAgentEvent: (event) => {
            for (const listener of localListeners) {
              try {
                listener(event)
              } catch {
                // A subscriber cannot interrupt the turn or hide events from other listeners.
              }
            }
            result.events.push(event)
            if (event.type === 'agent_start') {
              steeringReady = true
              for (const correction of queuedSteering.splice(0)) sendSteering(requestId, correction)
            } else if (event.type === 'tool_execution_end') {
              result.toolTraces.push(event.execution.trace)
            } else if (event.type === 'step_end') {
              result.steps.push(event.step)
              result.usage = addProviderUsage(result.usage, event.usage)
              totalUsage = addProviderUsage(totalUsage, event.usage)
              result.text = extractStepText(event.step)
            }
          }
        }
      )

      if (abortRequested) void agent.abortTurn({ ownerId, requestId })
      const outcome = await settled.promise
      if (outcome.type === 'error') throw capturedError ?? new Error(outcome.message)
      if (outcome.type === 'cancelled') {
        // The stream notifies cancellation before the journal and extension hooks have settled.
        result.aborted = true
        await agent.abortTurn({ ownerId, requestId })
        await store.flush(currentSessionId).catch(() => {})
        return
      }
      await store.flush(currentSessionId)
    } finally {
      if (activeRequestId === requestId) {
        steeringReady = false
        activeRequestId = null
      }
    }
  }

  const runPrompt = async (
    text: string,
    options?: AgentSessionPromptOptions
  ): Promise<PromptResult> => {
    const result: PromptResult = {
      text: '',
      steps: [],
      toolTraces: [],
      messages: [],
      usage: emptyAggregatedUsage(),
      events: [],
      aborted: false
    }
    let next: string | undefined = text
    while (next !== undefined) {
      await store.flush(currentSessionId)
      if (abortRequested) {
        result.aborted = true
        break
      }
      await runSingleTurn(next, result, options)
      if (result.aborted) break
      next = queuedFollowUps.shift()
    }
    result.messages = store.getTree(currentSessionId).buildReplayMessages()
    return result
  }

  return {
    get sessionId(): string {
      return currentSessionId
    },

    async prompt(text: string, promptOptions?: AgentSessionPromptOptions): Promise<PromptResult> {
      assertSessionOpen()
      assertIdle('prompt')
      // Cancellation belongs to the whole prompt, including flushes before and between turns.
      abortRequested = promptOptions?.signal?.aborted ?? false
      promptOptions?.signal?.addEventListener('abort', abortPrompt, { once: true })

      const turnWork = runPrompt(text, promptOptions)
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

    async abort(): Promise<void> {
      abortPrompt()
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
        agent.clearSessionState(previousSessionId)
        currentSessionId = nextSessionId
      } else {
        agent.resetSessionState(currentSessionId)
      }
    },

    getTotalUsage(): AggregatedUsage {
      return { ...totalUsage }
    },

    history: {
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
        const estimatedBefore = estimatePreparedContextTokens(existingMessages).estimatedInputTokens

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

      get tree(): AgentSessionTree {
        return readSessionTree(store.getTree(currentSessionId))
      },

      messages(): readonly ChatProviderMessage[] {
        return store.getTree(currentSessionId).buildReplayMessages()
      }
    },

    workspace: {
      async checkpoint(label?: string): Promise<WorkspaceCheckpoint> {
        assertSessionOpen()
        assertIdle('checkpoint workspace')
        await store.flush(currentSessionId)
        const currentTree = store.getTree(currentSessionId)
        const snapshot = snapshotStore ? await snapshotStore.capture() : null
        const baseMeta: WorkspaceCheckpoint = {
          id: `ckpt-${randomUUID().slice(0, 12)}`,
          leafId: currentTree.leafId,
          createdAt: Date.now(),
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

      async rewind(checkpointId: string, rewindOptions?: BranchOptions): Promise<void> {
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
      }
    },

    tools: {
      setActive(names: readonly string[], setOptions?: SetActiveToolsOptions): void {
        assertSessionOpen()
        agent.setActiveTools(currentSessionId, names, setOptions)
      },

      list(): readonly string[] {
        return agent.getActiveTools(currentSessionId, initialToolNames)
      },

      setPredicate(predicate: ToolCallPredicate | null, notice?: string): void {
        assertSessionOpen()
        agent.setToolCallPredicate(currentSessionId, predicate, notice)
      },

      setMcpAnnotationGate(gate: McpAnnotationGate | null, lookup?: McpToolAnnotationLookup): void {
        assertSessionOpen()
        agent.setMcpAnnotationGate(currentSessionId, gate, lookup)
      },

      getMcpAnnotationGate(): McpAnnotationGate | null {
        return agent.getMcpAnnotationGate(currentSessionId)
      }
    },

    subscribe(listener: (event: AgentEvent) => void): () => void {
      assertSessionOpen()
      localListeners.add(listener)
      return () => {
        localListeners.delete(listener)
      }
    },

    dispose(): Promise<void> {
      disposal ??= shutdown()
      return disposal
    }
  }
}

export type {
  AgentSession,
  AgentSessionCompactionResult,
  AgentSessionCompactOptions,
  AgentSessionPromptOptions,
  AgentSessionTree,
  CompactionFailureReason,
  PromptResult,
  WorkspaceCheckpoint
}
export { CompactionFailedError, openAgentSession }
