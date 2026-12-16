# @mico/agent-core

This private workspace package runs model turns and stateful agent sessions against a `ChatProvider` from `@mico/ai-providers` with zero Node built-in dependencies in runtime source. Use `runModelLoop` when the caller owns history and durability, or `createAgentController` for a Level-1 stateful mini harness. For a project session with skills, approvals, and context compaction, use [`@mico/coding-agent`](../coding-agent/README.md).

## Run a model turn (`runModelLoop`)

`runModelLoop` returns a `Promise<void>` without mutating the caller's `messages` array. Read streamed UI chunks from `emit`, subscribe to structured lifecycle events via `onEvent` (`AgentEvent`), and observe completed steps via `onStep`.

```ts
import { runModelLoop } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'

export async function answer(provider: ChatProvider, question: string, signal: AbortSignal) {
  const chunks: string[] = []
  await runModelLoop({
    provider,
    messages: [{ role: 'user', parts: [{ type: 'text', text: question }] }],
    thinkingEffort: 'none',
    maxSteps: 8,
    signal,
    emit(chunk) {
      if (chunk.type === 'text-delta') chunks.push(chunk.delta)
    }
  })
  return chunks.join('')
}
```

### Loop invariants and hooks

- **Step budgets (`maxSteps` / `StepLimitError`)**: Supply a positive integer `maxSteps` to bound model dispatches. Reaching `maxSteps` throws `StepLimitError` before preparing or dispatching another step.
- **Truncated tool-call guard**: When a model response ends with `finishReason: 'length'` and contains tool calls, those calls are never dispatched to `registry`. Each call settles immediately as an error (`errorKind: 'execution'`) so the model can retry with concise arguments on the next step.
- **Real-time tool settlement**: When `registry.executeBatch` invokes `callbacks.onExecutionSettled`, each tool emits `tool_execution_end` and its UI chunk immediately as it finishes while `AgentStep.toolResults` and replayed `tool` history remain in assistant submission order. Custom `ToolExecutionPort` implementations that omit settlement callbacks fall back to batch-end emission without double-emitting.
- **Reasoning replay preservation**: Redacted, signed, or metadata-carrying reasoning parts are retained on assistant messages even when their visible `text` is empty.
- **Structured events and usage**: `onEvent` streams `agent_start`, `step_start`, `text_delta`, `thinking_delta`, `tool_call`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `steering_applied`, `retry`, `step_end`, and `agent_end` (with `AggregatedUsage` computed via `emptyAggregatedUsage` / `addProviderUsage`).
- **Step preparation and transitions**:
  - `prepareStep(history, toolsAllowed)` builds each logical request once (including `messages`, `tools`, `cacheRetention`, `sessionId`, `maxTokens`, and `temperature`); transport retries reuse that exact request before any provider chunk arrives.
  - `prepareNextStep({ step, history, lastStep, toolsAllowed })` runs asynchronously between steps when the loop continues (seeing any queued steering messages and the current `toolsAllowed` state), allowing mid-turn compaction or history replacement.
  - `onAfterStep(step, { history, usage })` runs after `onStep`; return `{ action: 'stop' }` to finish cleanly after emitting `agent_end`, or `{ action: 'continue' }` to request another step even after a text-only reply.
- **Repeated failure guard and steering**: Three identical consecutive all-error tool batches trigger a recovery prompt; five disable tools and request a summary (`ToolLoopError` if ignored). `getSteering` snapshots pending user text at settled step boundaries and commits via synchronous `apply()` once after request preparation.

## Level-1 stateful mini harness (`createAgentController`)

`createAgentController` wraps `runModelLoop` with single-flight execution, conversation history, steering and follow-up queues (`'all'` or `'one-at-a-time'`), cumulative token usage, subscriber broadcasting, and cancellation.

```ts
import { createAgentController } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'

const provider = createFauxChatProvider({
  responses: [fauxResponse('Hello from Mico!')]
})

const agent = createAgentController({
  provider,
  systemPrompt: 'Be concise.',
  maxSteps: 6,
  cacheRetention: 'short',
  sessionId: 'demo-session'
})

const unsubscribe = agent.subscribe((event) => {
  if (event.type === 'text_delta') console.log(event.delta)
})

const result = await agent.prompt('Say hello')
unsubscribe()
console.log(result.text, result.usage.totalTokens)
```

Use `agent.steer(text)` to inject mid-turn corrections at the next settled step, `agent.followUp(text)` to queue subsequent turns drained automatically on clean completion (and paused on abort or error), `agent.continue()` to resume from a `user`, `tool`, or queued `assistant` tail, `agent.abort()` / `agent.waitForIdle()` to coordinate cancellation, and `agent.reset()` to clear state between runs.

## Bounded text generation

For a bounded title or summary, `TextGeneration.generate` returns plain text and rejects tool calls, incomplete streams, and output beyond the caller's character limit. The owner can cancel outstanding requests with `dispose()` and await their settlement with `drain()`. See the [public exports](src/index.ts) and [provider guide](../ai-providers/README.md).

## Verify this package

From the workspace root, run `pnpm --filter @mico/agent-core test`, `pnpm --filter @mico/agent-core typecheck`, or `pnpm --filter @mico/agent-core test:coverage`. Open `packages/agent-core/coverage/index.html` for the package suite's coverage report.
