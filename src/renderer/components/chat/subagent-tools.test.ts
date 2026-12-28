import type { SubagentEventRecord } from '@mico/protocol'
import { applySubagentEvent, getSubagentDetail, resetSubagentStoreForTests } from '@renderer/stores'
import type { SubagentTranscriptPart } from '@shared/ipc/schemas/agents'
import { cleanup, render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolTrace } from './conversation/tools/tool-trace'
import { currentTools, formatLiveToolAction, transcriptToolPart } from './subagent-tools'

function createToolEvent(
  overrides: Partial<SubagentEventRecord> & { id: string; toolCallId: string; toolName: string }
): SubagentEventRecord {
  const { id, toolCallId, toolName, ...rest } = overrides
  return {
    id,
    runId: 'run-1',
    sessionId: 'session-1',
    workerId: 'worker-1',
    role: 'coder',
    kind: 'tool_call',
    toolCallId,
    toolName,
    timestamp: 2_000,
    ...rest
  }
}

describe('subagent-tools', () => {
  afterEach(() => {
    cleanup()
    resetSubagentStoreForTests()
  })

  it('user sees active-tense tool actions when tools run with targets, then duplicated names are avoided and long lines truncate', () => {
    expect(formatLiveToolAction('Read', 'src/main/ipc/handlers/agents.ts')).toBe(
      'Reading src/main/ipc/handlers/agents.ts'
    )
    expect(formatLiveToolAction('ReadSkillResource', 'mico-frontend/guide.md')).toBe(
      'Reading mico-frontend/guide.md'
    )
    expect(formatLiveToolAction('LoadSkill', 'mico-frontend')).toBe('Loading skill mico-frontend')
    expect(formatLiveToolAction('Glob', 'src/**/*.ts')).toBe('Searching src/**/*.ts')
    expect(formatLiveToolAction('Grep', 'SubagentCard')).toBe('Searching SubagentCard')
    expect(formatLiveToolAction('SearchMcpTools', 'github')).toBe('Searching github')
    expect(formatLiveToolAction('Edit', 'src/app.ts')).toBe('Editing src/app.ts')
    expect(formatLiveToolAction('Write', 'src/new.ts')).toBe('Writing src/new.ts')
    expect(formatLiveToolAction('Bash', 'pnpm test')).toBe('Running pnpm test')
    expect(formatLiveToolAction('RunCode', 'RunCode')).toBe('Running code')
    expect(formatLiveToolAction('RunCodeProgram', 'RunCodeProgram')).toBe('Running code')
    expect(formatLiveToolAction('RunCode', 'Analyze graph')).toBe('Running code Analyze graph')
    expect(formatLiveToolAction('CallMcpTool', 'github/list_prs')).toBe('Calling github/list_prs')
    expect(formatLiveToolAction('SpawnAgent', '2 agents (coder, verifier)')).toBe(
      'Spawning 2 agents (coder, verifier)'
    )
    expect(formatLiveToolAction('WaitAgents', 'active agents')).toBe('Waiting on active agents')
    expect(formatLiveToolAction('SendAgent', 'run-2')).toBe('Messaging run-2')
    expect(formatLiveToolAction('StopAgent', 'run-2')).toBe('Stopping run-2')
    expect(formatLiveToolAction('CustomTool', 'CustomTool: check')).toBe('Using CustomTool check')
    expect(formatLiveToolAction('Read', 'Read src/app.ts')).toBe('Reading src/app.ts')
    expect(formatLiveToolAction('Read', 'ReadOnlyStore.ts')).toBe('Reading ReadOnlyStore.ts')

    const longAction = formatLiveToolAction('Bash', 'x'.repeat(200))
    expect(longAction.length).toBeLessThanOrEqual(120)
    expect(longAction.endsWith('…')).toBe(true)
  })

  it('user watches tools when a step checkpoint advances, then hydratedStepsUsed and transcriptToolCallIds prevent flicker without duplicating', () => {
    const events: SubagentEventRecord[] = [
      createToolEvent({
        id: 'ev-s2-start',
        toolCallId: 'tc-step2',
        toolName: 'Bash',
        payload: { phase: 'start', step: 2, target: 'pnpm test', input: { command: 'pnpm test' } }
      }),
      createToolEvent({
        id: 'ev-s2-end',
        toolCallId: 'tc-step2',
        toolName: 'Bash',
        payload: {
          phase: 'end',
          step: 2,
          isError: false,
          durationMs: 250,
          target: 'pnpm test',
          summary: '10 passed'
        }
      })
    ]

    // Snapshot already bumped stepsUsed to 2, but checkpoint hydration is still at step 1 -> keep tool visible.
    const bridging = currentTools('run-1', 2, events, { hydratedStepsUsed: 1 })
    expect(bridging).toHaveLength(1)
    expect(bridging[0]).toMatchObject({
      toolCallId: 'run-1-tool-tc-step2',
      toolName: 'Bash',
      state: 'output-available',
      input: { command: 'pnpm test' },
      toolDetail: 'pnpm test',
      toolSummary: '10 passed',
      durationMs: 250
    })
    expect(bridging[0].statusOnly).toBeUndefined()

    // Once transcript includes tc-step2, currentTools skips it immediately.
    const deduplicated = currentTools('run-1', 2, events, {
      hydratedStepsUsed: 1,
      transcriptToolCallIds: new Set(['tc-step2'])
    })
    expect(deduplicated).toEqual([])
  })

  it('user inspects live tool events when inputs are strings or deltas stream, then private string inputs stay hidden and live deltas attach', () => {
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'run-1',
      toolCallId: 'tc-bash',
      stream: 'stdout',
      step: 1,
      delta: 'PASS suite\n',
      timestamp: 2_100
    })
    const liveToolDeltas = getSubagentDetail('session-1', 'run-1')?.deltas.byToolCallId

    const events: SubagentEventRecord[] = [
      createToolEvent({
        id: 'ev-private-start',
        toolCallId: 'tc-private',
        toolName: 'Write',
        payload: { phase: 'start', step: 2, input: 'private tool content' }
      }),
      createToolEvent({
        id: 'ev-bash-start',
        toolCallId: 'tc-bash',
        toolName: 'Bash',
        payload: { phase: 'start', step: 2, target: 'pnpm test', input: { command: 'pnpm test' } }
      }),
      createToolEvent({
        id: 'ev-read-start',
        toolCallId: 'tc-read',
        toolName: 'Read',
        payload: { phase: 'start', step: 2, target: 'src/a.ts', input: { file_path: 'src/a.ts' } }
      }),
      createToolEvent({
        id: 'ev-read-end',
        toolCallId: 'tc-read',
        toolName: 'Read',
        payload: { phase: 'end', step: 2, isError: false, durationMs: 12, summary: '20 lines' }
      }),
      createToolEvent({
        id: 'ev-fail-start',
        toolCallId: 'tc-fail',
        toolName: 'Bash',
        payload: { phase: 'start', step: 2, input: { command: 'exit 1' } }
      }),
      createToolEvent({
        id: 'ev-fail-end',
        toolCallId: 'tc-fail',
        toolName: 'Bash',
        payload: { phase: 'end', step: 2, isError: true, durationMs: 8, errorLine: 'Exit code 1' }
      })
    ]

    const parts = currentTools('run-1', 1, events, { liveToolDeltas })
    expect(parts).toHaveLength(4)

    // String payload.input must NEVER become part.input.
    expect(parts[0]).toMatchObject({
      toolCallId: 'run-1-tool-tc-private',
      toolName: 'Write',
      state: 'input-available',
      input: undefined,
      statusOnly: true
    })

    // Structured Bash receives liveToolDeltas directly from the subagent store.
    expect(parts[1]).toMatchObject({
      toolCallId: 'run-1-tool-tc-bash',
      toolName: 'Bash',
      state: 'input-available',
      input: { command: 'pnpm test' },
      liveOutput: { stdout: 'PASS suite\n', stderr: '', preview: '', lastStream: 'stdout' }
    })
    expect(parts[1].statusOnly).toBeUndefined()

    // Completed Read without toolOutput stays statusOnly so ToolTrace never displays bogus "0L".
    expect(parts[2].statusOnly).toBe(true)
    render(React.createElement(ToolTrace, { isActive: false, part: parts[2] }))
    expect(screen.getByText('Read')).toBeVisible()
    expect(screen.queryByText('0L')).not.toBeInTheDocument()

    // Failed structured tool surfaces errorLine.
    expect(parts[3]).toMatchObject({
      toolCallId: 'run-1-tool-tc-fail',
      toolName: 'Bash',
      state: 'output-error',
      errorText: 'Exit code 1',
      input: { command: 'exit 1' }
    })
  })

  it('user replays persisted transcript tools when a worker settles, then legacy rows avoid 0L and rich rows render expandable details', () => {
    const legacyRead: SubagentTranscriptPart = { kind: 'tool', text: 'Read' }
    const legacyPart = transcriptToolPart('run-1', legacyRead, 0)
    expect(legacyPart.statusOnly).toBe(true)
    render(React.createElement(ToolTrace, { isActive: false, part: legacyPart }))
    expect(screen.getByText('Read')).toBeVisible()
    expect(screen.queryByText('0L')).not.toBeInTheDocument()
    cleanup()

    const richRead: SubagentTranscriptPart = {
      kind: 'tool',
      text: 'Read',
      toolCallId: 'call-read',
      toolInput: { file_path: 'src/index.ts' },
      toolOutput: 'const a = 1\nconst b = 2\n',
      toolDetail: 'src/index.ts',
      toolSummary: '2 lines',
      durationMs: 14
    }
    const richReadPart = transcriptToolPart('run-1', richRead, 1)
    expect(richReadPart.statusOnly).toBeUndefined()
    expect(richReadPart.toolCallId).toBe('run-1-tool-call-read')
    render(React.createElement(ToolTrace, { isActive: false, part: richReadPart }))
    expect(screen.getByText('src/index.ts')).toBeVisible()
    expect(screen.getByText('2L')).toBeVisible()
    expect(screen.queryByText('0L')).not.toBeInTheDocument()
    cleanup()

    // Completed Write without input.content avoids bogus 0L while preserving metadata.
    const writeWithoutContent: SubagentTranscriptPart = {
      kind: 'tool',
      text: 'Write',
      toolCallId: 'call-write',
      toolInput: { file_path: 'src/out.ts' },
      toolOutput: 'Created src/out.ts',
      toolDetail: 'src/out.ts',
      toolSummary: 'Wrote 12 lines'
    }
    const writePart = transcriptToolPart('run-1', writeWithoutContent, 2)
    expect(writePart.statusOnly).toBe(true)
    expect(writePart.toolDetail).toBe('src/out.ts')
    expect(writePart.toolSummary).toBe('Wrote 12 lines')
    render(React.createElement(ToolTrace, { isActive: false, part: writePart }))
    expect(screen.queryByText('0L')).not.toBeInTheDocument()
    cleanup()

    // Failed persisted tool uses toolSummary before raw toolOutput.
    const failedBash: SubagentTranscriptPart = {
      kind: 'tool',
      text: 'Bash',
      toolCallId: 'call-bash-err',
      isError: true,
      toolInput: { command: 'pnpm test' },
      toolOutput: 'AssertionError: expected 1 to be 2\nstack...',
      toolSummary: 'AssertionError: expected 1 to be 2'
    }
    const failedPart = transcriptToolPart('run-1', failedBash, 3)
    expect(failedPart.statusOnly).toBeUndefined()
    expect(failedPart).toMatchObject({
      toolCallId: 'run-1-tool-call-bash-err',
      state: 'output-error',
      errorText: 'AssertionError: expected 1 to be 2'
    })
  })
})
