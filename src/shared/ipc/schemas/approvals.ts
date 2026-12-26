import {
  ApprovalGrantSchema,
  ApprovalGrantScopeSchema,
  ProjectIdSchema,
  SandboxContainmentStatusSchema,
  SessionIdSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

const ApprovalGrantIdSchema = z.string().trim().min(1).max(128)
const ApprovalGrantRevokeReasonSchema = z.string().trim().min(1).max(256)

const ListApprovalGrantsRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema.optional(),
    projectId: ProjectIdSchema.optional(),
    scope: ApprovalGrantScopeSchema.optional(),
    includeExpired: z.boolean().optional(),
    includeRevoked: z.boolean().optional()
  })
  .optional()

const ApprovalGrantsListSchema = z.array(ApprovalGrantSchema)

const RevokeGrantRequestSchema = z.strictObject({
  grantId: ApprovalGrantIdSchema,
  reason: ApprovalGrantRevokeReasonSchema.optional()
})

const RevokeGrantResultSchema = z.strictObject({
  revoked: z.boolean()
})

const RevokeAllGrantsRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema.optional(),
    projectId: ProjectIdSchema.optional(),
    scope: ApprovalGrantScopeSchema.optional(),
    reason: ApprovalGrantRevokeReasonSchema.optional()
  })
  .optional()

const RevokeAllGrantsResultSchema = z.strictObject({
  revokedCount: z.number().int().nonnegative()
})

const GetContainmentStatusRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema.optional(),
    projectId: ProjectIdSchema.optional()
  })
  .optional()

const ApprovalGrantsChangedReasonSchema = z.enum(['created', 'revoked', 'expired', 'schema_drift'])

const ApprovalGrantsChangedEventSchema = z.strictObject({
  sessionId: SessionIdSchema.nullable().optional(),
  projectId: ProjectIdSchema.nullable().optional(),
  reason: ApprovalGrantsChangedReasonSchema
})

type ListApprovalGrantsRequest = z.output<typeof ListApprovalGrantsRequestSchema>
type RevokeGrantRequest = z.output<typeof RevokeGrantRequestSchema>
type RevokeGrantResult = z.output<typeof RevokeGrantResultSchema>
type RevokeAllGrantsRequest = z.output<typeof RevokeAllGrantsRequestSchema>
type RevokeAllGrantsResult = z.output<typeof RevokeAllGrantsResultSchema>
type GetContainmentStatusRequest = z.output<typeof GetContainmentStatusRequestSchema>
type ApprovalGrantsChangedReason = z.output<typeof ApprovalGrantsChangedReasonSchema>
type ApprovalGrantsChangedEvent = z.output<typeof ApprovalGrantsChangedEventSchema>

export {
  ApprovalGrantIdSchema,
  ApprovalGrantRevokeReasonSchema,
  type ApprovalGrantsChangedEvent,
  ApprovalGrantsChangedEventSchema,
  type ApprovalGrantsChangedReason,
  ApprovalGrantsChangedReasonSchema,
  ApprovalGrantsListSchema,
  type GetContainmentStatusRequest,
  GetContainmentStatusRequestSchema,
  type ListApprovalGrantsRequest,
  ListApprovalGrantsRequestSchema,
  type RevokeAllGrantsRequest,
  RevokeAllGrantsRequestSchema,
  type RevokeAllGrantsResult,
  RevokeAllGrantsResultSchema,
  type RevokeGrantRequest,
  RevokeGrantRequestSchema,
  type RevokeGrantResult,
  RevokeGrantResultSchema,
  SandboxContainmentStatusSchema
}
