import {
  addProviderUsage,
  emptyAggregatedUsage,
  runModelLoop,
  type AgentEvent,
  type AgentStep,
  type AggregatedUsage,
  type ModelLoopInput,
  type PreparedStepInput,
  type QueueMode,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ProviderUsage
} from '@mico/ai-providers'
import { TurnObservations } from '../context/observations'
import { prepareTurnInput } from '../context/provider-input'
import { bridgeExtensionsToToolOptions } from '../conversation/turn-context'
import { createExtensionRunner, ExtensionRunner } from '../extensions/runner'
import { buildSystemPrompt } from '../prompt/system-prompt'
import { SessionTree } from '../session/session-tree'
import type { SkillSnapshot } from '../skills/snapshot'
import { registerTool, type RegisteredAgentTool } from '../tools/contract'
import type { ToolApprovalRequest } from '../tools/permissions'
import { createToolSet, type ToolSetOptions } from '../tools/profiles'
import { createReadToolResult } from '../tools/read-tool-result'
import type { ToolRegistry } from '../tools/registry'
import type {
  HarnessApprovalPolicy,
  HarnessPromptOptions,
  HarnessTurnResult,
  MinimalHarness,
  MinimalHarnessOptions
} from './types'

function createUserMessage(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function extractAssistantText(assistant: ChatProviderAssistantMessage): string {
  return assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function takeQueuedItems(queue: string[], mode: QueueMode): string[] {
  if (queue.length === 0) return []
  return mode === 'one-at-a-time' ? queue.splice(0, 1) : queue.splice(0)
}

function resolveApprovalHandler(
  policy: HarnessApprovalPolicy = 'auto-approve'
): (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean> {
  if (policy === 'auto-approve') return async () => true
  if (policy === 'deny-all') return async () => false
  return policy
}

interface HarnessRuntimeConfig {
  options: MinimalHarnessOptions
  tree: SessionTree
  initialExtensionRunner?: ExtensionRunner
  skills?: SkillSnapshot
  skillsSummary?: string
  projectGuidance?: string
  enableObservations?: boolean
  appendMessage?: (message: ChatProviderMessage) => void
  flushStore?: () => Promise<void>
  onBeforePrompt?: (promptText: string, signal: AbortSignal) => Promise<void>
  onPrepareNextStep?: (context: {
    step: number
    history: readonly ChatProviderMessage[]
    lastStep: AgentStep
    signal: AbortSignal
  }) => Promise<ChatProviderMessage[] | void>
  onStepUsage?: (usage: ProviderUsage | undefined) => void
  onReset?: () => SessionTree
  assertNotDisposed?: () => void
}

interface HarnessRuntimeHandle {
  harness: MinimalHarness
  isRunning: () => boolean
  getSystemPrompt: () => string
  getActiveRegistry: () => ToolRegistry
  getSessionId: () => string
  getExtensionRunner: () => Promise<ExtensionRunner>
}

function createHarnessRuntime(config: HarnessRuntimeConfig): HarnessRuntimeHandle {
  const { options } = config
  if (
    options.maxSteps !== undefined &&
    (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)
  ) {
    throw new RangeError('maxSteps must be a positive integer.')
  }

  const cwd = options.cwd
  const toolProfile = options.toolProfile ?? 'minimal'
  const promptPreset = options.promptPreset ?? 'minimal'
  const thinkingEffort = options.thinkingEffort ?? 'none'
  const steeringMode: QueueMode = options.steeringMode ?? 'all'
  const followUpMode: QueueMode = options.followUpMode ?? 'one-at-a-time'
  const approvalPolicy: HarnessApprovalPolicy = options.approval ?? 'auto-approve'
  const isCustomApprovalFunction =
    approvalPolicy !== 'auto-approve' && approvalPolicy !== 'deny-all'
  const enableObservations = Boolean(config.enableObservations && cwd)

  let tree = config.tree
  let sessionId = options.sessionId ?? tree.header.id
  let extensionRunner: ExtensionRunner = config.initialExtensionRunner ?? ExtensionRunner.empty()
  let extensionsInitialized =
    config.initialExtensionRunner !== undefined || !options.extensions?.length
  let observations = enableObservations ? new TurnObservations() : undefined
  let activeToolNames: readonly string[] | null = null

  const buildBaseRegistry = (): ToolRegistry => {
    const extensionTools = extensionRunner.getCustomTools()
    const combinedCustomTools: RegisteredAgentTool[] = [
      ...extensionTools,
      ...(options.customTools ?? [])
    ]
    if (
      observations &&
      toolProfile !== 'full' &&
      !combinedCustomTools.some((tool) => tool.definition.name === 'ReadToolResult')
    ) {
      combinedCustomTools.push(registerTool(createReadToolResult(observations)))
    }

    const toolSetOptions: ToolSetOptions = {
      profile: toolProfile,
      requestApproval: resolveApprovalHandler(approvalPolicy)
    }
    if (options.permissionMode !== undefined) toolSetOptions.permissionMode = options.permissionMode
    if (options.includeTools !== undefined) toolSetOptions.includeTools = options.includeTools
    if (options.excludeTools !== undefined) toolSetOptions.excludeTools = options.excludeTools
    if (options.operations !== undefined) toolSetOptions.operations = options.operations
    if (combinedCustomTools.length > 0) toolSetOptions.customTools = combinedCustomTools
    if (observations !== undefined) toolSetOptions.observations = observations
    if (config.skills !== undefined) toolSetOptions.skills = config.skills
    if (config.projectGuidance !== undefined) {
      toolSetOptions.projectInstructions = config.projectGuidance
    }

    if (extensionRunner.extensionNames.length > 0) {
      const bridged = bridgeExtensionsToToolOptions(extensionRunner, options.toolHooks)
      toolSetOptions.hooks = bridged.hooks
      toolSetOptions.interceptors = bridged.interceptors
    } else if (options.toolHooks !== undefined) {
      toolSetOptions.hooks = options.toolHooks
    }

    return createToolSet(cwd, toolSetOptions)
  }

  let baseRegistry = buildBaseRegistry()
  let activeRegistry = baseRegistry

  const rebuildSystemPrompt = (): string => {
    const customSections = extensionRunner.getPromptSections()
    return buildSystemPrompt({
      preset: promptPreset,
      cwd,
      tools: activeRegistry.toolPromptDescriptors,
      customSections: customSections.length > 0 ? customSections : undefined,
      projectGuidance: config.projectGuidance,
      skillsSummary: config.skillsSummary,
      appendText: options.appendSystemPrompt,
      overrideSystemPrompt: options.systemPrompt
    })
  }

  let currentSystemPrompt = rebuildSystemPrompt()

  const rebuildRegistries = (): void => {
    baseRegistry = buildBaseRegistry()
    activeRegistry =
      activeToolNames !== null ? baseRegistry.withActiveTools(activeToolNames) : baseRegistry
    currentSystemPrompt = rebuildSystemPrompt()
  }

  const ensureExtensions = async (): Promise<ExtensionRunner> => {
    if (extensionsInitialized) return extensionRunner
    const runnerOptions =
      options.onExtensionError !== undefined || options.extensionHookTimeoutMs !== undefined
        ? {
            onError: options.onExtensionError,
            hookTimeoutMs: options.extensionHookTimeoutMs
          }
        : undefined
    extensionRunner = await createExtensionRunner(options.extensions ?? [], runnerOptions)
    extensionsInitialized = true
    rebuildRegistries()
    return extensionRunner
  }

  const dynamicExecutionPort: ToolExecutionPort = {
    executeBatch(calls, signal, onOutputDelta, callbacks) {
      return activeRegistry.executeBatch(calls, signal, onOutputDelta, callbacks)
    }
  }

  let running = false
  const steeringQueue: string[] = []
  let steeringGeneration = 0
  const followUpQueue: string[] = []
  let totalUsage: AggregatedUsage = emptyAggregatedUsage()
  let abortController: AbortController | null = null
  let idlePromise: Promise<void> | null = null
  const listeners = new Set<(event: AgentEvent) => void>()

  const emitEvent = (event: AgentEvent): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event)
      } catch {
        // Subscriber errors stay isolated from the harness lifecycle.
      }
    }
  }

  const persistMessage = (message: ChatProviderMessage): void => {
    if (config.appendMessage) {
      config.appendMessage(message)
      return
    }
    tree.appendMessage(message)
  }

  const harness: MinimalHarness = {
    async prompt(text: string, promptOptions?: HarnessPromptOptions): Promise<HarnessTurnResult> {
      config.assertNotDisposed?.()
      if (running) {
        throw new Error(
          'Harness is already running. Wait for the current turn to finish or abort it.'
        )
      }

      running = true
      const runController = new AbortController()
      abortController = runController

      let resolveIdle = (): void => {}
      idlePromise = new Promise<void>((resolve) => {
        resolveIdle = resolve
      })

      const externalSignal = promptOptions?.signal
      const onExternalAbort = (): void => {
        runController.abort(externalSignal?.reason)
      }
      if (externalSignal) {
        if (externalSignal.aborted) {
          runController.abort(externalSignal.reason)
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true })
        }
      }

      const collectedSteps: AgentStep[] = []
      const collectedTraces: ToolExecutionTrace[] = []
      const collectedEvents: AgentEvent[] = []
      let runUsage = emptyAggregatedUsage()
      let aborted = false
      let terminalError: Error | undefined
      let beforeTurnCompleted = false

      const recordEvent = (event: AgentEvent): void => {
        collectedEvents.push(event)
        emitEvent(event)
      }

      try {
        const runner = await ensureExtensions()
        runController.signal.throwIfAborted()

        if (isCustomApprovalFunction) {
          // Reset per-turn remembered denials when using a dynamic approval callback.
          rebuildRegistries()
        }

        if (config.onBeforePrompt) {
          await config.onBeforePrompt(text, runController.signal)
          runController.signal.throwIfAborted()
        }

        persistMessage(createUserMessage(text))
        if (config.flushStore) await config.flushStore()
        runController.signal.throwIfAborted()

        await runner.runBeforeTurn({ sessionId, promptText: text, cwd })
        beforeTurnCompleted = true
        runController.signal.throwIfAborted()

        const hasExtensions = runner.extensionNames.length > 0

        for (;;) {
          runController.signal.throwIfAborted()
          const passInitialHistory = tree.buildReplayMessages()

          let stepMessagesOverride:
            | { baseLength: number; messages: ChatProviderMessage[] }
            | undefined
          const prepareExtensionStep = async (
            stepNumber: number,
            history: readonly ChatProviderMessage[],
            toolsAllowed: boolean
          ): Promise<void> => {
            if (!hasExtensions) return
            const transformed = await runner.runTransformContext(history)
            const outcome = await runner.runBeforeModelStep({
              step: stepNumber,
              messages: transformed,
              toolsAllowed
            })
            stepMessagesOverride = { baseLength: history.length, messages: outcome.messages }
          }

          await prepareExtensionStep(1, passInitialHistory, true)
          runController.signal.throwIfAborted()

          const prepareStep = (
            history: readonly ChatProviderMessage[],
            toolsAllowed: boolean
          ): PreparedStepInput => {
            let effectiveHistory = history
            if (stepMessagesOverride) {
              const trailing = history.slice(stepMessagesOverride.baseLength)
              effectiveHistory =
                trailing.length > 0
                  ? [...stepMessagesOverride.messages, ...trailing]
                  : stepMessagesOverride.messages
              stepMessagesOverride = undefined
            }

            const systemPrompt = currentSystemPrompt
            const baseMessages: ChatProviderMessage[] =
              systemPrompt.length > 0
                ? [
                    { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
                    ...effectiveHistory
                  ]
                : [...effectiveHistory]

            let prepared: PreparedStepInput
            if (observations) {
              const projected = prepareTurnInput({
                history: effectiveHistory,
                prepareMessages: (msgs) =>
                  systemPrompt.length > 0
                    ? [{ role: 'system', parts: [{ type: 'text', text: systemPrompt }] }, ...msgs]
                    : [...msgs],
                toolContext: {
                  observations,
                  definitions: activeRegistry.definitions,
                  historyBudgets: activeRegistry.historyBudgets
                },
                toolsAllowed,
                thinkingEffort,
                signal: runController.signal
              })
              prepared = { messages: projected.request.messages }
              if (projected.request.tools !== undefined && projected.request.tools.length > 0) {
                prepared.tools = projected.request.tools
              }
            } else {
              prepared = { messages: baseMessages }
              if (toolsAllowed && activeRegistry.definitions.length > 0) {
                prepared.tools = activeRegistry.definitions
              }
            }

            if (!toolsAllowed) prepared.tools = undefined
            if (options.cacheRetention !== undefined) {
              prepared.cacheRetention = options.cacheRetention
            }
            if (sessionId) {
              prepared.sessionId = sessionId
            }
            return prepared
          }

          const loopInput: ModelLoopInput = {
            provider: options.provider,
            messages: passInitialHistory,
            registry: dynamicExecutionPort,
            thinkingEffort,
            signal: runController.signal,
            emit: () => {},
            prepareStep,
            getSteering: () => {
              if (steeringQueue.length === 0) return undefined
              const count = steeringMode === 'one-at-a-time' ? 1 : steeringQueue.length
              const batch = steeringQueue.slice(0, count)
              const snapshotGeneration = steeringGeneration
              let applied = false
              return {
                texts: batch,
                apply: () => {
                  if (applied) return
                  applied = true
                  if (steeringGeneration !== snapshotGeneration) return
                  let matched = 0
                  while (
                    matched < batch.length &&
                    matched < steeringQueue.length &&
                    steeringQueue[matched] === batch[matched]
                  ) {
                    matched += 1
                  }
                  if (matched > 0) {
                    steeringQueue.splice(0, matched)
                  }
                }
              }
            },
            onStep: (step) => {
              collectedSteps.push(step)
              persistMessage(step.assistant)
              if (step.toolResults.length > 0) {
                persistMessage({ role: 'tool', parts: step.toolResults })
              }
              if (step.continuationPrompt) {
                persistMessage(createUserMessage(step.continuationPrompt))
              }
            },
            onToolResult: (trace) => {
              collectedTraces.push(trace)
            },
            onAfterStep: (_step, context) => {
              config.onStepUsage?.(context.usage)
            },
            onEvent: (event) => {
              if (event.type === 'steering_applied') {
                for (const steeringText of event.texts) {
                  persistMessage(createUserMessage(steeringText))
                }
              } else if (event.type === 'step_end') {
                runUsage = addProviderUsage(runUsage, event.usage)
                totalUsage = addProviderUsage(totalUsage, event.usage)
              }
              recordEvent(event)
            }
          }
          if (options.maxSteps !== undefined) loopInput.maxSteps = options.maxSteps
          if (options.maxAttempts !== undefined) loopInput.maxAttempts = options.maxAttempts
          if (options.retryDelayMs !== undefined) loopInput.retryDelayMs = options.retryDelayMs

          if (config.onPrepareNextStep || hasExtensions || config.flushStore) {
            loopInput.prepareNextStep = async ({ step, history, lastStep, toolsAllowed }) => {
              if (config.flushStore) await config.flushStore()
              let nextHistory = history
              let replaced: ChatProviderMessage[] | undefined
              if (config.onPrepareNextStep) {
                const candidate = await config.onPrepareNextStep({
                  step,
                  history,
                  lastStep,
                  signal: runController.signal
                })
                runController.signal.throwIfAborted()
                if (candidate) {
                  nextHistory = candidate
                  replaced = candidate
                }
              }
              await prepareExtensionStep(step, nextHistory, toolsAllowed)
              return replaced
            }
          }

          await runModelLoop(loopInput)
          if (config.flushStore) await config.flushStore()

          if (runController.signal.aborted) {
            aborted = true
            break
          }

          const followUps = takeQueuedItems(followUpQueue, followUpMode)
          if (followUps.length === 0) break
          for (const followUpText of followUps) {
            persistMessage(createUserMessage(followUpText))
          }
          if (config.flushStore) await config.flushStore()
        }
      } catch (error) {
        if (runController.signal.aborted) {
          aborted = true
        } else {
          terminalError = error instanceof Error ? error : new Error(String(error))
          throw terminalError
        }
      } finally {
        if (config.flushStore) {
          try {
            await config.flushStore()
          } catch {
            // Surface persistence errors during normal flow; avoid masking abort/turn errors in finally.
          }
        }
        if (beforeTurnCompleted) {
          const lastStep = collectedSteps.at(-1)
          const afterEvent: Parameters<ExtensionRunner['runAfterTurn']>[0] = {
            sessionId,
            assistantText: lastStep ? extractAssistantText(lastStep.assistant) : '',
            steps: collectedSteps.length,
            aborted
          }
          if (terminalError !== undefined) afterEvent.errorMessage = terminalError.message
          await extensionRunner.runAfterTurn(afterEvent)
        }
        externalSignal?.removeEventListener('abort', onExternalAbort)
        abortController = null
        running = false
        idlePromise = null
        resolveIdle()
      }

      const lastStep = collectedSteps.at(-1)
      return {
        text: lastStep ? extractAssistantText(lastStep.assistant) : '',
        steps: collectedSteps,
        toolTraces: collectedTraces,
        messages: tree.buildReplayMessages(),
        usage: runUsage,
        events: collectedEvents,
        aborted
      }
    },

    steer(text: string): void {
      const trimmed = text.trim()
      if (!trimmed) return
      steeringQueue.push(trimmed)
    },

    followUp(text: string): void {
      const trimmed = text.trim()
      if (!trimmed) return
      followUpQueue.push(trimmed)
    },

    abort(): void {
      abortController?.abort()
    },

    waitForIdle(): Promise<void> {
      return idlePromise ?? Promise.resolve()
    },

    reset(): void {
      config.assertNotDisposed?.()
      if (running) {
        throw new Error('Cannot reset while the harness is running.')
      }
      if (config.onReset) {
        tree = config.onReset()
      } else {
        tree = new SessionTree({ cwd, id: options.sessionId })
      }
      sessionId = options.sessionId ?? tree.header.id
      steeringQueue.length = 0
      steeringGeneration += 1
      followUpQueue.length = 0
      totalUsage = emptyAggregatedUsage()
      if (enableObservations) {
        observations = new TurnObservations()
      }
      rebuildRegistries()
    },

    subscribe(listener: (event: AgentEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    setActiveTools(names: readonly string[]): void {
      activeToolNames = [...names]
      activeRegistry = baseRegistry.withActiveTools(activeToolNames)
      currentSystemPrompt = rebuildSystemPrompt()
    },

    getActiveTools(): readonly string[] {
      return activeRegistry.definitions.map((definition) => definition.name)
    },

    getMessages(): readonly ChatProviderMessage[] {
      return tree.buildReplayMessages()
    },

    getTree(): SessionTree {
      return tree
    },

    getTotalUsage(): AggregatedUsage {
      return { ...totalUsage }
    }
  }

  return {
    harness,
    isRunning: () => running,
    getSystemPrompt: () => currentSystemPrompt,
    getActiveRegistry: () => activeRegistry,
    getSessionId: () => sessionId,
    getExtensionRunner: ensureExtensions
  }
}

/** Level-2 minimal coding harness with zero ambient disk discovery and Pi's 4-tool default substrate. */
function createMinimalHarness(options: MinimalHarnessOptions): MinimalHarness {
  const tree = new SessionTree({ cwd: options.cwd, id: options.sessionId })
  const runtime = createHarnessRuntime({
    options,
    tree,
    projectGuidance: options.projectGuidance
  })
  return runtime.harness
}

export { createHarnessRuntime, createMinimalHarness, extractAssistantText, resolveApprovalHandler }
export type { HarnessRuntimeConfig, HarnessRuntimeHandle }
