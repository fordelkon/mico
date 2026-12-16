import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import * as z from 'zod'
import type { SessionDatabase } from '@main/data/session-database'
import type {
  ModelStepAccepted,
  ToolExecutionStarted,
  ToolExecutionSettled
} from '@mico/agent-core'
import { assertPayloadDigest, canonicalJson, type RunRow, type SessionEventLog } from './event-log'
import {
  type AgentStep,
  assembleReplayEvents,
  parseAgentStepPayload,
  parseMessagePayload
} from './transcript'
import { toStoredToolTrace } from '@mico/coding-agent'
import { TurnSteerRequestSchema } from '@mico/coding-agent/contracts'

type JournalRow = {
  kind: string
  payload_json: string
  payload_digest: string
  session_sequence: number
}
/**
 * Normalized per-step provider usage. Every field is optional because providers
 * report what their protocol exposes; absent fields stay absent instead of
 * becoming zero.
 */
const ModelStepUsageSchema = z.object({
  cachedInputTokens: z.number().finite().nonnegative().optional(),
  cacheWriteTokens: z.number().finite().nonnegative().optional(),
  inputTokens: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().finite().nonnegative().optional(),
  reasoningTokens: z.number().finite().nonnegative().optional(),
  totalTokens: z.number().finite().nonnegative().optional()
})
class SessionToolJournal {
  constructor(
    private readonly database: SessionDatabase,
    private readonly log: SessionEventLog
  ) {}
  rows(runId: string): JournalRow[] {
    // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
    const rows = this.database.connection
      .prepare(
        'SELECT kind,payload_json,payload_digest,session_sequence FROM runtime_events WHERE run_id = ? ORDER BY session_sequence'
      )
      .all(runId) as JournalRow[]
    for (const row of rows) assertPayloadDigest(row)
    return rows
  }
  hasAcceptedSteps(runId: string): boolean {
    return Boolean(
      this.database.connection
        .prepare(
          "SELECT 1 FROM runtime_events WHERE run_id = ? AND kind = 'model_step_accepted' LIMIT 1"
        )
        .get(runId)
    )
  }
  recordModelStep(run: RunRow, step: ModelStepAccepted): void {
    if (!Number.isInteger(step.index) || step.index < 1 || step.assistant.role !== 'assistant')
      throw new Error('Invalid model step.')
    // Usage is normalized here, at the journaling boundary, so invalid provider
    // counters can never enter persisted history. Absence stays absence.
    const usage = step.usage === undefined ? undefined : ModelStepUsageSchema.parse(step.usage)
    this.record(
      run,
      'model_step_accepted',
      usage === undefined ? { index: step.index, assistant: step.assistant } : { ...step, usage },
      step.index
    )
  }
  recordStarted(run: RunRow, started: ToolExecutionStarted): void {
    this.assertCall(run.id, started.index, started.toolCallId)
    this.record(run, 'tool_execution_started', started, started.index, started.toolCallId)
  }
  recordSettled(run: RunRow, settled: ToolExecutionSettled): void {
    const call = this.assertCall(run.id, settled.index, settled.result.toolCallId)
    const { result, trace } = settled
    if (
      call.toolName !== result.toolName ||
      trace.toolCallId !== result.toolCallId ||
      trace.toolName !== result.toolName ||
      trace.output !== result.output ||
      trace.isError !== result.isError
    )
      throw new Error('Tool settlement does not match the accepted call.')
    this.record(
      run,
      'tool_execution_settled',
      { ...settled, trace: toStoredToolTrace(trace) },
      settled.index,
      result.toolCallId
    )
  }
  hasUnknown(turnId: string): boolean {
    // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
    const rows = this.database.connection
      .prepare(
        `SELECT r.id AS run_id, e.kind, e.payload_json, e.payload_digest
         FROM runs r
         JOIN runtime_events e ON e.run_id = r.id
         WHERE r.turn_id = ? AND e.kind IN ('tool_execution_started', 'tool_execution_settled')`
      )
      .all(turnId) as Array<{
      run_id: string
      kind: 'tool_execution_started' | 'tool_execution_settled'
      payload_json: string
      payload_digest: string
    }>
    const started: string[] = []
    const settled = new Set<string>()
    for (const row of rows) {
      assertPayloadDigest(row)
      if (row.kind === 'tool_execution_started') {
        // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
        const start = JSON.parse(row.payload_json) as ToolExecutionStarted
        started.push(`${row.run_id}:${start.index}:${start.toolCallId}`)
      } else {
        // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
        const settlement = JSON.parse(row.payload_json) as ToolExecutionSettled
        settled.add(`${row.run_id}:${settlement.index}:${settlement.result.toolCallId}`)
      }
    }
    return started.some((key) => !settled.has(key))
  }
  replay(runId: string): ChatProviderMessage[] {
    const rows = this.rows(runId)
    const legacyRows: JournalRow[] = []
    let finalizedRow: JournalRow | undefined
    const acceptedIndices = new Set<number>()
    const updates = new Map<string, string>()
    const settledByKey = new Map<string, ChatProviderToolResultPart>()
    const startedKeys = new Set<string>()
    const legacyByIndex = new Map<number, AgentStep>()
    const timeline: Array<
      | { kind: 'model_step_accepted'; step: ModelStepAccepted }
      | { kind: 'agent_step_recorded'; step: AgentStep }
      | { kind: 'steering_applied'; id: string }
    > = []

    for (const row of rows) {
      switch (row.kind) {
        case 'model_step_accepted': {
          // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
          const step = JSON.parse(row.payload_json) as ModelStepAccepted
          acceptedIndices.add(step.index)
          timeline.push({ kind: 'model_step_accepted', step })
          break
        }
        case 'agent_step_recorded': {
          legacyRows.push(row)
          const step = parseAgentStepPayload(row.payload_json).step
          if (!legacyByIndex.has(step.index)) legacyByIndex.set(step.index, step)
          timeline.push({ kind: 'agent_step_recorded', step })
          break
        }
        case 'assistant_output_finalized': {
          if (!finalizedRow) finalizedRow = row
          break
        }
        case 'steering_received': {
          const update = TurnSteerRequestSchema.parse(JSON.parse(row.payload_json))
          updates.set(update.id, update.text)
          break
        }
        case 'steering_applied': {
          // SAFETY: steering_applied payloads are written with a string id by SessionSteering.
          const { id } = JSON.parse(row.payload_json) as { id: string }
          timeline.push({ kind: 'steering_applied', id })
          break
        }
        case 'tool_execution_settled': {
          // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
          const settled = JSON.parse(row.payload_json) as ToolExecutionSettled
          const key = `${settled.index}:${settled.result.toolCallId}`
          if (!settledByKey.has(key)) settledByKey.set(key, settled.result)
          break
        }
        case 'tool_execution_started': {
          // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
          const started = JSON.parse(row.payload_json) as ToolExecutionStarted
          startedKeys.add(`${started.index}:${started.toolCallId}`)
          break
        }
      }
    }

    if (!acceptedIndices.size) {
      return assembleReplayEvents(
        legacyRows,
        finalizedRow ? parseMessagePayload(finalizedRow.payload_json).message : undefined
      )
    }

    const messages: ChatProviderMessage[] = []
    for (const entry of timeline) {
      if (entry.kind === 'steering_applied') {
        const text = updates.get(entry.id)
        if (!text) throw new Error('Missing steering receipt for this reply.')
        messages.push({ role: 'user', parts: [{ type: 'text', text }] })
        continue
      }
      if (entry.kind === 'agent_step_recorded' && acceptedIndices.has(entry.step.index)) continue
      const { step } = entry
      messages.push({
        ...step.assistant,
        parts: step.assistant.parts.filter(
          (part) => part.type !== 'reasoning' || Boolean(part.providerMetadata)
        )
      })
      const results: ChatProviderToolResultPart[] =
        entry.kind === 'agent_step_recorded'
          ? entry.step.toolResults
          : step.assistant.parts.flatMap((part) => {
              if (part.type !== 'tool-call') return []
              const key = `${step.index}:${part.toolCallId}`
              const settled = settledByKey.get(key)
              if (settled) return [settled]
              if (startedKeys.has(key))
                return [
                  {
                    type: 'tool-result' as const,
                    toolCallId: part.toolCallId,
                    toolName: part.toolName,
                    output:
                      'Tool execution outcome is unknown. Inspect the workspace before starting a new request.',
                    isError: true
                  }
                ]
              return [
                {
                  type: 'tool-result' as const,
                  toolCallId: part.toolCallId,
                  toolName: part.toolName,
                  output:
                    'This tool call was not executed because the run ended before execution started. Review the request and submit it again if needed.',
                  isError: true
                }
              ]
            })
      if (results.length) messages.push({ role: 'tool', parts: results })
      const continuation = legacyByIndex.get(step.index)?.continuationPrompt
      if (continuation)
        messages.push({ role: 'user', parts: [{ type: 'text', text: continuation }] })
    }
    return messages
  }
  private assertCall(runId: string, index: number, callId: string) {
    // SAFETY: the fixed SELECT returns only the declared event payload columns.
    const row = this.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'model_step_accepted' AND json_extract(payload_json, '$.index') = ?"
      )
      .get(runId, index) as { payload_json: string; payload_digest: string } | undefined
    if (row) assertPayloadDigest(row)
    // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
    const call =
      row &&
      (JSON.parse(row.payload_json) as ModelStepAccepted).assistant.parts.find(
        (part) => part.type === 'tool-call' && part.toolCallId === callId
      )
    if (!call || call.type !== 'tool-call') throw new Error('Tool execution has no accepted call.')
    return call
  }
  private findExisting(
    runId: string,
    kind: 'model_step_accepted' | 'tool_execution_started' | 'tool_execution_settled',
    index: number,
    callId?: string
  ): { payload_json: string; payload_digest: string } | undefined {
    switch (kind) {
      case 'model_step_accepted':
        // SAFETY: the fixed SELECT returns only the declared event payload columns.
        return this.database.connection
          .prepare(
            "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'model_step_accepted' AND json_extract(payload_json, '$.index') = ?"
          )
          .get(runId, index) as { payload_json: string; payload_digest: string } | undefined
      case 'tool_execution_started':
        // SAFETY: the fixed SELECT returns only the declared event payload columns.
        return this.database.connection
          .prepare(
            "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'tool_execution_started' AND json_extract(payload_json, '$.index') = ? AND json_extract(payload_json, '$.toolCallId') = ?"
          )
          .get(runId, index, callId) as { payload_json: string; payload_digest: string } | undefined
      case 'tool_execution_settled':
        // SAFETY: the fixed SELECT returns only the declared event payload columns.
        return this.database.connection
          .prepare(
            "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'tool_execution_settled' AND json_extract(payload_json, '$.index') = ? AND json_extract(payload_json, '$.result.toolCallId') = ?"
          )
          .get(runId, index, callId) as { payload_json: string; payload_digest: string } | undefined
    }
  }
  private record(
    run: RunRow,
    kind: 'model_step_accepted' | 'tool_execution_started' | 'tool_execution_settled',
    payload:
      | ModelStepAccepted
      | ToolExecutionStarted
      | {
          index: number
          result: ChatProviderToolResultPart
          trace: ReturnType<typeof toStoredToolTrace>
        },
    index: number,
    callId?: string
  ): void {
    if (run.status !== 'running')
      throw new Error('Tool journal cannot be written after the run ended.')
    const existing = this.findExisting(run.id, kind, index, callId)
    const normalized = JSON.parse(JSON.stringify(payload))
    if (existing) {
      assertPayloadDigest(existing)
      if (canonicalJson(normalized) !== existing.payload_json)
        throw new Error('Tool journal identity already has different content.')
      return
    }
    this.log.appendEvent(run, kind, normalized)
  }
}

export type { ModelStepAccepted, ToolExecutionSettled, ToolExecutionStarted }
export { SessionToolJournal }
