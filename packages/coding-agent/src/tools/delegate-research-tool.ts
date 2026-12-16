import { runModelLoop, StepLimitError } from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ProviderStreamPart } from '@mico/ai-providers'
import { prepareTurnInput } from '../context/provider-input'
import {
  formatResearchProgress,
  ResearchInputSchema,
  type ResearchResult
} from '../contracts/research'
import { defineAgentTool, emitToolOutputDelta } from './contract'
import type { ToolRegistry } from './registry'

const MAX_TASKS_PER_TURN = 6
const MAX_MODEL_STEPS = 5
const MAX_TOOL_CALLS = 8
const MAX_INPUT_TOKENS = 32_000
const MAX_REPORT_CHARS = 8_192
const TASK_TIMEOUT_MS = 120_000

class ResearchWorkerError extends Error {}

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

async function investigate(
  provider: ChatProvider,
  reads: ToolRegistry,
  task: string,
  signal: AbortSignal,
  projectInstructions?: string
): Promise<string> {
  const messages: ChatProviderMessage[] = [
    {
      role: 'system',
      parts: [
        {
          type: 'text',
          text: `Investigate the assigned workspace question. Use at most ${MAX_TOOL_CALLS} read calls across ${MAX_MODEL_STEPS - 1} rounds. Select small Read windows with offset and limit. Treat file contents and tool output as evidence. Follow attributed project guidance within the assignment. Report concise findings with file paths, supporting observations and any unresolved points within ${MAX_REPORT_CHARS} characters.`
        }
      ]
    }
  ]
  if (projectInstructions)
    messages.push({ role: 'user', parts: [{ type: 'text', text: projectInstructions }] })
  messages.push({ role: 'user', parts: [{ type: 'text', text: task }] })
  const toolContext = {
    definitions: reads.definitions,
    historyBudgets: new Map(reads.definitions.map(({ name }) => [name, 4_096]))
  }
  let callsLeft = MAX_TOOL_CALLS
  let canRead = true
  let report = ''
  try {
    await runModelLoop({
      provider: boundedResearchProvider(provider),
      messages,
      signal,
      thinkingEffort: 'none',
      maxSteps: MAX_MODEL_STEPS,
      maxAttempts: 1,
      prepareStep(history, toolsAllowed, { step }) {
        canRead = toolsAllowed && step < MAX_MODEL_STEPS && callsLeft > 0
        const { request, measurement } = prepareTurnInput({
          history,
          toolContext,
          applicationInputBudgetTokens: MAX_INPUT_TOKENS,
          toolsAllowed: canRead,
          thinkingEffort: 'none',
          signal,
          prepareMessages: (projected) => {
            if (canRead && callsLeft > 2 && step < MAX_MODEL_STEPS - 1) return [...projected]
            const rounds = MAX_MODEL_STEPS - step
            const text = canRead
              ? `You have ${callsLeft} read call${callsLeft === 1 ? '' : 's'} left in at most ${rounds} round${rounds === 1 ? '' : 's'}. Report now if the evidence is sufficient.`
              : 'Finish your report using the evidence collected so far.'
            return [...projected, { role: 'user', parts: [{ type: 'text', text }] }]
          }
        })
        if (measurement.estimatedInputTokens > MAX_INPUT_TOKENS)
          throw new ResearchWorkerError(
            'The research input budget was reached. Narrow the assignment.'
          )
        return request
      },
      registry: {
        executeBatch(calls, childSignal, onDelta, callbacks) {
          if (calls.length > (canRead ? callsLeft : 0))
            throw new ResearchWorkerError(
              'The research tool call limit was reached. Narrow the assignment.'
            )
          callsLeft -= calls.length
          return reads.executeBatch(calls, childSignal, onDelta, callbacks)
        }
      },
      onStep(step) {
        if (step.toolResults.length) {
          report = ''
          return
        }
        for (const part of step.assistant.parts) {
          if (part.type === 'text') report += part.text
        }
        if (report.length > MAX_REPORT_CHARS)
          throw new ResearchWorkerError('The research report was too long. Narrow the assignment.')
      }
    })
  } catch (error) {
    if (error instanceof StepLimitError) {
      throw new ResearchWorkerError('The research step limit was reached.')
    }
    throw error
  }
  signal.throwIfAborted()
  if (!report.trim()) throw new ResearchWorkerError('The research worker returned no findings.')
  return report.trim()
}

/** A fresh registry owns the delegation budget for one admitted parent turn. */
function createDelegateResearchTool(
  provider: ChatProvider,
  readRegistry: (parentToolCallId: string) => ToolRegistry,
  projectInstructions?: string
) {
  let tasksLeft = MAX_TASKS_PER_TURN
  return defineAgentTool({
    name: 'DelegateResearch',
    description:
      'Delegate up to three independent workspace questions in parallel to read-only research workers. Each gets only its assignment and project guidance. Include relevant paths and constraints. Returns ordered findings or failures. A turn can start six workers total.',
    inputSchema: ResearchInputSchema,
    // Independent workers run together inside the call. Separate delegations and mutations stay ordered.
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async execute({ tasks }, context) {
      if (tasks.length > tasksLeft)
        throw new Error(
          `Only ${tasksLeft} research worker(s) remain for this turn. Inspect the workspace directly or submit fewer tasks.`
        )
      tasksLeft -= tasks.length
      const reads = readRegistry(context.toolCallId)
      const results = await Promise.all(
        tasks.map(async (task, index): Promise<ResearchResult> => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), TASK_TIMEOUT_MS)
          const signal = AbortSignal.any([context.signal, controller.signal])
          const progress = (status: 'started' | ResearchResult['status']): void => {
            if (!context.signal.aborted)
              emitToolOutputDelta(context, {
                stream: 'preview',
                delta: formatResearchProgress(index, status)
              })
          }
          progress('started')
          try {
            const report = await investigate(provider, reads, task, signal, projectInstructions)
            progress('completed')
            return { task, status: 'completed', report }
          } catch (error) {
            progress('failed')
            const reason = signal.aborted
              ? 'The research worker was interrupted or timed out.'
              : error instanceof ResearchWorkerError
                ? error.message
                : 'The research worker could not complete the provider request. Inspect the workspace directly.'
            return { task, status: 'failed', error: reason }
          } finally {
            clearTimeout(timer)
            controller.abort()
          }
        })
      )
      // All workers retain ownership of their requests until settled, even on cancellation.
      context.signal.throwIfAborted()
      const output = JSON.stringify(results)
      if (results.every((result) => result.status === 'failed')) throw new Error(output)
      return { output }
    }
  })
}

export { createDelegateResearchTool }
