import type { SubagentRunRecord } from '@mico/protocol'
import { applySubagentEvent, resetSubagentStoreForTests } from '@renderer/stores'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentActivityTimeline, AgentLoadingIndicator } from './agent-activity'
import { ThinkingTrace } from './tools/thinking-trace'
import { ToolTrace } from './tools/tool-trace'

afterEach(() => {
  vi.useRealTimers()
  resetSubagentStoreForTests()
})

describe('ThinkingTrace', () => {
  it('user follows a thought when it settles, then its excerpt appears and toggling reveals hidden reasoning', () => {
    const text = 'Checking the file layout.\nThen inspect the output rendering.'
    const { rerender } = render(<ThinkingTrace id="excerpt" isStreaming text={text} />)
    const streamingTrigger = screen.getByRole('button', { name: 'Thinking' })
    expect(streamingTrigger).toHaveAttribute('aria-expanded', 'false')
    expect(streamingTrigger).not.toHaveTextContent('Checking the file layout.')

    rerender(<ThinkingTrace id="excerpt" isStreaming={false} text={text} />)
    const trigger = screen.getByRole('button', { name: 'Thought' })
    const summary = screen.getByTestId('thinking-panel').firstElementChild
    if (!(summary instanceof HTMLElement)) throw new Error('Thinking summary is missing.')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(summary).toHaveAttribute('aria-hidden', 'true')
    expect(trigger).toHaveTextContent('Checking the file layout.')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(summary).toHaveAttribute('aria-hidden', 'false')
    expect(screen.getByLabelText('Reasoning')).toHaveTextContent(
      'Then inspect the output rendering.'
    )
  })

  it('user closes reasoning when it streams, then later content preserves that choice', () => {
    const { rerender } = render(
      <ThinkingTrace id="reasoning-1" isStreaming text="Inspecting the request." />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Thinking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Thinking' }))

    rerender(
      <ThinkingTrace id="reasoning-1" isStreaming text="Inspecting the request. Reading files." />
    )

    expect(screen.getByRole('button', { name: 'Thinking' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    rerender(
      <ThinkingTrace
        id="reasoning-1"
        isStreaming={false}
        text="Inspecting the request. Reading files."
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Thought' }))
    expect(screen.getByTestId('thinking-panel')).toHaveTextContent(
      'Inspecting the request. Reading files.'
    )
  })

  it('user watches live reasoning when time passes, then elapsed seconds and the latest tail line appear', async () => {
    vi.useFakeTimers()
    render(
      <ThinkingTrace
        id="live-thinking"
        isStreaming
        text={'First line.\nChecking token projection details.\n'}
      />
    )

    const trigger = screen.getByRole('button', { name: 'Thinking' })
    expect(trigger).toHaveTextContent('Checking token projection details.')
    expect(trigger).not.toHaveTextContent('First line.')

    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(trigger).toHaveTextContent('3s')
  })
})

describe('ToolTrace', () => {
  it('user inspects a saved MCP result when output contains markup, then arguments and plain text remain distinct', () => {
    const content = JSON.stringify({
      serverName: 'Build service',
      text: '<a href="https://example.org">Download</a>',
      isTruncated: true
    })
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          state: 'output-available',
          toolName: 'CallMcpTool',
          toolCallId: 'build',
          input: {
            serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
            tool: 'lookup',
            arguments: { build: 31 },
            __micoPresentation: { type: 'read', content, isTruncated: false }
          },
          output: 'MCP tool completed.'
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /MCP tool lookup.*Build service/ }))
    const details = screen.getByRole('region', { name: 'MCP tool result' })
    expect(details).toHaveTextContent('"build": 31')
    expect(details).toHaveTextContent('<a href="https://example.org">Download</a>')
    expect(details).toHaveTextContent('Result truncated')
    expect(within(details).queryByRole('link')).toBeNull()
  })

  it('user reviews an MCP catalog page when more matches exist, then it shows the tools and expandable schemas', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          state: 'output-available',
          toolName: 'SearchMcpTools',
          toolCallId: 'catalog',
          input: { query: 'build' },
          output: JSON.stringify({
            tools: [
              {
                serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
                serverName: 'Build service',
                name: 'lookup',
                description: 'Find a build.',
                inputSchema: { required: ['buildNumber'] }
              }
            ],
            nextOffset: 1
          })
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /Search MCP tools.*more available/i }))
    const catalog = screen.getByRole('region', { name: 'MCP tool catalog' })
    expect(catalog).toHaveTextContent('Build service')
    expect(catalog).toHaveTextContent('Find a build.')
    fireEvent.click(within(catalog).getByText('Input schema'))
    expect(within(catalog).getByText(/buildNumber/)).toBeVisible()
  })

  it('user stops parallel research when one worker is done, then open tasks show the last known outcomes', () => {
    const part = {
      type: 'dynamic-tool' as const,
      state: 'input-available' as const,
      toolName: 'DelegateResearch',
      toolCallId: 'stopped',
      input: { tasks: ['Find routes', 'Review tests'] },
      liveOutput: {
        stderr: '',
        stdout: '',
        preview: 'Started research task 1.\nStarted research task 2.\nCompleted research task 1.\n'
      }
    }
    const { rerender } = render(<ToolTrace part={part} />)
    fireEvent.click(screen.getByRole('button', { name: /Parallel research/ }))
    const details = screen.getByRole('region', { name: 'Research tasks' })
    details.focus()
    rerender(<ToolTrace part={part} isActive={false} />)
    expect(details).toHaveFocus()
    const tasks = within(details).getAllByRole('listitem')
    expect(tasks[0]).toHaveTextContent('Completed')
    expect(tasks[1]).toHaveTextContent('Interrupted')
    expect(details).not.toHaveTextContent(/Running|Queued/)
  })

  it('user expands a long report when another task fails, then the report stays open across updates', () => {
    const part = {
      type: 'dynamic-tool' as const,
      state: 'output-available' as const,
      toolName: 'DelegateResearch',
      toolCallId: 'reports',
      input: {},
      output: JSON.stringify([
        { task: 'Find routes', status: 'completed', report: 'a'.repeat(3000) + 'end of report' },
        { task: 'Check tests', status: 'failed', error: 'No findings.' }
      ])
    }
    const { rerender } = render(<ToolTrace part={part} />)
    const research = screen.getByRole('button', { name: /Parallel research/ })
    fireEvent.click(research)
    expect(screen.queryByText(/end of report/)).not.toBeInTheDocument()
    expect(screen.getByText('No findings.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Show full report for task 1' }))
    fireEvent.click(research)
    rerender(<ToolTrace part={part} isActive={false} />)
    fireEvent.click(research)
    expect(screen.getByText(/end of report/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show less for task 1' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('user inspects a Code Mode trace when execution fails, then the error and program code stay visible', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolName: 'RunCode',
      toolCallId: 'code-mode-fail',
      input: {
        code: 'const files = await tools.glob({ pattern: "*.txt" })\nreturn files'
      }
    }
    const { rerender } = render(<ToolTrace part={{ ...part, state: 'input-available' }} />)
    fireEvent.click(screen.getByRole('button', { name: /Code mode Running/i }))
    const region = screen.getByRole('region', { name: 'Code Mode execution' })
    expect(region).toHaveTextContent('tools.glob')

    rerender(
      <ToolTrace
        part={{
          ...part,
          state: 'output-error',
          errorText: 'TypeError: missing file'
        }}
      />
    )
    expect(region).toHaveTextContent('TypeError: missing file')
    expect(screen.getByRole('button', { name: /Code mode Failed/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('user follows parallel research when a worker fails, then the other report stays open', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolName: 'DelegateResearch',
      toolCallId: 'parallel',
      input: { tasks: ['Find login flow', 'Check tests'] }
    }
    const { rerender } = render(
      <ToolTrace
        part={{
          ...part,
          state: 'input-available',
          liveOutput: {
            stderr: '',
            stdout: '',
            preview: 'Started research task 1.\nStarted research task 2.\nFailed research task 2.\n'
          }
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /1 running, 1 failed/ }))
    const tasks = screen.getAllByRole('listitem')
    expect(tasks[0]).toHaveTextContent('Running')
    expect(tasks[1]).toHaveTextContent('Failed')

    rerender(
      <ToolTrace
        part={{
          ...part,
          state: 'output-available',
          output: JSON.stringify([
            { task: 'Find login flow', status: 'completed', report: 'See login.ts.' },
            { task: 'Check tests', status: 'failed', error: 'Worker timed out.' }
          ])
        }}
      />
    )
    expect(screen.getByRole('button', { name: /1 completed, 1 failed/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByText('See login.ts.')).toBeVisible()
    expect(screen.getByText('Worker timed out.')).toBeVisible()
  })

  it('user reopens failed research when the summary is generic, then each error is visible', () => {
    const content = JSON.stringify([
      { task: 'Find routes', status: 'failed', error: 'Input budget reached.' }
    ])
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'DelegateResearch',
          toolCallId: 'research-failed',
          input: { __micoPresentation: { type: 'read', isTruncated: false, content } },
          state: 'output-error',
          errorText: 'Tool execution failed.'
        }}
      />
    )
    expect(screen.getByText('Find routes')).toBeVisible()
    expect(screen.getByText('Input budget reached.')).toBeVisible()
  })

  it('user checks a saved handoff when work is blocked, then evidence and next steps stay distinct', () => {
    const content = JSON.stringify({
      goal: 'Repair login',
      completed: ['Verified login.ts'],
      next: ['Run tests'],
      blockers: ['Missing test fixture']
    })
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'RecordTaskProgress',
          toolCallId: 'saved-handoff',
          input: { __micoPresentation: { type: 'read', isTruncated: false, content } },
          state: 'output-available',
          output: 'RecordTaskProgress completed.'
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /1 completed, 1 next, 1 blocker/ }))
    expect(screen.getByText('Repair login')).toBeVisible()
    expect(screen.getByRole('list', { name: 'Completed' })).toHaveTextContent('Verified login.ts')
    expect(screen.getByRole('list', { name: 'Next steps' })).toHaveTextContent('Run tests')
    expect(screen.getByRole('list', { name: 'Blockers' })).toHaveTextContent('Missing test fixture')
  })

  it('user reads progress when no task progress exists, then sees an empty state', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'ReadTaskProgress',
          toolCallId: 'empty-handoff',
          input: {},
          state: 'output-available',
          output: 'null'
        }}
      />
    )
    expect(screen.getByText('No task progress recorded yet.')).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('user checks a truncated report when returning to chat, then sees the saved fragment', () => {
    const content = '[{"task":"Read logs","report":"Partial'
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'DelegateResearch',
          toolCallId: 'truncated-report',
          input: { __micoPresentation: { type: 'read', isTruncated: true, content } },
          state: 'output-available',
          output: 'DelegateResearch completed.'
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /Preview truncated/ }))
    expect(screen.getByText(content)).toBeVisible()
  })

  it('user sees an update stay compact when running, then can inspect its highlighted diff', async () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'diff-stream',
      toolName: 'Edit',
      input: {
        file_path: 'index.ts',
        old_string: 'header\nbefore\nfooter',
        new_string: 'header\nafter\nfooter'
      }
    }
    const { rerender } = render(
      <ToolTrace
        part={{
          ...part,
          state: 'input-available',
          liveOutput: { preview: '- before\n+ after', stdout: '', stderr: '' }
        }}
      />
    )
    expect(screen.queryByRole('log')).not.toBeInTheDocument()
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('Applying changes…')).toBeVisible()
    rerender(
      <ToolTrace part={{ ...part, state: 'output-available', output: 'Updated index.ts.' }} />
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Update index.ts Added 1 line, removed 1 line.' })
    )
    const diff = screen.getByRole('log', { name: 'File diff' })
    expect(diff).toHaveTextContent('-before+after')
    await expect.poll(() => diff.querySelectorAll('[data-code-token]').length).toBeGreaterThan(0)
  })
  it('user sees a write summarized when collapsed, then expanding reveals highlighted contents', async () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'call-1',
          toolName: 'Write',
          state: 'output-available',
          input: { file_path: 'src/index.ts', content: 'private implementation details' },
          output: 'Created src/index.ts.'
        }}
      />
    )

    const write = screen.getByRole('button', {
      name: 'Write src/index.ts Wrote 1 line.'
    })
    expect(screen.getByText('1L')).toBeVisible()
    fireEvent.click(write)
    expect(screen.getByText('File preview')).toBeVisible()
    expect(screen.getByText('private implementation details')).toBeVisible()
    await expect
      .poll(() => screen.getByTestId('code-block').querySelectorAll('[data-code-token]').length)
      .toBeGreaterThan(0)
  })

  it('user views an absolute file path when a write completes, then sees a compact path with a full tooltip', () => {
    const fullPath =
      '/Users/delkon/Library/Application Support/Mico/workspaces/default/quicksort-demo/src/lib.rs'

    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'absolute-write-1',
          toolName: 'Write',
          state: 'output-available',
          input: { file_path: fullPath, content: 'pub fn quicksort() {}' },
          output: 'Created file.'
        }}
      />
    )

    expect(
      screen.getByRole('button', {
        name: `Write ${fullPath} Wrote 1 line.`
      })
    ).toBeVisible()
    expect(screen.getByTitle(fullPath)).toHaveTextContent('…/quicksort-demo/src/lib.rs')
    expect(screen.queryByText(fullPath)).not.toBeInTheDocument()
  })

  it.each([
    {
      variant: 'live output streams',
      part: {
        type: 'dynamic-tool' as const,
        toolCallId: 'compact-stream',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
        liveOutput: { preview: '', stdout: 'first line', stderr: '' }
      },
      initialTrigger: 'Bash pnpm test Live output',
      liveLogText: /first line/,
      finalOutput: 'first line\nlast line',
      finalLogText: 'last line'
    },
    {
      variant: 'no output has arrived yet',
      part: {
        type: 'dynamic-tool' as const,
        toolCallId: 'terminal',
        toolName: 'Bash',
        input: { command: 'pnpm test' }
      },
      initialTrigger: 'Bash pnpm test Running…',
      liveLogText: /Waiting for output…/,
      finalOutput: 'Tests passed',
      finalLogText: 'Tests passed'
    }
  ])(
    'user opens a running tool when $variant, then completion preserves the expanded detail and updates verb',
    (fixture) => {
      const { rerender } = render(
        <ToolTrace part={{ ...fixture.part, state: 'input-available' }} />
      )
      const trigger = screen.getByRole('button', { name: fixture.initialTrigger })
      expect(within(trigger).getByText('Bash', { exact: true })).toBeVisible()
      expect(within(trigger).getByText('Running', { exact: true })).toBeVisible()
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('log')).not.toBeInTheDocument()

      fireEvent.click(trigger)
      expect(screen.getByRole('log', { name: 'Terminal output' })).toHaveTextContent(
        fixture.liveLogText
      )

      rerender(
        <ToolTrace
          part={{
            type: fixture.part.type,
            toolCallId: fixture.part.toolCallId,
            toolName: fixture.part.toolName,
            input: fixture.part.input,
            state: 'output-available',
            output: fixture.finalOutput
          }}
        />
      )
      const completed = screen.getByRole('button', { name: 'Bash pnpm test Output available' })
      expect(within(completed).getByText('Bash', { exact: true })).toBeVisible()
      expect(within(completed).queryByText('Ran', { exact: true })).toBeNull()
      expect(completed).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('log')).toHaveTextContent(fixture.finalLogText)
    }
  )

  it('user scans a workspace command when it includes a directory wrapper, then sees the meaningful action first', () => {
    const command =
      'cd "/Users/delkon/Library/Application Support/Mico/workspaces/default/quicksort-demo" && cargo test 2>&1 | tail -25'
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'wrapped-bash-1',
          toolName: 'Bash',
          state: 'output-available',
          input: { command },
          output: 'test result: ok'
        }}
      />
    )

    expect(
      screen.getByRole('button', {
        name: 'Bash cargo test 2>&1 | tail -25 Output available'
      })
    ).toBeVisible()
    expect(screen.getByTitle(command)).toHaveTextContent('cargo test 2>&1 | tail -25')
  })

  it('user sees a failed command when stderr is available, then the actionable final line is visible', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'failed-bash-1',
          toolName: 'Bash',
          state: 'output-error',
          input: { command: 'cargo clippy' },
          errorText: 'Command exited with code 1',
          liveOutput: {
            preview: '',
            stdout: '',
            stderr: 'Checking crate\nerror: could not compile `quicksort-demo`'
          }
        }}
      />
    )

    const result = screen.getByText('Command exited with code 1').parentElement
    expect(result).toHaveTextContent('Command exited with code 1')
    expect(result).toHaveTextContent('error: could not compile `quicksort-demo`')
  })

  it('user sees a failed command when its error has terminal controls, then the headline is plain text', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'failed-ansi-bash',
          toolName: 'Bash',
          state: 'output-error',
          input: { command: 'cargo test' },
          errorText: '\u001b[31mCommand failed\u001b[0m'
        }}
      />
    )

    expect(screen.getByText('Command failed')).toBeVisible()
    expect(document.body.textContent).not.toContain(String.fromCodePoint(27))
  })

  it('user encounters an unfamiliar tool when it completes, then can inspect its input and output', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'weather-1',
          toolName: 'Weather',
          state: 'output-available',
          input: { city: 'Shanghai', units: 'metric' },
          output: '{"temperature":21}'
        }}
      />
    )

    const tool = screen.getByRole('button', { name: 'Weather Completed.' })
    fireEvent.click(tool)
    expect(screen.getByText('Input')).toBeVisible()
    expect(screen.getByText('Output')).toBeVisible()
    expect(screen.getByRole('log', { name: 'Tool input' })).toHaveTextContent('Shanghai')
    expect(screen.getByRole('log', { name: 'Tool output' })).toHaveTextContent('temperature')
  })

  it('user expands a persisted command when output is restored, then its result is available', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'persisted-bash',
          toolName: 'Bash',
          state: 'output-available',
          input: {
            command: 'cargo --version && rustc --version',
            __micoPresentation: {
              type: 'bash',
              content: 'cargo 1.95.0\nrustc 1.95.0',
              isTruncated: false
            }
          },
          output: 'Command completed.'
        }}
      />
    )

    expect(
      screen.getByRole('button', {
        name: 'Bash cargo --version && rustc --version Output available'
      })
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^Bash / }))
    const summary = screen.getByRole('log', { name: 'Terminal output' })
    expect(summary).toHaveTextContent('cargo 1.95.0')
    expect(summary).toHaveTextContent('rustc 1.95.0')
  })

  it('user expands a running command when output arrives, then stdout and stderr render calmly without an Errors label', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'bash-stream-1',
          toolName: 'Bash',
          state: 'input-available',
          input: { command: 'pnpm test' },
          liveOutput: {
            preview: '',
            stderr: 'warning: cached',
            stdout: 'line 1\nline 2\nline 3\nline 4\nline 5\n12 tests passed'
          }
        }}
      />
    )

    expect(screen.queryByRole('log')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Bash pnpm test Live output' }))
    const terminal = screen.getByRole('log', { name: 'Terminal output' })
    expect(terminal.closest('[data-state="streaming"]')).toHaveAttribute('aria-busy', 'true')
    expect(terminal).not.toHaveAttribute('data-error')
    expect(screen.queryByText('Errors')).not.toBeInTheDocument()
    expect(terminal).toHaveTextContent('12 tests passed')
    expect(terminal).toHaveTextContent('warning: cached')
    expect(screen.getAllByRole('log')).toHaveLength(1)
  })

  it('user expands a failed command when only errorText carries output, then the error body is shown instead of No output', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'bash-failed-body',
          toolName: 'Bash',
          state: 'output-error',
          input: { command: 'cargo build' },
          errorText: 'Command exited with code 101\n\nerror[E0425]: cannot find value `missing`'
        }}
      />
    )

    const terminal = screen.getByRole('log', { name: 'Terminal output' })
    expect(terminal).toHaveAttribute('data-error', 'true')
    expect(terminal).toHaveTextContent('error[E0425]: cannot find value `missing`')
    expect(terminal).not.toHaveTextContent('Command exited with code 101')
  })

  it('user sees final command output when a run succeeds after streaming stderr, then settled output replaces live deltas', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'bash-cargo-run',
      toolName: 'Bash',
      input: { command: 'cargo run --release' },
      liveOutput: {
        preview: '',
        stdout: '',
        stderr:
          '    Finished `release` profile [optimized] target(s) in 0.00s\n     Running `target/release/app`\n'
      }
    }
    const { rerender } = render(<ToolTrace part={{ ...part, state: 'input-available' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Bash cargo run --release Live output' }))
    expect(screen.queryByText('Errors')).not.toBeInTheDocument()

    rerender(
      <ToolTrace
        part={{
          ...part,
          state: 'output-available',
          output:
            '    Finished `release` profile [optimized] target(s) in 0.00s\n     Running `target/release/app`\nApp ready'
        }}
      />
    )

    const terminal = screen.getByRole('log', { name: 'Terminal output' })
    expect(terminal).not.toHaveAttribute('data-error')
    expect(screen.queryByText('Errors')).not.toBeInTheDocument()
    expect(terminal).toHaveTextContent('App ready')
  })

  it('user waits for a command when output streams, then elapsed time appears after 5 seconds', async () => {
    vi.useFakeTimers()
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'bash-progress-1',
          toolName: 'Bash',
          state: 'input-available',
          input: { command: 'cargo test' },
          liveOutput: { preview: '', stderr: '', stdout: 'checking\nrunning tests' }
        }}
      />
    )

    await act(() => vi.advanceTimersByTimeAsync(2_100))
    expect(screen.queryByText('2s')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(screen.getByText('5s')).toBeVisible()
    expect(screen.getByText('running tests')).toBeVisible()
    expect(screen.queryByText('checking')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Bash cargo test Live output' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('user expands search results when paths are returned, then the list has no code line numbers', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'glob-1',
          toolName: 'Glob',
          state: 'output-available',
          input: { pattern: '**/*.ts' },
          output: 'Found 2 file(s).\nsrc/a.ts\nsrc/b.ts'
        }}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Glob **/*.ts Found 2 file(s).' }))
    const results = screen.getByRole('log', { name: 'Search results' })
    expect(results).toHaveTextContent('src/a.ts')
    expect(within(results).queryByText('1')).not.toBeInTheDocument()
    expect(within(results).queryByText('Found 2 file(s).')).not.toBeInTheDocument()
  })

  it('user opens a proposed write when arguments stream, then sees the file grow and finish in place', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'write-draft-1',
      toolName: 'Write',
      state: 'input-streaming' as const,
      input: { file_path: 'sample.txt', content: 'first' }
    }
    const { rerender } = render(<ToolTrace part={part} />)
    expect(screen.queryByText('first')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Drafting 1 line/ }))
    const input = { ...part.input, content: 'first\nsecond' }
    rerender(<ToolTrace part={{ ...part, input }} />)
    expect(screen.getByText('Drafting 2 lines…')).toBeVisible()
    expect(screen.getByText('Proposed file content')).toBeVisible()
    expect(screen.getByText('second')).toBeVisible()
    rerender(
      <ToolTrace
        part={{ ...part, state: 'output-available', input, output: 'Created sample.txt.' }}
      />
    )
    expect(screen.getByText('File preview')).toBeVisible()
    expect(screen.getByText('second')).toBeVisible()
  })

  it('user sees a read as a single summary line when it runs, then no panel competes with it', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'read-running-1',
          toolName: 'Read',
          state: 'input-available',
          input: { file_path: 'src/index.ts' }
        }}
      />
    )

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText('Reading file…')).toBeVisible()
    expect(screen.getByText('src/index.ts')).toBeVisible()
  })

  it('user sees a compact path when a file tool runs, then assistive text retains the full path', () => {
    const fullPath =
      '/Users/delkon/Library/Application Support/Mico/workspaces/default/quicksort-demo/src/lib.rs'
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'absolute-read-running',
          toolName: 'Read',
          state: 'input-available',
          input: { file_path: fullPath }
        }}
      />
    )

    expect(screen.getByRole('group', { name: `Read ${fullPath} Reading file…` })).toBeVisible()
    expect(screen.getByTitle(fullPath)).toHaveTextContent('…/quicksort-demo/src/lib.rs')
  })

  it('user sees a completed read counted in lines when collapsed, then expanding reveals highlighted contents', async () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'read-done-1',
          toolName: 'Read',
          state: 'output-available',
          input: { file_path: 'src/index.ts' },
          output: 'export {}\nexport const done = true\n[More content available.]'
        }}
      />
    )

    expect(screen.getByText('2L')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Read src/index.ts Read 2 lines.' }))
    expect(screen.getByRole('log', { name: 'File content' })).toHaveTextContent(
      'export const done = true'
    )
    await expect
      .poll(
        () =>
          screen.getByRole('log', { name: 'File content' }).querySelectorAll('[data-code-token]')
            .length
      )
      .toBeGreaterThan(0)
  })

  it('user leaves tool details closed when the run completes, then they remain closed', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'bash-collapse-1',
      toolName: 'Bash',
      input: { command: 'pnpm test' }
    }
    const { rerender } = render(<ToolTrace part={{ ...part, state: 'input-available' }} />)

    expect(screen.getByRole('button', { name: 'Bash pnpm test Running…' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(<ToolTrace part={{ ...part, state: 'output-available', output: 'Tests passed' }} />)

    expect(screen.getByRole('button', { name: 'Bash pnpm test Output available' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })
})

describe('AgentActivityTimeline', () => {
  it('user opens one read when another read arrives, then the focused file stays open inside the group', () => {
    const first = {
      type: 'dynamic-tool' as const,
      toolName: 'Read',
      toolCallId: 'first-read',
      state: 'output-available' as const,
      input: { file_path: 'first.ts' },
      output: 'export const first = true'
    }
    const { rerender } = render(
      <AgentActivityTimeline id="read-continuity" isStreaming parts={[first]} />
    )
    const trigger = screen.getByRole('button', { name: 'Read first.ts Read 1 line.' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getByRole('log', { name: 'File content' })).toHaveTextContent(first.output)

    rerender(
      <AgentActivityTimeline
        id="read-continuity"
        isStreaming
        parts={[first, { ...first, toolCallId: 'second-read', input: { file_path: 'second.ts' } }]}
      />
    )

    expect(screen.getByRole('button', { name: 'Read 2 files' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByRole('button', { name: 'Read first.ts Read 1 line.' })).toBe(trigger)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('log', { name: 'File content' })).toHaveTextContent(first.output)
  })

  it('user opens streaming reasoning when a second thought arrives, then the same disclosure stays open through completion', () => {
    const first = {
      type: 'reasoning' as const,
      text: 'Inspect the first file.',
      state: 'streaming' as const
    }
    const { rerender } = render(
      <AgentActivityTimeline id="thought-continuity" isStreaming parts={[first]} />
    )
    const trigger = screen.getByRole('button', { name: 'Thinking' })
    trigger.focus()
    fireEvent.click(trigger)

    const parts = [
      { ...first, state: 'done' as const },
      { ...first, text: 'Inspect the second file.' }
    ]
    rerender(<AgentActivityTimeline id="thought-continuity" isStreaming parts={parts} />)

    expect(screen.getByRole('button', { name: 'Thinking' })).toBe(trigger)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('Reasoning')).toHaveTextContent(
      'Inspect the first file. Inspect the second file.'
    )

    rerender(
      <AgentActivityTimeline
        id="thought-continuity"
        isStreaming={false}
        parts={parts.map((part) => ({ ...part, state: 'done' }))}
      />
    )

    expect(screen.getByRole('button', { name: 'Thought (2 steps)' })).toBe(trigger)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('Reasoning')).toHaveTextContent('Inspect the second file.')
  })

  it('user revisits consecutive thoughts when a step has settled, then sees one reasoning disclosure', () => {
    render(
      <AgentActivityTimeline
        id="reasoning-group"
        isStreaming={false}
        parts={[
          { type: 'reasoning', text: 'First, inspect the partition.' },
          { type: 'reasoning', text: 'Then, verify the pivot choice.' }
        ]}
      />
    )

    const reasoning = screen.getByRole('button', { name: 'Thought (2 steps)' })
    expect(screen.queryByRole('button', { name: 'Thought' })).not.toBeInTheDocument()
    fireEvent.click(reasoning)
    expect(screen.getByText(/First, inspect the partition/)).toBeVisible()
    expect(screen.getByText(/Then, verify the pivot choice/)).toBeVisible()
  })

  it('user sees a thought settle when the next activity starts, then both details stay compact', () => {
    const reasoning = {
      type: 'reasoning' as const,
      text: 'Inspecting the request.',
      state: 'streaming' as const
    }
    const tool = {
      type: 'dynamic-tool' as const,
      toolCallId: 'bash-live-1',
      toolName: 'Bash',
      state: 'input-available' as const,
      input: { command: 'cat package.json' }
    }
    const { rerender } = render(
      <AgentActivityTimeline id="step-live" isStreaming parts={[reasoning]} />
    )

    expect(screen.getByRole('button', { name: 'Thinking' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(
      <AgentActivityTimeline
        id="step-live"
        isStreaming
        parts={[{ ...reasoning, state: 'done' as const }, tool]}
      />
    )

    // The finished thought settles and collapses like a completed tool.
    expect(screen.getByRole('button', { name: 'Thought' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Bash cat package.json Running…' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('user sees parallel tools when a batch runs, then all details stay compact', () => {
    const bash = (toolCallId: string) => ({
      type: 'dynamic-tool' as const,
      toolCallId,
      toolName: 'Bash' as const,
      state: 'input-available' as const,
      input: { command: `run ${toolCallId}` }
    })
    render(
      <AgentActivityTimeline id="step-batch" isStreaming parts={[bash('call-1'), bash('call-2')]} />
    )

    expect(screen.getByRole('button', { name: 'Bash run call-1 Running…' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Bash run call-2 Running…' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('user leaves a live step untouched when it settles, then the completed history becomes compact', () => {
    const reasoning = {
      type: 'reasoning' as const,
      text: 'Inspecting the request.',
      state: 'streaming' as const
    }
    const read = {
      type: 'dynamic-tool' as const,
      toolCallId: 'read-seq-1',
      toolName: 'Read',
      state: 'input-available' as const,
      input: { file_path: 'src/index.ts' }
    }
    const readDone = { ...read, state: 'output-available' as const, output: 'export {}' }
    const { rerender } = render(
      <AgentActivityTimeline id="step-seq" isStreaming parts={[reasoning]} />
    )

    // The read completes and the run continues without a new part yet: the step
    // must not collapse in the gap between tools.
    rerender(
      <AgentActivityTimeline
        id="step-seq"
        isStreaming
        parts={[{ ...reasoning, state: 'done' as const }, readDone]}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Working')

    // Interim text closes the step: the run settles exactly once.
    rerender(
      <AgentActivityTimeline
        id="step-seq"
        isSettled
        isStreaming
        parts={[{ ...reasoning, state: 'done' as const }, readDone]}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Read 1 file')
    expect(screen.getByRole('button', { name: 'Read src/index.ts Read 1 line.' })).toBeVisible()
  })

  it('user revisits a finished step when tools are present, then each tool is directly expandable without ink chrome', () => {
    const { container } = render(
      <AgentActivityTimeline
        id="step-1"
        isStreaming={false}
        parts={[
          { type: 'reasoning', text: 'Inspecting the request.' },
          {
            type: 'dynamic-tool',
            toolCallId: 'read-1',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'src/index.ts' },
            output: 'export {}'
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'bash-1',
            toolName: 'Bash',
            state: 'output-available',
            input: { command: 'pnpm test' },
            output: 'Tests passed'
          }
        ]}
      />
    )

    expect(container.querySelectorAll('[data-ink-host]')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /^Agent activity:/ })).not.toBeInTheDocument()

    expect(screen.getByText('1L')).toBeVisible()
    const run = screen.getByRole('button', { name: 'Bash pnpm test Output available' })
    fireEvent.click(run)

    expect(run).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('log', { name: 'Terminal output' })).toBeVisible()
    expect(screen.getAllByText('Tests passed').length).toBeGreaterThan(0)
  })

  it('user finishes a long run when one researcher fails, then the partial failure stays visible', () => {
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
        id="partial-failure"
        isStreaming={false}
        parts={[
          ...commands,
          {
            type: 'dynamic-tool',
            toolName: 'DelegateResearch',
            toolCallId: 'mixed',
            input: {},
            state: 'output-available',
            output: JSON.stringify([
              { task: 'Find login flow', status: 'completed', report: 'See login.ts.' },
              { task: 'Check tests', status: 'failed', error: 'Worker timed out.' }
            ])
          }
        ]}
      />
    )
    expect(screen.getByRole('button', { name: /1 completed, 1 failed/ })).toBeVisible()
  })

  it('user finishes a live long tool run when reading the answer, then steps stay open until collapsed', () => {
    const commands = ['one', 'two', 'three', 'four'].map((command) => ({
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: command,
      input: { command },
      state: 'output-available' as const,
      output: 'ok'
    }))
    const { rerender } = render(
      <AgentActivityTimeline id="long-run" isStreaming parts={commands} />
    )
    expect(screen.getByRole('button', { name: 'Bash two Output available' })).toBeVisible()
    rerender(<AgentActivityTimeline id="long-run" isStreaming={false} parts={commands} />)
    const summary = screen.getByRole('button', { name: 'Ran 4 commands' })
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Bash two Output available' })).toBeVisible()
    fireEvent.click(summary)
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Bash two Output available' })).toBeNull()
    fireEvent.click(summary)
    expect(screen.getByRole('button', { name: 'Bash two Output available' })).toBeVisible()
  })

  it('user revisits a historical long tool run when already settled, then it starts folded to one summary', () => {
    const commands = ['one', 'two', 'three', 'four'].map((command) => ({
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: command,
      input: { command },
      state: 'output-available' as const,
      output: 'ok'
    }))
    render(<AgentActivityTimeline id="historical-long-run" isStreaming={false} parts={commands} />)
    const summary = screen.getByRole('button', { name: 'Ran 4 commands' })
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Bash two Output available' })).toBeNull()
    fireEvent.click(summary)
    expect(screen.getByRole('button', { name: 'Bash two Output available' })).toBeVisible()
  })
})

describe('Read group collapsing', () => {
  it('user collapses consecutive reads into one group line when two arrive together, then expands to inspect each file', () => {
    render(
      <AgentActivityTimeline
        id="group"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'read-a',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'a.ts' },
            output: 'one'
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'read-b',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'b.ts' },
            output: 'two\nlines'
          }
        ]}
      />
    )

    const group = screen.getByRole('button', { name: 'Read 2 files' })
    expect(group).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Read a.ts Read 1 line.' })).not.toBeInTheDocument()

    fireEvent.click(group)

    expect(screen.getByText('1L')).toBeVisible()
    expect(screen.getByText('2L')).toBeVisible()
    expect(screen.getByText('a.ts')).toBeVisible()
    expect(screen.getByText('b.ts')).toBeVisible()
    // Each read keeps its own row disclosure so the file content stays inspectable.
    fireEvent.click(screen.getByRole('button', { name: 'Read a.ts Read 1 line.' }))
    expect(screen.getByRole('log', { name: 'File content' })).toHaveTextContent('one')
  })

  it('user sees a lone read keep its own invocation header when only one arrives, then no group wraps it', () => {
    render(
      <AgentActivityTimeline
        id="lone-read"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'read-only',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'a.ts' },
            output: 'one'
          }
        ]}
      />
    )

    expect(screen.queryByRole('button', { name: 'Read 1 file' })).not.toBeInTheDocument()
    expect(screen.getByText('1L')).toBeVisible()
  })

  it('user sees interrupted consecutive reads when generation stops, then the group makes no success claim', () => {
    render(
      <AgentActivityTimeline
        id="interrupted-reads"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'read-interrupted-a',
            toolName: 'Read',
            state: 'input-available',
            input: { file_path: 'a.ts' }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'read-interrupted-b',
            toolName: 'Read',
            state: 'input-available',
            input: { file_path: 'b.ts' }
          }
        ]}
      />
    )

    expect(screen.getByRole('button', { name: '2 file reads, 2 interrupted' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Read 2 files' })).not.toBeInTheDocument()
  })

  it('user sees an approval called out when a grouped read waits for permission, then the group names the wait', () => {
    render(
      <AgentActivityTimeline
        id="group-approval"
        isStreaming
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'read-approved',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'a.ts' },
            output: 'one'
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'read-awaiting',
            toolName: 'Read',
            state: 'input-available',
            input: { file_path: 'b.ts' },
            permission: {
              approvalId: '00000000-0000-4000-8000-000000000002',
              toolCallId: 'read-awaiting',
              toolName: 'Read',
              cwd: '/workspace',
              input: { file_path: 'b.ts' },
              reason: 'This file read runs on your computer.',
              state: 'pending'
            }
          }
        ]}
      />
    )

    expect(screen.getByRole('button', { name: '2 file reads, 1 awaiting approval' })).toBeVisible()
  })
})

describe('Activity disclosure and outcomes', () => {
  it('user sees a failed edit when rich input exists, then Failed status and error appear without proposing the diff', () => {
    render(
      <AgentActivityTimeline
        id="failed"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'edit-error',
            toolName: 'Edit',
            state: 'output-error',
            input: { file_path: 'index.ts', old_string: 'old', new_string: 'new' },
            errorText: 'Could not edit index.ts.\nRead the file and try again.'
          }
        ]}
      />
    )
    expect(
      screen.getByRole('group', {
        name: 'Update index.ts Failed Could not edit index.ts. Read the file and try again.'
      })
    ).toBeVisible()
    expect(screen.getByText('Could not edit index.ts.')).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText('old')).not.toBeInTheDocument()
    expect(screen.queryByText('Applied change 1')).not.toBeInTheDocument()
  })

  it('user sees an unfinished tool when generation ends, then it is not reported as completed', () => {
    render(
      <AgentActivityTimeline
        id="interrupted"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'pending',
            toolName: 'Bash',
            state: 'input-available',
            input: { command: 'pnpm test' }
          }
        ]}
      />
    )
    expect(screen.getByRole('button', { name: 'Bash pnpm test Interrupted' })).toBeVisible()
    expect(screen.queryByText('Completed.')).not.toBeInTheDocument()
  })

  it('user sees parallel reads collapse when the newest call finishes, then the group line runs', () => {
    render(
      <AgentActivityTimeline
        id="parallel"
        isStreaming
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'a',
            toolName: 'Read',
            state: 'input-available',
            input: { file_path: 'package.json' }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'b',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'README.md' },
            output: 'Readme'
          }
        ]}
      />
    )
    expect(screen.getByRole('button', { name: 'Reading 2 files…' })).toBeVisible()
  })
})

describe('Unfinished tool details', () => {
  it('user opens a multiline command when output is pending, then the full command is available', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'Bash',
          toolCallId: 'multiline',
          state: 'input-available',
          input: { command: 'pnpm test\nprintf finished' }
        }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Bash pnpm test Running…' }))
    expect(screen.getByLabelText('Command')).toHaveTextContent('printf finished')
    expect(screen.getByText('Waiting for output…')).toBeVisible()
  })

  it('user sees an unfinished write when generation stops, then only its status remains visible', () => {
    render(
      <ToolTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolName: 'Write',
          toolCallId: 'write-stopped',
          state: 'input-available',
          input: { file_path: 'index.ts', content: 'export {}' }
        }}
      />
    )
    expect(screen.getByText('Interrupted')).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText('Preparing file')).not.toBeInTheDocument()
    expect(screen.queryByText('File written')).not.toBeInTheDocument()
  })

  it('user sees an unfinished edit when generation stops, then its proposal stays hidden', () => {
    render(
      <ToolTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolName: 'Edit',
          toolCallId: 'edit-stopped',
          state: 'input-available',
          input: { file_path: 'index.ts', old_string: 'old', new_string: 'new' }
        }}
      />
    )
    expect(screen.getByText('Interrupted')).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText('Proposed change 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Applying changes')).not.toBeInTheDocument()
  })

  it('user sees an interrupted status when generation stops before a search result, then success is not claimed', () => {
    render(
      <ToolTrace
        isActive={false}
        part={{
          type: 'dynamic-tool',
          toolName: 'Glob',
          toolCallId: 'glob-stopped',
          state: 'input-available',
          input: { pattern: '**/*.ts' }
        }}
      />
    )
    expect(screen.getByRole('group', { name: 'Glob **/*.ts Interrupted' })).toBeVisible()
    expect(screen.queryByText('Search completed.')).not.toBeInTheDocument()
  })
})

describe('Tool row status words and failure disclosure', () => {
  it('user opens a failed command without clicking when it fails, then a manual collapse survives updates', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: 'failed-expand-1',
      state: 'output-error' as const,
      input: { command: 'cargo test' },
      errorText: 'Command exited with code 1'
    }
    const { rerender } = render(<ToolTrace part={part} />)

    const trigger = screen.getByRole('button', {
      name: 'Bash cargo test Command exited with code 1'
    })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('Command')).toBeVisible()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    rerender(<ToolTrace part={part} />)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('user sees an approval status when a tool row waits for permission, then the state is announced once', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolName: 'Write',
          toolCallId: 'await-approval-1',
          state: 'input-available',
          input: { file_path: 'src/index.ts', content: 'export {}' },
          permission: {
            approvalId: '00000000-0000-4000-8000-000000000001',
            toolCallId: 'await-approval-1',
            toolName: 'Write',
            cwd: '/workspace',
            input: { file_path: 'src/index.ts' },
            reason: 'This file write runs on your computer.',
            state: 'pending'
          }
        }}
      />
    )

    expect(
      screen.getByRole('button', { name: 'Write src/index.ts Awaiting approval' })
    ).toBeVisible()
    expect(screen.queryByText('Waiting for your approval.')).not.toBeInTheDocument()
  })

  it('user keeps a running command compact when output streams, then a failure opens it without a click', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: 'run-then-fail-1',
      input: { command: 'cargo build' }
    }
    const { rerender } = render(<ToolTrace part={{ ...part, state: 'input-available' }} />)

    expect(screen.getByRole('button', { name: 'Bash cargo build Running…' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(
      <ToolTrace part={{ ...part, state: 'output-error' as const, errorText: 'Build failed' }} />
    )
    expect(screen.getByRole('button', { name: 'Bash cargo build Build failed' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('user keeps collapsed traces closed when rendering, then hidden detail content stays unmounted until opened', () => {
    render(
      <>
        <ThinkingTrace
          id="lazy-thought"
          isStreaming={false}
          text={'First line.\nHidden reasoning detail.'}
        />
        <ToolTrace
          part={{
            type: 'dynamic-tool',
            toolCallId: 'lazy-generic',
            toolName: 'Weather',
            state: 'output-available',
            input: { city: 'Kyoto' },
            output: '{"temperature":18}'
          }}
        />
      </>
    )

    expect(screen.queryByLabelText('Reasoning')).not.toBeInTheDocument()
    expect(screen.queryByRole('log', { name: 'Tool input' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Thought' }))
    fireEvent.click(screen.getByRole('button', { name: 'Weather Completed.' }))

    expect(screen.getByLabelText('Reasoning')).toHaveTextContent('Hidden reasoning detail.')
    expect(screen.getByRole('log', { name: 'Tool input' })).toHaveTextContent('Kyoto')
  })

  it('user scans a completed edit trace when lines change, then scannable plus and minus counts show', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'edit-counts',
          toolName: 'Edit',
          state: 'output-available',
          input: {
            file_path: 'src/math.ts',
            old_string: 'const a = 1\nconst b = 2\nconst c = 3',
            new_string: 'const a = 10\nconst b = 2\nconst c = 30\nconst d = 40'
          },
          output: 'Updated src/math.ts.'
        }}
      />
    )

    expect(screen.getByText('+3')).toBeVisible()
    expect(screen.getByText('-2')).toBeVisible()

    fireEvent.click(
      screen.getByRole('button', { name: 'Update src/math.ts Added 3 lines, removed 2 lines.' })
    )
    const diff = screen.getByRole('log', { name: 'File diff' })
    expect(diff).not.toHaveTextContent('Applied change')
    expect(within(diff).getByRole('button', { name: 'Copy diff' })).toBeInTheDocument()
    expect(within(diff).queryByText('+3')).toBeNull()
    expect(within(diff).queryByText('-2')).toBeNull()
  })

  it('user expands an unknown tool when output is empty, then empty payload sections stay hidden', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'generic-empty',
          toolName: 'Ping',
          state: 'output-available',
          input: undefined,
          output: ''
        }}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Ping Completed.' }))
    expect(screen.getByText('No output')).toBeVisible()
    expect(screen.queryByRole('log', { name: 'Tool input' })).toBeNull()
    expect(screen.queryByRole('log', { name: 'Tool output' })).toBeNull()
  })

  it('user expands a long MCP search list when more than five tools match, then Show more reveals the rest', () => {
    render(
      <ToolTrace
        part={{
          type: 'dynamic-tool',
          toolCallId: 'mcp-many',
          toolName: 'SearchMcpTools',
          state: 'output-available',
          input: { query: 'build' },
          output: JSON.stringify({
            tools: Array.from({ length: 7 }, (_, index) => ({
              serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
              serverName: 'Build service',
              name: `tool_${index + 1}`,
              description: `Tool ${index + 1}`,
              inputSchema: {}
            }))
          })
        }}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /Search MCP tools.*7 tools/ }))
    const catalog = screen.getByRole('region', { name: 'MCP tool catalog' })
    expect(within(catalog).getAllByRole('listitem')).toHaveLength(5)
    fireEvent.click(within(catalog).getByRole('button', { name: 'Show more' }))
    expect(within(catalog).getAllByRole('listitem')).toHaveLength(7)
    fireEvent.click(within(catalog).getByRole('button', { name: 'Show less' }))
    expect(within(catalog).getAllByRole('listitem')).toHaveLength(5)
  })

  it('user watches AgentLoadingIndicator and live activity when background agents run, then calm dots and shimmer appear without spinners', async () => {
    vi.useFakeTimers()
    const loadingView = render(<AgentLoadingIndicator label="Thinking" />)
    expect(loadingView.container.querySelector('svg[data-slot="spinner"]')).toBeNull()
    expect(
      loadingView.container.querySelector('[data-slot="subagent-working-dots"]')
    ).not.toBeNull()
    expect(loadingView.container.querySelector('[data-shimmer="true"]')).toHaveTextContent(
      'Thinking'
    )
    loadingView.unmount()

    const bgRun: SubagentRunRecord = {
      runId: 'bg-1',
      sessionId: 'session-bg',
      workerId: 'worker-bg-1',
      role: 'explorer',
      title: 'Scan routes',
      task: 'Scan routes',
      state: 'running',
      contextMode: 'isolated',
      isolationMode: 'shared-readonly',
      sandboxMode: 'read-only',
      approvalMode: 'ask',
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 6,
        toolCallsUsed: 1,
        maxToolCalls: 16,
        inputTokensUsed: 500,
        maxInputTokens: 32_000,
        elapsedMs: 2_000,
        timeoutMs: 120_000
      },
      usage: {
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        totalTokens: 600,
        stepsWithUsage: 1
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-bg', run: bgRun })

    const { container } = render(
      <AgentActivityTimeline
        id="bg-wait"
        isStreaming
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'read-done',
            toolName: 'Read',
            state: 'output-available',
            input: { file_path: 'src/index.ts' },
            output: 'export {}'
          }
        ]}
        sessionId="session-bg"
      />
    )

    expect(screen.getByRole('status')).toHaveTextContent('Waiting on 1 background agent')
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(container.querySelector('svg[data-slot="spinner"]')).toBeNull()
    expect(container.querySelector('[data-shimmer="true"]')).toHaveTextContent(
      'Waiting on 1 background agent'
    )

    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-bg',
        run: { ...bgRun, runId: 'bg-2', workerId: 'worker-bg-2', state: 'wrapping_up' }
      })
    })
    expect(screen.getByRole('status')).toHaveTextContent('Waiting on 2 background agents')
    expect(container.querySelector('[data-shimmer="true"]')).toHaveTextContent(
      'Waiting on 2 background agents'
    )
  })

  it('user revisits a settled multi-step run when SendAgent, StopAgent, and WaitAgents succeed cleanly, then they fold cleanly', () => {
    render(
      <AgentActivityTimeline
        id="fold-clean-subagent-ops"
        isStreaming={false}
        parts={[
          {
            type: 'dynamic-tool',
            toolCallId: 'bash-1',
            toolName: 'Bash',
            state: 'output-available',
            input: { command: 'pnpm test' },
            output: 'ok'
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'send-1',
            toolName: 'SendAgent',
            state: 'output-available',
            input: { runId: 'run-1', message: 'Check edge case' },
            output: { runId: 'run-1', delivery: 'steered', state: 'running' }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'wait-1',
            toolName: 'WaitAgents',
            state: 'output-available',
            input: { runIds: ['run-1'] },
            output: { completed: [{ runId: 'run-1', state: 'completed' }] }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'stop-1',
            toolName: 'StopAgent',
            state: 'output-available',
            input: { runId: 'run-2' },
            output: { runId: 'run-2', mode: 'abort', state: 'aborted' }
          }
        ]}
      />
    )

    const summary = screen.getByRole('button', {
      name: /Ran 1 command, Sent 1 subagent message, Waited 1 subagent wait, Stopped 1 subagent/
    })
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Messaged')).toBeNull()

    fireEvent.click(summary)
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Messaged')).toBeVisible()
    expect(screen.getByText('Stopped')).toBeVisible()
  })

  it('user revisits a settled multi-step run when a SpawnAgent report or timed-out wait exists, then it stays unfolded', () => {
    const commands = ['one', 'two', 'three'].map((command) => ({
      type: 'dynamic-tool' as const,
      toolName: 'Bash',
      toolCallId: command,
      input: { command },
      state: 'output-available' as const,
      output: 'ok'
    }))

    const { rerender } = render(
      <AgentActivityTimeline
        id="unfolded-spawn-report"
        isStreaming={false}
        parts={[
          ...commands,
          {
            type: 'dynamic-tool',
            toolCallId: 'spawn-with-report',
            toolName: 'SpawnAgent',
            state: 'output-available',
            input: { title: 'Audit auth' },
            output: {
              runs: [
                {
                  runId: 'run-report',
                  role: 'explorer',
                  state: 'completed',
                  summary: 'Auth checks passed.'
                }
              ]
            }
          }
        ]}
      />
    )
    expect(screen.getByRole('button', { name: 'Report for Audit auth' })).toBeVisible()

    rerender(
      <AgentActivityTimeline
        id="unfolded-wait-timeout"
        isStreaming={false}
        parts={[
          ...commands,
          {
            type: 'dynamic-tool',
            toolCallId: 'wait-timed-out',
            toolName: 'WaitAgents',
            state: 'output-available',
            input: { runIds: ['run-pending'] },
            output: {
              timedOut: true,
              pending: [{ runId: 'run-pending', state: 'running' }]
            }
          }
        ]}
      />
    )
    expect(screen.getByText('Wait timed out · 1 still running')).toBeVisible()
  })
})
