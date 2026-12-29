import type { ToolPermissionData } from '@mico/protocol'
import type { ChatAPI } from '@shared/ipc/contracts'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ToolPermissionCard } from './tool-permission-card'

const permission: ToolPermissionData = {
  approvalId: '00000000-0000-4000-8000-000000000001',
  toolCallId: 'bash-1',
  toolName: 'Bash',
  cwd: '/workspace',
  input: { command: 'echo first\necho second' },
  reason: 'This command runs on your computer without a sandbox.',
  state: 'pending'
}

describe('tool permission card', () => {
  it('user reviews two approvals when pressing a shortcut, then only the focused request can be answered', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const second = {
      ...permission,
      approvalId: '00000000-0000-4000-8000-000000000002',
      toolCallId: 'bash-2'
    }
    render(
      <>
        <ToolPermissionCard permission={permission} isActive onRespond={respond} />
        <ToolPermissionCard permission={second} isActive onRespond={respond} />
      </>
    )

    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(respond).not.toHaveBeenCalled()
    const deny = screen.getAllByRole('button', { name: 'Deny' })[1]
    deny.focus()
    fireEvent.keyDown(deny, { key: 'Escape' })
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      approvalId: second.approvalId,
      decision: 'deny'
    })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(respond).toHaveBeenCalledOnce()
  })

  it('user reviews a proposed memory when it spans projects, then scope, quote, exceptions and evidence precede approval', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    render(
      <ToolPermissionCard
        isActive
        permission={{
          ...permission,
          toolName: 'RememberMemory',
          input: {
            scope: 'user',
            key: 'tooling',
            summary: 'Use pnpm',
            content: 'Install with pnpm.',
            category: 'user',
            sourceQuote: 'I prefer pnpm.',
            verificationState: 'verified',
            conditions: ['Workspace tools'],
            exceptions: ['Legacy apps'],
            evidencePaths: ['README.md'],
            expectedRevision: 2,
            pinned: true
          }
        }}
        onRespond={respond}
      />
    )
    const preview = screen.getByLabelText('Proposed memory')
    expect(preview).toHaveTextContent('All workspaces')
    expect(preview).toHaveTextContent('tooling')
    expect(preview).toHaveTextContent('Install with pnpm.')
    expect(preview).toHaveTextContent('I prefer pnpm.')
    expect(preview).toHaveTextContent('Proposed status')
    expect(preview).toHaveTextContent('verified')
    expect(preview).toHaveTextContent('Workspace tools')
    expect(preview).toHaveTextContent('Legacy apps')
    expect(preview).toHaveTextContent('README.md')
    expect(preview).toHaveTextContent('Version 2')
    expect(screen.queryByLabelText('Proposed file content')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(respond).toHaveBeenCalledWith({ approvalId: permission.approvalId, decision: 'deny' })
  })

  it('user reviews an edit when the provider used aliases and a JSON hunk, then the preview shows both edits and the expected hash', () => {
    render(
      <ToolPermissionCard
        isActive
        permission={{
          ...permission,
          toolName: 'Edit',
          input: {
            path: 'src/a.ts',
            oldText: 'first',
            new_text: 'one',
            expected_hash: 'abcdef0123456789',
            additional_edits: JSON.stringify({
              old_text: 'second',
              newText: 'two',
              replace_all: true
            })
          }
        }}
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )
    const preview = screen.getByLabelText('Proposed edit')
    expect(preview).toHaveTextContent('-first')
    expect(preview).toHaveTextContent('+one')
    expect(preview).toHaveTextContent('-second')
    expect(preview).toHaveTextContent('+two')
    expect(preview).toHaveTextContent('Replace all occurrences')
    expect(screen.getByLabelText('Approval details')).toHaveTextContent('src/a.ts')
    expect(screen.getByLabelText('Approval details')).toHaveTextContent('abcdef0123456789')
  })
  it('user reviews a multi-part edit when one replacement is global, then every change and its scope are visible', () => {
    render(
      <ToolPermissionCard
        permission={{
          ...permission,
          toolName: 'Edit',
          input: {
            file_path: 'index.ts',
            old_string: 'first',
            new_string: 'one',
            additional_edits: [{ old_string: 'last', new_string: 'end', replace_all: true }]
          }
        }}
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )
    const preview = screen.getByLabelText('Proposed edit')
    expect(preview).toHaveTextContent('Proposed change 2')
    expect(preview).toHaveTextContent('-last')
    expect(preview).toHaveTextContent('+end')
    expect(preview).toHaveTextContent('Replace all occurrences')
    expect(preview).toHaveTextContent('Replace once')
  })

  it('user gives a reason when denying a request, then the agent receives the feedback', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    render(<ToolPermissionCard permission={permission} isActive onRespond={respond} />)
    await user.click(screen.getByText('Add denial note'))
    await user.type(
      screen.getByRole('textbox', { name: 'Reason for denying' }),
      'Use the existing build'
    )
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(respond).toHaveBeenCalledWith({
      approvalId: permission.approvalId,
      decision: 'deny',
      feedback: 'Use the existing build'
    })
  })

  it.each(['Allow once', 'Deny'] as const)(
    'user chooses %s when reviewing a command, then the exact pending approval is answered',
    async (choice) => {
      const user = userEvent.setup()
      const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
      render(<ToolPermissionCard permission={permission} isActive onRespond={respond} />)
      expect(screen.getByLabelText('Command')).toHaveTextContent('echo first echo second')
      expect(screen.getByText('/workspace')).toBeVisible()
      await user.click(screen.getByRole('button', { name: choice }))
      expect(respond).toHaveBeenCalledWith({
        approvalId: permission.approvalId,
        decision: choice === 'Allow once' ? 'allow' : 'deny'
      })
      expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
    }
  )

  it('user views a stopped approval when the turn is inactive, then no decision controls remain', () => {
    render(
      <ToolPermissionCard
        permission={permission}
        isActive={false}
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText('Approval cancelled')).toBeVisible()
  })

  it('user encounters an approval error when submitting, then the pending controls remain retryable', async () => {
    const user = userEvent.setup()
    render(
      <ToolPermissionCard
        permission={permission}
        isActive
        onRespond={vi
          .fn<ChatAPI['respondToPermission']>()
          .mockRejectedValue(new Error('Disconnected.'))}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Allow once' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Disconnected.')
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeEnabled()
  })

  it('user reviews a pending edit approval when old and new strings differ, then sees a readable diff preview', () => {
    const editPermission: ToolPermissionData = {
      approvalId: '00000000-0000-4000-8000-000000000009',
      toolCallId: 'edit-1',
      toolName: 'Edit',
      cwd: '/workspace',
      input: {
        file_path: 'src/app.ts',
        old_string: 'const mode = "draft"\nconst ready = false',
        new_string: 'const mode = "draft"\nconst ready = true'
      },
      reason: 'This file edit modifies your workspace.',
      state: 'pending'
    }

    render(
      <ToolPermissionCard
        permission={editPermission}
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )

    const diff = screen.getByLabelText('Proposed edit')
    expect(diff).toHaveTextContent('Proposed change 1')
    expect(diff).toHaveTextContent('+1')
    expect(diff).toHaveTextContent('-1')
    expect(diff).toHaveTextContent('-const ready = false')
    expect(diff).toHaveTextContent('+const ready = true')
    expect(screen.queryByLabelText('Tool arguments')).not.toBeInTheDocument()
  })

  it('user reviews an MCP approval slip when a server call awaits consent, then server metadata and controls remain clear', () => {
    const mcpPermission: ToolPermissionData = {
      approvalId: '00000000-0000-4000-8000-000000000010',
      toolCallId: 'mcp-1',
      toolName: 'CallMcpTool',
      cwd: '/workspace',
      input: {
        serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
        tool: 'lookup',
        arguments: { build: 42 }
      },
      mcp: {
        serverId: '34710ed7-1966-47ad-9c03-7971e2c26817',
        serverName: 'Build service',
        target: 'https://builds.example.internal/mcp'
      },
      reason: 'This tool sends arguments to an external MCP server.',
      state: 'pending'
    }

    render(
      <ToolPermissionCard
        permission={mcpPermission}
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )

    expect(screen.getByRole('group', { name: 'Approval for CallMcpTool' })).toBeVisible()
    expect(screen.getByText('Build service')).toBeVisible()
    expect(screen.getByText('https://builds.example.internal/mcp')).toBeVisible()
    expect(screen.getByLabelText('Tool arguments')).toHaveTextContent('"build": 42')
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible()
  })

  it('user clicks Allow in session when a narrow rule is suggested, then allow_session_rule is submitted', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const scopedPermission: ToolPermissionData = {
      ...permission,
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'pnpm test',
        label: 'Allow "pnpm test" commands in this workspace'
      }
    }

    render(<ToolPermissionCard permission={scopedPermission} isActive onRespond={respond} />)

    expect(screen.getByText('Allow "pnpm test" commands in this workspace')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Allow in session' })).not.toHaveAttribute('title')
    await user.click(screen.getByRole('button', { name: 'Allow in session' }))
    expect(respond).toHaveBeenCalledWith({
      approvalId: scopedPermission.approvalId,
      decision: 'allow_session_rule',
      sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
    })
  })

  it('user reviews a rule when a worker asks, then can allow it for this run only', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const workerPermission: ToolPermissionData = {
      ...permission,
      input: { command: 'pnpm test' },
      sourceSubagent: { subagentRunId: 'run-a', workerId: 'worker-a', role: 'coder' },
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'pnpm test',
        label: 'Allow "pnpm test" commands in this workspace'
      }
    }

    render(<ToolPermissionCard permission={workerPermission} isActive onRespond={respond} />)

    expect(screen.getByText(/"pnpm test" commands.*this worker run only/i)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Allow in session' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Allow for this worker' }))
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      approvalId: workerPermission.approvalId,
      decision: 'allow_session_rule',
      sessionRule: { scope: 'bash_prefix', value: 'pnpm test' }
    })
  })

  it('user reviews a queued approval when more requests wait, then queue position shows without default badges', () => {
    render(
      <ToolPermissionCard
        permission={permission}
        pendingPosition="1 of 2"
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )

    expect(screen.getByText('1 of 2')).toBeVisible()
    expect(screen.queryByText('Approval required')).not.toBeInTheDocument()
    expect(screen.queryByText('High risk')).not.toBeInTheDocument()
  })

  it('user reviews a dangerous command when prompted, then Allow in session is never offered', () => {
    const dangerousPermission: ToolPermissionData = {
      ...permission,
      input: { command: 'rm -rf .git' },
      intent: 'dangerous',
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'rm',
        label: 'Should never appear'
      }
    }

    render(
      <ToolPermissionCard
        permission={dangerousPermission}
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )

    expect(screen.queryByRole('button', { name: 'Allow in session' })).not.toBeInTheDocument()
    expect(screen.getByText('High risk')).toBeVisible()
  })

  it('user edits a Bash command when choosing Edit, then modify_and_allow sends the updated command', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()

    render(<ToolPermissionCard permission={permission} isActive onRespond={respond} />)

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByLabelText('Edit command')
    await user.clear(editor)
    await user.type(editor, 'echo safe-only')
    await user.click(screen.getByRole('button', { name: 'Apply & allow' }))

    expect(respond).toHaveBeenCalledWith({
      approvalId: permission.approvalId,
      decision: 'modify_and_allow',
      modifiedInput: { command: 'echo safe-only' }
    })
  })

  it('user edits JSON tool arguments when allowEditInput is enabled, then invalid JSON warns and valid JSON submits', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const writePermission: ToolPermissionData = {
      approvalId: '00000000-0000-4000-8000-000000000022',
      toolCallId: 'write-1',
      toolName: 'Write',
      cwd: '/workspace',
      input: { file_path: 'notes.txt', content: 'draft' },
      reason: 'This operation changes workspace files.',
      allowEditInput: true,
      state: 'pending'
    }

    render(<ToolPermissionCard permission={writePermission} isActive onRespond={respond} />)

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByLabelText('Edit tool arguments')
    await user.clear(editor)
    await user.type(editor, '{{invalid json')
    await user.click(screen.getByRole('button', { name: 'Apply & allow' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid JSON')
    expect(respond).not.toHaveBeenCalled()

    await user.clear(editor)
    await user.paste('{"file_path":"revised.txt","content":"final"}')
    await user.click(screen.getByRole('button', { name: 'Apply & allow' }))

    expect(respond).toHaveBeenCalledWith({
      approvalId: writePermission.approvalId,
      decision: 'modify_and_allow',
      modifiedInput: { file_path: 'revised.txt', content: 'final' }
    })
  })

  it('user uses keyboard shortcuts when reviewing a safe command, then Enter allows, Escape denies, A allows session, and E edits', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const scopedPermission: ToolPermissionData = {
      ...permission,
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'echo',
        label: 'Allow "echo" commands in this workspace'
      }
    }

    const { unmount } = render(
      <ToolPermissionCard permission={scopedPermission} isActive onRespond={respond} />
    )
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(respond).toHaveBeenLastCalledWith({
      approvalId: scopedPermission.approvalId,
      decision: 'allow'
    })
    unmount()

    const denyRespond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const { unmount: unmountDeny } = render(
      <ToolPermissionCard permission={scopedPermission} isActive onRespond={denyRespond} />
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(denyRespond).toHaveBeenLastCalledWith({
      approvalId: scopedPermission.approvalId,
      decision: 'deny'
    })
    unmountDeny()

    const sessionRespond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const { unmount: unmountSession } = render(
      <ToolPermissionCard permission={scopedPermission} isActive onRespond={sessionRespond} />
    )
    fireEvent.keyDown(window, { key: 'a' })
    expect(sessionRespond).toHaveBeenLastCalledWith({
      approvalId: scopedPermission.approvalId,
      decision: 'allow_session_rule',
      sessionRule: { scope: 'bash_prefix', value: 'echo' }
    })
    unmountSession()

    render(
      <ToolPermissionCard
        permission={scopedPermission}
        isActive
        onRespond={vi.fn<ChatAPI['respondToPermission']>()}
      />
    )
    fireEvent.keyDown(window, { key: 'e' })
    const editor = screen.getByLabelText('Edit command')
    expect(editor).toBeVisible()
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.queryByLabelText('Edit command')).not.toBeInTheDocument()
  })

  it('user presses plain Enter when reviewing a dangerous command, then it waits for modified Enter and styles Allow destructively', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const dangerousPermission: ToolPermissionData = {
      ...permission,
      input: { command: 'rm -rf dist' },
      intent: 'dangerous'
    }

    render(<ToolPermissionCard permission={dangerousPermission} isActive onRespond={respond} />)

    const allowButton = screen.getByRole('button', { name: 'Allow once' })
    expect(allowButton).toHaveAttribute('data-variant', 'destructive')

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(respond).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    expect(respond).toHaveBeenCalledWith({
      approvalId: dangerousPermission.approvalId,
      decision: 'allow'
    })
  })

  it('user types in an input when an approval card is active, then approval keyboard shortcuts are ignored', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    render(
      <>
        <textarea aria-label="Message" />
        <ToolPermissionCard permission={permission} isActive onRespond={respond} />
      </>
    )

    const textarea = screen.getByRole('textbox', { name: 'Message' })
    textarea.focus()
    fireEvent.keyDown(textarea, { key: 'Enter' })
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(respond).not.toHaveBeenCalled()
  })

  it('user approves with a suggested grant when offered, then allow_grant includes scope, matcher, and schema digest', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const digest = 'a'.repeat(64)
    const grantPermission: ToolPermissionData = {
      ...permission,
      suggestedGrant: {
        scope: 'workspace',
        matcherKind: 'mcp_tool',
        matcherValue: 'server-1:deploy',
        label: 'Allow "deploy" in this workspace',
        schemaDigest: digest
      },
      suggestedSessionRule: {
        scope: 'mcp_tool',
        value: 'server-1:deploy',
        label: 'Legacy session rule'
      }
    }

    render(<ToolPermissionCard permission={grantPermission} isActive onRespond={respond} />)

    expect(screen.getByText('Allow "deploy" in this workspace')).toBeVisible()
    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'Enter', repeat: true })
    expect(respond).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Allow in workspace' }))

    expect(respond).toHaveBeenCalledWith({
      approvalId: grantPermission.approvalId,
      decision: 'allow_grant',
      grant: {
        scope: 'workspace',
        matcherKind: 'mcp_tool',
        matcherValue: 'server-1:deploy',
        schemaDigest: digest
      }
    })
  })

  it('user reviews an Auto Mode escalated card when containment and worker origin are attached, then badges, rationale, and jump action appear', async () => {
    const user = userEvent.setup()
    const onJumpToWorker = vi.fn<() => void>()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const escalatedPermission: ToolPermissionData = {
      ...permission,
      approvalMode: 'turbo',
      sandboxMode: 'workspace-write',
      containment: {
        backend: 'seatbelt',
        active: true,
        networkPolicy: 'deny'
      },
      classifierVerdict: {
        decision: 'escalate',
        rationale: 'Command touches release artifacts.'
      }
    }

    const { rerender } = render(
      <ToolPermissionCard
        enableGlobalShortcuts={false}
        isActive
        onRespond={respond}
        originContext={{
          workerLabel: 'Worker 2',
          role: 'coder',
          onJumpToWorker
        }}
        permission={escalatedPermission}
      />
    )

    expect(screen.getByText('Sandboxed')).toBeVisible()
    expect(screen.getByText('Workspace · macOS Seatbelt · Network blocked')).toBeVisible()
    expect(screen.getByText('Turbo')).toBeVisible()
    expect(screen.getByText('Model review')).toBeVisible()
    expect(screen.getByRole('note')).toHaveTextContent('Command touches release artifacts.')
    expect(screen.getByText('Worker 2')).toBeVisible()
    expect(screen.getByText('coder')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'View worker' }))
    expect(onJumpToWorker).toHaveBeenCalledOnce()

    // Global keyboard shortcuts stay disabled when embedded in multi-card approval strips.
    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(respond).not.toHaveBeenCalled()

    rerender(
      <ToolPermissionCard
        isActive
        onRespond={respond}
        permission={{
          ...escalatedPermission,
          containment: { backend: 'none', active: false, networkPolicy: 'deny' }
        }}
      />
    )
    expect(screen.getByText('Unsandboxed')).toBeVisible()
    expect(screen.getByText('Workspace · No network isolation')).toBeVisible()
    expect(screen.queryByText(/Network blocked/)).not.toBeInTheDocument()
  })

  it('user inspects approval details when content does not overflow, then the region stays out of tab order until overflowing', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const { rerender } = render(
      <ToolPermissionCard permission={permission} isActive onRespond={respond} />
    )

    const details = screen.getByRole('region', { name: 'Approval details' })
    expect(details).not.toHaveAttribute('tabindex')

    Object.defineProperty(details, 'scrollHeight', { configurable: true, value: 420 })
    Object.defineProperty(details, 'clientHeight', { configurable: true, value: 200 })

    rerender(
      <ToolPermissionCard
        permission={{ ...permission, reason: 'Updated reason triggering re-measurement' }}
        isActive
        onRespond={respond}
      />
    )
    expect(details).toHaveAttribute('tabindex', '0')
  })

  it('user reviews a sandboxed Git commit when prompted, then Sandboxed, the scoped reason, and git commit grant appear', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const heredocCommit = [
      "git commit -m \"$(cat <<'EOF'",
      'feat(sandbox): allow scoped git writes',
      '',
      'Keep .git/hooks write-locked.',
      'EOF',
      ')"'
    ].join('\n')
    const gitMetadataPermission: ToolPermissionData = {
      ...permission,
      approvalId: '00000000-0000-4000-8000-000000000031',
      toolCallId: 'git-commit-1',
      input: { command: heredocCommit },
      intent: 'standard',
      approvalMode: 'ask',
      sandboxMode: 'workspace-write',
      containment: {
        backend: 'seatbelt',
        active: true,
        networkPolicy: 'deny'
      },
      reason:
        'Runs in the macOS Seatbelt sandbox. Unlocks scoped repository Git metadata (.git/index, objects, refs, HEAD, logs) while keeping .git/hooks and .git/config write-locked.',
      suggestedGrant: {
        scope: 'session',
        matcherKind: 'bash_prefix',
        matcherValue: 'git commit',
        label: 'Allow "git commit" commands in this workspace'
      },
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'git commit',
        label: 'Allow "git commit" commands in this workspace'
      }
    }

    render(<ToolPermissionCard permission={gitMetadataPermission} isActive onRespond={respond} />)

    expect(screen.getByText('Sandboxed')).toBeVisible()
    expect(screen.queryByText('Unsandboxed')).not.toBeInTheDocument()
    expect(screen.queryByText('High risk')).not.toBeInTheDocument()
    expect(screen.getByText('Workspace · macOS Seatbelt · Network blocked')).toBeVisible()
    expect(screen.getByText(/scoped repository Git metadata/i)).toBeVisible()
    expect(screen.getByText(/\.git\/hooks and \.git\/config write-locked/i)).toBeVisible()
    expect(screen.getByLabelText('Command')).toHaveTextContent("git commit -m \"$(cat <<'EOF'")
    expect(screen.getByText('Allow "git commit" commands in this workspace')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Allow once' })).toHaveAttribute(
      'data-variant',
      'default'
    )

    await user.click(screen.getByRole('button', { name: 'Allow in session' }))
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      approvalId: gitMetadataPermission.approvalId,
      decision: 'allow_grant',
      grant: {
        scope: 'session',
        matcherKind: 'bash_prefix',
        matcherValue: 'git commit'
      }
    })
  })

  it('user reviews config or remote Git commands when prompted, then warnings show without session shortcuts', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const configPermission: ToolPermissionData = {
      ...permission,
      approvalId: '00000000-0000-4000-8000-000000000032',
      toolCallId: 'git-config-1',
      input: { command: 'git checkout -b feat/scoped-git' },
      intent: 'standard',
      approvalMode: 'turbo',
      sandboxMode: 'workspace-write',
      containment: {
        backend: 'bwrap',
        active: true,
        networkPolicy: 'deny'
      },
      reason:
        'Runs in the Linux bubblewrap sandbox. Modifies repository Git configuration (.git/config) while keeping .git/hooks write-locked; requires per-call approval.'
    }

    const { rerender } = render(
      <ToolPermissionCard permission={configPermission} isActive onRespond={respond} />
    )

    expect(screen.getByText('Sandboxed')).toBeVisible()
    expect(screen.getByText('Workspace · Linux bubblewrap · Network blocked')).toBeVisible()
    expect(screen.getByText('Turbo')).toBeVisible()
    expect(
      screen.getByText(/Modifies repository Git configuration \(\.git\/config\)/i)
    ).toBeVisible()
    expect(screen.getByText(/requires per-call approval/i)).toBeVisible()
    expect(screen.queryByRole('button', { name: /Allow in/i })).not.toBeInTheDocument()

    const remotePermission: ToolPermissionData = {
      ...permission,
      approvalId: '00000000-0000-4000-8000-000000000033',
      toolCallId: 'git-push-1',
      input: { command: 'git push origin feat/scoped-git' },
      intent: 'standard',
      approvalMode: 'auto',
      sandboxMode: 'workspace-write',
      containment: {
        backend: 'seatbelt',
        active: true,
        networkPolicy: 'allowlist-proxy'
      },
      reason:
        'Runs in the macOS Seatbelt sandbox. Contacts a remote Git repository subject to sandbox network and credential isolation; requires per-call approval.'
    }

    rerender(<ToolPermissionCard permission={remotePermission} isActive onRespond={respond} />)

    expect(screen.getByText('Sandboxed')).toBeVisible()
    expect(screen.getByText('Workspace · macOS Seatbelt · Network allowlist only')).toBeVisible()
    expect(screen.getByText(/Contacts a remote Git repository/i)).toBeVisible()
    expect(screen.queryByRole('button', { name: /Allow in/i })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Allow once' }))
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      approvalId: remotePermission.approvalId,
      decision: 'allow'
    })
  })

  it('user reviews a Git config hijack when prompted, then High risk styling and modified-Enter apply', () => {
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()
    const hijackPermission: ToolPermissionData = {
      ...permission,
      approvalId: '00000000-0000-4000-8000-000000000034',
      toolCallId: 'git-hijack-1',
      input: { command: 'git config core.hooksPath /tmp/evil-hooks' },
      intent: 'dangerous',
      approvalMode: 'ask',
      sandboxMode: 'workspace-write',
      containment: {
        backend: 'seatbelt',
        active: true,
        networkPolicy: 'deny'
      },
      reason:
        'Runs in the macOS Seatbelt sandbox. Modifies execution-hijacking Git configuration key core.hooksPath via git config.',
      suggestedSessionRule: {
        scope: 'bash_prefix',
        value: 'git config',
        label: 'Allow "git config" commands in this workspace'
      }
    }

    render(<ToolPermissionCard permission={hijackPermission} isActive onRespond={respond} />)

    expect(screen.getByText('Sandboxed')).toBeVisible()
    expect(screen.getByText('High risk')).toBeVisible()
    expect(
      screen.getByText(/execution-hijacking Git configuration key core\.hooksPath/i)
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Allow in session' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow once' })).toHaveAttribute(
      'data-variant',
      'destructive'
    )

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(respond).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      approvalId: hijackPermission.approvalId,
      decision: 'allow'
    })
  })
})
