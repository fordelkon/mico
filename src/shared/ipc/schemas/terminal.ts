import { ProjectIdSchema } from '@mico/protocol/schemas'
import * as z from 'zod'
import { TERMINAL_SCROLLBACK_MAX_CHARS } from '../constants/terminal'

const TerminalSessionIdSchema = z.string().trim().min(1).max(64)

const TerminalSessionStatusSchema = z.enum(['connected', 'exited'])

const TerminalSessionSummarySchema = z.strictObject({
  id: TerminalSessionIdSchema,
  projectId: ProjectIdSchema,
  name: z.string().min(1).max(64),
  status: TerminalSessionStatusSchema,
  exitCode: z.number().int().nullable(),
  createdAt: z.number().int().nonnegative()
})

const TerminalCreateRequestSchema = z.strictObject({
  projectId: ProjectIdSchema,
  name: z.string().trim().min(1).max(64).optional(),
  cols: z.number().int().min(2).max(400).optional(),
  rows: z.number().int().min(1).max(200).optional()
})

const TerminalListResponseSchema = z.strictObject({
  sessions: z.array(TerminalSessionSummarySchema)
})

const TerminalAttachResponseSchema = z.strictObject({
  session: TerminalSessionSummarySchema,
  scrollback: z.string()
})

const TerminalWriteRequestSchema = z.strictObject({
  sessionId: TerminalSessionIdSchema,
  data: z.string().max(65_536)
})

const TerminalResizeRequestSchema = z.strictObject({
  sessionId: TerminalSessionIdSchema,
  cols: z.number().int().min(2).max(400),
  rows: z.number().int().min(1).max(200)
})

const TerminalEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('data'),
    sessionId: TerminalSessionIdSchema,
    data: z.string()
  }),
  z.strictObject({
    type: z.literal('exit'),
    sessionId: TerminalSessionIdSchema,
    exitCode: z.number().int().nullable()
  })
])

type TerminalSessionId = z.infer<typeof TerminalSessionIdSchema>
type TerminalSessionStatus = z.infer<typeof TerminalSessionStatusSchema>
type TerminalSessionSummary = z.infer<typeof TerminalSessionSummarySchema>
type TerminalCreateRequest = z.infer<typeof TerminalCreateRequestSchema>
type TerminalListResponse = z.infer<typeof TerminalListResponseSchema>
type TerminalAttachResponse = z.infer<typeof TerminalAttachResponseSchema>
type TerminalWriteRequest = z.infer<typeof TerminalWriteRequestSchema>
type TerminalResizeRequest = z.infer<typeof TerminalResizeRequestSchema>
type TerminalEvent = z.infer<typeof TerminalEventSchema>

export type {
  TerminalAttachResponse,
  TerminalCreateRequest,
  TerminalEvent,
  TerminalListResponse,
  TerminalResizeRequest,
  TerminalSessionId,
  TerminalSessionStatus,
  TerminalSessionSummary,
  TerminalWriteRequest
}
export {
  TERMINAL_SCROLLBACK_MAX_CHARS,
  TerminalAttachResponseSchema,
  TerminalCreateRequestSchema,
  TerminalEventSchema,
  TerminalListResponseSchema,
  TerminalResizeRequestSchema,
  TerminalSessionIdSchema,
  TerminalSessionStatusSchema,
  TerminalSessionSummarySchema,
  TerminalWriteRequestSchema
}
