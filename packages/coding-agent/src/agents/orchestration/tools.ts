import type { JsonObject } from '@mico/ai-providers'
import {
  SendAgentInputSchema,
  SpawnAgentInputSchema,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type {
  AgentOrchestrationPort,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentStopResult,
  SubagentWaitResult
} from '../../ports/subagent-orchestrator'
import {
  defineAgentTool,
  emitToolOutputDelta,
  registerTool,
  type RegisteredAgentTool
} from '../../tools/contract'

const StopAgentToolInputSchema = StopAgentInputSchema.extend({
  mode: z
    .enum(['wrap_up', 'abort'])
    .optional()
    .describe(
      "Stop behavior: 'abort' (default) terminates immediately; 'wrap_up' triggers one final tool-free synthesis turn before settling as partial_budget."
    )
})

function serializeWorktreeStatus(
  worktree: NonNullable<SubagentSpawnEntryResult['worktree']>
): JsonObject {
  return { state: worktree.state, mergePolicy: worktree.mergePolicy }
}

function serializeSpawnEntry(entry: SubagentSpawnEntryResult): JsonObject {
  const out: JsonObject = {
    runId: entry.runId,
    workerId: entry.workerId,
    role: entry.role,
    state: entry.state,
    status: entry.status,
    delegationDepth: entry.delegationDepth
  }
  if (entry.promotedToBackground !== undefined) {
    out.promotedToBackground = entry.promotedToBackground
  }
  if (entry.summary !== undefined) out.summary = entry.summary
  if (entry.artifactHandle !== undefined) out.artifactHandle = entry.artifactHandle
  if (entry.structuredOutput !== undefined) out.structuredOutput = entry.structuredOutput
  if (entry.error !== undefined) out.error = entry.error
  if (entry.usage !== undefined) out.usage = { ...entry.usage }
  if (entry.stepsUsed !== undefined) out.stepsUsed = entry.stepsUsed
  if (entry.effectiveContextMode !== undefined) {
    out.effectiveContextMode = entry.effectiveContextMode
  }
  if (entry.forkFallbackReason !== undefined) {
    out.forkFallbackReason = entry.forkFallbackReason
  }
  if (entry.worktree !== undefined) {
    const worktreeJson = serializeWorktreeStatus(entry.worktree)
    if (entry.worktree.worktreePath !== undefined) {
      worktreeJson.worktreePath = entry.worktree.worktreePath
    }
    out.worktree = worktreeJson
  }
  if (entry.appliedFiles !== undefined) out.appliedFiles = [...entry.appliedFiles]
  if (entry.patchCommitted !== undefined) out.patchCommitted = entry.patchCommitted
  if (entry.patchRolledBack !== undefined) out.patchRolledBack = entry.patchRolledBack
  return out
}

function serializeSpawnResult(result: SubagentSpawnResult): JsonObject {
  const runs = result.runs.map(serializeSpawnEntry)
  if (runs.length === 1) {
    return {
      ...runs[0],
      runs
    }
  }
  return { runs }
}

function serializeSendResult(result: SubagentSendResult): JsonObject {
  const out: JsonObject = {
    runId: result.runId,
    workerId: result.workerId,
    role: result.role,
    delivery: result.delivery,
    state: result.state
  }
  if (result.summary !== undefined) out.summary = result.summary
  if (result.artifactHandle !== undefined) out.artifactHandle = result.artifactHandle
  if (result.structuredOutput !== undefined) out.structuredOutput = result.structuredOutput
  if (result.error !== undefined) out.error = result.error
  if (result.usage !== undefined) out.usage = { ...result.usage }
  if (result.stepsUsed !== undefined) out.stepsUsed = result.stepsUsed
  if (result.worktree) out.worktree = serializeWorktreeStatus(result.worktree)
  return out
}

function subagentSettlementKey(run: SubagentWaitResult['completed'][number]): string {
  // SendAgent can resume a run and settle it again in the same millisecond.
  return JSON.stringify([
    run.runId,
    run.state,
    run.finishedAt ?? run.updatedAt,
    run.budget.stepsUsed
  ])
}

function serializeWaitResult(result: SubagentWaitResult): JsonObject {
  const formatRun = (run: SubagentWaitResult['completed'][number]): JsonObject => {
    const entry: JsonObject = {
      runId: run.runId,
      workerId: run.workerId,
      role: run.role,
      state: run.state,
      delegationDepth: run.delegationDepth,
      stepsUsed: run.budget.stepsUsed
    }
    if (run.summary !== undefined) entry.summary = run.summary
    if (run.artifactHandle !== undefined) entry.artifactHandle = run.artifactHandle
    if (run.structuredOutput !== undefined) entry.structuredOutput = run.structuredOutput
    if (run.error !== undefined) entry.error = run.error
    if (run.worktree) entry.worktree = serializeWorktreeStatus(run.worktree)
    return entry
  }
  return {
    completed: result.completed.map(formatRun),
    pending: result.pending.map(formatRun),
    timedOut: result.timedOut
  }
}

function serializeStopResult(result: SubagentStopResult): JsonObject {
  const out: JsonObject = {
    runId: result.runId,
    workerId: result.workerId,
    mode: result.mode,
    state: result.state
  }
  if (result.summary !== undefined) out.summary = result.summary
  if (result.worktreeDiscarded !== undefined) out.worktreeDiscarded = result.worktreeDiscarded
  return out
}

function createSpawnAgentTool(orchestrator: AgentOrchestrationPort, foregroundOnly = false) {
  return defineAgentTool({
    name: 'SpawnAgent',
    description: foregroundOnly
      ? 'Run one worker or a parallel batch in the foreground. All results return together. Background requests are treated as foreground.'
      : 'Run one worker or a parallel batch using the available roles. Supports isolated or warm-fork context, foreground or background execution, and structured reports. Writable roles require worktree isolation and exclusive path leases.',
    promptSnippet: foregroundOnly
      ? 'Run one or more foreground workers and return their reports.'
      : 'Spawn one or a parallel batch of specialized subagents (foreground or background).',
    inputSchema: SpawnAgentInputSchema,
    isConcurrencySafe: () => true,
    operation: (input) => orchestrator.spawnOperation?.(input) ?? { kind: 'unknown' },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.spawn(input, {
        parentToolCallId: context.toolCallId,
        signal: context.signal
      })
      const lines = result.runs.map(
        (run) =>
          `[${run.role}] (${run.runId}): ${run.status === 'running_in_background' ? 'running_in_background' : run.state}`
      )
      emitToolOutputDelta(context, {
        stream: 'preview',
        delta: `${lines.join('\n')}\n`
      })
      const payload = serializeSpawnResult(result)
      return {
        output: JSON.stringify(payload),
        details: payload
      }
    }
  })
}

function createSendAgentTool(orchestrator: AgentOrchestrationPort) {
  return defineAgentTool({
    name: 'SendAgent',
    description:
      'Steer a live subagent or resume a settled subagent with persisted history. Changes in a ready_for_merge worktree remain isolated and require manual review. Resume these changes only while the original worktree is available.',
    promptSnippet: 'Steer a live subagent mid-run or resume a settled subagent with full history.',
    inputSchema: SendAgentInputSchema,
    isConcurrencySafe: () => true,
    operation: (input) => orchestrator.sendOperation?.(input.runId) ?? { kind: 'unknown' },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.send(input, {
        parentToolCallId: context.toolCallId,
        signal: context.signal
      })
      const payload = serializeSendResult(result)
      return {
        output: JSON.stringify(payload),
        details: payload
      }
    }
  })
}

function createWaitAgentsTool(orchestrator: AgentOrchestrationPort) {
  return defineAgentTool({
    name: 'WaitAgents',
    description:
      'Wait for all or any of the specified background/promoted subagent runIds to settle, with an optional timeout that returns current status without cancelling still-running agents.',
    promptSnippet: 'Await completion of one or more background subagents.',
    inputSchema: WaitAgentsInputSchema,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.wait(input, {
        parentToolCallId: context.toolCallId,
        signal: context.signal
      })
      const payload = serializeWaitResult(result)
      return {
        output: JSON.stringify(payload),
        details: {
          ...payload,
          completedSettlementKeys: result.completed.map(subagentSettlementKey)
        }
      }
    }
  })
}

function createStopAgentTool(orchestrator: AgentOrchestrationPort) {
  return defineAgentTool({
    name: 'StopAgent',
    description:
      "Stop a running subagent immediately (mode: 'abort', default) or gracefully trigger one final tool-free wrap-up synthesis turn (mode: 'wrap_up'), optionally discarding its manual-merge worktree.",
    promptSnippet: 'Stop or gracefully wrap up a running subagent.',
    inputSchema: StopAgentToolInputSchema,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.stop(input, {
        parentToolCallId: context.toolCallId,
        signal: context.signal
      })
      const payload = serializeStopResult(result)
      return {
        output: JSON.stringify(payload),
        details: payload
      }
    }
  })
}

function createSubagentTools(
  orchestrator: AgentOrchestrationPort,
  foregroundOnly = false
): RegisteredAgentTool[] {
  return [
    registerTool(createSpawnAgentTool(orchestrator, foregroundOnly)),
    registerTool(createSendAgentTool(orchestrator)),
    registerTool(createWaitAgentsTool(orchestrator)),
    registerTool(createStopAgentTool(orchestrator))
  ]
}

export {
  StopAgentToolInputSchema,
  createSendAgentTool,
  createSpawnAgentTool,
  createStopAgentTool,
  createSubagentTools,
  createWaitAgentsTool,
  subagentSettlementKey
}
