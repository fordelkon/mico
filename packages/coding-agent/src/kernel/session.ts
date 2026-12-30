import { randomUUID } from 'node:crypto'
import {
  type AgentStep,
  type AggregatedUsage,
  addProviderUsage,
  emptyAggregatedUsage,
  runAgent,
  type SteeringSnapshot,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type {
  ChatProvider,
  ChatProviderMessage,
  JsonValue,
  ThinkingSelection
} from '@mico/ai-providers'
import { MAX_STEERING_LENGTH, MAX_STEERING_UPDATES } from '@mico/protocol'
import { type WorkspaceSnapshotRecord, WorkspaceSnapshotStore } from '../workspace/snapshot'
import { KernelContextPipeline } from './context'
import { PluginHost, SessionStateBag } from './plugin'
import { resolvePolicyGate } from './policy'
import { createMemorySessionStore } from './store'
import { createCoreWorkspaceTools, KernelToolRegistry } from './tools'
import type {
  CreateSessionOptions,
  KernelAgentSession,
  KernelCompactionResult,
  KernelCompactOptions,
  KernelPromptOptions,
  KernelPromptResult,
  KernelUserMessage,
  KernelWorkspaceCheckpoint,
  PluginContext,
  PolicyGate,
  ProviderResolver,
  SessionEvent
} from './types'

const MAX_WORKSPACE_CHECKPOINTS = 16

interface StoredWorkspaceCheckpoint {
  readonly meta: KernelWorkspaceCheckpoint
  readonly snapshot: WorkspaceSnapshotRecord | null
}

function isProviderFunction(
  resolver: ProviderResolver
): resolver is () => ChatProvider | Promise<ChatProvider> {
  return resolver instanceof Function
}

function normalizeUserMessage(input: string | KernelUserMessage): KernelUserMessage {
  const boxed = Object(input)
  if (boxed instanceof String) {
    return { role: 'user', parts: [{ type: 'text', text: boxed.valueOf() }] }
  }
  // SAFETY: non-string inputs are narrowed by the union `string | KernelUserMessage`.
  return input as KernelUserMessage
}

function extractUserText(message: KernelUserMessage): string {
  return message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

/**
 * Opens a unified minimal `AgentSession` built on the 6 core kernel primitives:
 * `AgentSession`, `KernelSessionStore`, `KernelToolRegistry`, `PolicyGate`,
 * `KernelContextPipeline`, and `AgentPlugin` (with typed `StateKey<T>` session state).
 */
async function createSession(options: CreateSessionOptions): Promise<KernelAgentSession> {
  const cwd = options.cwd
  const store =
    options.store ??
    createMemorySessionStore({
      id: options.sessionId,
      cwd
    })
  const sessionId = store.id

  const plugins = await PluginHost.create(options.plugins ?? [], {
    hookTimeoutMs: options.pluginHookTimeoutMs,
    onError: options.onPluginError
  })
  const stateBag = new SessionStateBag()
  const contextPipeline = new KernelContextPipeline()

  let providerResolver: ProviderResolver = options.provider
  let defaultThinkingEffort: ThinkingSelection = options.thinkingEffort ?? 'none'
  let activePolicyGate: PolicyGate = resolvePolicyGate(options.policy)
  const basePolicyGate = activePolicyGate

  const coreTools = createCoreWorkspaceTools(cwd, {
    preset: options.tools?.preset,
    operations: options.tools?.operations
  })
  const allTools = [...coreTools, ...plugins.getTools(), ...(options.tools?.custom ?? [])]

  let workspaceGeneration = 0
  let snapshotStore: WorkspaceSnapshotStore | null = null
  const checkpoints = new Map<string, StoredWorkspaceCheckpoint>()

  let disposed = false
  let disposalPromise: Promise<void> | undefined
  let activeTurnPromise: Promise<void> | null = null
  let activeAbortController: AbortController | null = null
  let totalUsage: AggregatedUsage = emptyAggregatedUsage()
  const queuedSteering: string[] = []
  const queuedFollowUps: string[] = []
  const listeners = new Set<(event: SessionEvent) => void>()

  const emitEvent = (event: SessionEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // Subscriber errors must never disrupt session execution.
      }
    }
  }

  let toolRegistry!: KernelToolRegistry

  const buildPluginContext = (signal?: AbortSignal): PluginContext => {
    const ctx: PluginContext = {
      sessionId,
      cwd,
      getState: (key) => stateBag.get(key),
      setState: (key, value) => stateBag.set(key, value),
      appendEntry: async (namespace: string, data: JsonValue) => {
        await store.append({ type: 'custom', namespace, data })
      },
      emit: (namespace: string, payload: JsonValue) => {
        emitEvent({ type: 'plugin_event', namespace, payload })
      },
      tools: {
        list: () => toolRegistry.listNames(),
        setActive: (names) => toolRegistry.setActive(names)
      }
    }
    if (signal !== undefined) {
      return { ...ctx, signal }
    }
    return ctx
  }

  toolRegistry = new KernelToolRegistry({
    sessionId,
    cwd,
    tools: allTools,
    include: options.tools?.include,
    exclude: options.tools?.exclude,
    plugins,
    getPluginContext: buildPluginContext,
    getPolicyGate: () => activePolicyGate
  })

  const resolveProvider = async (override?: ChatProvider): Promise<ChatProvider> => {
    if (override) return override
    return isProviderFunction(providerResolver) ? await providerResolver() : providerResolver
  }

  const assertOpen = (): void => {
    if (disposed || disposalPromise) {
      throw new Error('AgentSession has been disposed.')
    }
  }

  const assertIdle = (operation: string): void => {
    if (activeTurnPromise !== null) {
      throw new Error(`Cannot ${operation} while a turn is active.`)
    }
  }

  const ensureSnapshotStore = (): WorkspaceSnapshotStore | null => {
    if (cwd === null) return null
    if (snapshotStore === null) {
      snapshotStore = new WorkspaceSnapshotStore(cwd)
    }
    return snapshotStore
  }

  const runSingleTurn = async (
    userMessage: KernelUserMessage,
    turnOptions: KernelPromptOptions | undefined,
    aggregatedEvents: SessionEvent[],
    aggregatedSteps: AgentStep[],
    aggregatedTraces: ToolExecutionTrace[],
    controller: AbortController
  ): Promise<{ text: string; usage: AggregatedUsage; aborted: boolean }> => {
    if (await store.hasUnsettledToolOutcomes?.()) {
      throw new Error(
        'Session has unsettled tool outcomes from a prior interrupted turn. Reconcile before starting a new turn.'
      )
    }

    const provider = await resolveProvider(turnOptions?.provider)
    const turnThinking = turnOptions?.thinkingEffort ?? defaultThinkingEffort
    const previousPolicy = activePolicyGate
    if (turnOptions?.policy !== undefined) {
      activePolicyGate = resolvePolicyGate(turnOptions.policy)
    }

    const pluginCtx = buildPluginContext(controller.signal)
    const turnHandle = await store.beginTurn({
      sessionId,
      userMessage,
      metadata: turnOptions?.metadata
    })

    let afterTurnError: string | undefined
    let assistantText = ''
    let turnSteps = 0
    let aborted = false
    let turnUsage = emptyAggregatedUsage()

    try {
      await plugins.runBeforeTurn(
        {
          sessionId,
          promptText: extractUserText(userMessage),
          cwd,
          workspaceGeneration,
          metadata: turnOptions?.metadata
        },
        pluginCtx
      )
      controller.signal.throwIfAborted()

      const snapshot = await store.loadSnapshot()
      // Ring 1 static system prefix built once per turn for KV-cache stability.
      const systemMessage = await contextPipeline.buildSystemMessage({
        cwd,
        tools: toolRegistry.getPromptInfos(),
        pluginSections: plugins.getPromptSections(),
        options: options.context ?? {}
      })
      const initialMessages: ChatProviderMessage[] = [
        systemMessage,
        ...snapshot.messages,
        userMessage
      ]
      const cacheRetention = options.context?.cacheRetention ?? 'short'
      const maxDurationMs = options.limits?.maxDurationMs

      const getSteering = (): SteeringSnapshot | undefined => {
        const durable = turnHandle.steering?.snapshot()
        if (durable) return durable
        if (queuedSteering.length === 0) return undefined
        const pending = [...queuedSteering]
        return {
          texts: pending,
          apply: () => {
            queuedSteering.splice(0, pending.length)
          }
        }
      }

      const runResult = await runAgent({
        provider,
        messages: initialMessages,
        registry: toolRegistry,
        thinkingEffort: turnThinking,
        signal: controller.signal,
        limits: options.limits,
        failureGuard: options.limits?.failureGuard,
        journal: turnHandle.journal,
        telemetry: options.telemetry,
        getSteering,
        prepareStep: async (history, toolsAllowed, stepCtx) => {
          if (
            maxDurationMs !== undefined &&
            stepCtx.elapsedMs !== undefined &&
            stepCtx.elapsedMs >= maxDurationMs
          ) {
            throw new Error(`Turn exceeded active duration limit of ${maxDurationMs}ms.`)
          }
          const thinkingMode = provider.getProtocolCapabilities?.().thinkingMode
          const stepEvent =
            thinkingMode !== undefined
              ? {
                  sessionId,
                  step: stepCtx.step,
                  messages: history,
                  toolsAllowed,
                  thinkingMode
                }
              : {
                  sessionId,
                  step: stepCtx.step,
                  messages: history,
                  toolsAllowed
                }
          const patch = await plugins.runBeforeStep(stepEvent, pluginCtx)
          const activeTools = toolRegistry.getProviderTools()
          const toolChoice: 'auto' | 'none' = toolsAllowed ? 'auto' : 'none'
          const prepared = {
            messages: patch.messages,
            tools: activeTools.length > 0 ? activeTools : undefined,
            toolChoice,
            cacheRetention,
            sessionId,
            collectPerformanceMetrics: true
          }
          if (patch.thinkingEffort !== undefined) {
            return { ...prepared, thinkingEffort: patch.thinkingEffort }
          }
          return prepared
        },
        onAfterStep: async (step, afterCtx) => {
          const decision = await plugins.runAfterStep(
            {
              sessionId,
              step,
              history: afterCtx.history,
              usage: afterCtx.usage,
              cwd,
              signal: controller.signal,
              maxSteps: afterCtx.maxSteps,
              remainingSteps: afterCtx.remainingSteps,
              elapsedMs: afterCtx.elapsedMs
            },
            pluginCtx
          )
          if (!decision) return undefined
          return {
            action: decision.action,
            disableTools: decision.disableTools,
            continuationPrompt: decision.continuationPrompt
          }
        },
        onEvent: (event) => {
          aggregatedEvents.push(event)
          emitEvent(event)
        }
      })

      assistantText = runResult.text
      turnSteps = runResult.steps.length
      turnUsage = runResult.usage
      totalUsage = addProviderUsage(totalUsage, runResult.usage)
      aggregatedSteps.push(...runResult.steps)
      aggregatedTraces.push(...runResult.toolTraces)

      await turnHandle.commit(runResult)
      await store.flush?.()
      return { text: assistantText, usage: turnUsage, aborted: false }
    } catch (error) {
      if (controller.signal.aborted) {
        aborted = true
        await turnHandle.abort({ steps: aggregatedSteps, toolTraces: aggregatedTraces })
        await store.flush?.()
        return { text: assistantText, usage: turnUsage, aborted: true }
      }
      const err = error instanceof Error ? error : new Error(String(error))
      afterTurnError = err.message
      await turnHandle.fail(err)
      await store.flush?.()
      throw err
    } finally {
      activePolicyGate = previousPolicy
      const afterTurnEvent =
        afterTurnError !== undefined
          ? {
              sessionId,
              assistantText,
              steps: turnSteps,
              aborted,
              errorMessage: afterTurnError
            }
          : {
              sessionId,
              assistantText,
              steps: turnSteps,
              aborted
            }
      await plugins.runAfterTurn(afterTurnEvent, buildPluginContext())
    }
  }

  const shutdown = async (timeoutMs?: number): Promise<void> => {
    disposed = true
    checkpoints.clear()
    queuedSteering.length = 0
    queuedFollowUps.length = 0
    activeAbortController?.abort(new Error('AgentSession disposed.'))
    contextPipeline.dispose()
    try {
      if (activeTurnPromise !== null) {
        if (timeoutMs !== undefined && timeoutMs > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              activeTurnPromise,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs)
              })
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }
        } else {
          await activeTurnPromise
        }
      }
      await contextPipeline.drain()
      await plugins.dispose()
      await store.flush?.()
    } finally {
      listeners.clear()
      await snapshotStore?.dispose()
    }
  }

  return {
    get id(): string {
      return sessionId
    },
    get cwd(): string | null {
      return cwd
    },

    async prompt(input, promptOptions): Promise<KernelPromptResult> {
      assertOpen()
      assertIdle('prompt')
      const controller = new AbortController()
      activeAbortController = controller
      const onCallerAbort = (): void => controller.abort(promptOptions?.signal?.reason)
      if (promptOptions?.signal?.aborted) onCallerAbort()
      promptOptions?.signal?.addEventListener('abort', onCallerAbort, { once: true })

      const aggregatedEvents: SessionEvent[] = []
      const aggregatedSteps: AgentStep[] = []
      const aggregatedTraces: ToolExecutionTrace[] = []
      let promptUsage = emptyAggregatedUsage()
      let lastText = ''
      let aborted = false

      const run = (async (): Promise<KernelPromptResult> => {
        let nextMessage: KernelUserMessage | undefined = normalizeUserMessage(input)
        while (nextMessage !== undefined) {
          if (controller.signal.aborted) {
            aborted = true
            break
          }
          const turnOutcome = await runSingleTurn(
            nextMessage,
            promptOptions,
            aggregatedEvents,
            aggregatedSteps,
            aggregatedTraces,
            controller
          )
          lastText = turnOutcome.text
          promptUsage = addProviderUsage(promptUsage, turnOutcome.usage)
          if (turnOutcome.aborted) {
            aborted = true
            break
          }
          const nextFollowUp = queuedFollowUps.shift()
          nextMessage =
            nextFollowUp !== undefined
              ? { role: 'user', parts: [{ type: 'text', text: nextFollowUp }] }
              : undefined
        }
        const finalSnapshot = await store.loadSnapshot()
        return {
          text: lastText,
          steps: aggregatedSteps,
          toolTraces: aggregatedTraces,
          messages: [...finalSnapshot.messages],
          usage: promptUsage,
          events: aggregatedEvents,
          aborted
        }
      })()

      const settled = run.then(
        () => undefined,
        () => undefined
      )
      activeTurnPromise = settled
      try {
        return await run
      } finally {
        promptOptions?.signal?.removeEventListener('abort', onCallerAbort)
        queuedSteering.length = 0
        queuedFollowUps.length = 0
        if (activeAbortController === controller) activeAbortController = null
        if (activeTurnPromise === settled) activeTurnPromise = null
      }
    },

    steer(text: string): void {
      assertOpen()
      const trimmed = text.trim()
      if (!trimmed || trimmed.length > MAX_STEERING_LENGTH) {
        throw new Error(`Enter a correction of 1 to ${MAX_STEERING_LENGTH} characters.`)
      }
      if (queuedSteering.length >= MAX_STEERING_UPDATES) {
        throw new Error('This reply has reached its update limit. Queue a follow-up instead.')
      }
      queuedSteering.push(trimmed)
    },

    followUp(text: string): void {
      assertOpen()
      queuedFollowUps.push(text)
    },

    async abort(): Promise<void> {
      queuedSteering.length = 0
      queuedFollowUps.length = 0
      activeAbortController?.abort(new Error('Turn aborted by caller.'))
      if (activeTurnPromise !== null) {
        await activeTurnPromise
      }
    },

    async reset(): Promise<void> {
      assertOpen()
      assertIdle('reset')
      queuedSteering.length = 0
      queuedFollowUps.length = 0
      totalUsage = emptyAggregatedUsage()
      workspaceGeneration += 1
      await store.reset?.()
      stateBag.notifyReset()
      activePolicyGate = basePolicyGate
    },

    setModel(provider: ProviderResolver): void {
      assertOpen()
      providerResolver = provider
    },

    setThinking(thinkingEffort: ThinkingSelection): void {
      assertOpen()
      defaultThinkingEffort = thinkingEffort
    },

    getUsage(): AggregatedUsage {
      return { ...totalUsage }
    },

    subscribe(listener: (event: SessionEvent) => void): () => void {
      assertOpen()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    history: {
      async messages(): Promise<readonly ChatProviderMessage[]> {
        return (await store.loadSnapshot()).messages
      },
      async tree() {
        return (await store.loadSnapshot()).tree
      },
      async compact(compactOptions?: KernelCompactOptions): Promise<KernelCompactionResult> {
        assertOpen()
        assertIdle('compact')
        const provider = await resolveProvider()
        const result = await contextPipeline.compact({
          sessionId,
          store,
          provider,
          thinkingEffort: defaultThinkingEffort,
          plugins,
          pluginContext: buildPluginContext(compactOptions?.signal),
          maxSummaryChars: options.context?.maxSummaryChars,
          options: compactOptions
        })
        if (result.compacted) {
          stateBag.notifyCompact({
            sessionId,
            summary: result.summary ?? '',
            readFiles: result.readFiles,
            modifiedFiles: result.modifiedFiles
          })
        }
        return result
      },
      async branch(entryId, branchOptions): Promise<void> {
        assertOpen()
        assertIdle('branch')
        await store.setLeaf(entryId, branchOptions)
        await store.flush?.()
        workspaceGeneration += 1
        stateBag.notifyBranch({ sessionId, targetEntryId: entryId })
      },
      async label(entryId: string, label: string): Promise<void> {
        assertOpen()
        await store.append({ type: 'label', targetEntryId: entryId, label })
        await store.flush?.()
      }
    },

    tools: {
      list(): readonly string[] {
        return toolRegistry.listNames()
      },
      setActive(names: readonly string[]): void {
        assertOpen()
        toolRegistry.setActive(names)
      }
    },

    workspace: {
      async checkpoint(label?: string): Promise<KernelWorkspaceCheckpoint> {
        assertOpen()
        assertIdle('checkpoint workspace')
        await store.flush?.()
        const snapshot = await store.loadSnapshot()
        const storeImpl = ensureSnapshotStore()
        const fileSnap = storeImpl ? await storeImpl.capture() : null
        const baseMeta: KernelWorkspaceCheckpoint = {
          id: `ckpt-${randomUUID().slice(0, 12)}`,
          leafId: snapshot.leafId,
          createdAt: Date.now(),
          fileCount: fileSnap?.fileCount ?? 0
        }
        const withLabel: KernelWorkspaceCheckpoint =
          label !== undefined ? { ...baseMeta, label } : baseMeta
        const meta: KernelWorkspaceCheckpoint =
          fileSnap !== null ? { ...withLabel, backend: fileSnap.backend } : withLabel
        if (checkpoints.size >= MAX_WORKSPACE_CHECKPOINTS) {
          const oldest = checkpoints.keys().next().value
          if (oldest !== undefined) checkpoints.delete(oldest)
        }
        checkpoints.set(meta.id, { meta, snapshot: fileSnap })
        return meta
      },
      async rewind(checkpointId: string, rewindOptions): Promise<void> {
        assertOpen()
        assertIdle('rewind workspace')
        const stored = checkpoints.get(checkpointId)
        if (!stored) {
          throw new Error(`Workspace checkpoint does not exist: ${checkpointId}`)
        }
        await store.setLeaf(stored.meta.leafId, rewindOptions)
        await store.flush?.()
        if (snapshotStore && stored.snapshot) {
          await snapshotStore.restore(stored.snapshot)
        }
        workspaceGeneration += 1
        stateBag.notifyBranch({ sessionId, targetEntryId: stored.meta.leafId })
      }
    },

    dispose(timeoutMs?: number): Promise<void> {
      disposalPromise ??= shutdown(timeoutMs)
      return disposalPromise
    }
  }
}

export { createSession }
