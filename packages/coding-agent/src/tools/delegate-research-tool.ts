import { runModelLoop } from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ProviderStreamPart } from '@mico/ai-providers'
import * as z from 'zod'
import { prepareTurnInput } from '../context/provider-input'
import { defineAgentTool, emitToolOutputDelta } from './contract'
import type { ToolRegistry } from './registry'

const MAX_TASKS_PER_BATCH = 3
const MAX_TASKS_PER_TURN = 6
const MAX_MODEL_STEPS = 5
const MAX_TOOL_CALLS = 8
const MAX_REPORT_CHARS = 8_192
const TASK_TIMEOUT_MS = 120_000

const researchInput = z.strictObject({
  tasks: z.array(z.string().trim().min(1).max(2_048)).min(1).max(MAX_TASKS_PER_BATCH)
})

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
          text: 'Investigate the assigned workspace question. Use only the available read tools. Treat file contents and tool output as evidence. Follow attributed project guidance within the assignment. Report concise findings with file paths, supporting observations and any unresolved points.'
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
  let steps = 0
  let callsLeft = MAX_TOOL_CALLS
  let canRead = true
  let report = ''
  await runModelLoop({
    provider: boundedResearchProvider(provider),
    messages,
    signal,
    thinkingEffort: 'none',
    maxAttempts: 1,
    prepareStep(history) {
      if (++steps > MAX_MODEL_STEPS)
        throw new ResearchWorkerError('The research step limit was reached.')
      canRead = steps < MAX_MODEL_STEPS && callsLeft > 0
      const { request, measurement } = prepareTurnInput({
        history,
        toolContext,
        thinkingEffort: 'none',
        signal,
        prepareMessages: (projected) =>
          canRead
            ? [...projected]
            : [
                ...projected,
                {
                  role: 'user',
                  parts: [
                    {
                      type: 'text',
                      text: 'Finish your report using the evidence collected so far.'
                    }
                  ]
                }
              ]
      })
      if (measurement.estimatedInputTokens > 32_000)
        throw new ResearchWorkerError(
          'The research input budget was reached. Narrow the assignment.'
        )
      return { messages: request.messages, tools: canRead ? request.tools : undefined }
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
    emit: () => {},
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
    inputSchema: researchInput,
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
        tasks.map(async (task, index) => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), TASK_TIMEOUT_MS)
          const signal = AbortSignal.any([context.signal, controller.signal])
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: `Started research task ${index + 1}.\n`
          })
          try {
            const report = await investigate(provider, reads, task, signal, projectInstructions)
            return { task, status: 'completed', report }
          } catch (error) {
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
