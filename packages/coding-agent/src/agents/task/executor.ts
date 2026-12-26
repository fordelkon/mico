import {
  addProviderUsage,
  emptyAggregatedUsage,
  runModelLoop,
  StepLimitError,
  type TelemetryContext,
  type ToolBatchRequest
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  JsonValue,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  SubagentContextMode,
  SubagentOutputFormat,
  SubagentProfile
} from '@mico/protocol/schemas'
import type { TurnObservations } from '../../context/observations'
import { prepareTurnInput } from '../../context/provider-input'
import type { ToolRegistry } from '../../tools/registry'
import { createEnforcedChildDispatcher } from './dispatcher'
import { tryParseJsonValue } from './fork-context'
import type {
  ChildDispatcherContext,
  DelegateTaskToolOptions,
  WritableWorkerLoopOutcome
} from './types'
import { boundedSubagentProvider, SubagentWorkerError } from './worker-store'

interface RunWorkerModelLoopConfig {
  readonly baseChildRegistry: ToolRegistry
  readonly profile: SubagentProfile
  readonly allowedTools: readonly string[]
  readonly outputFormat: SubagentOutputFormat
  readonly workerObservations: TurnObservations
  readonly options: DelegateTaskToolOptions
  readonly dispatcherContext: ChildDispatcherContext
  readonly effectiveContextMode: SubagentContextMode
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkPrefixTokens: number
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly effectiveBudget: number
  readonly cacheRetention: CacheRetention
  readonly sharedPrefixKey: string
  readonly messages: readonly ChatProviderMessage[]
  readonly workerProvider: ChatProvider
  readonly workerThinkingEffort: ThinkingSelection
  readonly workerTelemetry?: TelemetryContext
  readonly signal: AbortSignal
  readonly parentSignal: AbortSignal
  readonly timeoutController: AbortController
}

async function runWorkerModelLoop(
  config: RunWorkerModelLoopConfig
): Promise<WritableWorkerLoopOutcome> {
  const {
    baseChildRegistry,
    profile,
    allowedTools,
    outputFormat,
    workerObservations,
    options,
    dispatcherContext,
    effectiveContextMode,
    forkPrefix,
    forkPrefixTokens,
    forkTools,
    forkSessionId,
    effectiveBudget,
    cacheRetention,
    sharedPrefixKey,
    messages,
    workerProvider,
    workerThinkingEffort,
    workerTelemetry,
    signal,
    parentSignal,
    timeoutController
  } = config

  const boundedProvider = boundedSubagentProvider(workerProvider)
  const dispatcher = createEnforcedChildDispatcher(
    baseChildRegistry,
    allowedTools,
    workerObservations,
    profile.mcpGate,
    options,
    dispatcherContext
  )

  // Schema-filtered tools in isolated mode; verbatim parent Token-0 tools in fork mode
  // while runtime dispatch strictly enforces `allowedTools` and `mcpGate`.
  const toolContext = {
    observations: workerObservations,
    definitions:
      effectiveContextMode === 'fork' && forkTools !== undefined
        ? forkTools
        : dispatcher.definitions,
    historyBudgets: dispatcher.historyBudgets
  }

  let callsLeft = profile.maxToolCalls
  let canCallTools = true
  let rawReport = ''
  let invocationSteps = 0
  let invocationUsage = emptyAggregatedUsage()
  let latestWorkerHistory: ChatProviderMessage[] = [...messages]

  const buildPreparedRequest = (
    history: readonly ChatProviderMessage[],
    allowToolsInStep: boolean
  ) => {
    const workerBudget = effectiveBudget - forkPrefixTokens
    if (workerBudget <= 0) {
      throw new SubagentWorkerError(
        'The subagent input token budget was reached. Narrow the assignment.'
      )
    }
    const { request, measurement } = prepareTurnInput({
      history,
      toolContext,
      applicationInputBudgetTokens: workerBudget,
      toolsAllowed: true,
      thinkingEffort: workerThinkingEffort,
      signal,
      prepareMessages: (projected) => [...projected]
    })
    if (forkPrefixTokens + measurement.estimatedInputTokens > effectiveBudget) {
      throw new SubagentWorkerError(
        'The subagent input token budget was reached. Narrow the assignment.'
      )
    }
    if (forkPrefix.length > 0) {
      request.messages = [...forkPrefix, ...request.messages]
    }
    request.cacheRetention = cacheRetention
    request.sessionId = effectiveContextMode === 'fork' ? forkSessionId : sharedPrefixKey
    request.collectPerformanceMetrics = true
    if (!allowToolsInStep && request.tools?.length) {
      request.toolChoice = 'none'
    }
    return request
  }

  try {
    const loopOptions: Parameters<typeof runModelLoop>[0] = {
      provider: boundedProvider,
      messages,
      signal,
      thinkingEffort: workerThinkingEffort,
      maxSteps: profile.maxSteps,
      maxAttempts: 1,
      prepareNextStep({ step, history, toolsAllowed }) {
        const nextCanCall = toolsAllowed && step < profile.maxSteps && callsLeft > 0
        if (nextCanCall && callsLeft > 2 && step < profile.maxSteps - 1) return
        const rounds = profile.maxSteps - step
        const text = nextCanCall
          ? `You have ${callsLeft} tool call${callsLeft === 1 ? '' : 's'} left across at most ${rounds} round${rounds === 1 ? '' : 's'}. Conclude now if evidence is sufficient.`
          : 'Produce your final report using the evidence collected so far.'
        return [...history, { role: 'user', parts: [{ type: 'text', text }] }]
      },
      prepareStep(history, toolsAllowed, { step }) {
        latestWorkerHistory = [...history]
        canCallTools = toolsAllowed && step < profile.maxSteps && callsLeft > 0
        return buildPreparedRequest(history, canCallTools)
      },
      registry: {
        executeBatch(request: ToolBatchRequest) {
          if (request.calls.length > (canCallTools ? callsLeft : 0)) {
            throw new SubagentWorkerError(
              `The subagent tool call limit (${profile.maxToolCalls}) was reached.`
            )
          }
          callsLeft -= request.calls.length
          return dispatcher.executeBatch(request)
        }
      },
      onEvent(event) {
        if (event.type === 'step_end') {
          invocationUsage = addProviderUsage(invocationUsage, event.usage)
        }
      },
      onStep(step) {
        invocationSteps += 1
        latestWorkerHistory = [...latestWorkerHistory, step.assistant]
        if (step.toolResults.length > 0) {
          latestWorkerHistory = [...latestWorkerHistory, { role: 'tool', parts: step.toolResults }]
          rawReport = ''
          return
        }
        for (const part of step.assistant.parts) {
          if (part.type === 'text') rawReport += part.text
        }
      }
    }
    if (workerTelemetry !== undefined) loopOptions.telemetry = workerTelemetry

    await runModelLoop(loopOptions)
    signal.throwIfAborted()

    let finalReport = rawReport.trim()
    if (!finalReport) {
      throw new SubagentWorkerError('The subagent returned an empty response.')
    }

    // JSON output validation with 1 automatic repair retry if malformed.
    let structuredOutput: JsonValue | undefined
    if (outputFormat === 'json') {
      structuredOutput = tryParseJsonValue(finalReport)
      if (structuredOutput === undefined && !signal.aborted) {
        const repairHistory: ChatProviderMessage[] = [
          ...latestWorkerHistory,
          {
            role: 'user',
            parts: [
              {
                type: 'text',
                text: 'Your previous response was not valid JSON. Reformat ONLY your previous findings into a strictly valid JSON value with no markdown fences or surrounding prose. Do not call any tools.'
              }
            ]
          }
        ]
        let repairedText = ''
        const repairOptions: Parameters<typeof runModelLoop>[0] = {
          provider: boundedProvider,
          messages: repairHistory,
          signal,
          thinkingEffort: workerThinkingEffort,
          maxSteps: 1,
          maxAttempts: 1,
          prepareStep(history) {
            return buildPreparedRequest(history, false)
          },
          registry: {
            executeBatch() {
              throw new SubagentWorkerError('Tool calls are disabled during JSON format repair.')
            }
          },
          onEvent(event) {
            if (event.type === 'step_end') {
              invocationUsage = addProviderUsage(invocationUsage, event.usage)
            }
          },
          onStep(step) {
            invocationSteps += 1
            latestWorkerHistory = [...repairHistory, step.assistant]
            for (const part of step.assistant.parts) {
              if (part.type === 'text') repairedText += part.text
            }
          }
        }
        if (workerTelemetry !== undefined) repairOptions.telemetry = workerTelemetry
        await runModelLoop(repairOptions)
        signal.throwIfAborted()

        const trimmedRepair = repairedText.trim()
        structuredOutput = tryParseJsonValue(trimmedRepair)
        if (structuredOutput === undefined) {
          return {
            status: 'failed',
            error: 'Invalid JSON output after repair retry.',
            finalReport: 'Subagent returned malformed JSON after one automatic repair retry.',
            latestWorkerHistory,
            invocationSteps,
            invocationUsage
          }
        }
        finalReport = JSON.stringify(structuredOutput)
      } else if (structuredOutput !== undefined) {
        finalReport = JSON.stringify(structuredOutput)
      }
    }

    return {
      status: 'completed',
      finalReport,
      structuredOutput,
      latestWorkerHistory,
      invocationSteps,
      invocationUsage
    }
  } catch (error) {
    if (parentSignal.aborted) {
      parentSignal.throwIfAborted()
    }
    const timedOut = timeoutController.signal.aborted
    const reason = timedOut
      ? `The subagent "${profile.id}" timed out after ${profile.timeoutMs}ms.`
      : error instanceof StepLimitError
        ? `The subagent "${profile.id}" reached its step limit (${profile.maxSteps}).`
        : error instanceof SubagentWorkerError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'The subagent failed unexpectedly.'
    return {
      status: timedOut ? 'timeout' : 'failed',
      error: reason,
      latestWorkerHistory,
      invocationSteps,
      invocationUsage
    }
  }
}

export { runWorkerModelLoop }
