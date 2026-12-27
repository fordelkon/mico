import {
  applyCodeModeEvent,
  getCodeModeRun,
  MAX_CODE_MODE_RUNS,
  resetCodeModeStoreForTests
} from '@renderer/stores'
import { stubWindowApi } from '@renderer/test/window-api'
import type { SessionsAPI } from '@shared/ipc/contracts'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentActivityTimeline } from '../agent-activity'
import { CodeModeTrace } from './code-mode-trace'
import { parseToolTraceInput } from './tool-trace-input'

const SAMPLE_HANDLE = '0123456789abcdef01234567'

describe('CodeModeTrace', () => {
  beforeEach(() => {
    resetCodeModeStoreForTests()
  })

  afterEach(() => {
    resetCodeModeStoreForTests()
  })

  it('user watches live Code Mode events when approval replays across epochs, then header pills and inner calls update live', () => {
    const toolCallId = 'run-code-live-1'
    render(
      <CodeModeTrace
        isActive
        part={{
          type: 'dynamic-tool',
          toolCallId,
          toolName: 'RunCode',
          state: 'input-available',
          input: {
            code: 'const text = await ws.read({ path: "src/app.ts" })\nawait ws.edit({ path: "src/app.ts" })\nreturn { ok: true }'
          }
        }}
        sessionId="session-1"
      />
    )

    const trigger = screen.getByRole('button', { name: /Code Mode Running/i })
    expect(trigger).toHaveTextContent('Code Mode')
    fireEvent.click(trigger)

    act(() => {
      applyCodeModeEvent({
        type: 'epoch_start',
        toolCallId,
        epoch: 1,
        phase: 'running',
        timestamp: 100
      })
      applyCodeModeEvent({
        type: 'inner_call',
        toolCallId,
        epoch: 1,
        call: {
          seq: 1,
          toolCallId: 'inner-read',
          namespace: 'ws',
          method: 'read',
          toolName: 'Read',
          status: 'running',
          startedAt: 100
        },
        timestamp: 101
      })
    })

    const callsList = screen.getByRole('list', { name: 'Code Mode inner calls' })
    expect(within(callsList).getAllByRole('listitem')).toHaveLength(1)
    expect(callsList).toHaveTextContent('ws.read')
    expect(callsList).toHaveTextContent('Running')

    act(() => {
      applyCodeModeEvent({
        type: 'inner_call',
        toolCallId,
        epoch: 1,
        call: {
          seq: 1,
          toolCallId: 'inner-read',
          namespace: 'ws',
          method: 'read',
          toolName: 'Read',
          status: 'completed',
          startedAt: 100,
          finishedAt: 118,
          durationMs: 18
        },
        timestamp: 118
      })
      applyCodeModeEvent({
        type: 'approval_paused',
        toolCallId,
        epoch: 1,
        seq: 2,
        approvalId: '00000000-0000-4000-8000-000000000010',
        toolName: 'Edit',
        reason: 'File mutation requires approval',
        timestamp: 120
      })
    })

    expect(screen.getByText(/Paused for approval \(Edit\)/)).toBeVisible()

    act(() => {
      applyCodeModeEvent({
        type: 'epoch_start',
        toolCallId,
        epoch: 2,
        phase: 'replaying',
        timestamp: 200
      })
      applyCodeModeEvent({
        type: 'inner_call',
        toolCallId,
        epoch: 2,
        call: {
          seq: 1,
          toolCallId: 'replay-1',
          namespace: 'ws',
          method: 'read',
          toolName: 'Read',
          status: 'replayed',
          replayed: true,
          startedAt: 201,
          durationMs: 0
        },
        timestamp: 201
      })
      applyCodeModeEvent({
        type: 'inner_call',
        toolCallId,
        epoch: 2,
        call: {
          seq: 2,
          toolCallId: 'inner-edit',
          namespace: 'ws',
          method: 'edit',
          toolName: 'Edit',
          status: 'completed',
          startedAt: 202,
          finishedAt: 245,
          durationMs: 43
        },
        timestamp: 245
      })
      applyCodeModeEvent({
        type: 'completed',
        toolCallId,
        epoch: 2,
        phase: 'completed',
        metrics: {
          runtimeKind: 'quickjs-worker',
          epochsRun: 2,
          rpcCalls: 2,
          liveRpcCalls: 1,
          replayedRpcCalls: 1,
          blockedRpcCalls: 0,
          durationMs: 145,
          consoleBytes: 0,
          consoleTruncated: false,
          rawResultBytes: 12_400,
          selectedResultBytes: 400
        },
        timestamp: 246
      })
    })

    const updatedTrigger = screen.getByRole('button', { name: /Code Mode 2 calls/i })
    expect(updatedTrigger).toHaveTextContent('2 calls')
    expect(updatedTrigger).toHaveTextContent('~3,000 tokens saved')
    expect(updatedTrigger).toHaveTextContent('2 epochs')
    expect(updatedTrigger).toHaveTextContent('Modified files')
    expect(within(callsList).getAllByRole('listitem')).toHaveLength(2)
    expect(callsList).toHaveTextContent('Replayed')
    expect(callsList).toHaveTextContent('18 ms')
    expect(callsList).toHaveTextContent('43 ms')

    // Program code opened while empty and stays collapsible on demand.
    const codeToggle = screen.getByRole('button', { name: /Program code/i })
    expect(codeToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('log', { name: 'Code Mode program' })).toHaveTextContent('ws.read')
    fireEvent.click(codeToggle)
    expect(codeToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(codeToggle)
    expect(codeToggle).toHaveAttribute('aria-expanded', 'true')
  })

  it('user denies a later call when an earlier edit was replayed, then the trace keeps the edit and closes the approval', () => {
    const toolCallId = 'run-code-denial'
    for (let seq = 1; seq <= 6; seq += 1) {
      applyCodeModeEvent({
        type: 'inner_call',
        toolCallId,
        epoch: 2,
        call: {
          seq,
          toolCallId: `inner-${seq}`,
          namespace: 'ws',
          method: seq === 1 ? 'edit' : 'read',
          toolName: seq === 1 ? 'Edit' : 'Read',
          status: 'replayed',
          replayed: true,
          startedAt: 100 + seq
        },
        timestamp: 100 + seq
      })
    }
    applyCodeModeEvent({
      type: 'approval_paused',
      toolCallId,
      epoch: 2,
      seq: 7,
      approvalId: '00000000-0000-4000-8000-000000000011',
      toolName: 'Write',
      timestamp: 107
    })
    applyCodeModeEvent({
      type: 'completed',
      toolCallId,
      epoch: 2,
      phase: 'denied',
      metrics: {
        runtimeKind: 'quickjs-worker',
        epochsRun: 2,
        rpcCalls: 7,
        liveRpcCalls: 6,
        replayedRpcCalls: 6,
        blockedRpcCalls: 0,
        durationMs: 45,
        consoleBytes: 0,
        consoleTruncated: false,
        rawResultBytes: 900,
        selectedResultBytes: 0
      },
      timestamp: 145
    })
    render(
      <CodeModeTrace
        part={{
          type: 'dynamic-tool',
          toolCallId,
          toolName: 'RunCode',
          state: 'output-denied',
          approval: { id: '00000000-0000-4000-8000-000000000011', approved: false },
          input: {}
        }}
      />
    )
    const trigger = screen.getByRole('button', { name: /Code Mode.*Modified files.*denied/i })
    expect(trigger).not.toHaveTextContent('Not run')
    expect(trigger).not.toHaveTextContent('tokens saved')
    fireEvent.click(trigger)
    const calls = screen.getByRole('list', { name: 'Code Mode inner calls' })
    expect(calls).toHaveTextContent(/Write\s*Denied/)
    expect(calls).not.toHaveTextContent('Awaiting approval')
  })

  it('user expands a Code Mode trace when more than six inner calls ran, then Show all reveals the remaining calls', () => {
    const innerToolCalls = Array.from({ length: 8 }, (_, index) => ({
      seq: index + 1,
      toolCallId: `inner-${index + 1}`,
      namespace: 'ws',
      method: 'read',
      toolName: 'Read',
      status: 'completed',
      durationMs: 10 + index,
      bytes: 1_024 * (index + 1)
    }))

    render(
      <CodeModeTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'run-code-many',
          toolName: 'RunCode',
          state: 'output-available',
          input: { code: 'return files.length' },
          output: {
            innerToolCalls,
            innerRawBytes: 36_864,
            returnedBytes: 512,
            estimatedTokensSaved: 9_088,
            epochsRun: 1,
            mutatedWorkspace: false,
            output: '8 files analyzed'
          }
        }}
        sessionId="session-1"
      />
    )

    const trigger = screen.getByRole('button', { name: /Code Mode 8 calls/i })
    expect(trigger).toHaveTextContent('~9,088 tokens saved')
    fireEvent.click(trigger)

    const list = screen.getByRole('list', { name: 'Code Mode inner calls' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(6)
    expect(list).toHaveTextContent('1.0 KiB')

    fireEvent.click(screen.getByRole('button', { name: 'Show all (8)' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(8)
    expect(list).toHaveTextContent('8.0 KiB')
    expect(screen.getByRole('log', { name: 'Code Mode output' })).toHaveTextContent(
      '8 files analyzed'
    )

    const codeToggle = screen.getByRole('button', { name: /Program code/i })
    expect(codeToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(codeToggle)
    expect(codeToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('log', { name: 'Code Mode program' })).toHaveTextContent(
      'return files.length'
    )
  })

  it('user clicks Inspect full output when output spills to CAS, then readArtifactPreview loads the artifact inline', async () => {
    const user = userEvent.setup()
    const readArtifactPreview = vi.fn<SessionsAPI['readArtifactPreview']>().mockResolvedValueOnce({
      handle: SAMPLE_HANDLE,
      text: 'full spilled stdout payload line 1\nline 2',
      rawBytes: 24_576,
      truncated: false,
      redactedSecretsCount: 1
    })
    stubWindowApi({ sessions: { readArtifactPreview } })

    render(
      <CodeModeTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'run-code-spill',
          toolName: 'RunCode',
          state: 'output-available',
          input: { code: 'console.log(bigOutput)' },
          output: `truncated preview\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${SAMPLE_HANDLE}") to inspect omitted sections.]`
        }}
        sessionId="session-cas-42"
      />
    )

    await user.click(screen.getByRole('button', { name: /Code Mode/i }))
    expect(screen.getByText(SAMPLE_HANDLE)).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Inspect full output' }))
    expect(readArtifactPreview).toHaveBeenCalledWith({
      sessionId: 'session-cas-42',
      handle: SAMPLE_HANDLE
    })
    expect(await screen.findByRole('region', { name: 'Full CAS output' })).toHaveTextContent(
      'full spilled stdout payload line 1'
    )
    expect(screen.getByText('1 secrets redacted')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Hide full output' }))
    expect(screen.queryByRole('region', { name: 'Full CAS output' })).not.toBeInTheDocument()
  })

  it('user reopens a persisted legacy RunCodeProgram row when loading chat history, then code and presentation decode cleanly', () => {
    const rawInput = {
      code: 'return 42',
      __micoPresentation: {
        type: 'code-program' as const,
        content: '42',
        isTruncated: false
      }
    }
    const parsedInput = parseToolTraceInput(rawInput)
    expect(parsedInput?.code).toBe('return 42')
    expect(parsedInput?.__micoPresentation).toEqual(rawInput.__micoPresentation)

    render(
      <CodeModeTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'legacy-code-program',
          toolName: 'RunCodeProgram',
          state: 'output-available',
          input: rawInput,
          output: 'Ran code · 3 calls.'
        }}
      />
    )

    const trigger = screen.getByRole('button', { name: /Code Mode 3 calls/i })
    fireEvent.click(trigger)
    expect(screen.getByRole('log', { name: 'Code Mode output' })).toHaveTextContent('42')
  })

  it('user finishes a long timeline when RunCode executed inner calls, then the timeline stays unfolded instead of collapsing', () => {
    const commands = ['one', 'two', 'three'].map((command) => ({
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: command,
      input: { command },
      state: 'output-available' as const,
      output: 'ok'
    }))

    render(
      <AgentActivityTimeline
        id="code-mode-no-fold"
        isStreaming={false}
        parts={[
          ...commands,
          {
            type: 'dynamic-tool',
            toolName: 'RunCode',
            toolCallId: 'rc-inner',
            state: 'output-available',
            input: { code: 'return await ws.glob({ pattern: "*.ts" })' },
            output: 'Ran code · 2 calls.'
          }
        ]}
        sessionId="session-1"
      />
    )

    expect(
      screen.queryByRole('button', { name: /Collapse 4 steps|4 steps/ })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Code Mode 2 calls/i })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Bash two Output available' })).toBeVisible()
  })

  it('user exceeds the bounded store limit when many Code Mode runs occur, then oldest runs evict via LRU', () => {
    for (let index = 0; index < MAX_CODE_MODE_RUNS + 2; index += 1) {
      applyCodeModeEvent({
        type: 'epoch_start',
        toolCallId: `tc-lru-${index}`,
        epoch: 1,
        phase: 'running',
        timestamp: index
      })
    }

    expect(getCodeModeRun('tc-lru-0')).toBeUndefined()
    expect(getCodeModeRun('tc-lru-1')).toBeUndefined()
    expect(getCodeModeRun('tc-lru-2')).toBeDefined()
    expect(getCodeModeRun(`tc-lru-${MAX_CODE_MODE_RUNS + 1}`)).toBeDefined()
  })

  it('user expands a Code Mode trace when execution fails, then semantic data-state, single-boundary program view, and height toggle apply', () => {
    const { container } = render(
      <CodeModeTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'run-code-grid-check',
          toolName: 'RunCode',
          state: 'output-error',
          input: { code: 'throw new Error("boom")' },
          errorText: 'Error: boom'
        }}
        sessionId="session-1"
      />
    )

    const root = container.querySelector('section[data-code-mode-state="failed"]')
    expect(root).toHaveAttribute('data-state', 'failed')
    expect(root?.querySelector('.agent-activity__state')).toHaveTextContent('Failed')

    // Single outer detail boundary even with Program code expanded.
    const codeToggle = screen.getByRole('button', { name: /Program code/i })
    fireEvent.click(codeToggle)
    expect(container.querySelectorAll('.tool-trace__detail')).toHaveLength(1)

    const viewport = screen.getByRole('region', { name: 'Code Mode execution' })
    expect(viewport).not.toHaveAttribute('data-expanded', 'true')
    const expandButton = screen.getByRole('button', { name: 'Expand output' })
    fireEvent.click(expandButton)
    expect(viewport).toHaveAttribute('data-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Collapse output' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })
})
