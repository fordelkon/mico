import type { ToolPermissionData } from '@mico/coding-agent/contracts'
import type { ChatAPI } from '@shared/ipc/contracts'
import { render, screen } from '@testing-library/react'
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

  it('user edits a Bash command when choosing Edit & allow, then modify_and_allow sends the updated command', async () => {
    const user = userEvent.setup()
    const respond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue()

    render(<ToolPermissionCard permission={permission} isActive onRespond={respond} />)

    await user.click(screen.getByRole('button', { name: 'Edit & allow' }))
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

    await user.click(screen.getByRole('button', { name: 'Edit & allow' }))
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
})
