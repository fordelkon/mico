import {
  runModelLoop,
  StepLimitError,
  type ToolBatchRequest,
  type ToolCall,
  type ToolExecution
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ProviderStreamPart
} from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { TurnObservations } from '../../context/observations'
import { prepareTurnInput } from '../../context/provider-input'
import { type RegisteredAgentTool, registerTool } from '../../tools/contract'
import { SessionApprovalRules } from '../../governance/policy'
import { createReadToolResult } from '../../tools/read-tool-result'
import type { ToolRegistry } from '../../tools/registry'
import {
  createToolProgram,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from '../../tools/code-mode/tool-program'
import { buildSettledForkPrefix } from './fork-context'
import {
  buildForkTaskPrefix,
  findMissingPremiseVerdicts,
  isolatedSystemPrompt,
  mergePremiseVerdictsFollowUp
} from './premise-guard'
import {
  DEFAULT_FORK_INPUT_TOKENS,
  MAX_INPUT_TOKENS,
  MAX_REPORT_CHARS,
  MAX_TOOL_CALLS,
  WORKER_EXTRA_TOOL_HISTORY_BYTES,
  type InvestigateConfig,
  type InvestigateOutcome,
  type RequiredMemoryPremise,
  type WorkerReadRegistry,
  type WorkerReadTaintHooks
} from './types'

class ResearchWorkerError extends Error {}

/**
 * Builds a strictly read-only worker tool registry wrapping the parent's authorized
 * read registry (`Read`, `Glob`, `Grep`) plus worker-scoped `ReadToolResult` (bound to
 * this worker's own `TurnObservations`) and `RunToolProgram` (backed by `baseReads`),
 * inheriting parent's interceptors and authorization audit hooks via `createBoundRegistry`.
 */
function createWorkerReadRegistry(
  baseReads: ToolRegistry,
  workerObservations: TurnObservations,
  taintHooks?: WorkerReadTaintHooks
): WorkerReadRegistry {
  const initialTaint = taintHooks?.getInitialTaint?.()
  let observedPrivate = Boolean(initialTaint?.privateDataRead)
  let observedUntrusted = Boolean(initialTaint?.untrustedExternalIngested)
  const reportTaint = (summary: ProgramTaintSummary): void => {
    observedPrivate = observedPrivate || summary.privateDataRead
    observedUntrusted = observedUntrusted || summary.untrustedExternalIngested
    if (summary.privateDataRead || summary.untrustedExternalIngested) {
      taintHooks?.onTaintObserved?.({
        privateDataRead: observedPrivate,
        untrustedExternalIngested: observedUntrusted
      })
    }
  }

  const baseNames = new Set(baseReads.definitions.map((definition) => definition.name))
  const extraTools: RegisteredAgentTool[] = []
  if (!baseNames.has('ReadToolResult')) {
    extraTools.push(registerTool(createReadToolResult(workerObservations)))
  }
  if (!baseNames.has('RunToolProgram')) {
    const programOptions: ToolProgramOptions = {
      getInitialTaint: () => ({
        privateDataRead: observedPrivate,
        untrustedExternalIngested: observedUntrusted
      }),
      onTaintObserved: reportTaint
    }
    extraTools.push(registerTool(createToolProgram(() => baseReads, programOptions)))
  }
  const extraRegistry = baseReads.createBoundRegistry(extraTools, {
    sessionRules: new SessionApprovalRules()
  })
  const extraNames = new Set(extraRegistry.definitions.map((definition) => definition.name))
  const definitions = [...baseReads.definitions, ...extraRegistry.definitions]
  const historyBudgets = new Map<string, number>()
  for (const definition of baseReads.definitions) {
    historyBudgets.set(definition.name, 4_096)
  }
  for (const definition of extraRegistry.definitions) {
    historyBudgets.set(definition.name, WORKER_EXTRA_TOOL_HISTORY_BYTES)
  }

  const recordDirectTaint = (executions: readonly ToolExecution[]): void => {
    for (const execution of executions) {
      if (execution.result.isError) continue
      if (
        execution.result.toolName === 'Read' ||
        execution.result.toolName === 'Grep' ||
        execution.result.toolName === 'ReadToolResult'
      ) {
        reportTaint({ privateDataRead: true, untrustedExternalIngested: false })
      }
    }
  }

  return {
    definitions,
    historyBudgets,
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      const { calls } = request
      let hasExtra = false
      let hasBase = false
      for (const call of calls) {
        if (extraNames.has(call.toolName)) hasExtra = true
        else hasBase = true
      }
      if (!hasExtra) {
        const settled = await baseReads.executeBatch(request)
        recordDirectTaint(settled)
        return settled
      }
      if (!hasBase) {
        const settled = await extraRegistry.executeBatch(request)
        recordDirectTaint(settled)
        return settled
      }

      const segments: Array<{ isExtra: boolean; calls: ToolCall[] }> = []
      for (const call of calls) {
        const isExtra = extraNames.has(call.toolName)
        const last = segments.at(-1)
        if (last && last.isExtra === isExtra) {
          last.calls.push(call)
        } else {
          segments.push({ isExtra, calls: [call] })
        }
      }
      const executions: ToolExecution[] = []
      for (const segment of segments) {
        request.signal.throwIfAborted()
        const segmentRequest: ToolBatchRequest = { ...request, calls: segment.calls }
        const settled = segment.isExtra
          ? await extraRegistry.executeBatch(segmentRequest)
          : await baseReads.executeBatch(segmentRequest)
        recordDirectTaint(settled)
        executions.push(...settled)
      }
      return executions
    }
  }
}

/** Count full chunks as well as incremental deltas before the worker loop retains them. */
function boundedResearchProvider(provider: ChatProvider): ChatProvider {
  let bytes = 0
  return {
    getModelCapabilities: provider.getModelCapabilities,
    async stream(input) {
      const stream = await provider.stream(input)
      return (async function* (): AsyncGenerator<ProviderStreamPart> {
        for await (const part of stream) {
          input.signal.throwIfAborted()
          bytes += Buffer.byteLength(JSON.stringify(part))
          if (bytes > 512 * 1024)
            throw new ResearchWorkerError(
              'The research output budget was reached. Narrow the assignment.'
            )
          yield part
        }
      })()
    }
  }
}

async function investigate(config: InvestigateConfig): Promise<InvestigateOutcome> {
  const {
    provider,
    baseReads,
    task,
    signal,
    sharedPrefixKey,
    cacheRetention,
    steps,
    thinkingEffort,
    outputFormat,
    projectInstructions,
    forkContext,
    requirePremiseVerdicts,
    requiredMemoryPremises,
    telemetry,
    getInitialTaint,
    onTaintObserved,
    onUsage,
    getMidRunStopReason
  } = config

  const forkPrefix = forkContext ? buildSettledForkPrefix(forkContext.messages) : []
  const forkPrefixTokens =
    forkPrefix.length > 0 ? estimatePreparedContextTokens(forkPrefix, []).estimatedInputTokens : 0
  const effectiveBudget = forkContext
    ? Math.max(
        MAX_INPUT_TOKENS,
        forkContext.inputBudgetTokens !== undefined &&
          Number.isFinite(forkContext.inputBudgetTokens)
          ? forkContext.inputBudgetTokens
          : DEFAULT_FORK_INPUT_TOKENS
      )
    : MAX_INPUT_TOKENS
  const effectiveCacheRetention: CacheRetention = forkContext?.cacheRetention ?? cacheRetention

  const messages: ChatProviderMessage[] = forkContext
    ? [
        {
          role: 'user',
          parts: [
            {
              type: 'text',
              text: `${buildForkTaskPrefix(requirePremiseVerdicts, outputFormat)}${task}`
            }
          ]
        }
      ]
    : [
        {
          role: 'system',
          parts: [
            {
              type: 'text',
              text: isolatedSystemPrompt(steps, requirePremiseVerdicts, outputFormat)
            }
          ]
        }
      ]
  if (!forkContext) {
    if (projectInstructions)
      messages.push({ role: 'user', parts: [{ type: 'text', text: projectInstructions }] })
    messages.push({ role: 'user', parts: [{ type: 'text', text: task }] })
  }

  const workerObservations = new TurnObservations()
  const workerReads = createWorkerReadRegistry(baseReads, workerObservations, {
    getInitialTaint,
    onTaintObserved
  })

  // CRITICAL KV-CACHE INVARIANT: in fork mode, keep the parent's verbatim Token-0 tool
  // definitions so the prefix matches byte-for-byte, while runtime execution stays pinned
  // exclusively to the read-only `workerReads` registry (Read, Glob, Grep, ReadToolResult, RunToolProgram).
  const toolContext = {
    observations: workerObservations,
    definitions: forkContext?.tools ?? workerReads.definitions,
    historyBudgets: workerReads.historyBudgets
  }
  const boundedProvider = boundedResearchProvider(provider)
  let callsLeft = MAX_TOOL_CALLS
  let canRead = true
  let report = ''
  let completedSteps = 0
  let latestWorkerHistory: ChatProviderMessage[] = messages

  const buildPreparedRequest = (
    history: readonly ChatProviderMessage[],
    allowToolsInStep: boolean
  ) => {
    const workerBudget = effectiveBudget - forkPrefixTokens
    if (workerBudget <= 0)
      throw new ResearchWorkerError('The research input budget was reached. Narrow the assignment.')
    // Keep tool definitions serialized identically across all steps so the
    // final synthesis step hits the prompt cache instead of invalidating Token 0.
    const { request, measurement } = prepareTurnInput({
      history,
      toolContext,
      applicationInputBudgetTokens: workerBudget,
      toolsAllowed: true,
      thinkingEffort,
      signal,
      prepareMessages: (projected) => [...projected]
    })
    if (forkPrefixTokens + measurement.estimatedInputTokens > effectiveBudget)
      throw new ResearchWorkerError('The research input budget was reached. Narrow the assignment.')
    if (forkPrefix.length > 0) {
      // Prepend the settled parent prefix verbatim after worker observation projection so
      // worker history budgets never mutate parent tool results or break KV-cache hits.
      request.messages = [...forkPrefix, ...request.messages]
    }
    request.cacheRetention = effectiveCacheRetention
    if (forkContext) {
      if (forkContext.sessionId !== undefined) {
        request.sessionId = forkContext.sessionId
      }
    } else {
      request.sessionId = sharedPrefixKey
    }
    request.collectPerformanceMetrics = true
    if (!allowToolsInStep && request.tools?.length) {
      request.toolChoice = 'none'
    }
    return request
  }

  const loopOptions: Parameters<typeof runModelLoop>[0] = {
    provider: boundedProvider,
    messages,
    signal,
    thinkingEffort,
    maxSteps: steps,
    maxAttempts: 1,
    prepareNextStep({ step, history, toolsAllowed }) {
      const nextCanRead = toolsAllowed && step < steps && callsLeft > 0
      if (nextCanRead && callsLeft > 2 && step < steps - 1) return
      const rounds = steps - step
      const text = nextCanRead
        ? `You have ${callsLeft} read call${callsLeft === 1 ? '' : 's'} left in at most ${rounds} round${rounds === 1 ? '' : 's'}. Report now if the evidence is sufficient.`
        : 'Finish your report using the evidence collected so far.'
      // Append reminders into worker history so subsequent steps preserve an exact KV prefix.
      return [...history, { role: 'user', parts: [{ type: 'text', text }] }]
    },
    prepareStep(history, toolsAllowed, { step }) {
      const stopReason = getMidRunStopReason(step)
      if (stopReason !== null) throw new ResearchWorkerError(stopReason)
      latestWorkerHistory = [...history]
      canRead = toolsAllowed && step < steps && callsLeft > 0
      return buildPreparedRequest(history, canRead)
    },
    registry: {
      executeBatch(request: ToolBatchRequest) {
        const { calls } = request
        if (calls.length > (canRead ? callsLeft : 0))
          throw new ResearchWorkerError(
            'The research tool call limit was reached. Narrow the assignment.'
          )
        callsLeft -= calls.length
        return workerReads.executeBatch(request)
      }
    },
    onEvent(event) {
      if (event.type === 'step_end') {
        onUsage(event.usage)
      }
    },
    onStep(step) {
      completedSteps += 1
      latestWorkerHistory = [...latestWorkerHistory, step.assistant]
      if (step.toolResults.length) {
        report = ''
        return
      }
      for (const part of step.assistant.parts) {
        if (part.type === 'text') report += part.text
      }
    }
  }
  if (telemetry !== undefined) loopOptions.telemetry = telemetry

  try {
    await runModelLoop(loopOptions)
  } catch (error) {
    if (error instanceof StepLimitError) {
      throw new ResearchWorkerError('The research step limit was reached.')
    }
    throw error
  }
  signal.throwIfAborted()
  const trimmed = report.trim()
  if (!trimmed) throw new ResearchWorkerError('The research worker returned no findings.')

  let finalReport = trimmed
  let missingVerdicts: RequiredMemoryPremise[] = []
  if (requirePremiseVerdicts && requiredMemoryPremises.length > 0) {
    missingVerdicts = findMissingPremiseVerdicts(finalReport, requiredMemoryPremises, outputFormat)
    const canRunFollowUp =
      missingVerdicts.length > 0 &&
      completedSteps < steps &&
      !signal.aborted &&
      getMidRunStopReason(completedSteps + 1) === null
    if (canRunFollowUp) {
      const missingList = missingVerdicts.map((item) => item.label).join(', ')
      const followUpInstruction =
        outputFormat === 'json'
          ? `Your JSON report omitted required premiseVerdicts for: ${missingList}. Using only the evidence already collected, output ONLY a valid JSON object {"premiseVerdicts": {"<source>": "confirmed | contradicted (<evidence>) | not checked"}} covering each missing item.`
          : `Your report omitted required Premise Verdicts for: ${missingList}. Using only the evidence already collected, output ONLY a "Premise Verdicts:" section with one bullet per missing item using the format "- [memory: <source>]: confirmed | contradicted (<evidence>) | not checked".`
      const followUpHistory: ChatProviderMessage[] = [
        ...latestWorkerHistory,
        { role: 'user', parts: [{ type: 'text', text: followUpInstruction }] }
      ]
      let followUpReport = ''
      const followUpOptions: Parameters<typeof runModelLoop>[0] = {
        provider: boundedProvider,
        messages: followUpHistory,
        signal,
        thinkingEffort,
        maxSteps: 1,
        maxAttempts: 1,
        prepareStep(history) {
          return buildPreparedRequest(history, false)
        },
        registry: {
          executeBatch() {
            throw new ResearchWorkerError('Tool calls are disabled during premise verdict repair.')
          }
        },
        onEvent(event) {
          if (event.type === 'step_end') {
            onUsage(event.usage)
          }
        },
        onStep(step) {
          for (const part of step.assistant.parts) {
            if (part.type === 'text') followUpReport += part.text
          }
        }
      }
      if (telemetry !== undefined) followUpOptions.telemetry = telemetry
      try {
        await runModelLoop(followUpOptions)
        signal.throwIfAborted()
        if (followUpReport.trim()) {
          finalReport = mergePremiseVerdictsFollowUp(finalReport, followUpReport, outputFormat)
          missingVerdicts = findMissingPremiseVerdicts(
            finalReport,
            requiredMemoryPremises,
            outputFormat
          )
        }
      } catch (error) {
        if (signal.aborted) throw error
        // Keep the completed findings and surface unverifiedPremises rather than discarding work.
      }
    }
  }

  // Retain bounded findings instead of discarding completed multi-step research on overflow.
  const boundedReport =
    finalReport.length > MAX_REPORT_CHARS
      ? `${finalReport.slice(0, MAX_REPORT_CHARS - 28).trimEnd()}\n\n[Research report truncated.]`
      : finalReport
  return {
    report: boundedReport,
    unverifiedPremises: missingVerdicts.map((item) => item.label)
  }
}

export { ResearchWorkerError, investigate }
