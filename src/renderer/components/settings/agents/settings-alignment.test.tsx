import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import { resetWorkspaceStoreForTests } from '@renderer/stores'
import { createProviderLibraryFixture, stubWindowApi } from '@renderer/test/window-api'
import type { DesktopApi, PreferencesAPI, TasksAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import { type Preferences, PreferencesSchema } from '@shared/ipc/schemas/preferences'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TasksSettings } from '../more/tasks-settings'
import { AgentsSettings } from './agents-settings'
import { PermissionsSettings } from './permissions-settings'

function createPreferencesFake(initial?: Partial<Preferences>) {
  let state = PreferencesSchema.parse({
    desktop: initial?.desktop ?? {},
    skills: initial?.skills ?? {},
    agents: initial?.agents ?? {},
    workspace: initial?.workspace ?? {}
  })
  const preferences: PreferencesAPI = {
    get: vi.fn<PreferencesAPI['get']>(async () => state),
    update: vi.fn<PreferencesAPI['update']>(async (patch) => {
      state = PreferencesSchema.parse({
        desktop: { ...state.desktop, ...patch.desktop },
        skills: { ...state.skills, ...patch.skills },
        agents: {
          ...state.agents,
          ...patch.agents,
          permissions: { ...state.agents.permissions, ...patch.agents?.permissions },
          sandbox: { ...state.agents.sandbox, ...patch.agents?.sandbox },
          mcp: { ...state.agents.mcp, ...patch.agents?.mcp },
          research: { ...state.agents.research, ...patch.agents?.research },
          harness: {
            ...state.agents.harness,
            ...patch.agents?.harness,
            verificationGate: {
              ...state.agents.harness.verificationGate,
              ...patch.agents?.harness?.verificationGate
            },
            reasoningSandwich: {
              ...state.agents.harness.reasoningSandwich,
              ...patch.agents?.harness?.reasoningSandwich
            },
            specCritic: {
              ...state.agents.harness.specCritic,
              ...patch.agents?.harness?.specCritic
            }
          }
        },
        workspace: { ...state.workspace, ...patch.workspace }
      })
      return state
    }),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => state),
    onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
  }
  return { preferences, getState: () => state }
}

describe('Settings alignment UI', () => {
  beforeEach(() => {
    resetWorkspaceStoreForTests()
  })
  it('user enables model approvals when configuring Permissions, then limits persist and reset restores manual review', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({
      preferences,
      systemSettings: {
        manage: async () => ({
          kind: 'about',
          version: '1',
          platform: 'win32',
          electron: '1',
          chrome: '1',
          node: '1',
          bashSandbox: 'none'
        })
      },
      providers: { getLibrary: async () => createProviderLibraryFixture() },
      windowControls: { onProviderDraftFlush: () => () => undefined }
    })
    render(
      <ProviderLibraryProvider>
        <PermissionsSettings />
      </ProviderLibraryProvider>
    )
    const toggle = await screen.findByRole('switch', { name: 'Let a model decide tool requests' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText(/may incur charges/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Approval model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    expect(getState().agents.permissions.autoClassify.enabled).toBe(false)
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Increase Consecutive denials' }))
    expect(getState().agents.permissions.autoClassify).toMatchObject({
      enabled: true,
      model: 'ollama:qwen3',
      maxConsecutiveDenials: 4
    })
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(getState().agents.permissions.autoClassify.enabled).toBe(false)
    expect(getState().agents.permissions.autoClassify.model).toBeUndefined()
  })

  it('user chooses a worker model when creating a research profile, then its model entry persists', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({
      preferences,
      providers: { getLibrary: async () => createProviderLibraryFixture() },
      windowControls: { onProviderDraftFlush: () => () => undefined }
    })
    render(
      <ProviderLibraryProvider>
        <AgentsSettings />
      </ProviderLibraryProvider>
    )
    await user.click(await screen.findByRole('button', { name: 'Add profile' }))
    await user.type(screen.getByLabelText('Name'), 'Scout')
    await user.type(screen.getByLabelText('Instructions'), 'Read docs')
    await user.click(screen.getByRole('button', { name: 'Research model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    await user.click(screen.getByRole('button', { name: 'Create profile' }))
    expect(getState().agents.research.roles[0]).toMatchObject({
      name: 'Scout',
      model: 'ollama:qwen3'
    })
  })

  it('user configures code checks and turn budgets when visiting Agents, then host preferences persist', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({ preferences })

    render(<AgentsSettings />)

    const verifyGate = await screen.findByRole('switch', {
      name: 'Verify before finishing'
    })
    expect(verifyGate).toBeChecked()

    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(screen.getByRole('heading', { level: 4, name: 'Phase thinking' })).toBeVisible()
    expect(screen.getByRole('heading', { level: 4, name: 'Verification tuning' })).toBeVisible()
    expect(screen.getByRole('heading', { level: 4, name: 'Second-pass reviewer' })).toBeVisible()
    expect(screen.getByRole('heading', { level: 4, name: 'Prompt & turn budgets' })).toBeVisible()
    const phaseThinking = await screen.findByRole('switch', { name: 'Adjust thinking by phase' })
    await user.click(phaseThinking)
    expect(getState().agents.harness.reasoningSandwich.enabled).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Increase Planning steps' }))
    await user.click(screen.getByRole('button', { name: 'Effort after failed checks' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }))
    await user.click(screen.getByRole('button', { name: 'Increase Test shortcut block limit' }))
    expect(getState().agents.harness.reasoningSandwich).toMatchObject({
      planningSteps: 2,
      escalationEffort: 'high'
    })
    expect(getState().agents.harness.verificationGate.maxAntiCheatBlocks).toBe(3)

    await user.click(screen.getByRole('button', { name: 'Bash' }))
    expect(getState().agents.excludeTools).toEqual(['Bash'])

    await user.click(screen.getByRole('button', { name: 'Reset advanced' }))
    expect(getState().agents.harness.reasoningSandwich.enabled).toBe(false)
    expect(getState().agents.excludeTools).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Increase Model steps per turn (steps)' }))
    expect(getState().agents.maxSteps).toBe(20)
  })

  it('user configures sandbox and safe allowlist when visiting Permissions, then live status and settings update', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    const systemSettings: DesktopApi['systemSettings'] = {
      manage: vi.fn<DesktopApi['systemSettings']['manage']>(async () => ({
        kind: 'about',
        version: '0.1.0',
        platform: 'darwin',
        electron: '35.0.0',
        chrome: '134.0.0',
        node: '22.0.0',
        bashSandbox: 'seatbelt'
      }))
    }
    stubWindowApi({ preferences, systemSettings })

    render(<PermissionsSettings />)

    const autoAllow = await screen.findByRole('switch', {
      name: 'Auto-allow safe read and test commands'
    })
    expect(await screen.findByText('macOS Seatbelt')).toBeVisible()
    expect(screen.queryByText('Seatbelt active')).not.toBeInTheDocument()
    expect(screen.queryByText('Sandbox unavailable')).not.toBeInTheDocument()
    await user.click(autoAllow)
    expect(getState().agents.permissions.autoAllowSafeCommands).toBe(true)

    const denyNet = screen.getByRole('switch', { name: 'Block network in sandbox' })
    await user.click(denyNet)
    expect(getState().agents.sandbox.denyNetwork).toBe(true)

    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    const pathInput = screen.getByPlaceholderText('~/.ssh or /path/to/secrets')
    await user.type(pathInput, '~/.aws')
    await user.click(screen.getByRole('button', { name: 'Add path' }))
    expect(getState().agents.sandbox.deniedReadPaths).toEqual(['~/.aws'])

    const timeoutInput = screen.getByRole('spinbutton', { name: 'Default shell timeout (seconds)' })
    expect(timeoutInput).toHaveValue(String(getState().agents.bashTimeoutSeconds))
    const initialTimeout = getState().agents.bashTimeoutSeconds
    await user.click(
      screen.getByRole('button', { name: 'Increase Default shell timeout (seconds)' })
    )
    expect(getState().agents.bashTimeoutSeconds).toBe(initialTimeout + 5)
    expect(timeoutInput).toHaveValue(String(initialTimeout + 5))
    expect(screen.getByRole('button', { name: 'Restore defaults' })).toBeEnabled()
  })

  it('user blurs extra system instructions when editing Agents, then the dirty draft auto-saves', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({ preferences })

    render(<AgentsSettings />)

    await screen.findByRole('switch', { name: 'Verify before finishing' })
    await user.click(screen.getByRole('button', { name: /Advanced/ }))

    const extraInstructions = screen.getByLabelText('Extra system instructions')
    await user.type(extraInstructions, 'Always explain trade-offs.')
    await user.tab()

    expect(getState().agents.appendSystemPrompt).toBe('Always explain trade-offs.')
    expect(await screen.findByText('Instructions saved.')).toBeVisible()
  })

  it('user triggers a host scheduled task when viewing Tasks settings, then run-now and Open chat work', async () => {
    const user = userEvent.setup()
    const task: ScheduledTaskView = {
      id: '00000000-0000-4000-8000-000000000042',
      title: 'Nightly audit',
      prompt: 'Check dependencies',
      cadence: 'daily',
      time: '09:00',
      dayOfWeek: 1,
      projectId: null,
      notes: '',
      mode: 'run-readonly',
      enabled: true,
      createdAt: 1000,
      updatedAt: 1000,
      lastRunAt: 2000,
      lastRunStatus: 'completed',
      lastSessionId: 'session-audit-1',
      lastError: null,
      nextRunAt: Date.now() + 3_600_000
    }
    const tasksManage = vi.fn<TasksAPI['manage']>(async () => ({ tasks: [task] }))
    const workspacesList = vi.fn<WorkspacesAPI['list']>(async () => [
      { id: 'default', name: 'Default', rootPath: '/ws', isDefault: true, available: true }
    ])
    const onOpenSession = vi.fn<(sessionId: string) => void>()

    stubWindowApi({
      tasks: { manage: tasksManage, onTriggered: () => () => undefined },
      workspaces: { list: workspacesList }
    })

    render(<TasksSettings onOpenSession={onOpenSession} />)

    expect(await screen.findByText('Nightly audit')).toBeVisible()
    expect(screen.getByText('Read-only background')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Run now' }))
    expect(tasksManage).toHaveBeenCalledWith({ action: 'run-now', id: task.id })

    await user.click(screen.getByRole('button', { name: 'Open chat' }))
    expect(onOpenSession).toHaveBeenCalledWith('session-audit-1')

    tasksManage.mockResolvedValueOnce({
      tasks: [{ ...task, lastRunStatus: 'skipped', lastSessionId: null }]
    })
    await user.click(screen.getByRole('button', { name: 'Run now' }))
    expect(await screen.findByText(/Skipped “Nightly audit”/)).toBeVisible()
    expect(screen.queryByText(/Ran “Nightly audit”/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New task' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Run read-only in background' }))
    expect(within(dialog).getByText(/built-in read-only tools only/i)).toBeVisible()
    expect(within(dialog).getByText('Default workspace')).toBeVisible()
  })
})
