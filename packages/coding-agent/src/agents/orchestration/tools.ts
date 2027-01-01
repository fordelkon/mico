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
  type RegisteredAgentTool,
  registerTool,
  toProviderInputSchema
} from '../../tools/core/contract'
import {
  prepareSendArguments,
  prepareSpawnArguments,
  prepareStopArguments,
  prepareWaitArguments
} from '../../tools/core/subagent-arguments'
import type { JsonObject } from '@mico/ai-providers'
import {
  buildSpawnAgentDeclarationSchema,
  getSendAgentDeclarationSchema,
  ManagedSendAgentInputSchema,
  ManagedWaitAgentsInputSchema,
  SendAgentInputSchema,
  SpawnAgentInputSchema,
  StopAgentInputSchema,
  WaitAgentsInputSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

const StopAgentToolInputSchema = StopAgentInputSchema.extend({
  mode: z
    .enum(['wrap_up', 'abort'])
    .optional()
    .describe(
      "Stop mode: 'abort' (default) stops immediately; 'wrap_up' runs one tool-free synthesis turn."
    )
})

type SubagentToolDeclarationOptions = {
  readonly writableWorkers?: boolean
  readonly includePremises?: boolean
  readonly coordination?: boolean
}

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
  if (entry.assignmentId !== undefined) out.assignmentId = entry.assignmentId
  if (entry.key !== undefined) out.key = entry.key
  if (entry.taskNodeId !== undefined) out.taskNodeId = entry.taskNodeId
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
  if (result.assignmentId !== undefined) out.assignmentId = result.assignmentId
  if (result.messageId !== undefined) out.messageId = result.messageId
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
    run.budget.stepsUsed,
    ...(run.assignmentId === undefined ? [] : [run.assignmentId])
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
    if (run.assignmentId !== undefined) entry.assignmentId = run.assignmentId
    if (run.taskNodeId !== undefined) entry.taskNodeId = run.taskNodeId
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
  managedDelegation = false,
  writableWorkers = !foregroundOnly,
  coordination = true
) {
  const descriptionParts = [
    foregroundOnly
      ? 'Run one or a parallel batch of foreground workers via agents: [{ role, task, ... }]. All assignments run concurrently and return their results directly. Retry only unstarted indices in launchErrors.'
      : managedDelegation
        ? 'Run one or a parallel batch of subagents via agents: [{ role, task, ... }]. Runs all assignments concurrently in foreground by default and returns their results directly (no follow-up WaitAgents needed). Set background:true only when you have independent concurrent work or the user asks for background execution; background runs wake you automatically on completion or questions. Retry only unstarted indices in launchErrors.'
        : 'Run one or a parallel batch of subagents via agents: [{ role, task, ... }]. Runs all assignments concurrently in foreground by default and returns their results directly (no follow-up WaitAgents needed). Set background:true only when you have independent concurrent work or the user asks for background execution; track pending runs via runs[].runId. Retry only unstarted indices in launchErrors.'
  ]
  if (coordination && !foregroundOnly) {
    descriptionParts.push(
      'To share findings, give the source a unique key and list it in shareFrom on each recipient. All workers start together. Keys apply only to this batch.'
    )
  }
  if (writableWorkers) {
    descriptionParts.push(
      'Writable coder workers edit the shared local workspace directly by default (no merge step). For concurrent writers, pass disjoint ownedPaths to guard scopes or set isolationMode: "worktree" (with mergePolicy: "manual" or verifyCommand) for isolated worktrees (even in non-git workspaces, applying .worktreeinclude while excluding .env, auto-merging or rolling back on verifyCommand failure).'
    )
  }
  return defineAgentTool({
    name: 'SpawnAgent',
    description: descriptionParts.join(' '),
    promptSnippet: foregroundOnly
      ? 'Run one or a parallel batch of foreground workers.'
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

function createSendAgentTool(
  orchestrator: AgentOrchestrationPort,
  managed = false,
  foregroundOnly = false,
  coordination = true
) {
  return defineAgentTool({
    name: 'SendAgent',
    description: foregroundOnly
      ? 'Resume a settled subagent by runId with its persisted history.'
      : coordination
        ? 'Use runId and the latest assignmentId. Choose intent by purpose. For live workers, inform shares evidence, steer redirects work, ask requests an answer (followUp:true for a condition), and reply answers a question using its messageId as replyTo. Use resume to start a new assignment on a settled worker, including needs_decision once resolved. Set wait:false to keep working. Ready-for-merge worktrees stay isolated until reviewed.'
        : 'Steer a live subagent or resume a settled one by runId (set replyTo for worker questions, wait:false to continue without blocking). Ready-for-merge worktrees stay isolated until reviewed.',
    promptSnippet: foregroundOnly
      ? 'Resume a settled subagent with persisted history.'
      : 'Steer a live subagent or resume a settled subagent with persisted history.',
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
        source: 'parent',
        receiveMessages: !foregroundOnly,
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

function createWaitAgentsTool(
  orchestrator: AgentOrchestrationPort,
  managed = false,
  coordination = true
) {
  const description = [
    managed
      ? 'Join background workers with {} or runIds after your own work. Ending your step also waits automatically. User steering can interrupt a wait.'
      : 'Join background runs[].runId after your own work. Omit timeoutMs. Timeouts leave workers running.',
    'Defaults to mode:"all". Never poll. Questions can wake you early.'
  ]
  if (coordination) {
    description.push(
      'Match updates by assignmentId and replyTo. Read notes and findings as evidence. A coordinate message requests a plan change. A question allows work to continue, while blocked waits for a reply. Resume a needs_decision worker once the decision is known.'
    )
  }
  return defineAgentTool({
    name: 'WaitAgents',
    description: description.join(' '),
    promptSnippet: 'Join active background subagents (defaults to all; wakes on questions).',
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
      "Stop a running subagent immediately (mode:'abort', default) or trigger one tool-free synthesis turn (mode:'wrap_up'), optionally discarding its manual-merge worktree.",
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
  managedDelegation = false,
  options: SubagentToolDeclarationOptions = {}
): RegisteredAgentTool[] {
  const writableWorkers = options.writableWorkers ?? !foregroundOnly
  const includePremises = options.includePremises ?? false
  const coordination = options.coordination !== false
  const spawn = registerTool(
    createSpawnAgentTool(
      orchestrator,
      foregroundOnly,
      managedDelegation,
      writableWorkers,
      coordination
    )
  )
  // Advertise a capability-pruned provider schema without root-vs-agents duplication.
  // Runtime validation still uses SpawnAgentInputSchema after argument normalization,
  // preserving compatibility with flat `{ task, ... }` calls and cached requests.
  spawn.definition = {
    ...spawn.definition,
    inputSchema: toProviderInputSchema(
      buildSpawnAgentDeclarationSchema({
        foregroundOnly,
        managedDelegation,
        writableWorkers,
        includePremises,
        coordination
      })
    )
  }
  const send = registerTool(
    createSendAgentTool(orchestrator, managedDelegation, foregroundOnly, coordination)
  )
  if (foregroundOnly || !coordination) {
    send.definition = {
      ...send.definition,
      inputSchema: toProviderInputSchema(
        getSendAgentDeclarationSchema({ foregroundOnly, managedDelegation, coordination })
      )
    }
  }
  if (foregroundOnly) return [spawn, send]
  return [
    spawn,
    send,
    registerTool(createWaitAgentsTool(orchestrator, managedDelegation, coordination)),
    registerTool(createStopAgentTool(orchestrator))
  ]
}

export {
  createSendAgentTool,
  createSpawnAgentTool,
  createStopAgentTool,
  createSubagentTools,
  createWaitAgentsTool,
  StopAgentToolInputSchema,
  type SubagentToolDeclarationOptions,
  subagentSettlementKey
}
