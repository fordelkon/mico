import { describe, expect, expectTypeOf, it } from 'vitest'
import type * as z from 'zod'
import {
  type AgentHostCommand,
  type AgentHostEvent,
  APPROVAL_MODES,
  type ApprovalGrant,
  type ApprovalGrantRequest,
  type ApprovalMode,
  attenuateApprovalMode,
  attenuatePermissionMode,
  attenuateSandboxMode,
  type ChatMessage,
  type ChatToolTracePart,
  type CodeModeExecutionEvent,
  type CodeModeInnerCallRecord,
  type CodeModeInput,
  type CodeModeMetrics,
  type ContextMeasurement,
  type ContextProjectionSnapshot,
  canUseAutoApproval,
  DEFAULT_AGENT_SETTINGS,
  DEFAULT_SUBAGENT_PROFILES,
  type DelegateTaskInput,
  type DelegateTaskResult,
  EXCLUDABLE_TOOL_NAMES,
  fromLegacyPermissionMode,
  type McpCallInput,
  type McpCallResult,
  type McpErrorEnvelope,
  type McpSearchResults,
  type McpSearchTool,
  type McpToolAnnotations,
  normalizeLegacyPermissionMode,
  type PermissionResponse,
  type PersistedSession,
  type ResearchInput,
  type ResearchResult,
  SANDBOX_MODES,
  type SandboxContainmentStatus,
  type SandboxMode,
  type SendAgentInput,
  type SerializedIpcError,
  type SessionExecutionModes,
  type SessionSummary,
  type SkillCatalog,
  type SpawnAgentInput,
  type SpawnAgentSpec,
  type StopAgentInput,
  type StoredToolTrace,
  type SubagentBudgetSnapshot,
  type SubagentControlCommand,
  type SubagentEventRecord,
  type SubagentLaunchResult,
  type SubagentPremise,
  type SubagentProfile,
  type SubagentRunRecord,
  type SubagentStreamEvent,
  type SubagentWorktreeDiffStat,
  type SubagentWorktreeInfo,
  type SuggestedApprovalGrant,
  type TaskGraphSnapshot,
  type TaskProgress,
  type ToolOutputDeltaData,
  type ToolOutputNestedCall,
  type ToolOutputSchema,
  type ToolPermissionClassifierVerdict,
  type ToolPermissionData,
  type ToolPermissionMcpContext,
  type ToolPermissionSubagentOrigin,
  type ToolProgramInput,
  type ToolTraceInput,
  type ToolTraceSourceInput,
  type TurnStartRequest,
  type TurnStreamEvent,
  toLegacyPermissionMode,
  type WaitAgentsInput
} from '../index'
import {
  AGENT_HOST_PROTOCOL_VERSION,
  AgentHostCommandSchema,
  AgentHostEventSchema,
  ApprovalGrantRequestSchema,
  ApprovalGrantSchema,
  ChatMessageSchema,
  ChatToolTracePartSchema,
  CodeModeExecutionEventSchema,
  CodeModeInnerCallRecordSchema,
  CodeModeInputSchema,
  CodeModeMetricsSchema,
  ContextMeasurementSchema,
  ContextProjectionSnapshotSchema,
  DelegateTaskInputSchema,
  DelegateTaskResultSchema,
  McpCallInputSchema,
  McpCallResultSchema,
  McpErrorEnvelopeSchema,
  McpSearchResultsSchema,
  McpSearchToolSchema,
  McpToolAnnotationsSchema,
  PermissionResponseSchema,
  PersistedSessionSchema,
  ResearchInputSchema,
  ResearchResultsSchema,
  SandboxContainmentStatusSchema,
  SendAgentInputSchema,
  SerializedIpcErrorSchema,
  SessionExecutionModesSchema,
  SessionSummarySchema,
  SkillCatalogSchema,
  SpawnAgentInputSchema,
  SpawnAgentSpecSchema,
  StopAgentInputSchema,
  StoredToolTraceSchema,
  SubagentBudgetSnapshotSchema,
  SubagentControlCommandSchema,
  SubagentEventRecordSchema,
  SubagentLaunchResultSchema,
  SubagentPremiseSchema,
  SubagentProfileSchema,
  SubagentRunRecordSchema,
  SubagentStreamEventSchema,
  SubagentWorktreeDiffStatSchema,
  SubagentWorktreeInfoSchema,
  SuggestedApprovalGrantSchema,
  TaskGraphSnapshotSchema,
  TaskProgressSchema,
  ToolOutputDeltaDataSchema,
  ToolOutputNestedCallSchema,
  ToolOutputSchemaSchema,
  ToolPermissionClassifierVerdictSchema,
  ToolPermissionDataSchema,
  ToolPermissionMcpContextSchema,
  ToolPermissionSubagentOriginSchema,
  ToolProgramInputSchema,
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema,
  TurnStartRequestSchema,
  TurnStreamEventSchema,
  WaitAgentsInputSchema
} from './index'

const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001'
const SAMPLE_SHA256 = 'a'.repeat(64)

describe('protocol schema-to-type alignment and AgentHost frames', () => {
  it('user validates AgentHost frames when client and host communicate, then valid messages pass and unknown types fail', () => {
    const ping = AgentHostCommandSchema.parse({ type: 'ping', id: 'cmd-1' })
    expect(ping).toEqual({ type: 'ping', id: 'cmd-1' })

    const control = AgentHostCommandSchema.parse({
      type: 'subagent.control',
      id: 'cmd-2',
      payload: {
        action: 'send',
        sessionId: 'sess-1',
        runId: 'run-1',
        message: 'Focus on edge cases.'
      }
    })
    expect(control.type).toBe('subagent.control')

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

    const subagentEvent = AgentHostEventSchema.parse({
      type: 'subagent.event',
      sessionId: 'sess-1',
      event: {
        type: 'output_delta',
        runId: 'run-1',
        workerId: 'wrk-1',
        delta: 'Inspecting files...',
        timestamp: 100
      }
    })
    expect(subagentEvent.type).toBe('subagent.event')

    const codeModeEvent = AgentHostEventSchema.parse({
      type: 'code_mode.event',
      sessionId: 'sess-1',
      event: {
        type: 'epoch_start',
        toolCallId: 'tc-1',
        epoch: 1,
        phase: 'running',
        timestamp: 200
      }
    })
    expect(codeModeEvent.type).toBe('code_mode.event')

    expect(AgentHostCommandSchema.safeParse({ type: 'unknown', id: 'cmd-3' }).success).toBe(false)
    expect(AgentHostEventSchema.safeParse({ type: 'ready', protocolVersion: 2 }).success).toBe(
      false
    )
  })

  it('user validates approval grants and digests when responding to permissions, then missing grants and bad digests reject', () => {
    const valid = PermissionResponseSchema.parse({
      approvalId: SAMPLE_UUID,
      decision: 'allow_grant',
      grant: {
        scope: 'workspace',
        matcherKind: 'mcp_tool',
        matcherValue: 'github:create_issue',
        schemaDigest: SAMPLE_SHA256
      }
    })
    expect(valid.grant?.schemaDigest).toBe(SAMPLE_SHA256)

    expect(
      PermissionResponseSchema.safeParse({
        approvalId: SAMPLE_UUID,
        decision: 'allow_grant'
      }).success
    ).toBe(false)

    expect(
      PermissionResponseSchema.safeParse({
        approvalId: SAMPLE_UUID,
        decision: 'allow_grant',
        grant: {
          scope: 'session',
          matcherKind: 'mcp_tool',
          matcherValue: 'github:create_issue',
          schemaDigest: 'NOT-A-VALID-SHA256'
        }
      }).success
    ).toBe(false)

    const permissionData = ToolPermissionDataSchema.parse({
      approvalId: SAMPLE_UUID,
      toolCallId: 'tc-perm-1',
      toolName: 'CallMcpTool',
      cwd: '/workspace',
      reason: 'External MCP mutation requires approval.',
      input: { tool: 'create_issue' },
      sandboxMode: 'workspace-write',
      approvalMode: 'auto',
      containment: {
        backend: 'seatbelt',
        active: true,
        networkPolicy: 'allowlist-proxy'
      },
      mcp: {
        serverId: SAMPLE_UUID,
        serverName: 'github',
        target: 'create_issue',
        schemaDigest: SAMPLE_SHA256
      },
      suggestedGrant: {
        scope: 'session',
        matcherKind: 'mcp_tool',
        matcherValue: 'github:create_issue',
        label: 'Allow github:create_issue for this session',
        schemaDigest: SAMPLE_SHA256
      },
      sourceSubagent: {
        subagentRunId: 'run-1',
        workerId: 'wrk-1',
        role: 'coder'
      },
      classifierVerdict: {
        decision: 'escalate',
        rationale: 'Mutation touches external issue tracker.'
      },
      state: 'pending'
    })
    expect(permissionData.sourceSubagent?.role).toBe('coder')
    expect(permissionData.mcp?.schemaDigest).toBe(SAMPLE_SHA256)

    expect(
      McpSearchToolSchema.safeParse({
        serverId: SAMPLE_UUID,
        serverName: 'github',
        name: 'create_issue',
        description: 'Creates an issue.',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { id: { type: 'number' } } },
        schemaDigest: SAMPLE_SHA256
      }).success
    ).toBe(true)

    expect(
      McpSearchToolSchema.safeParse({
        serverId: SAMPLE_UUID,
        serverName: 'github',
        name: 'create_issue',
        description: 'Creates an issue.',
        inputSchema: { type: 'object' },
        schemaDigest: 'abc123'
      }).success
    ).toBe(false)
  })

  it('user validates turn stream, nested deltas, and spawn inputs when orchestrating agents, then contracts hold', () => {
    const delta = ToolOutputDeltaDataSchema.parse({
      toolCallId: 'tc-code-1',
      toolName: 'RunCode',
      stream: 'preview',
      delta: 'Reading src/index.ts',
      parentToolCallId: 'tc-parent-1',
      nestedCall: {
        toolCallId: 'tc-inner-1',
        toolName: 'Read',
        phase: 'end',
        isError: false,
        durationMs: 12,
        summary: 'Read 42 lines.'
      }
    })
    expect(delta.nestedCall?.toolName).toBe('Read')

    const codeStream = TurnStreamEventSchema.parse({
      type: 'code-mode',
      requestId: 'req-1',
      event: {
        type: 'inner_call',
        toolCallId: 'tc-code-1',
        epoch: 1,
        call: {
          seq: 1,
          toolCallId: 'tc-inner-1',
          namespace: 'ws',
          method: 'read',
          toolName: 'Read',
          status: 'completed',
          startedAt: 10,
          finishedAt: 20,
          durationMs: 10
        },
        timestamp: 20
      }
    })
    expect(codeStream.type).toBe('code-mode')

    const subagentStream = TurnStreamEventSchema.parse({
      type: 'subagent',
      requestId: 'req-1',
      event: {
        type: 'event',
        event: {
          id: 'evt-1',
          runId: 'run-1',
          sessionId: 'sess-1',
          workerId: 'wrk-1',
          role: 'coder',
          kind: 'spawned',
          state: 'running',
          timestamp: 30
        }
      }
    })
    expect(subagentStream.type).toBe('subagent')

    expect(
      SpawnAgentInputSchema.safeParse({ role: 'coder', task: 'Implement feature X' }).success
    ).toBe(true)
    expect(
      SpawnAgentInputSchema.safeParse({
        agents: [{ role: 'explorer', task: 'Map callers' }]
      }).success
    ).toBe(true)
    expect(SpawnAgentInputSchema.safeParse({}).success).toBe(false)
    expect(
      SpawnAgentInputSchema.safeParse({
        task: 'Single task',
        agents: [{ task: 'Batch task' }]
      }).success
    ).toBe(false)
  })

  it('user imports pure types from root and schemas from subpath when compiling, then inferred schema types match exactly', () => {
    expectTypeOf<z.infer<typeof SerializedIpcErrorSchema>>().toEqualTypeOf<SerializedIpcError>()
    expectTypeOf<z.infer<typeof AgentHostCommandSchema>>().toEqualTypeOf<AgentHostCommand>()
    expectTypeOf<z.infer<typeof AgentHostEventSchema>>().toEqualTypeOf<AgentHostEvent>()
    expectTypeOf<z.infer<typeof ChatMessageSchema>>().toEqualTypeOf<ChatMessage>()
    expectTypeOf<z.infer<typeof ChatToolTracePartSchema>>().toEqualTypeOf<ChatToolTracePart>()
    expectTypeOf<z.infer<typeof CodeModeInputSchema>>().toEqualTypeOf<CodeModeInput>()
    expectTypeOf<z.infer<typeof ToolOutputSchemaSchema>>().toEqualTypeOf<ToolOutputSchema>()
    expectTypeOf<
      z.infer<typeof CodeModeInnerCallRecordSchema>
    >().toEqualTypeOf<CodeModeInnerCallRecord>()
    expectTypeOf<
      z.infer<typeof CodeModeExecutionEventSchema>
    >().toEqualTypeOf<CodeModeExecutionEvent>()
    expectTypeOf<z.infer<typeof CodeModeMetricsSchema>>().toEqualTypeOf<CodeModeMetrics>()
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
    expectTypeOf<z.infer<typeof McpSearchToolSchema>>().toEqualTypeOf<McpSearchTool>()
    expectTypeOf<z.infer<typeof McpSearchResultsSchema>>().toEqualTypeOf<McpSearchResults>()
    expectTypeOf<
      z.infer<typeof SessionExecutionModesSchema>
    >().toEqualTypeOf<SessionExecutionModes>()
    expectTypeOf<
      z.infer<typeof SandboxContainmentStatusSchema>
    >().toEqualTypeOf<SandboxContainmentStatus>()
    expectTypeOf<z.infer<typeof ApprovalGrantRequestSchema>>().toEqualTypeOf<ApprovalGrantRequest>()
    expectTypeOf<z.infer<typeof ApprovalGrantSchema>>().toEqualTypeOf<ApprovalGrant>()
    expectTypeOf<
      z.infer<typeof SuggestedApprovalGrantSchema>
    >().toEqualTypeOf<SuggestedApprovalGrant>()
    expectTypeOf<
      z.infer<typeof ToolPermissionSubagentOriginSchema>
    >().toEqualTypeOf<ToolPermissionSubagentOrigin>()
    expectTypeOf<
      z.infer<typeof ToolPermissionClassifierVerdictSchema>
    >().toEqualTypeOf<ToolPermissionClassifierVerdict>()
    expectTypeOf<
      z.infer<typeof ToolPermissionMcpContextSchema>
    >().toEqualTypeOf<ToolPermissionMcpContext>()
    expectTypeOf<z.infer<typeof PermissionResponseSchema>>().toEqualTypeOf<PermissionResponse>()
    expectTypeOf<z.infer<typeof ToolPermissionDataSchema>>().toEqualTypeOf<ToolPermissionData>()
    expectTypeOf<z.infer<typeof SessionSummarySchema>>().toEqualTypeOf<SessionSummary>()
    expectTypeOf<z.infer<typeof PersistedSessionSchema>>().toEqualTypeOf<PersistedSession>()
    expectTypeOf<z.infer<typeof ResearchInputSchema>>().toEqualTypeOf<ResearchInput>()
    expectTypeOf<z.infer<typeof ResearchResultsSchema>>().toEqualTypeOf<ResearchResult[]>()
    expectTypeOf<z.infer<typeof SkillCatalogSchema>>().toEqualTypeOf<SkillCatalog>()
    expectTypeOf<z.infer<typeof SubagentPremiseSchema>>().toEqualTypeOf<SubagentPremise>()
    expectTypeOf<
      z.infer<typeof SubagentBudgetSnapshotSchema>
    >().toEqualTypeOf<SubagentBudgetSnapshot>()
    expectTypeOf<
      z.infer<typeof SubagentWorktreeDiffStatSchema>
    >().toEqualTypeOf<SubagentWorktreeDiffStat>()
    expectTypeOf<z.infer<typeof SubagentWorktreeInfoSchema>>().toEqualTypeOf<SubagentWorktreeInfo>()
    expectTypeOf<z.infer<typeof SubagentRunRecordSchema>>().toEqualTypeOf<SubagentRunRecord>()
    expectTypeOf<z.infer<typeof SubagentEventRecordSchema>>().toEqualTypeOf<SubagentEventRecord>()
    expectTypeOf<z.infer<typeof SubagentStreamEventSchema>>().toEqualTypeOf<SubagentStreamEvent>()
    expectTypeOf<
      z.infer<typeof SubagentControlCommandSchema>
    >().toEqualTypeOf<SubagentControlCommand>()
    expectTypeOf<z.infer<typeof SpawnAgentSpecSchema>>().toEqualTypeOf<SpawnAgentSpec>()
    expectTypeOf<z.infer<typeof SpawnAgentInputSchema>>().toEqualTypeOf<SpawnAgentInput>()
    expectTypeOf<z.infer<typeof SendAgentInputSchema>>().toEqualTypeOf<SendAgentInput>()
    expectTypeOf<z.infer<typeof WaitAgentsInputSchema>>().toEqualTypeOf<WaitAgentsInput>()
    expectTypeOf<z.infer<typeof StopAgentInputSchema>>().toEqualTypeOf<StopAgentInput>()
    expectTypeOf<z.infer<typeof SubagentLaunchResultSchema>>().toEqualTypeOf<SubagentLaunchResult>()
    expectTypeOf<z.infer<typeof SubagentProfileSchema>>().toEqualTypeOf<SubagentProfile>()
    expectTypeOf<z.infer<typeof TaskGraphSnapshotSchema>>().toEqualTypeOf<TaskGraphSnapshot>()
    expectTypeOf<z.infer<typeof TaskProgressSchema>>().toEqualTypeOf<TaskProgress>()
    expectTypeOf<z.infer<typeof ToolProgramInputSchema>>().toEqualTypeOf<ToolProgramInput>()
    expectTypeOf<z.infer<typeof StoredToolTraceSchema>>().toEqualTypeOf<StoredToolTrace>()
    expectTypeOf<z.infer<typeof ToolTraceSourceInputSchema>>().toEqualTypeOf<ToolTraceSourceInput>()
    expectTypeOf<z.infer<typeof ToolTraceInputSchema>>().toEqualTypeOf<ToolTraceInput>()
    expectTypeOf<z.infer<typeof ToolOutputNestedCallSchema>>().toEqualTypeOf<ToolOutputNestedCall>()
    expectTypeOf<z.infer<typeof ToolOutputDeltaDataSchema>>().toEqualTypeOf<ToolOutputDeltaData>()
    expectTypeOf<z.infer<typeof TurnStartRequestSchema>>().toEqualTypeOf<TurnStartRequest>()
    expectTypeOf<z.infer<typeof TurnStreamEventSchema>>().toEqualTypeOf<TurnStreamEvent>()
    expect(AGENT_HOST_PROTOCOL_VERSION).toBe(1)
  })
})

describe('orthogonal permission lattice and zero-Zod defaults', () => {
  it('user bridges legacy permission modes when upgrading or downgrading, then mappings round-trip and fail closed', () => {
    expect(fromLegacyPermissionMode('default')).toEqual({
      sandboxMode: 'workspace-write',
      approvalMode: 'ask'
    })
    expect(fromLegacyPermissionMode('acceptEdits')).toEqual({
      sandboxMode: 'workspace-write',
      approvalMode: 'accept-edits'
    })

    expect(toLegacyPermissionMode(fromLegacyPermissionMode('default'))).toBe('default')
    expect(toLegacyPermissionMode(fromLegacyPermissionMode('acceptEdits'))).toBe('acceptEdits')
    expect(toLegacyPermissionMode({ sandboxMode: 'read-only', approvalMode: 'accept-edits' })).toBe(
      'default'
    )
    expect(toLegacyPermissionMode({ sandboxMode: 'workspace-write', approvalMode: 'plan' })).toBe(
      'default'
    )
    expect(
      toLegacyPermissionMode({ sandboxMode: 'workspace-write', approvalMode: 'dont-ask' })
    ).toBe('default')
    expect(toLegacyPermissionMode({ sandboxMode: 'workspace-write', approvalMode: 'auto' })).toBe(
      'acceptEdits'
    )

    expect(normalizeLegacyPermissionMode('acceptEdits')).toBe('acceptEdits')
    expect(normalizeLegacyPermissionMode(' accept-edits ')).toBe('acceptEdits')
    expect(normalizeLegacyPermissionMode('default')).toBe('default')
    expect(normalizeLegacyPermissionMode('auto')).toBe('default')
    expect(normalizeLegacyPermissionMode('full-access')).toBe('default')
    expect(normalizeLegacyPermissionMode(null)).toBe('default')
    expect(normalizeLegacyPermissionMode(undefined)).toBe('default')
  })

  it('user attenuates sandbox and approval modes when spawning subagents, then child privileges never widen past parent', () => {
    const sandboxOrder: readonly SandboxMode[] = SANDBOX_MODES
    for (let p = 0; p < sandboxOrder.length; p++) {
      const parent = sandboxOrder[p]
      expect(attenuateSandboxMode(parent, undefined)).toBe(parent)
      for (let r = 0; r < sandboxOrder.length; r++) {
        const requested = sandboxOrder[r]
        const expected = sandboxOrder[Math.min(p, r)]
        expect(attenuateSandboxMode(parent, requested)).toBe(expected)
      }
    }

    const approvalOrder: readonly ApprovalMode[] = [
      'plan',
      'dont-ask',
      'ask',
      'accept-edits',
      'auto'
    ]
    expect(new Set(approvalOrder)).toEqual(new Set(APPROVAL_MODES))
    for (let p = 0; p < approvalOrder.length; p++) {
      const parent = approvalOrder[p]
      expect(attenuateApprovalMode(parent, undefined)).toBe(parent)
      for (let r = 0; r < approvalOrder.length; r++) {
        const requested = approvalOrder[r]
        const expected = approvalOrder[Math.min(p, r)]
        expect(attenuateApprovalMode(parent, requested)).toBe(expected)
      }
    }
  })

  it('user checks auto-approval eligibility when sandbox or containment changes, then auto mode requires active OS containment', () => {
    const activeSeatbelt: SandboxContainmentStatus = {
      backend: 'seatbelt',
      active: true,
      networkPolicy: 'deny'
    }
    const activeBwrap: SandboxContainmentStatus = {
      backend: 'bwrap',
      active: true,
      networkPolicy: 'allowlist-proxy'
    }
    const inactiveSeatbelt: SandboxContainmentStatus = {
      backend: 'seatbelt',
      active: false,
      networkPolicy: 'unrestricted',
      degradedReason: 'sandbox-exec unavailable'
    }
    const noBackend: SandboxContainmentStatus = {
      backend: 'none',
      active: true,
      networkPolicy: 'unrestricted'
    }

    expect(canUseAutoApproval('workspace-write', activeSeatbelt, true)).toBe(true)
    expect(canUseAutoApproval('read-only', activeBwrap, true)).toBe(true)
    expect(canUseAutoApproval('full-access', activeSeatbelt, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', undefined, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', inactiveSeatbelt, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', noBackend, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', activeSeatbelt, false)).toBe(false)
  })

  it('user spawns the built-in coder profile when parent uses acceptEdits, then coder inherits parent mode without downgrading', () => {
    expect(DEFAULT_SUBAGENT_PROFILES.coder.permissionMode).toBeUndefined()
    expect(SubagentProfileSchema.parse(DEFAULT_SUBAGENT_PROFILES.coder).id).toBe('coder')
    expect(
      attenuatePermissionMode('acceptEdits', DEFAULT_SUBAGENT_PROFILES.coder.permissionMode)
    ).toBe('acceptEdits')
    expect(attenuatePermissionMode('default', DEFAULT_SUBAGENT_PROFILES.coder.permissionMode)).toBe(
      'default'
    )
    expect(
      attenuatePermissionMode('acceptEdits', DEFAULT_SUBAGENT_PROFILES.explorer.permissionMode)
    ).toBe('default')
  })

  it('user loads zero-Zod agent defaults when initializing settings, then new tool names and safe defaults are present', () => {
    expect(new Set(EXCLUDABLE_TOOL_NAMES).size).toBe(EXCLUDABLE_TOOL_NAMES.length)
    expect(EXCLUDABLE_TOOL_NAMES).toEqual(
      expect.arrayContaining(['RunCode', 'SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'])
    )
    expect(DEFAULT_AGENT_SETTINGS.defaultPermissionMode).toBe('default')
    expect(DEFAULT_AGENT_SETTINGS.permissions.protectSensitiveReads).toBe(true)
    expect(DEFAULT_AGENT_SETTINGS.permissions.blockDangerousCommands).toBe(true)
    expect(DEFAULT_AGENT_SETTINGS.excludeTools).toEqual([])
  })
})
