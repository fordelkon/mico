import { describe, expect, expectTypeOf, it } from 'vitest'
import * as z from 'zod'
import {
  APPROVAL_MODES,
  type ApprovalGrant,
  type ApprovalGrantRequest,
  type ApprovalMode,
  attenuateApprovalMode,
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
  EXCLUDABLE_TOOL_NAMES,
  isActiveSubagentState,
  isSettledSubagentState,
  MAX_MEMORY_CONTENT_BYTES,
  type McpCallInput,
  type McpCallResult,
  type McpErrorEnvelope,
  type McpSearchResults,
  type McpSearchTool,
  type McpToolAnnotations,
  MEMORY_SOURCE_KINDS,
  type MemoryEvidence,
  type MemoryForgetInput,
  type MemoryProvenance,
  type MemoryRememberInput,
  type MemoryRevisionDependency,
  type MemorySearchInput,
  type MemorySourceKind,
  type MemoryToolRememberInput,
  type PermissionResponse,
  type PersistedSession,
  type ResearchInput,
  type ResearchResult,
  resolveKnowledgeDefaults,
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
  SUBAGENT_ISOLATION_MODES,
  SUBAGENT_STREAM_DELTA_KINDS,
  type SubagentBudgetSnapshot,
  type SubagentEventRecord,
  type SubagentLaunchResult,
  type SubagentPremise,
  type SubagentProfile,
  type SubagentRunRecord,
  type SubagentStreamDeltaKind,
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
  type ToolTraceInput,
  type ToolTraceSourceInput,
  type TurnStartRequest,
  type TurnStreamEvent,
  type WaitAgentsInput
} from '../index'
import {
  ApprovalGrantRequestSchema,
  ApprovalGrantSchema,
  buildSpawnAgentDeclarationSchema,
  ChatMessageSchema,
  ChatToolTracePartSchema,
  CodeModeExecutionEventSchema,
  CodeModeInnerCallRecordSchema,
  CodeModeInputSchema,
  CodeModeMetricsSchema,
  ContextMeasurementSchema,
  ContextProjectionSnapshotSchema,
  ForegroundSendAgentDeclarationSchema,
  getSpawnAgentSpecDeclarationSchema,
  ManagedSendAgentInputSchema,
  ManagedSpawnAgentDeclarationSchema,
  McpCallInputSchema,
  McpCallResultSchema,
  McpErrorEnvelopeSchema,
  McpSearchResultsSchema,
  McpSearchToolSchema,
  McpToolAnnotationsSchema,
  MemoryContentSchema,
  MemoryEvidenceSchema,
  MemoryForgetInputSchema,
  MemoryProvenanceSchema,
  MemoryRememberInputSchema,
  MemorySearchInputSchema,
  MemorySourceKindSchema,
  MemoryToolRememberInputSchema,
  MemoryVersionSchema,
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
  SubagentEventRecordSchema,
  SubagentIsolationModeSchema,
  SubagentLaunchResultSchema,
  SubagentPremiseSchema,
  SubagentProfileSchema,
  SubagentRunRecordSchema,
  SubagentRunStateSchema,
  SubagentStreamDeltaKindSchema,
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
  ToolTraceInputSchema,
  ToolTraceSourceInputSchema,
  TurnStartRequestSchema,
  TurnStreamEventSchema,
  WaitAgentsInputSchema
} from './index'

const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001'
const SAMPLE_SHA256 = 'a'.repeat(64)

describe('Shared protocol contracts', () => {
  it('user submits a turn when its source is ambiguous, then admission is rejected', () => {
    const input = {
      sessionId: 'session',
      requestId: 'request',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Review' }] }
    }
    const queued = { kind: 'queued', itemId: 'q1' }
    const retry = { kind: 'retry', runId: 'r1' }
    expect(TurnStartRequestSchema.parse(input)).toEqual(input)
    expect(TurnStartRequestSchema.parse({ ...input, source: retry }).source).toEqual(retry)
    expect(
      TurnStartRequestSchema.parse({ ...input, requestId: 'follow-up:q1', source: queued }).source
    ).toEqual(queued)
    for (const invalid of [
      { source: { kind: 'retry' } },
      { source: { ...retry, itemId: 'q1' } },
      { source: queued },
      { requestId: 'follow-up:q1' },
      { requestId: 'follow-up:q1', source: retry },
      { requestId: 'follow-up:q2', source: queued },
      { retry: true, retryRunId: 'r1' }
    ]) {
      expect(TurnStartRequestSchema.safeParse({ ...input, ...invalid }).success).toBe(false)
    }
  })

  it('user receives worker output when tools stream, then invalid stream names and IDs fail', () => {
    const subagentEvent = SubagentStreamEventSchema.parse({
      type: 'output_delta',
      runId: 'run-1',
      delta: 'Inspecting files...',
      timestamp: 100
    })
    expect(subagentEvent).toMatchObject({ type: 'output_delta', delta: 'Inspecting files...' })

    const toolDeltaEvent = SubagentStreamEventSchema.parse({
      type: 'output_delta',
      runId: 'run-1',
      stream: 'preview',
      toolCallId: 'tc-42',
      delta: 'line 1\n',
      timestamp: 101
    })
    expect(toolDeltaEvent).toEqual({
      type: 'output_delta',
      runId: 'run-1',
      stream: 'preview',
      toolCallId: 'tc-42',
      delta: 'line 1\n',
      timestamp: 101
    })
    expect(SUBAGENT_STREAM_DELTA_KINDS).toEqual([
      'text',
      'reasoning',
      'output',
      'stdout',
      'stderr',
      'preview'
    ])
    for (const stream of SUBAGENT_STREAM_DELTA_KINDS) {
      expect(SubagentStreamDeltaKindSchema.parse(stream)).toBe(stream)
    }
    expect(
      SubagentStreamEventSchema.safeParse({
        type: 'output_delta',
        runId: 'run-1',
        stream: 'invalid',
        delta: 'x',
        timestamp: 101
      }).success
    ).toBe(false)
    expect(
      SubagentStreamEventSchema.safeParse({
        type: 'output_delta',
        runId: 'run-1',
        toolCallId: '   ',
        delta: 'x',
        timestamp: 101
      }).success
    ).toBe(false)
  })

  it('user reopens a saved tool program when viewing history, then its steps remain readable', () => {
    const saved = {
      toolCallId: 'program',
      toolName: 'RunToolProgram',
      input: { steps: [{ tool: 'Read', input: { file_path: 'README.md' } }] },
      status: 'completed',
      summary: 'Read project guide',
      startedAt: 1,
      finishedAt: 2
    }
    expect(StoredToolTraceSchema.parse(saved).input.steps).toEqual(saved.input.steps)
    expect(
      StoredToolTraceSchema.safeParse({
        ...saved,
        input: { steps: [{ tool: 'Write', input: { file_path: 'README.md' } }] }
      }).success
    ).toBe(false)
  })

  it.each([
    { decision: 'allow' },
    { decision: 'deny' },
    { decision: 'allow_session_rule', sessionRule: { scope: 'bash_prefix', value: 'pnpm test' } },
    { decision: 'modify_and_allow', modifiedInput: { command: 'pnpm test' } },
    {
      decision: 'allow_grant',
      grant: {
        scope: 'workspace',
        matcherKind: 'mcp_tool',
        matcherValue: 'github:create_issue',
        schemaDigest: SAMPLE_SHA256
      }
    }
  ])(
    'user selects $decision when reviewing a tool, then the reply preserves the decision and its scope',
    (decision) => {
      const reply = { approvalId: SAMPLE_UUID, ...decision }
      expect(PermissionResponseSchema.parse(reply)).toEqual(reply)
    }
  )

  it.each([
    ['allow_session_rule', 'sessionRule'],
    ['modify_and_allow', 'modifiedInput'],
    ['allow_grant', 'grant']
  ])(
    'user selects %s when %s is missing, then the reply identifies the missing field',
    (decision, field) => {
      expect(
        PermissionResponseSchema.safeParse({ approvalId: SAMPLE_UUID, decision })
      ).toMatchObject({
        success: false,
        error: { issues: [{ path: [field] }] }
      })
    }
  )

  it('user reviews MCP permissions when a worker requests a grant, then valid digests survive and malformed ones fail', () => {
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

    const start = CodeModeExecutionEventSchema.parse({
      type: 'epoch_start',
      toolCallId: 'tc-code-1',
      epoch: 1,
      phase: 'running',
      timestamp: 5
    })
    expect(start.type).toBe('epoch_start')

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
          role: 'coder',
          kind: 'spawned',
          state: 'running',
          timestamp: 30
        }
      }
    })
    expect(subagentStream.type).toBe('subagent')

    const assignment = {
      role: 'coder',
      task: 'Implement feature X',
      maxSteps: 200,
      timeoutMs: 14_400_000
    }
    expect(SUBAGENT_ISOLATION_MODES).toEqual(['shared-readonly', 'shared-workspace', 'worktree'])
    for (const mode of SUBAGENT_ISOLATION_MODES) {
      expect(SubagentIsolationModeSchema.parse(mode)).toBe(mode)
    }
    expect(SubagentIsolationModeSchema.safeParse('invalid-mode').success).toBe(false)
    expect(
      SpawnAgentInputSchema.safeParse({ ...assignment, isolationMode: 'shared-workspace' }).success
    ).toBe(true)
    expect(SpawnAgentInputSchema.safeParse(assignment).success).toBe(true)
    expect(SpawnAgentInputSchema.safeParse({ agents: [assignment] }).success).toBe(true)
    expect(SpawnAgentInputSchema.safeParse({ ...assignment, maxSteps: 201 }).success).toBe(false)
    expect(
      SpawnAgentInputSchema.safeParse({ agents: [{ ...assignment, timeoutMs: 14_400_001 }] })
        .success
    ).toBe(false)
    for (const profile of Object.values(DEFAULT_SUBAGENT_PROFILES)) {
      expect(profile.maxInputTokens).toBe(128_000)
      expect(SubagentProfileSchema.safeParse(profile).success).toBe(true)
    }
    expect(
      SubagentProfileSchema.safeParse({
        ...DEFAULT_SUBAGENT_PROFILES.coder,
        maxToolCalls: 500,
        maxInputTokens: 1_000_000
      }).success
    ).toBe(true)
    expect(
      SubagentProfileSchema.safeParse({
        ...DEFAULT_SUBAGENT_PROFILES.coder,
        maxToolCalls: 501
      }).success
    ).toBe(false)
    expect(
      SubagentProfileSchema.safeParse({
        ...DEFAULT_SUBAGENT_PROFILES.coder,
        maxInputTokens: 1_000_001
      }).success
    ).toBe(false)
    expect(
      SendAgentInputSchema.safeParse({ runId: 'r', message: 'Continue', timeoutMs: 600_000 })
        .success
    ).toBe(true)
    expect(WaitAgentsInputSchema.safeParse({ runIds: ['r'], timeoutMs: 600_000 }).success).toBe(
      false
    )
    expect(SpawnAgentInputSchema.safeParse({}).success).toBe(false)
    expect(
      SpawnAgentInputSchema.safeParse({
        task: 'Single task',
        agents: [{ task: 'Batch task' }]
      }).success
    ).toBe(false)
  })

  it('user sets worker options on a batch when spawning, then errors identify which fields belong inside agents', () => {
    const limits = {
      sandboxMode: 'workspace-write',
      approvalMode: 'ask',
      maxSteps: 5,
      timeoutMs: 60_000,
      background: true
    }
    const options = {
      role: 'coder',
      title: 'Update parser',
      premises: [{ kind: 'checked', source: 'parser.ts', claim: 'The parser is exported.' }],
      contextMode: 'isolated',
      isolationMode: 'worktree',
      mergePolicy: 'manual',
      outputFormat: 'json',
      ownedPaths: ['parser.ts'],
      verifyCommand: 'pnpm test'
    }
    const task = 'Handle missing values'
    const rejected = SpawnAgentInputSchema.safeParse({ ...limits, ...options, agents: [{ task }] })
    const issue = rejected.error?.issues[0]
    expect(issue?.path).toEqual(['agents'])
    for (const key of Object.keys(options)) expect(issue?.message).toContain(key)

    const batch = { ...limits, agents: [{ task, ...options }, { task: 'Review parser tests' }] }
    expect(SpawnAgentInputSchema.parse(batch)).toEqual(batch)
    const single = { ...limits, task, ...options }
    expect(SpawnAgentInputSchema.parse(single)).toEqual(single)
  })

  it('user shares findings when spawning, then only distinct siblings can be sources', () => {
    const inspect = { task: 'Inspect the contract', key: 'api' }
    const verify = { task: 'Verify usage', key: 'review', shareFrom: ['api'] }
    const batch = { agents: [verify, inspect] }
    expect(SpawnAgentInputSchema.parse(batch)).toEqual(batch)
    expect(SpawnAgentInputSchema.safeParse(verify).error?.issues[0]?.path).toEqual(['shareFrom'])
    for (const [change, field] of [
      [{ key: 'api' }, 'key'],
      [{ key: '../invalid' }, 'key'],
      [{ shareFrom: ['missing'] }, 'shareFrom'],
      [{ shareFrom: ['review'] }, 'shareFrom'],
      [{ shareFrom: ['api', 'api'] }, 'shareFrom']
    ] as const) {
      const result = SpawnAgentInputSchema.safeParse({
        agents: [inspect, { ...verify, ...change }]
      })
      expect(result.error?.issues[0]?.path).toEqual(['agents', 1, field])
    }
  })

  it('user replies when a worker pauses, then only a correlated answer is accepted', () => {
    const base = { runId: 'run', message: 'Use the stable API.' }
    const reply = { ...base, intent: 'reply', assignmentId: 'assignment' }
    for (const schema of [SendAgentInputSchema, ManagedSendAgentInputSchema]) {
      expect(schema.parse(base)).toEqual(base)
      const legacy = { ...base, replyTo: 'question' }
      expect(schema.parse(legacy)).toEqual(legacy)
      expect(schema.safeParse(reply).error?.issues[0]?.path).toEqual(['replyTo'])
      const answer = { ...reply, replyTo: 'question' }
      expect(schema.parse(answer)).toEqual(answer)
      const watch = { ...base, intent: 'ask', followUp: true }
      expect(schema.parse(watch)).toEqual(watch)
      expect(schema.safeParse({ ...watch, intent: 'resume' }).success).toBe(false)
    }
  })

  it('user lists workers when a decision is deferred, then only live waits count as active', () => {
    const deferred = SubagentRunStateSchema.parse('needs_decision')
    const waiting = SubagentRunStateSchema.parse('waiting_parent')
    expect(isActiveSubagentState(deferred)).toBe(false)
    expect(isSettledSubagentState(deferred)).toBe(true)
    expect(isActiveSubagentState(waiting)).toBe(true)
    expect(isSettledSubagentState(waiting)).toBe(false)
  })

  it('user inspects an uncapped worker when it reports progress, then only its snapshot accepts zero limits', () => {
    const budget = {
      stepsUsed: 37,
      maxSteps: 0,
      toolCallsUsed: 73,
      maxToolCalls: 0,
      inputTokensUsed: 500,
      maxInputTokens: 64_000,
      elapsedMs: 75_000,
      timeoutMs: 0
    }
    expect(SubagentBudgetSnapshotSchema.parse(budget)).toEqual(budget)
    for (const key of ['maxSteps', 'maxToolCalls', 'timeoutMs']) {
      expect(SubagentBudgetSnapshotSchema.safeParse({ ...budget, [key]: -1 }).success).toBe(false)
      const profile = { ...DEFAULT_SUBAGENT_PROFILES.coder, [key]: 0 }
      expect(SubagentProfileSchema.safeParse(profile).success).toBe(false)
    }
    for (const key of ['maxSteps', 'timeoutMs']) {
      const assignment = { task: 'Update the parser', [key]: 0 }
      expect(SpawnAgentInputSchema.safeParse(assignment).success).toBe(false)
      expect(SpawnAgentInputSchema.safeParse({ agents: [assignment] }).success).toBe(false)
    }
  })

  it('user picks a context when delegating, then both interfaces offer isolated and fork', () => {
    const contextMode = { enum: ['isolated', 'fork'] }
    expect(z.toJSONSchema(ManagedSpawnAgentDeclarationSchema, { io: 'input' })).toMatchObject({
      properties: { agents: { items: { properties: { contextMode } } } }
    })
    const codeMode = getSpawnAgentSpecDeclarationSchema()
    expect(z.toJSONSchema(codeMode, { io: 'input' })).toMatchObject({ properties: { contextMode } })
  })

  it('user builds capability-pruned SpawnAgent declaration schemas when configuring subagents, then unused fields and $ref/$defs are stripped', () => {
    const fullRuntimeText = JSON.stringify(z.toJSONSchema(SpawnAgentInputSchema, { io: 'input' }))

    const fgReadOnlySchema = buildSpawnAgentDeclarationSchema({
      foregroundOnly: true,
      writableWorkers: false
    })
    const fgReadOnlyJson = z.toJSONSchema(fgReadOnlySchema, { io: 'input' })
    const fgReadOnlyText = JSON.stringify(fgReadOnlyJson)
    expect(fgReadOnlyText).not.toContain('$ref')
    expect(fgReadOnlyText).not.toContain('$defs')
    expect(fgReadOnlyText).not.toMatch(
      /"(background|detached|isolationMode|mergePolicy|ownedPaths|verifyCommand|premises|sandboxMode|approvalMode)"/
    )
    expect(fgReadOnlyJson).toMatchObject({
      type: 'object',
      required: ['agents'],
      properties: {
        agents: {
          type: 'array',
          items: {
            type: 'object',
            required: ['task'],
            properties: {
              task: { type: 'string' },
              role: { type: 'string' }
            }
          }
        }
      }
    })
    const agentsSchema = z
      .object({
        properties: z.object({
          agents: z.object({
            items: z.object({
              properties: z.record(z.string(), z.unknown())
            })
          })
        })
      })
      .parse(fgReadOnlyJson)
    const itemPropertyKeys = Object.keys(agentsSchema.properties.agents.items.properties)
    expect(itemPropertyKeys.indexOf('role')).toBeLessThan(itemPropertyKeys.indexOf('task'))
    expect(itemPropertyKeys.indexOf('title')).toBeLessThan(itemPropertyKeys.indexOf('task'))
    // Eliminates root-vs-agents duplication and unavailable options (>75% smaller than full input schema).
    expect(fgReadOnlyText.length).toBeLessThan(fullRuntimeText.length * 0.25)

    const fullWritableSchema = buildSpawnAgentDeclarationSchema({
      foregroundOnly: false,
      managedDelegation: false,
      writableWorkers: true,
      includePremises: false
    })
    const fullWritableText = JSON.stringify(z.toJSONSchema(fullWritableSchema, { io: 'input' }))
    expect(fullWritableText).not.toContain('$ref')
    expect(fullWritableText).not.toContain('$defs')
    for (const field of [
      'agents',
      'key',
      'shareFrom',
      'background',
      'detached',
      'ownedPaths',
      'verifyCommand',
      'isolationMode',
      'mergePolicy',
      'maxSteps',
      'timeoutMs',
      'sandboxMode',
      'approvalMode'
    ]) {
      expect(fullWritableText).toContain(`"${field}"`)
    }
    expect(fullWritableText).not.toContain('"premises"')
    expect(fullWritableText.length).toBeLessThan(fullRuntimeText.length * 0.5)

    const withPremisesText = JSON.stringify(
      z.toJSONSchema(buildSpawnAgentDeclarationSchema({ includePremises: true }), { io: 'input' })
    )
    expect(withPremisesText).not.toContain('$ref')
    expect(withPremisesText).not.toContain('$defs')
    expect(withPremisesText).toContain('"premises"')

    const managedText = JSON.stringify(
      z.toJSONSchema(ManagedSpawnAgentDeclarationSchema, { io: 'input' })
    )
    expect(managedText).not.toContain('$ref')
    expect(managedText).not.toContain('$defs')
    expect(managedText).toContain('"background"')
    expect(managedText).toContain('"detached"')
    expect(managedText).toContain('"ownedPaths"')
    expect(managedText).not.toMatch(/"(maxSteps|timeoutMs|premises)"/)

    const fgSendText = JSON.stringify(
      z.toJSONSchema(ForegroundSendAgentDeclarationSchema, { io: 'input' })
    )
    expect(fgSendText).toContain('"runId"')
    expect(fgSendText).toContain('"message"')
    expect(fgSendText).not.toMatch(/"(replyTo|wait|timeoutMs)"/)
  })

  it('user imports pure types from root and schemas from subpath when compiling, then inferred schema types match exactly', () => {
    expectTypeOf<z.infer<typeof SerializedIpcErrorSchema>>().toEqualTypeOf<SerializedIpcError>()
    // Trace variants use intersections in the public types and flat objects in the schemas.
    type MutuallyAssignable<A, B> = [A, B] extends [B, A] ? true : false
    expectTypeOf<
      MutuallyAssignable<z.infer<typeof ChatMessageSchema>, ChatMessage>
    >().toEqualTypeOf<true>()
    expectTypeOf<
      MutuallyAssignable<z.infer<typeof ChatToolTracePartSchema>, ChatToolTracePart>
    >().toEqualTypeOf<true>()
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
    expectTypeOf<z.infer<typeof McpToolAnnotationsSchema>>().toEqualTypeOf<McpToolAnnotations>()
    expectTypeOf<z.infer<typeof McpErrorEnvelopeSchema>>().toEqualTypeOf<McpErrorEnvelope>()
    expectTypeOf<z.infer<typeof McpCallInputSchema>>().toEqualTypeOf<McpCallInput>()
    expectTypeOf<z.infer<typeof McpCallResultSchema>>().toEqualTypeOf<McpCallResult>()
    expectTypeOf<z.infer<typeof McpSearchToolSchema>>().toEqualTypeOf<McpSearchTool>()
    expectTypeOf<z.infer<typeof McpSearchResultsSchema>>().toEqualTypeOf<McpSearchResults>()
    expectTypeOf<z.infer<typeof MemorySourceKindSchema>>().toEqualTypeOf<MemorySourceKind>()
    expectTypeOf<z.infer<typeof MemoryEvidenceSchema>>().toEqualTypeOf<MemoryEvidence>()
    expectTypeOf<z.infer<typeof MemoryProvenanceSchema>>().toEqualTypeOf<MemoryProvenance>()
    expectTypeOf<z.infer<typeof MemorySearchInputSchema>>().toEqualTypeOf<MemorySearchInput>()
    expectTypeOf<z.infer<typeof MemoryRememberInputSchema>>().toEqualTypeOf<MemoryRememberInput>()
    expectTypeOf<
      z.infer<typeof MemoryToolRememberInputSchema>
    >().toEqualTypeOf<MemoryToolRememberInput>()
    expectTypeOf<z.infer<typeof MemoryForgetInputSchema>>().toEqualTypeOf<MemoryForgetInput>()
    expectTypeOf<z.infer<typeof MemoryVersionSchema>>().toEqualTypeOf<MemoryRevisionDependency>()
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
    expectTypeOf<
      MutuallyAssignable<z.infer<typeof PersistedSessionSchema>, PersistedSession>
    >().toEqualTypeOf<true>()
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
    expectTypeOf<
      z.infer<typeof SubagentStreamDeltaKindSchema>
    >().toEqualTypeOf<SubagentStreamDeltaKind>()
    expectTypeOf<z.infer<typeof SubagentStreamEventSchema>>().toEqualTypeOf<SubagentStreamEvent>()
    expectTypeOf<z.infer<typeof SpawnAgentSpecSchema>>().toEqualTypeOf<SpawnAgentSpec>()
    expectTypeOf<z.infer<typeof SpawnAgentInputSchema>>().toEqualTypeOf<SpawnAgentInput>()
    expectTypeOf<z.infer<typeof SendAgentInputSchema>>().toEqualTypeOf<SendAgentInput>()
    expectTypeOf<z.infer<typeof WaitAgentsInputSchema>>().toEqualTypeOf<WaitAgentsInput>()
    expectTypeOf<z.infer<typeof StopAgentInputSchema>>().toEqualTypeOf<StopAgentInput>()
    expectTypeOf<z.infer<typeof SubagentLaunchResultSchema>>().toEqualTypeOf<SubagentLaunchResult>()
    expectTypeOf<z.infer<typeof SubagentProfileSchema>>().toEqualTypeOf<SubagentProfile>()
    expectTypeOf<z.infer<typeof TaskGraphSnapshotSchema>>().toEqualTypeOf<TaskGraphSnapshot>()
    expectTypeOf<z.infer<typeof TaskProgressSchema>>().toEqualTypeOf<TaskProgress>()
    expectTypeOf<z.infer<typeof StoredToolTraceSchema>>().toEqualTypeOf<StoredToolTrace>()
    expectTypeOf<z.infer<typeof ToolTraceSourceInputSchema>>().toEqualTypeOf<ToolTraceSourceInput>()
    expectTypeOf<z.infer<typeof ToolTraceInputSchema>>().toEqualTypeOf<ToolTraceInput>()
    expectTypeOf<z.infer<typeof ToolOutputNestedCallSchema>>().toEqualTypeOf<ToolOutputNestedCall>()
    expectTypeOf<z.infer<typeof ToolOutputDeltaDataSchema>>().toEqualTypeOf<ToolOutputDeltaData>()
    expectTypeOf<z.infer<typeof TurnStartRequestSchema>>().toEqualTypeOf<TurnStartRequest>()
    expectTypeOf<z.infer<typeof TurnStreamEventSchema>>().toEqualTypeOf<TurnStreamEvent>()
  })
})

describe('orthogonal permission lattice and zero-Zod defaults', () => {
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

    const approvalOrder: readonly ApprovalMode[] = ['plan', 'dont-ask', 'ask', 'auto', 'turbo']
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
    const activeMxc = SandboxContainmentStatusSchema.parse({
      backend: 'mxc',
      active: true,
      networkPolicy: 'deny'
    })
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
    expect(canUseAutoApproval('workspace-write', activeMxc)).toBe(true)
    expect(canUseAutoApproval('workspace-write', { ...activeMxc, active: false })).toBe(false)
    expect(
      canUseAutoApproval('workspace-write', { ...activeMxc, networkPolicy: 'unrestricted' })
    ).toBe(false)
    expect(canUseAutoApproval('full-access', activeSeatbelt, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', undefined, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', inactiveSeatbelt, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', noBackend, true)).toBe(false)
    expect(canUseAutoApproval('workspace-write', activeSeatbelt, false)).toBe(false)
  })

  it('user delegates work when Turbo is active, then the explorer retains the stricter approval limit', () => {
    const coder = SubagentProfileSchema.parse(DEFAULT_SUBAGENT_PROFILES.coder)
    expect(attenuateApprovalMode('turbo', coder.approvalMode)).toBe('turbo')
    expect(attenuateApprovalMode('ask', coder.approvalMode)).toBe('ask')
    expect(attenuateApprovalMode('turbo', DEFAULT_SUBAGENT_PROFILES.explorer.approvalMode)).toBe(
      'ask'
    )
  })

  it('user binds task nodes when validating subagent schemas, then orchestration fields and role tools align', () => {
    const graph = TaskGraphSnapshotSchema.parse({
      graphRevision: 2,
      nodes: [
        {
          nodeId: 'explore-1',
          title: 'Inspect modules',
          status: 'verified',
          dependsOn: [],
          scopeFiles: ['src/index.ts'],
          role: 'explorer',
          assignedRunId: 'run_explorer_1',
          isolationMode: 'shared-readonly',
          acceptanceCheck: 'List affected files',
          evidenceReceiptId: 'subagent:run_explorer_1',
          attemptCount: 1
        },
        {
          nodeId: 'code-1',
          title: 'Implement feature',
          status: 'pending',
          dependsOn: ['explore-1'],
          scopeFiles: ['src/feature.ts'],
          role: 'coder',
          isolationMode: 'worktree',
          attemptCount: 0
        }
      ]
    })
    expect(graph.nodes[0]?.role).toBe('explorer')
    expect(graph.nodes[0]?.assignedRunId).toBe('run_explorer_1')
    expect(graph.nodes[1]?.isolationMode).toBe('worktree')

    expect(
      SpawnAgentSpecSchema.parse({
        task: 'Execute bound task node',
        taskNodeId: 'code-1'
      }).taskNodeId
    ).toBe('code-1')
    expect(
      SpawnAgentInputSchema.parse({
        task: 'Single bound task',
        taskNodeId: 'code-1'
      }).taskNodeId
    ).toBe('code-1')
    expect(
      SpawnAgentInputSchema.safeParse({
        taskNodeId: 'code-1',
        agents: [{ task: 'Misplaced root taskNodeId' }]
      }).success
    ).toBe(false)

    const declText = JSON.stringify(
      z.toJSONSchema(buildSpawnAgentDeclarationSchema({ writableWorkers: true }), { io: 'input' })
    )
    expect(declText).toContain('"taskNodeId"')

    expect(
      SubagentLaunchResultSchema.parse({
        runId: 'run-1',
        role: 'coder',
        taskNodeId: 'code-1',
        state: 'queued',
        contextMode: 'isolated',
        isolationMode: 'shared-workspace',
        sandboxMode: 'workspace-write',
        approvalMode: 'ask'
      }).taskNodeId
    ).toBe('code-1')

    expect(DEFAULT_SUBAGENT_PROFILES.planner.allowedTools).toEqual(
      expect.arrayContaining(['ReadTaskGraph', 'UpdateTaskGraph'])
    )
    for (const role of ['explorer', 'verifier', 'adversary'] as const) {
      expect(DEFAULT_SUBAGENT_PROFILES[role].allowedTools).toContain('ReadTaskGraph')
      expect(DEFAULT_SUBAGENT_PROFILES[role].allowedTools).not.toContain('UpdateTaskGraph')
    }
  })

  it('user loads zero-Zod agent defaults when initializing settings, then new tool names and safe defaults are present', () => {
    expect(new Set(EXCLUDABLE_TOOL_NAMES).size).toBe(EXCLUDABLE_TOOL_NAMES.length)
    expect(EXCLUDABLE_TOOL_NAMES).toEqual(
      expect.arrayContaining(['RunCode', 'SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'])
    )
    expect(DEFAULT_AGENT_SETTINGS.defaultApprovalMode).toBe('ask')
    expect(DEFAULT_AGENT_SETTINGS.permissions.protectSensitiveReads).toBe(true)
    expect(DEFAULT_AGENT_SETTINGS.permissions.blockDangerousCommands).toBe(true)
    expect(DEFAULT_AGENT_SETTINGS.excludeTools).toEqual([])
  })
})

describe('memory protocol contracts and knowledge defaults', () => {
  it('user stores memory content when ASCII or multibyte UTF-8 nears 4 KiB, then byte length is enforced without Node Buffer', () => {
    expect(MemoryContentSchema.safeParse('a'.repeat(MAX_MEMORY_CONTENT_BYTES)).success).toBe(true)
    expect(MemoryContentSchema.safeParse('a'.repeat(MAX_MEMORY_CONTENT_BYTES + 1)).success).toBe(
      false
    )

    // 3-byte CJK characters: 1365 * 3 + 1 = 4096 bytes fits; 1366 * 3 = 4098 bytes exceeds 4 KiB.
    const cjkExact = `${'中'.repeat(1365)}a`
    expect(MemoryContentSchema.safeParse(cjkExact).success).toBe(true)
    const cjkOverflow = MemoryContentSchema.safeParse('中'.repeat(1366))
    expect(cjkOverflow.success).toBe(false)
    expect(cjkOverflow.error?.issues[0]?.message).toBe(
      'Memory content must not exceed 4 KiB of UTF-8 text.'
    )

    // 4-byte emoji surrogate pairs: 1024 * 4 = 4096 bytes fits; +1 byte exceeds 4 KiB.
    const emojiExact = '😀'.repeat(1024)
    expect(MemoryContentSchema.safeParse(emojiExact).success).toBe(true)
    const emojiOverflow = MemoryContentSchema.safeParse(`${emojiExact}a`)
    expect(emojiOverflow.success).toBe(false)
    expect(emojiOverflow.error?.issues[0]?.message).toBe(
      'Memory content must not exceed 4 KiB of UTF-8 text.'
    )
  })

  it('user parses memory version references when extra metadata is present, then unknown fields are tolerated', () => {
    expect(
      MemoryVersionSchema.parse({
        scope: 'project',
        key: 'build.target',
        revision: 0,
        summary: 'Extra summary line',
        updatedAt: 1_700_000_000
      })
    ).toEqual({
      scope: 'project',
      key: 'build.target',
      revision: 0
    })

    expect(
      MemoryVersionSchema.safeParse({
        scope: 'project',
        key: 'INVALID_KEY',
        revision: 1
      }).success
    ).toBe(false)
    expect(
      MemoryVersionSchema.safeParse({
        scope: 'project',
        key: 'valid.key',
        revision: -1
      }).success
    ).toBe(false)
  })

  it('user binds symbol evidence when saving a memory, then the host accepts valid hashes and rejects malformed evidence and claim states', () => {
    const input = {
      scope: 'project',
      key: 'auth-flow',
      category: 'feedback',
      summary: 'Validate tokens before checking roles.',
      content: 'Run validateToken before authorization.',
      knowledgeClass: 'constraint',
      enforcement: 'hard_guardrail',
      conditions: ['Authenticated routes'],
      exceptions: ['Test fixtures'],
      pinned: true,
      verificationState: 'verified'
    }
    const evidence = {
      filePath: 'src/auth.ts',
      sha256: 'a'.repeat(64),
      symbol: 'validateToken',
      snippetSha256: 'b'.repeat(64),
      normalizedTokenSha: 'c'.repeat(64),
      gitBranch: 'main'
    }
    const record = { ...input, evidence: [evidence] }
    expect(MemoryRememberInputSchema.parse(record)).toEqual(record)
    expect(MemoryToolRememberInputSchema.safeParse(record).success).toBe(false)
    const toolInput = { ...input, evidencePaths: ['src/auth.ts#validateToken'] }
    expect(MemoryToolRememberInputSchema.parse(toolInput)).toEqual(toolInput)
    for (const field of ['sha256', 'snippetSha256', 'normalizedTokenSha']) {
      const malformed = { ...input, evidence: [{ ...evidence, [field]: 'invalid' }] }
      expect(MemoryRememberInputSchema.safeParse(malformed).success).toBe(false)
    }
    expect(
      MemoryRememberInputSchema.safeParse({ ...record, verificationState: 'stale' }).success
    ).toBe(false)
  })

  it('user invokes RememberMemory when provenance or taintLevel is supplied, then authority fields are rejected', () => {
    const baseInput = {
      scope: 'project' as const,
      key: 'test.rule',
      category: 'feedback' as const,
      summary: 'Prefer pnpm scripts',
      content: 'Run pnpm test before committing.'
    }

    expect(MEMORY_SOURCE_KINDS).toEqual(['user', 'assistant'])
    expect(
      MemoryRememberInputSchema.parse({
        ...baseInput,
        provenance: { sourceKind: 'user', sourceSessionId: 'sess-1', sourceEventSeq: 3 },
        taintLevel: 'untrusted_context',
        sourceQuote: 'Run pnpm test before committing.'
      })
    ).toMatchObject({
      provenance: { sourceKind: 'user' },
      taintLevel: 'untrusted_context'
    })

    expect(MemoryToolRememberInputSchema.parse(baseInput)).toEqual(baseInput)
    expect(
      MemoryToolRememberInputSchema.safeParse({
        ...baseInput,
        provenance: { sourceKind: 'user' }
      }).success
    ).toBe(false)
    expect(
      MemoryToolRememberInputSchema.safeParse({
        ...baseInput,
        taintLevel: 'clean'
      }).success
    ).toBe(false)

    const toolJsonSchema = JSON.stringify(
      z.toJSONSchema(MemoryToolRememberInputSchema, { io: 'input' })
    )
    expect(toolJsonSchema).not.toContain('"provenance"')
    expect(toolJsonSchema).not.toContain('"taintLevel"')
    expect(toolJsonSchema).toContain(
      'Optional exact excerpt of the current user message supporting this memory.'
    )

    expect(
      MemoryForgetInputSchema.parse({
        scope: 'user',
        key: 'test.rule',
        expectedRevision: 0
      })
    ).toEqual({
      scope: 'user',
      key: 'test.rule',
      expectedRevision: 0
    })
  })

  it('user resolves knowledge defaults when class or enforcement is omitted, then category mappings and overrides apply', () => {
    expect(resolveKnowledgeDefaults('feedback')).toEqual({
      knowledgeClass: 'constraint',
      enforcement: 'default_policy'
    })
    expect(resolveKnowledgeDefaults('user')).toEqual({
      knowledgeClass: 'preference',
      enforcement: 'soft_style'
    })
    expect(resolveKnowledgeDefaults('project')).toEqual({
      knowledgeClass: 'procedural',
      enforcement: 'default_policy'
    })
    expect(resolveKnowledgeDefaults('reference')).toEqual({
      knowledgeClass: 'belief',
      enforcement: 'soft_style'
    })
    expect(resolveKnowledgeDefaults('feedback', 'episodic', 'hard_guardrail')).toEqual({
      knowledgeClass: 'episodic',
      enforcement: 'hard_guardrail'
    })
    expect(resolveKnowledgeDefaults('user', undefined, 'hard_guardrail')).toEqual({
      knowledgeClass: 'preference',
      enforcement: 'hard_guardrail'
    })
  })
})
