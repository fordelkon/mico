import { describe, expect, expectTypeOf, it } from 'vitest'
import type * as z from 'zod'
import type {
  AgentHostCommand,
  AgentHostEvent,
  ChatMessage,
  ChatToolTracePart,
  ContextMeasurement,
  ContextProjectionSnapshot,
  DelegateTaskInput,
  DelegateTaskResult,
  McpCallInput,
  McpCallResult,
  McpErrorEnvelope,
  McpSearchResults,
  McpToolAnnotations,
  PermissionResponse,
  PersistedSession,
  ResearchInput,
  ResearchResult,
  SerializedIpcError,
  SkillCatalog,
  StoredToolTrace,
  SubagentProfile,
  TaskGraphSnapshot,
  TaskProgress,
  ToolPermissionData,
  ToolProgramInput,
  ToolTraceInput,
  ToolTraceSourceInput,
  TurnStartRequest,
  TurnStreamEvent
} from '../index'
import {
  AGENT_HOST_PROTOCOL_VERSION,
  AgentHostCommandSchema,
  AgentHostEventSchema,
  ChatMessageSchema,
  ChatToolTracePartSchema,
  ContextMeasurementSchema,
  ContextProjectionSnapshotSchema,
  DelegateTaskInputSchema,
  DelegateTaskResultSchema,
  McpCallInputSchema,
  McpCallResultSchema,
  McpErrorEnvelopeSchema,
  McpSearchResultsSchema,
  McpToolAnnotationsSchema,
  PermissionResponseSchema,
  PersistedSessionSchema,
  ResearchInputSchema,
  ResearchResultsSchema,
  SerializedIpcErrorSchema,
  SkillCatalogSchema,
  StoredToolTraceSchema,
  SubagentProfileSchema,
  TaskGraphSnapshotSchema,
  TaskProgressSchema,
  ToolPermissionDataSchema,
  ToolProgramInputSchema,
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema,
  TurnStartRequestSchema,
  TurnStreamEventSchema
} from './index'

describe('protocol schema-to-type alignment and AgentHost frames', () => {
  it('user validates AgentHost frames when client and host communicate, then valid messages pass and unknown types fail', () => {
    const ping = AgentHostCommandSchema.parse({ type: 'ping', id: 'cmd-1' })
    expect(ping).toEqual({ type: 'ping', id: 'cmd-1' })

    const ready = AgentHostEventSchema.parse({
      type: 'ready',
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION
    })
    expect(ready).toEqual({ type: 'ready', protocolVersion: 1 })

    const commandResult = AgentHostEventSchema.parse({
      type: 'command.result',
      id: 'cmd-1',
      result: { ok: false, error: { code: 'TIMEOUT', message: 'Timed out.' } }
    })
    expect(commandResult.type).toBe('command.result')

    expect(AgentHostCommandSchema.safeParse({ type: 'unknown', id: 'cmd-2' }).success).toBe(false)
    expect(AgentHostEventSchema.safeParse({ type: 'ready', protocolVersion: 2 }).success).toBe(
      false
    )
  })

  it('user imports pure types from root and schemas from subpath when compiling, then inferred schema types match exactly', () => {
    expectTypeOf<z.infer<typeof SerializedIpcErrorSchema>>().toEqualTypeOf<SerializedIpcError>()
    expectTypeOf<z.infer<typeof AgentHostCommandSchema>>().toEqualTypeOf<AgentHostCommand>()
    expectTypeOf<z.infer<typeof AgentHostEventSchema>>().toEqualTypeOf<AgentHostEvent>()
    expectTypeOf<z.infer<typeof ChatMessageSchema>>().toEqualTypeOf<ChatMessage>()
    expectTypeOf<z.infer<typeof ChatToolTracePartSchema>>().toEqualTypeOf<ChatToolTracePart>()
    expectTypeOf<z.infer<typeof ContextMeasurementSchema>>().toEqualTypeOf<ContextMeasurement>()
    expectTypeOf<
      z.infer<typeof ContextProjectionSnapshotSchema>
    >().toEqualTypeOf<ContextProjectionSnapshot>()
    expectTypeOf<z.infer<typeof DelegateTaskInputSchema>>().toEqualTypeOf<DelegateTaskInput>()
    expectTypeOf<z.infer<typeof DelegateTaskResultSchema>>().toEqualTypeOf<DelegateTaskResult>()
    expectTypeOf<z.infer<typeof McpToolAnnotationsSchema>>().toEqualTypeOf<McpToolAnnotations>()
    expectTypeOf<z.infer<typeof McpErrorEnvelopeSchema>>().toEqualTypeOf<McpErrorEnvelope>()
    expectTypeOf<z.infer<typeof McpCallInputSchema>>().toEqualTypeOf<McpCallInput>()
    expectTypeOf<z.infer<typeof McpCallResultSchema>>().toEqualTypeOf<McpCallResult>()
    expectTypeOf<z.infer<typeof McpSearchResultsSchema>>().toEqualTypeOf<McpSearchResults>()
    expectTypeOf<z.infer<typeof PermissionResponseSchema>>().toEqualTypeOf<PermissionResponse>()
    expectTypeOf<z.infer<typeof ToolPermissionDataSchema>>().toEqualTypeOf<ToolPermissionData>()
    expectTypeOf<z.infer<typeof PersistedSessionSchema>>().toEqualTypeOf<PersistedSession>()
    expectTypeOf<z.infer<typeof ResearchInputSchema>>().toEqualTypeOf<ResearchInput>()
    expectTypeOf<z.infer<typeof ResearchResultsSchema>>().toEqualTypeOf<ResearchResult[]>()
    expectTypeOf<z.infer<typeof SkillCatalogSchema>>().toEqualTypeOf<SkillCatalog>()
    expectTypeOf<z.infer<typeof SubagentProfileSchema>>().toEqualTypeOf<SubagentProfile>()
    expectTypeOf<z.infer<typeof TaskGraphSnapshotSchema>>().toEqualTypeOf<TaskGraphSnapshot>()
    expectTypeOf<z.infer<typeof TaskProgressSchema>>().toEqualTypeOf<TaskProgress>()
    expectTypeOf<z.infer<typeof ToolProgramInputSchema>>().toEqualTypeOf<ToolProgramInput>()
    expectTypeOf<z.infer<typeof StoredToolTraceSchema>>().toEqualTypeOf<StoredToolTrace>()
    expectTypeOf<z.infer<typeof ToolTraceSourceInputSchema>>().toEqualTypeOf<ToolTraceSourceInput>()
    expectTypeOf<z.infer<typeof ToolTraceInputSchema>>().toEqualTypeOf<ToolTraceInput>()
    expectTypeOf<z.infer<typeof TurnStartRequestSchema>>().toEqualTypeOf<TurnStartRequest>()
    expectTypeOf<z.infer<typeof TurnStreamEventSchema>>().toEqualTypeOf<TurnStreamEvent>()
    expect(AGENT_HOST_PROTOCOL_VERSION).toBe(1)
  })
})
