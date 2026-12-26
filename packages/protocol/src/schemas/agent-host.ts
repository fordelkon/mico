import * as z from 'zod'
import {
  AGENT_HOST_PROTOCOL_VERSION,
  type AgentHostCommand,
  type AgentHostEvent
} from '../types/agent-host'
import { CodeModeExecutionEventSchema } from './code-mode'
import { createIpcResultSchema, SerializedIpcErrorSchema } from './ipc-result'
import { PermissionResponseSchema, ToolPermissionDataSchema } from './permissions'
import { SessionIdSchema, TurnRequestIdSchema, TurnSteerRequestSchema } from './session'
import { SubagentControlCommandSchema, SubagentStreamEventSchema } from './subagent'
import { TurnStartRequestSchema, TurnStreamEventSchema } from './turn'

const AgentHostProtocolVersionSchema = z.literal(AGENT_HOST_PROTOCOL_VERSION)

const commandId = z.string().trim().min(1).max(128)

const AgentHostCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ping'),
    id: commandId
  }),
  z.strictObject({
    type: z.literal('turn.start'),
    id: commandId,
    payload: TurnStartRequestSchema
  }),
  z.strictObject({
    type: z.literal('turn.cancel'),
    id: commandId,
    sessionId: SessionIdSchema,
    requestId: TurnRequestIdSchema
  }),
  z.strictObject({
    type: z.literal('turn.steer'),
    id: commandId,
    payload: TurnSteerRequestSchema
  }),
  z.strictObject({
    type: z.literal('permission.respond'),
    id: commandId,
    payload: PermissionResponseSchema
  }),
  z.strictObject({
    type: z.literal('subagent.control'),
    id: commandId,
    payload: SubagentControlCommandSchema
  }),
  z.strictObject({
    type: z.literal('shutdown'),
    id: commandId,
    reason: z.string().trim().min(1).max(512).optional()
  })
]) satisfies z.ZodType<AgentHostCommand>

const AgentHostEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ready'),
    protocolVersion: AgentHostProtocolVersionSchema
  }),
  z.strictObject({
    type: z.literal('pong'),
    id: commandId
  }),
  z.strictObject({
    type: z.literal('command.result'),
    id: commandId,
    result: createIpcResultSchema(z.json())
  }),
  z.strictObject({
    type: z.literal('turn.event'),
    sessionId: SessionIdSchema,
    event: TurnStreamEventSchema
  }),
  z.strictObject({
    type: z.literal('permission.request'),
    sessionId: SessionIdSchema,
    requestId: TurnRequestIdSchema,
    data: ToolPermissionDataSchema
  }),
  z.strictObject({
    type: z.literal('subagent.event'),
    sessionId: SessionIdSchema,
    event: SubagentStreamEventSchema
  }),
  z.strictObject({
    type: z.literal('code_mode.event'),
    sessionId: SessionIdSchema,
    event: CodeModeExecutionEventSchema
  }),
  z.strictObject({
    type: z.literal('host.error'),
    error: SerializedIpcErrorSchema,
    fatal: z.boolean().optional()
  })
]) satisfies z.ZodType<AgentHostEvent>

export { AgentHostCommandSchema, AgentHostEventSchema, AgentHostProtocolVersionSchema }
