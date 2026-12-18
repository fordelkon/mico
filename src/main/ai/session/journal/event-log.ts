import { canonicalJson } from '@main/data/canonical-json'
import { type CheckpointEvents, SessionCheckpoints } from './checkpoints'
import { assertPayloadDigest, digest } from './event-integrity'
import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  toolLabel,
  type ChatMessage,
  type TurnSteerRequest,
  type ExecutionProfileSnapshot
} from '@mico/coding-agent/contracts'
import * as z from 'zod'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  RECORD_TASK_PROGRESS,
  type TaskProgress,
  TaskProgressSchema,
  toProviderReplayContext
} from '@mico/coding-agent'
import type { ToolExecutionTrace } from '@mico/agent-core'
import {
  type AgentStep,
  assembleReplayEvents,
  assembleTranscript,
  type LoadEventRow,
  parseMessagePayload,
  type ToolTraceSummary,
  type VisibleMessage
} from './transcript'
import { parseToolTracePayload, type StoredToolTrace, toStoredToolTrace } from '@mico/coding-agent'

import type { ProviderUserMessage } from '@mico/coding-agent'

const ContextPayloadSchema = z.object({
  messages: z.array(
    z.object({
      role: z.literal('user'),
      parts: z.array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({
            type: z.literal('reasoning'),
            text: z.string(),
            providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
          })
        ])
      ),
      providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
    })
  )
})

type RuntimeEventPayloads = CheckpointEvents & {
  turn_context_recorded: { messages: ProviderUserMessage[] }
  run_started: {
    attempt: number
    profile: ExecutionProfileSnapshot
    requestId: string
    retryRunId?: string
  }
  user_message_recorded: { message: VisibleMessage }
  steering_received: TurnSteerRequest
  steering_applied: { id: string }
  model_request_started: Record<string, never>
  assistant_output_finalized: { message: VisibleMessage }
  tool_trace_recorded: { trace: StoredToolTrace; index?: number }
  tool_trace_summary_recorded: { summary: ToolTraceSummary }
  agent_step_recorded: { step: AgentStep }
  model_step_accepted: {
    index: number
    assistant: Extract<ChatProviderMessage, { role: 'assistant' }>
    usage?: import('@mico/ai-providers').ProviderUsage
  }
  tool_execution_started: { index: number; toolCallId: string; startedAt: number }
  tool_execution_settled: {
    index: number
    result: import('@mico/ai-providers').ChatProviderToolResultPart
    trace: StoredToolTrace
  }
  assistant_output_snapshot: { message: VisibleMessage }
  run_failed: { code: string; message: string }
  run_cancelled: Record<string, never>
  run_completed: Record<string, never>
}
type RuntimeEventKind = keyof RuntimeEventPayloads

function serializeEvent(payload: RuntimeEventPayloads[RuntimeEventKind]): string {
  return canonicalJson(z.json().parse(JSON.parse(JSON.stringify(payload))))
}

/** Complete `runs` table row; runtime methods need its persistence identity and lifecycle state. */
type RunRow = {
  id: string
  session_id: string
  turn_id: string
  attempt: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
}
type EventLogDependencies = {
  database: SessionDatabase
  createId: () => string
  now: () => number
}

/** Internal session task log. Lifecycle transactions remain owned by the runtime. */
class SessionEventLog {
  readonly checkpoints: SessionCheckpoints

  constructor(private readonly dependencies: EventLogDependencies) {
    this.checkpoints = new SessionCheckpoints(dependencies.database, (run, kind, payload) =>
      this.appendEvent<keyof CheckpointEvents>(run, kind, payload)
    )
  }

  recordToolTrace(run: RunRow, trace: ToolExecutionTrace, index?: number): void {
    if (run.status !== 'running' || this.findTerminalEvent(run.id)) return
    const existing = this.dependencies.database.connection
      .prepare(
        "SELECT id FROM runtime_events WHERE run_id = ? AND kind = 'tool_trace_recorded' AND json_extract(payload_json, '$.trace.toolCallId') = ? AND (? IS NULL OR json_extract(payload_json, '$.index') = ?)"
      )
      .get(run.id, trace.toolCallId, index ?? null, index ?? null)
    if (existing) return
    this.appendEvent(run, 'tool_trace_recorded', { trace: toStoredToolTrace(trace), index })
  }

  recordAgentStep(run: RunRow, stored: AgentStep): void {
    if (run.status !== 'running' || this.findTerminalEvent(run.id)) return
    if (this.agentEventExists(run.id, stored.index)) return
    this.appendEvent(run, 'agent_step_recorded', { step: stored })
  }

  recordTurnContext(run: RunRow, context: z.infer<typeof ContextPayloadSchema>): void {
    const accepted = this.getTurnContext(run.turn_id)
    if (accepted) {
      if (serializeEvent({ messages: accepted }) !== serializeEvent(context))
        throw new Error('Turn context was already accepted with different content.')
      return
    }
    if (run.status !== 'running' || this.findTerminalEvent(run.id))
      throw new Error('Turn context cannot be accepted after the run ended.')
    this.appendEvent(run, 'turn_context_recorded', context)
  }

  markRequestStarted(run: RunRow): void {
    if (run.status !== 'running' || this.findTerminalEvent(run.id)) return
    const started = this.dependencies.database.connection
      .prepare("SELECT id FROM runtime_events WHERE run_id = ? AND kind = 'model_request_started'")
      .get(run.id)
    if (started) return
    this.appendEvent(run, 'model_request_started', {})
  }

  readLatestTaskProgress(sessionId: string, coveredThrough?: number): TaskProgress | null {
    // Applied corrections can change the goal. Retire earlier automatic reminders,
    // but keep the last saved handoff available for an explicit historical read.
    // SAFETY: the query selects only the indicated event kinds in this session.
    const row = this.dependencies.database.connection
      .prepare(`
        SELECT kind, session_sequence, payload_json, payload_digest FROM runtime_events
        WHERE session_id = ? AND (
          (kind = 'steering_applied' AND ? IS NOT NULL) OR
          (kind = 'tool_execution_settled'
            AND json_extract(payload_json, '$.result.toolName') = ?
            AND json_extract(payload_json, '$.result.isError') = 0)
        )
        ORDER BY session_sequence DESC LIMIT 1
      `)
      .get(sessionId, coveredThrough ?? null, RECORD_TASK_PROGRESS) as
      | {
          kind: 'steering_applied' | 'tool_execution_settled'
          session_sequence: number
          payload_json: string
          payload_digest: string
        }
      | undefined
    // A newer handoff supersedes the old one, even if the newer run cannot be replayed.
    if (!row || (coveredThrough !== undefined && row.session_sequence > coveredThrough)) return null
    assertPayloadDigest(row)
    if (row.kind === 'steering_applied') return null
    return TaskProgressSchema.parse(JSON.parse(JSON.parse(row.payload_json).result.output))
  }

  findLatestRunByStartOrder(
    sessionId: string
  ): (RunRow & { failure_json: string | null }) | undefined {
    // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
    return this.dependencies.database.connection
      .prepare(
        `SELECT runs.* FROM runs JOIN runtime_events e ON e.run_id = runs.id AND e.kind = 'run_started' WHERE runs.session_id = ? ORDER BY e.session_sequence DESC LIMIT 1`
      )
      .get(sessionId) as (RunRow & { failure_json: string | null }) | undefined
  }

  getTranscript(sessionId: string): VisibleMessage[] {
    // SAFETY: the selected columns are fixed by this query.
    const rows = this.dependencies.database.connection
      .prepare(
        `SELECT runtime_events.run_id, runtime_events.kind, runtime_events.payload_json, runtime_events.payload_digest
         FROM runtime_events
         JOIN runs ON runs.id = runtime_events.run_id
         JOIN turns ON turns.id = runs.turn_id
         WHERE turns.session_id = ? AND (runtime_events.kind IN (
           'user_message_recorded',
           'assistant_output_finalized',
           'assistant_output_snapshot',
           'agent_step_recorded',
           'tool_trace_recorded',
           'tool_trace_summary_recorded'
         ) OR (runs.status = 'interrupted' AND runtime_events.kind IN (
           'model_step_accepted', 'steering_applied'
         )))
         ORDER BY turns.ordinal, runs.attempt, runtime_events.session_sequence`
      )
      .all(sessionId) as LoadEventRow[]
    for (const row of rows)
      if (row.kind === 'model_step_accepted' || row.kind === 'steering_applied')
        assertPayloadDigest(row)
    return assembleTranscript(rows)
  }

  getTurnContext(turnId: string): ProviderUserMessage[] | undefined {
    // SAFETY: the fixed query selects only the declared runtime-event payload columns.
    const row = this.dependencies.database.connection
      .prepare(
        `SELECT runtime_events.payload_json, runtime_events.payload_digest
       FROM runtime_events JOIN runs ON runs.id = runtime_events.run_id
       WHERE runs.turn_id = ? AND runtime_events.kind = 'turn_context_recorded'`
      )
      .get(turnId) as { payload_json: string; payload_digest: string } | undefined
    if (!row) return undefined
    assertPayloadDigest(row)
    return ContextPayloadSchema.parse(JSON.parse(row.payload_json)).messages
  }

  getReplayMessages(target: RunRow | { sessionId: string; userMessage: ChatMessage }) {
    const run = 'id' in target ? target : undefined
    const runId = run?.id ?? null
    const sessionId = 'id' in target ? target.session_id : target.sessionId
    // Checkpoint-pinned replay is assembled by replay.ts; this legacy
    // assembly always replays the full raw history from the session start.
    // SAFETY: this fixed query returns only accepted-run identity columns. An accepted run joins
    // history where its terminal event occurred, not where its user turn was created, preserving
    // the actual conversation order after a late retry.
    const priorRuns = this.dependencies.database.connection
      .prepare(
        `SELECT accepted_run.id, accepted_run.turn_id
         FROM runs AS accepted_run
         JOIN runtime_events AS terminal
           ON terminal.run_id = accepted_run.id
          AND terminal.kind IN ('run_completed', 'run_cancelled')
         WHERE accepted_run.session_id = ?
          AND (? IS NULL OR accepted_run.id <> ?)
          AND terminal.session_sequence < COALESCE(
            (SELECT session_sequence FROM runtime_events WHERE run_id = ? AND kind = 'run_started'),
            9007199254740991)
          AND terminal.session_sequence > 0
         ORDER BY terminal.session_sequence`
      )
      .all(sessionId, runId, runId, runId) as Array<{ id: string; turn_id: string }>
    const messages: ChatProviderMessage[] = []
    for (const prior of priorRuns) {
      messages.push(toProviderReplayContext(this.getTurnUserMessage(prior.turn_id)))
      messages.push(...(this.getTurnContext(prior.turn_id) ?? []))
      messages.push(...this.getRunReplayEvents(prior.id))
    }
    if (!run) {
      if (!('userMessage' in target)) throw new Error('Pending replay requires a user message.')
      messages.push(toProviderReplayContext(target.userMessage))
      return { messages, turnContextEnd: messages.length }
    }
    messages.push(toProviderReplayContext(this.getTurnUserMessage(run.turn_id)))
    messages.push(...(this.getTurnContext(run.turn_id) ?? []))
    const turnContextEnd = messages.length
    // SAFETY: the fixed query selects only the declared run identity column.
    const retryRuns = this.dependencies.database.connection
      .prepare('SELECT id FROM runs WHERE turn_id = ? AND attempt < ? ORDER BY attempt')
      .all(run.turn_id, run.attempt) as Array<{ id: string }>
    for (const retry of retryRuns) messages.push(...this.getRunReplayEvents(retry.id))
    return { messages, turnContextEnd }
  }

  private agentEventExists(runId: string, index: number): boolean {
    return Boolean(
      this.dependencies.database.connection
        .prepare(
          "SELECT id FROM runtime_events WHERE run_id = ? AND kind = 'agent_step_recorded' AND json_extract(payload_json, '$.step.index') = ?"
        )
        .get(runId, index)
    )
  }

  private getRunReplayEvents(runId: string): ChatProviderMessage[] {
    // SAFETY: the fixed query selects only declared replay-event columns. Unlike the transcript
    // projection, replay never needs run_id or UI-trace fields — only event payloads in order.
    const rows = this.dependencies.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'agent_step_recorded' ORDER BY session_sequence"
      )
      .all(runId) as Array<{
      payload_json: string
      payload_digest: string
    }>
    // SAFETY: this fixed query selects only the declared finalized-event columns.
    const finalized = this.dependencies.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'assistant_output_finalized'"
      )
      .get(runId) as { payload_json: string; payload_digest: string } | undefined
    if (finalized) assertPayloadDigest(finalized)
    const finalizedMessage = finalized
      ? parseMessagePayload(finalized.payload_json).message
      : undefined
    for (const row of rows) assertPayloadDigest(row)
    return assembleReplayEvents(rows, finalizedMessage)
  }

  appendToolTraceSummary(run: Pick<RunRow, 'id' | 'session_id'>): void {
    // SAFETY: this fixed query selects only the two declared runtime_events columns.
    const rows = this.dependencies.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'tool_trace_recorded' ORDER BY session_sequence"
      )
      .all(run.id) as Array<{ payload_json: string; payload_digest: string }>
    const traces = rows.map((row) => {
      assertPayloadDigest(row)
      return parseToolTracePayload(row.payload_json).trace
    })
    const succeeded = traces.filter((trace) => trace.status === 'completed').length
    const failed = traces.length - succeeded
    const names = [...new Set(traces.map((trace) => toolLabel(trace.toolName)))]
    const summary =
      traces.length === 0
        ? 'No tools used.'
        : `${names.join(', ')} · ${succeeded} completed${failed ? `, ${failed} failed` : ''}.`
    this.appendEvent(run, 'tool_trace_summary_recorded', {
      summary: { total: traces.length, succeeded, failed, summary }
    })
  }

  findRunByRequestId(sessionId: string, requestId: string): RunRow | undefined {
    // SAFETY: runs.* maps to the schema-controlled runs table.
    return this.dependencies.database.connection
      .prepare(
        "SELECT runs.* FROM runtime_events JOIN runs ON runs.id = runtime_events.run_id WHERE runtime_events.session_id = ? AND runtime_events.kind = 'run_started' AND json_extract(runtime_events.payload_json, '$.requestId') = ?"
      )
      .get(sessionId, requestId) as RunRow | undefined
  }

  getTurnUserMessage(turnId: string): VisibleMessage {
    // SAFETY: the source attempt is the only run in a turn that records the user message.
    const row = this.dependencies.database.connection
      .prepare(
        `SELECT runtime_events.payload_json, runtime_events.payload_digest
         FROM runtime_events
         JOIN runs ON runs.id = runtime_events.run_id
         WHERE runs.turn_id = ? AND runtime_events.kind = 'user_message_recorded'`
      )
      .get(turnId) as { payload_json: string; payload_digest: string } | undefined
    if (!row) throw new Error('Turn has no user message.')
    assertPayloadDigest(row)
    return parseMessagePayload(row.payload_json).message
  }

  getExecutionProfile(runId: string): ExecutionProfileSnapshot {
    // SAFETY: every run starts by appending exactly one run_started event.
    const row = this.dependencies.database.connection
      .prepare(
        "SELECT payload_json, payload_digest FROM runtime_events WHERE run_id = ? AND kind = 'run_started'"
      )
      .get(runId) as { payload_json: string; payload_digest: string } | undefined
    if (!row) throw new Error('Run has no start event.')
    assertPayloadDigest(row)
    // SAFETY: run_started payloads are serialized from RuntimeEventPayloads by appendEvent.
    return (JSON.parse(row.payload_json) as RuntimeEventPayloads['run_started']).profile
  }

  shouldGenerateTitle(run: RunRow): boolean {
    if (run.attempt !== 1) return false
    // SAFETY: the aggregate query always returns one boolean-compatible numeric row.
    const row = this.dependencies.database.connection
      .prepare(
        `SELECT NOT EXISTS (
           SELECT 1
           FROM runtime_events AS terminal
           JOIN runtime_events AS started
             ON started.run_id = ? AND started.kind = 'run_started'
           WHERE terminal.session_id = ?
             AND terminal.kind IN ('run_completed', 'run_cancelled')
             AND terminal.session_sequence < started.session_sequence
         ) AS should_generate_title`
      )
      .get(run.id, run.session_id) as { should_generate_title: number }
    return Boolean(row.should_generate_title)
  }

  findTerminalEvent(runId: string): { id: string } | undefined {
    // SAFETY: the selected id column is defined by the migration.
    return this.dependencies.database.connection
      .prepare(
        "SELECT id FROM runtime_events WHERE run_id = ? AND kind IN ('run_completed', 'run_failed', 'run_cancelled')"
      )
      .get(runId) as { id: string } | undefined
  }

  appendEvent<Kind extends RuntimeEventKind>(
    run: Pick<RunRow, 'id' | 'session_id'>,
    kind: Kind,
    payload: RuntimeEventPayloads[Kind]
  ): string {
    const payloadJson = serializeEvent(payload)
    const id = this.dependencies.createId()
    // appendEvent is only called inside an IMMEDIATE transaction, so sequence allocation and the
    // insert are atomic even though the next value is derived from the existing session log.
    this.dependencies.database.connection
      .prepare(
        `INSERT INTO runtime_events (
           id, session_id, run_id, session_sequence,
           kind, payload_json, payload_digest, created_at
         )
         SELECT ?, ?, ?, COALESCE(MAX(session_sequence), 0) + 1, ?, ?, ?, ?
         FROM runtime_events
         WHERE session_id = ?`
      )
      .run(
        id,
        run.session_id,
        run.id,
        kind,
        payloadJson,
        digest(payloadJson),
        this.dependencies.now(),
        run.session_id
      )
    return id
  }
}

function parseTurnContext(messages: ProviderUserMessage[]): z.infer<typeof ContextPayloadSchema> {
  return ContextPayloadSchema.parse({ messages })
}

export type { ProviderUserMessage, RunRow }
export { parseTurnContext, SessionEventLog }
