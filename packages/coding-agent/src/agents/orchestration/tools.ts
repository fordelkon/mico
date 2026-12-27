import type { JsonObject } from '@mico/ai-providers'
import {
  ManagedSpawnAgentDeclarationSchema,
  ManagedSendAgentInputSchema,
  ManagedWaitAgentsInputSchema,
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
  toProviderInputSchema,
  type RegisteredAgentTool
} from '../../tools/contract'
import {
  prepareSendArguments,
  prepareSpawnArguments,
  prepareStopArguments,
  prepareWaitArguments
} from '../../tools/subagent-arguments'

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
  const status: JsonObject = { state: worktree.state, mergePolicy: worktree.mergePolicy }
  if (worktree.diffStat) {
    const { filesChanged, insertions, deletions } = worktree.diffStat
    status.diffStat = { filesChanged, insertions, deletions }
  }
  return status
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
  if (result.launchErrors?.length) {
    return { runs, launchErrors: result.launchErrors.map((failure) => ({ ...failure })) }
  }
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
  const payload: JsonObject = {
    completed: result.completed.map(formatRun),
    pending: result.pending.map(formatRun),
    timedOut: result.timedOut
  }
  if (result.messages?.length) payload.messages = result.messages.map((entry) => ({ ...entry }))
  if (result.interrupted) payload.interrupted = true
  return payload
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

function createSpawnAgentTool(
  orchestrator: AgentOrchestrationPort,
  foregroundOnly = false,
  managedDelegation = false
) {
  return defineAgentTool({
    name: 'SpawnAgent',
    description: [
      'Provide exactly one of {"task":"Inspect the parser"} or {"agents":[{"role":"explorer","task":"Trace input"},{"role":"planner","task":"Plan tests"}]}. Use available roles. Give each writable worker disjoint ownedPaths in its own assignment.',
      foregroundOnly
        ? 'All workers run in the foreground. Background requests are treated as foreground.'
        : managedDelegation
          ? 'Mico schedules workers and applies the user’s limits. Track pending work by runs[].runId. Use detached:true only for an explicit request to return before completion.'
          : 'Use background:true to work alongside workers. A worker message can return the batch early. Track pending work by runs[].runId. Use detached:true only for an explicit request to return before completion.',
      'On partial launch, launchErrors identifies unstarted assignments by zero-based index. Retry only those assignments.'
    ].join(' '),
    promptSnippet: foregroundOnly
      ? 'Run one or more foreground workers and return their reports.'
      : 'Spawn one or a parallel batch of specialized subagents.',
    inputSchema: SpawnAgentInputSchema,
    prepareArguments: (input) => prepareSpawnArguments(input, managedDelegation),
    isConcurrencySafe: () => true,
    operation: (input) => orchestrator.spawnOperation?.(input) ?? { kind: 'unknown' },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.spawn(input, {
        receiveMessages: !foregroundOnly,
        parentToolCallId: context.toolCallId,
        signal: context.signal
      })
      const lines = result.runs.map(
        (run) =>
          `[${run.role}] (${run.runId}): ${run.status === 'running_in_background' ? 'running_in_background' : run.state}`
      )
      for (const failure of result.launchErrors ?? []) {
        lines.push(
          `[${failure.role}] Assignment ${failure.index + 1} failed to start: ${failure.error}`
        )
      }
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

function createSendAgentTool(orchestrator: AgentOrchestrationPort, managed = false) {
  return defineAgentTool({
    name: 'SendAgent',
    description:
      'Steer a live subagent or resume a settled subagent with persisted history. To answer a question, set replyTo to its messageId and wait:false to continue without blocking. Changes in a ready_for_merge worktree remain isolated and require manual review. Resume these changes only while the original worktree is available.',
    promptSnippet: 'Steer a live subagent mid-run or resume a settled subagent with full history.',
    inputSchema: managed ? ManagedSendAgentInputSchema : SendAgentInputSchema,
    prepareArguments(raw) {
      const input = prepareSendArguments(raw)
      if (managed) delete input.timeoutMs
      return input
    },
    isConcurrencySafe: () => true,
    operation: (input) => orchestrator.sendOperation?.(input.runId) ?? { kind: 'unknown' },
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.send(input, {
        receiveMessages: true,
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

function createWaitAgentsTool(orchestrator: AgentOrchestrationPort, managed = false) {
  return defineAgentTool({
    name: 'WaitAgents',
    description: managed
      ? 'Wait for the next message or completion in this turn with {}. Optionally select runIds and mode. Answer pending questions before waiting again.'
      : 'Pass runIds from runs[].runId. Wait for completion or a worker message. Omit timeoutMs to wait on events. Check messages, reply via SendAgent if needed, then wait only on pending IDs. A wait timeout leaves workers running.',
    promptSnippet: 'Await completion of one or more background subagents.',
    inputSchema: managed ? ManagedWaitAgentsInputSchema : WaitAgentsInputSchema,
    prepareArguments(raw) {
      const input = prepareWaitArguments(raw)
      if (managed) delete input.timeoutMs
      return input
    },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, context) {
      context.signal.throwIfAborted()
      const result = await orchestrator.wait(
        { ...input, runIds: input.runIds ?? [] },
        {
          receiveMessages: true,
          parentToolCallId: context.toolCallId,
          signal: context.signal
        }
      )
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
    prepareArguments: prepareStopArguments,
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
  foregroundOnly = false,
  managedDelegation = false
): RegisteredAgentTool[] {
  const spawn = registerTool(createSpawnAgentTool(orchestrator, foregroundOnly, managedDelegation))
  if (managedDelegation) {
    // Advertise only current fields. Cached requests still go through strict
    // validation after normalization, including permission and path checks.
    spawn.definition = {
      ...spawn.definition,
      inputSchema: toProviderInputSchema(ManagedSpawnAgentDeclarationSchema)
    }
  }
  return [
    spawn,
    registerTool(createSendAgentTool(orchestrator, managedDelegation)),
    registerTool(createWaitAgentsTool(orchestrator, managedDelegation)),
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
