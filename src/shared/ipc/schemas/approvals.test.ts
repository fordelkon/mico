import { describe, expect, it } from 'vitest'

import {
  ApprovalGrantsChangedEventSchema,
  GetContainmentStatusRequestSchema,
  ListApprovalGrantsRequestSchema,
  RevokeAllGrantsRequestSchema,
  RevokeAllGrantsResultSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResultSchema
} from './approvals'
import { CreateSessionRequestSchema, SetSessionExecutionModesRequestSchema } from './sessions'

describe('Governance IPC schemas', () => {
  it('user updates session execution modes when at least one mode is provided, then valid patches parse and empty patches reject', () => {
    expect(
      SetSessionExecutionModesRequestSchema.parse({
        sessionId: 'session-1',
        sandboxMode: 'read-only'
      })
    ).toEqual({
      sessionId: 'session-1',
      sandboxMode: 'read-only'
    })

    expect(
      SetSessionExecutionModesRequestSchema.parse({
        sessionId: 'session-1',
        sandboxMode: 'workspace-write',
        approvalMode: 'auto'
      })
    ).toEqual({
      sessionId: 'session-1',
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })

    expect(
      SetSessionExecutionModesRequestSchema.safeParse({ sessionId: 'session-1' }).success
    ).toBe(false)
    expect(
      SetSessionExecutionModesRequestSchema.safeParse({
        sessionId: 'session-1',
        sandboxMode: 'invalid'
      }).success
    ).toBe(false)
    expect(
      CreateSessionRequestSchema.parse({
        title: 'Auto chat',
        projectId: 'proj-1',
        sandboxMode: 'workspace-write',
        approvalMode: 'auto'
      })
    ).toEqual({
      title: 'Auto chat',
      projectId: 'proj-1',
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })
  })

  it('user queries, revokes, and observes approval grants when validating IPC contracts, then strict payloads enforce bounds', () => {
    expect(ListApprovalGrantsRequestSchema.parse(undefined)).toBeUndefined()
    expect(
      ListApprovalGrantsRequestSchema.parse({
        sessionId: 'session-1',
        projectId: 'proj-1',
        scope: 'workspace',
        includeExpired: false,
        includeRevoked: true
      })
    ).toEqual({
      sessionId: 'session-1',
      projectId: 'proj-1',
      scope: 'workspace',
      includeExpired: false,
      includeRevoked: true
    })
    expect(ListApprovalGrantsRequestSchema.safeParse({ unknownKey: true }).success).toBe(false)

    expect(RevokeGrantRequestSchema.parse({ grantId: 'grant-1', reason: 'cleanup' })).toEqual({
      grantId: 'grant-1',
      reason: 'cleanup'
    })
    expect(RevokeGrantRequestSchema.safeParse({ grantId: '   ' }).success).toBe(false)
    expect(RevokeGrantResultSchema.parse({ revoked: true })).toEqual({ revoked: true })

    expect(
      RevokeAllGrantsRequestSchema.parse({ scope: 'session', sessionId: 'session-1' })
    ).toEqual({
      scope: 'session',
      sessionId: 'session-1'
    })
    expect(RevokeAllGrantsResultSchema.parse({ revokedCount: 3 })).toEqual({ revokedCount: 3 })
    expect(RevokeAllGrantsResultSchema.safeParse({ revokedCount: -1 }).success).toBe(false)

    expect(GetContainmentStatusRequestSchema.parse(undefined)).toBeUndefined()
    expect(GetContainmentStatusRequestSchema.parse({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1'
    })

    expect(
      ApprovalGrantsChangedEventSchema.parse({
        sessionId: 'session-1',
        projectId: null,
        reason: 'created'
      })
    ).toEqual({
      sessionId: 'session-1',
      projectId: null,
      reason: 'created'
    })
    expect(
      ApprovalGrantsChangedEventSchema.safeParse({
        sessionId: 'session-1',
        reason: 'unknown'
      }).success
    ).toBe(false)
  })
})
