import type { MicoUIMessage } from '@renderer/types/chat'
import type { RenderResult } from '@testing-library/react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useReadingEditor } from '../../settings/appearances/reading-preferences'
import { ChatMessage } from './chat-message'

beforeEach(() => {
  // SAFETY: jsdom cannot create a canvas 2D context; the stub keeps canvas-backed rendering from throwing.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderAssistantMessage(
  parts: MicoUIMessage['parts'],
  { isStreaming = false, id = 'assistant-1' }: { id?: string; isStreaming?: boolean } = {}
): RenderResult {
  return render(
    <ChatMessage isStreaming={isStreaming} message={{ id, role: 'assistant', parts }} />
  )
}

describe('ChatMessage', () => {
  it('user copies a request when pasted logs are collapsed, then the clipboard receives the full message', async () => {
    const user = userEvent.setup()
    const text = 'Repeated log entry\n'.repeat(80) + 'Final question'
    render(
      <ChatMessage
        isStreaming={false}
        message={{ id: 'logs', role: 'user', parts: [{ type: 'text', text }] }}
      />
    )
    const toggle = screen.getByRole('button', { name: 'Show full message' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('81 lines')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(await navigator.clipboard.readText()).toBe(text)
    await user.click(toggle)
    expect(screen.getByTestId('answer-content')).toHaveTextContent('Final question')
    expect(screen.queryByText('81 lines')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show less' }))
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('81 lines')).toBeVisible()
  })

  it('user copies a message when clipboard access fails, then a retry replaces the error with confirmation', async () => {
    const user = userEvent.setup()
    // Model a temporary failure at the browser clipboard boundary.
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('Access denied'))
      .mockResolvedValueOnce()
    render(
      <ChatMessage
        isStreaming={false}
        message={{ id: 'question', role: 'user', parts: [{ type: 'text', text: 'What changed?' }] }}
      />
    )
    const copy = screen.getByRole('button', { name: 'Copy message' })
    await user.click(copy)
    expect(await screen.findByRole('status')).toHaveTextContent(/could not copy/i)
    await user.click(copy)
    expect(screen.getByRole('status')).toHaveTextContent('Copied')
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith('What changed?')
  })

  it('user stops a partial reply when cancellation settles, then the preserved answer is marked stopped without completion actions', () => {
    render(
      <ChatMessage
        isStreaming={false}
        message={{
          id: 'stopped-answer',
          role: 'assistant',
          parts: [{ type: 'text', text: 'The partial answer remains available.' }],
          metadata: { completionState: 'stopped' }
        }}
      />
    )

    expect(screen.getByTestId('answer-content')).toHaveTextContent(
      'The partial answer remains available.'
    )
    expect(screen.getByRole('status')).toHaveTextContent('Response stopped')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy message' })).not.toBeInTheDocument()
  })

  it('user copies an assistant reply when text spans tool calls or ends with a tool, then all text blocks copy joined', async () => {
    const user = userEvent.setup()
    // SAFETY: jsdom exposes no real clipboard; the spy is the seam for asserting what the user copies.
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    render(
      <ChatMessage
        isStreaming={false}
        message={{
          id: 'multi-block-complete',
          role: 'assistant',
          metadata: { completionState: 'complete' },
          parts: [
            { type: 'text', text: 'Checking the config first.' },
            {
              type: 'dynamic-tool',
              toolCallId: 'read-config',
              toolName: 'Read',
              state: 'output-available',
              input: { path: 'tsconfig.json' },
              output: '{}'
            },
            { type: 'text', text: 'Found the mismatch.' },
            {
              type: 'dynamic-tool',
              toolCallId: 'run-check',
              toolName: 'Bash',
              state: 'output-available',
              input: { command: 'pnpm typecheck' },
              output: 'ok'
            }
          ]
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(writeText).toHaveBeenCalledWith('Checking the config first.\n\nFound the mismatch.')
  })

  it('user sees an incomplete assistant reply when a stream drops without completing, then copy stays hidden', () => {
    renderAssistantMessage([{ type: 'text', text: 'An unfinished persisted answer.' }])

    expect(screen.queryByRole('button', { name: 'Copy message' })).not.toBeInTheDocument()
  })

  it('user watches a streaming reply settle when context inspection is available, then footer space stays reserved and inspect runs', async () => {
    const user = userEvent.setup()
    const onInspectContext = vi.fn<() => void>()
    const message: MicoUIMessage = {
      id: 'reserved-footer',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Streaming reply' }]
    }
    const { container, rerender } = render(
      <ChatMessage isStreaming message={message} onInspectContext={onInspectContext} />
    )

    const streamingFooter = container.querySelector('[data-slot="message-footer"]')
    expect(streamingFooter).not.toBeNull()
    expect(streamingFooter).toHaveClass('invisible')
    expect(screen.queryByRole('button', { name: 'Copy message' })).not.toBeInTheDocument()

    rerender(
      <ChatMessage isStreaming={false} message={message} onInspectContext={onInspectContext} />
    )
    const settledFooter = container.querySelector('[data-slot="message-footer"]')
    expect(settledFooter).not.toBeNull()
    expect(settledFooter).not.toHaveClass('invisible')
    await user.click(screen.getByRole('button', { name: 'Inspect context' }))
    expect(onInspectContext).toHaveBeenCalledOnce()
  })

  it('user reads tool output when the message rerenders, then earlier output is not appended twice', async () => {
    const user = userEvent.setup()
    const message: MicoUIMessage = {
      id: 'streamed-output',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolCallId: 'shell',
          toolName: 'Bash',
          state: 'input-available',
          input: { command: 'echo first' }
        },
        {
          type: 'text',
          text: 'Checking another file.'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'read',
          toolName: 'Read',
          state: 'input-available',
          input: { file_path: 'notes.txt' }
        },
        {
          type: 'data-tool-output-delta',
          data: { toolCallId: 'shell', toolName: 'Bash', stream: 'stdout', delta: 'first\n' }
        }
      ]
    }
    const { rerender } = render(<ChatMessage message={message} isStreaming />)
    await user.click(screen.getByRole('button', { name: /Bash echo first/ }))
    rerender(<ChatMessage message={{ ...message }} isStreaming />)
    const output = screen.getByRole('log', { name: 'Terminal output' })
    expect(output.textContent?.match(/first/g)).toHaveLength(1)
  })

  it('user follows a running command when stderr precedes stdout, then streamed output stays chronological without Errors', async () => {
    const user = userEvent.setup()
    const message: MicoUIMessage = {
      id: 'cargo-stream',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolCallId: 'cargo-run',
          toolName: 'Bash',
          state: 'input-available',
          input: { command: 'cargo run --release' }
        },
        {
          type: 'data-tool-output-delta',
          data: {
            toolCallId: 'cargo-run',
            toolName: 'Bash',
            stream: 'stderr',
            delta: '    Finished `release` profile [optimized] target(s) in 0.00s\n'
          }
        },
        {
          type: 'data-tool-output-delta',
          data: {
            toolCallId: 'cargo-run',
            toolName: 'Bash',
            stream: 'stderr',
            delta: '     Running `target/release/app`\n'
          }
        },
        {
          type: 'data-tool-output-delta',
          data: {
            toolCallId: 'cargo-run',
            toolName: 'Bash',
            stream: 'stdout',
            delta: 'Ready on port 3000\n'
          }
        }
      ]
    }
    render(<ChatMessage message={message} isStreaming />)
    await user.click(screen.getByRole('button', { name: /Bash cargo run --release/ }))
    const output = screen.getByRole('log', { name: 'Terminal output' })
    expect(screen.queryByText('Errors')).not.toBeInTheDocument()
    const text = output.textContent ?? ''
    expect(text.indexOf('Running `target/release/app`')).toBeLessThan(
      text.indexOf('Ready on port 3000')
    )
  })
  it.each(['', 'Review these files'])(
    'user sees document names and sizes with text %j when rendering, then copying includes them',
    async (text) => {
      const user = userEvent.setup()
      // SAFETY: jsdom exposes no real clipboard; the spy is the seam for asserting what the user copies.
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
      render(
        <ChatMessage
          isStreaming={false}
          message={{
            id: 'persisted-user',
            role: 'user',
            parts: [
              ...(text ? [{ type: 'text' as const, text }] : []),
              {
                type: 'data-document',
                data: { type: 'document', name: 'example.ts', text: '你好' }
              },
              { type: 'data-document', data: { type: 'document', name: 'notes.md', text: 'x' } }
            ]
          }}
        />
      )

      expect(screen.getByText('example.ts')).toBeVisible()
      expect(screen.getByText('6 B')).toBeVisible()
      expect(screen.getByText('notes.md')).toBeVisible()
      expect(screen.getByText('1 B')).toBeVisible()
      expect(screen.queryByTestId('answer-content')?.textContent ?? '').toContain(text)
      await user.click(screen.getByRole('button', { name: 'Copy message' }))
      expect(writeText).toHaveBeenCalledWith(
        `${text ? `${text}\n\n` : ''}Attached document: example.ts (6 B)\nAttached document: notes.md (1 B)`
      )
    }
  )

  it('user sees completed lines stay highlighted when a tail is appended, then tokens persist', async () => {
    const initialCode = '```ts\nconst answer = 42\nconst pend'
    const { rerender } = renderAssistantMessage([{ type: 'text', text: initialCode }], {
      isStreaming: true
    })

    // SAFETY: jsdom applies no syntax colors; data-code-token is the component's own marker for
    // highlighted token spans and the only handle distinguishing them from the plain-text fallback.
    const hasHighlightedTokens = (): boolean =>
      Array.from(
        screen.getByTestId('code-block').querySelectorAll<HTMLElement>('[data-code-token]')
      ).some((token) => token.textContent === 'const')

    await vi.waitFor(() => {
      expect(hasHighlightedTokens()).toBe(true)
    })

    rerender(
      <ChatMessage
        isStreaming
        message={{
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: `${initialCode}ing = 1` }]
        }}
      />
    )

    expect(hasHighlightedTokens()).toBe(true)
  })

  it('user sees reasoning stay collapsed and separate when the answer streams, then they do not merge', () => {
    renderAssistantMessage(
      [
        { type: 'reasoning', text: 'Inspecting the request.' },
        { type: 'text', text: 'The answer.' }
      ],
      { isStreaming: true }
    )

    const toggle = screen.getByRole('button', { name: 'Thought' })
    expect(toggle).toBeVisible()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('thinking-panel').firstElementChild).toHaveAttribute(
      'aria-hidden',
      'true'
    )
    expect(screen.getByTestId('answer-content')).toHaveTextContent('The answer.')
    expect(screen.getByTestId('answer-content')).not.toHaveTextContent('Inspecting the request.')
  })

  it('user sees tool traces kept between reasoning parts when rendered, then order is preserved', () => {
    renderAssistantMessage(
      [
        { type: 'reasoning', text: 'Inspecting the request.' },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-1',
          toolName: 'Read',
          state: 'output-available',
          input: { path: 'src/index.ts' },
          output: 'export {}'
        },
        { type: 'reasoning', text: 'Preparing the answer.' },
        { type: 'text', text: 'Done.' }
      ],
      { id: 'assistant-tools' }
    )

    const transcript = screen.getByText('Done.').closest('[data-slot="message-content"]')
    if (!transcript) throw new Error('Message content is missing.')
    expect(transcript.textContent).toMatch(
      /Inspecting the request\.[\s\S]*Read[\s\S]*src\/index\.ts[\s\S]*Preparing the answer\.[\s\S]*Done\./
    )
  })

  it('user sees an interim update as body copy when the next step starts, then both render separately', () => {
    renderAssistantMessage(
      [
        { type: 'reasoning', text: 'Inspecting the request.' },
        { type: 'text', text: 'I found the relevant component.' },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-stage-output',
          toolName: 'Read',
          state: 'output-available',
          input: { path: 'src/index.ts' },
          output: 'export {}'
        },
        { type: 'text', text: 'Done.' }
      ],
      { id: 'assistant-stage-output' }
    )

    const activities = screen.getAllByTestId('agent-activity-event')
    expect(activities).toHaveLength(2)
    expect(activities[0]).toHaveTextContent('Inspecting the request.')
    expect(activities[0]).not.toHaveTextContent('I found the relevant component.')
    expect(activities[1]).toHaveTextContent('Read')
    // The interim update renders as body copy between the two model steps.
    const transcript = screen.getByText('Done.').closest('[data-slot="message-content"]')
    if (!transcript) throw new Error('Message content is missing.')
    expect(transcript.textContent).toMatch(
      /Inspecting the request\.[\s\S]*I found the relevant component\.[\s\S]*Read[\s\S]*Done\./
    )
    expect(screen.getAllByTestId('answer-content').at(-1)).toHaveTextContent('Done.')
  })

  it('user sees settled interim text without a streaming caret when the step continues, then the tail keeps it', () => {
    renderAssistantMessage(
      [
        { type: 'reasoning', text: 'Inspecting the request.' },
        { type: 'text', text: 'I found the relevant component.' },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-caret',
          toolName: 'Read',
          state: 'input-available',
          input: { path: 'src/index.ts' }
        },
        { type: 'text', text: 'Done.' }
      ],
      { isStreaming: true, id: 'assistant-caret' }
    )

    const answers = screen.getAllByTestId('answer-content')
    expect(answers).toHaveLength(2)
    // SAFETY: jsdom runs no CSS animations, so the inline caret variable is the only handle for the visible caret.
    expect(answers[0].querySelector('[style*="--streamdown-caret"]')).toBeNull()
    expect(answers[1].querySelector('[style*="--streamdown-caret"]')).not.toBeNull()
  })

  it('user sees one agent run when an empty text block streams mid-step, then the run is not split', () => {
    renderAssistantMessage(
      [
        { type: 'reasoning', text: 'Inspecting the request.', state: 'streaming' },
        { type: 'text', text: '' },
        { type: 'reasoning', text: 'Continuing the inspection.', state: 'streaming' }
      ],
      { isStreaming: true, id: 'assistant-empty-text' }
    )

    expect(screen.getAllByTestId('agent-activity-event')).toHaveLength(1)
  })

  it('user sees a finished thought stay settled when the next step starts, then the trace keeps its compact row', () => {
    const tool = {
      type: 'dynamic-tool' as const,
      toolCallId: 'call-next-step',
      toolName: 'Read',
      input: { path: 'src/index.ts' }
    }
    const { rerender } = renderAssistantMessage(
      [{ type: 'reasoning', text: 'Inspecting the request.', state: 'streaming' }],
      { isStreaming: true, id: 'assistant-interim' }
    )

    expect(screen.getByRole('button', { name: 'Thinking' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(
      <ChatMessage
        isStreaming
        message={{
          id: 'assistant-interim',
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: 'Inspecting the request.', state: 'done' },
            { type: 'text', text: 'I found the relevant component.' },
            { ...tool, state: 'input-available' }
          ]
        }}
      />
    )

    // Finished reasoning keeps its own compact disclosure when the next step starts.
    expect(screen.getByRole('button', { name: 'Thought' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.getAllByRole('status')).toHaveLength(2)

    expect(screen.getByRole('button', { name: 'Thought' })).toBeVisible()
    expect(screen.getByText('Reading file…')).toBeVisible()
    expect(screen.getByText('src/index.ts')).toBeVisible()
  })

  it('user sees a completed tool compacted when reasoning follows, then its details collapse', () => {
    const tool = {
      type: 'dynamic-tool' as const,
      toolCallId: 'call-sequence',
      toolName: 'Bash',
      input: { command: 'printf sequence' }
    }
    const { rerender } = renderAssistantMessage([{ ...tool, state: 'input-available' }], {
      isStreaming: true,
      id: 'assistant-sequence'
    })

    rerender(
      <ChatMessage
        isStreaming
        message={{
          id: 'assistant-sequence',
          role: 'assistant',
          parts: [
            { ...tool, state: 'output-available', output: 'sequence' },
            { type: 'reasoning', text: 'Checking the next step.', state: 'streaming' }
          ]
        }}
      />
    )

    expect(
      screen.getByRole('button', { name: 'Bash printf sequence Output available' })
    ).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByTestId('agent-activity-event')).toHaveLength(1)
  })

  it('user receives streamed answer chunks when earlier tools settled, then settled tool inputs are not re-read', () => {
    let inputReads = 0
    const settledInput = { file_path: 'src/index.ts', old_string: 'before', new_string: 'after' }
    const settledTool: MicoUIMessage['parts'][number] = {
      type: 'dynamic-tool',
      toolCallId: 'settled-edit',
      toolName: 'Edit',
      state: 'output-available',
      get input() {
        inputReads += 1
        return settledInput
      },
      output: 'Updated src/index.ts.'
    }
    const { rerender } = render(
      <ChatMessage
        isStreaming
        message={{
          id: 'stream-settled-tools',
          role: 'assistant',
          parts: [settledTool, { type: 'text', text: 'First chunk' }]
        }}
      />
    )
    const readsAfterSettle = inputReads

    rerender(
      <ChatMessage
        isStreaming
        message={{
          id: 'stream-settled-tools',
          role: 'assistant',
          parts: [settledTool, { type: 'text', text: 'First chunk, second chunk' }]
        }}
      />
    )
    rerender(
      <ChatMessage
        isStreaming
        message={{
          id: 'stream-settled-tools',
          role: 'assistant',
          parts: [settledTool, { type: 'text', text: 'First chunk, second chunk, third chunk' }]
        }}
      />
    )

    // Reconciling checks part identity once, without re-rendering AgentActivityTimeline or ToolTrace.
    expect(inputReads).toBe(readsAfterSettle)
    expect(screen.getByTestId('answer-content')).toHaveTextContent(
      'First chunk, second chunk, third chunk'
    )
  })

  it('user reads assistant prose and a steering correction when rendered, then prose skips SVG ink and the correction stands apart', () => {
    const { container } = renderAssistantMessage([
      { type: 'text', text: 'First draft.' },
      {
        type: 'data-steering',
        data: {
          id: 'steer-1',
          sessionId: 'session-1',
          requestId: 'request-1',
          turnId: 'turn-1',
          turnOrdinal: 1,
          text: 'Keep it concise.',
          status: 'applied'
        }
      },
      { type: 'text', text: 'Concise reply.' }
    ])

    expect(container.querySelectorAll('[data-ink-host]')).toHaveLength(0)
    const correction = screen.getByRole('complementary', { name: 'Reply correction' })
    expect(correction).toHaveTextContent('Applied')
    expect(correction.querySelector('[data-slot="badge"]')).toBeNull()
    expect(correction).toHaveTextContent('Keep it concise.')
  })

  it('user sees an expired steering correction when a reply ends early, then a badge and short note explain it', () => {
    renderAssistantMessage([
      {
        type: 'data-steering',
        data: {
          id: 'steer-expired',
          sessionId: 'session-1',
          requestId: 'request-1',
          turnId: 'turn-1',
          turnOrdinal: 1,
          text: 'Focus on tests.',
          status: 'expired'
        }
      }
    ])

    const correction = screen.getByRole('complementary', { name: 'Reply correction' })
    expect(correction.querySelector('[data-slot="badge"]')).toHaveTextContent('Not applied')
    expect(correction).toHaveTextContent('Reply ended before this was applied.')
  })

  it('user reads labelled subagent exchanges when rendered, then headers use message-header slot and question tone', () => {
    const { container } = render(
      <>
        <ChatMessage
          isStreaming={false}
          label="Instruction"
          message={{ id: 'sub-user', role: 'user', parts: [{ type: 'text', text: 'Audit CSS' }] }}
        />
        <ChatMessage
          isStreaming={false}
          label="Question for parent"
          message={{
            id: 'sub-question',
            role: 'assistant',
            metadata: { completionState: 'complete' },
            parts: [{ type: 'text', text: 'Should we keep this token?' }]
          }}
        />
      </>
    )

    const headers = Array.from(container.querySelectorAll('[data-slot="message-header"]'))
    expect(headers).toHaveLength(2)
    expect(headers[0]).toHaveTextContent('Instruction')
    expect(headers[0]).toHaveClass('text-text-tertiary')
    expect(headers[1]).toHaveTextContent('Question for parent')
    expect(headers[1]).toHaveClass('text-brand-ink')
  })

  it('user copies an earlier message when moving pointer away, then the footer stays visible while confirmation is active', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const { container } = render(
      <ChatMessage
        isStreaming={false}
        showActions={false}
        message={{
          id: 'historical-reply',
          role: 'assistant',
          metadata: { completionState: 'complete' },
          parts: [{ type: 'text', text: 'Earlier settled answer.' }]
        }}
      />
    )

    const footer = container.querySelector('[data-slot="message-footer"]')
    expect(footer).toHaveClass('[@media(hover:hover)]:opacity-0')

    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(screen.getByRole('status')).toHaveTextContent('Copied')
    expect(footer).not.toHaveClass('[@media(hover:hover)]:opacity-0')
  })

  it('user disables markdown rendering when reading plain text, then assistant prose preserves measure and streaming caret', () => {
    let setMarkdown: ((enabled: boolean) => void) | undefined
    function PlainTextHarness(): React.JSX.Element {
      const { save } = useReadingEditor()
      setMarkdown = (enabled) => save({ markdown: enabled })
      return (
        <>
          <ChatMessage
            isStreaming
            message={{
              id: 'plain-assistant',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Plain text streaming answer' }]
            }}
          />
          <ChatMessage
            isStreaming={false}
            message={{
              id: 'plain-user',
              role: 'user',
              parts: [{ type: 'text', text: 'Plain user prompt' }]
            }}
          />
        </>
      )
    }

    const { container } = render(<PlainTextHarness />)
    try {
      act(() => {
        setMarkdown?.(false)
      })

      const blocks = Array.from(container.querySelectorAll('.mico-plaintext'))
      expect(blocks).toHaveLength(2)
      expect(blocks[0]).toHaveAttribute('data-streaming', 'true')
      expect(blocks[0]).toHaveClass('max-w-[min(100%,var(--chat-prose-measure,66ch))]')
      expect(blocks[1]).toHaveAttribute('data-streaming', 'false')
      expect(blocks[1]).toHaveClass('max-w-full')
    } finally {
      act(() => {
        setMarkdown?.(true)
      })
    }
  })
})
