import type { ApprovalGrant } from '@mico/protocol'
import { ProviderLibraryProvider } from '@renderer/components/providers/provider-library'
import { resetApprovalGrantsStoreForTests, resetWorkspaceStoreForTests } from '@renderer/stores'
import { createProviderLibraryFixture, stubWindowApi } from '@renderer/test/window-api'
import type {
  ApprovalsAPI,
  DesktopApi,
  PreferencesAPI,
  TasksAPI,
  WorkspacesAPI
} from '@shared/ipc/contracts'
import { type Preferences, PreferencesSchema } from '@shared/ipc/schemas/preferences'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
          permissions: {
            ...state.agents.permissions,
            ...patch.agents?.permissions,
            autoClassify: patch.agents?.permissions?.autoClassify
              ? {
                  ...state.agents.permissions.autoClassify,
                  ...patch.agents.permissions.autoClassify,
                  rules: patch.agents.permissions.autoClassify.rules
                    ? {
                        ...state.agents.permissions.autoClassify.rules,
                        ...patch.agents.permissions.autoClassify.rules
                      }
                    : state.agents.permissions.autoClassify.rules
                }
              : state.agents.permissions.autoClassify
          },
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
    resetApprovalGrantsStoreForTests()
  })

  afterEach(() => {
    resetApprovalGrantsStoreForTests()
  })

  it('user changes review models and rules when configuring Auto, then limits persist and reset restores defaults', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({
      preferences,
      approvals: {
        listGrants: vi.fn<ApprovalsAPI['listGrants']>().mockResolvedValue([]),
        revokeGrant: vi.fn<ApprovalsAPI['revokeGrant']>().mockResolvedValue({ revoked: true }),
        revokeAllGrants: vi
          .fn<ApprovalsAPI['revokeAllGrants']>()
          .mockResolvedValue({ revokedCount: 0 }),
        onGrantsChanged: () => () => undefined
      },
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
    const reviewDetails = await screen.findByRole('button', { name: /Models, rules and limits/ })
    expect(reviewDetails).toHaveAttribute('aria-expanded', 'false')
    await user.click(reviewDetails)
    expect(screen.getByText(/may incur charges/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Approval model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    await user.click(screen.getByRole('button', { name: 'Fast review model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    await user.click(screen.getByRole('button', { name: 'Increase Consecutive denials' }))

    await user.type(screen.getByLabelText('Allow rules'), 'Allow pnpm vitest')
    await user.click(screen.getByRole('button', { name: 'Add Allow rules' }))
    await user.type(screen.getByLabelText('Block rules'), 'Never push to main')
    await user.click(screen.getByRole('button', { name: 'Add Block rules' }))
    await user.click(reviewDetails)
    expect(screen.queryByRole('button', { name: 'Approval model' })).not.toBeInTheDocument()
    expect(getState().agents.permissions.autoClassify).toMatchObject({
      model: 'ollama:qwen3',
      stage1Model: 'ollama:qwen3',
      maxConsecutiveDenials: 4,
      rules: {
        environment: [],
        allow: ['Allow pnpm vitest'],
        softDeny: [],
        hardDeny: ['Never push to main']
      }
    })
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(getState().agents.permissions.autoClassify.model).toBeUndefined()
    expect(getState().agents.permissions.autoClassify.stage1Model).toBeUndefined()
    expect(getState().agents.permissions.autoClassify.rules.allow).toEqual([])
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

  it('user switches Code Mode loadout between Hybrid, Code-only, and Off when visiting Agents, then preference persists', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({ preferences })

    render(<AgentsSettings />)

    const codeModeGroup = await screen.findByRole('group', { name: 'Code Mode' })
    expect(within(codeModeGroup).getByRole('button', { name: 'Hybrid' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(
      screen.queryByRole('switch', { name: 'Run JavaScript in QuickJS' })
    ).not.toBeInTheDocument()
    expect(getState().agents.codeMode).toBe('hybrid')

    await user.click(within(codeModeGroup).getByRole('button', { name: 'Code-only' }))
    expect(getState().agents.codeMode).toBe('code-only')

    await user.click(within(codeModeGroup).getByRole('button', { name: 'Off' }))
    expect(getState().agents.codeMode).toBe('off')
  })

  it('user restricts tool access to read-only when visiting Agents, then Code Mode loadout controls are disabled', async () => {
    const { preferences } = createPreferencesFake({
      agents: PreferencesSchema.parse({
        desktop: {},
        skills: {},
        agents: { toolAccess: 'read-only' },
        workspace: {}
      }).agents
    })
    stubWindowApi({ preferences })

    render(<AgentsSettings />)

    const codeModeGroup = await screen.findByRole('group', { name: 'Code Mode' })
    for (const label of ['Off', 'Hybrid', 'Code-only']) {
      expect(within(codeModeGroup).getByRole('button', { name: label })).toBeDisabled()
    }
  })

  it('user configures sandbox, network allowlist, defaults, and safe allowlist when visiting Permissions, then live status and settings update', async () => {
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
    stubWindowApi({
      preferences,
      systemSettings,
      approvals: {
        listGrants: vi.fn<ApprovalsAPI['listGrants']>().mockResolvedValue([]),
        revokeGrant: vi.fn<ApprovalsAPI['revokeGrant']>().mockResolvedValue({ revoked: true }),
        revokeAllGrants: vi
          .fn<ApprovalsAPI['revokeAllGrants']>()
          .mockResolvedValue({ revokedCount: 0 }),
        onGrantsChanged: () => () => undefined
      }
    })

    render(<PermissionsSettings />)

    const autoAllow = await screen.findByRole('switch', {
      name: 'Skip prompts for routine checks'
    })
    expect(autoAllow).toBeChecked()
    expect(await screen.findByText('macOS Seatbelt')).toBeVisible()
    expect(screen.queryByText('Seatbelt active')).not.toBeInTheDocument()
    expect(screen.queryByText('Sandbox unavailable')).not.toBeInTheDocument()
    await user.click(autoAllow)
    expect(getState().agents.permissions.autoAllowSafeCommands).toBe(false)

    const defaultSandboxGroup = screen.getByRole('group', { name: 'Default sandbox mode' })
    await user.click(within(defaultSandboxGroup).getByRole('button', { name: 'Read-only' }))
    const defaultApprovalGroup = screen.getByRole('group', { name: 'Default approval mode' })
    await user.click(within(defaultApprovalGroup).getByRole('button', { name: 'Turbo' }))
    expect(getState().agents.defaultApprovalMode).toBe('turbo')
    expect(screen.getByText(/Turbo needs Workspace access/i)).toBeVisible()
    await user.click(within(defaultApprovalGroup).getByRole('button', { name: 'Auto' }))
    expect(getState().agents.defaultSandboxMode).toBe('read-only')
    expect(getState().agents.defaultApprovalMode).toBe('auto')
    const shellGroup = screen.getByRole('group', { name: 'Shell commands' })
    await user.click(within(shellGroup).getByRole('button', { name: 'Always ask' }))
    expect(getState().agents.permissions.shell).toBe('ask')

    const networkGroup = screen.getByRole('group', { name: 'Network access' })
    await user.click(within(networkGroup).getByRole('button', { name: 'Allowlist only' }))
    expect(getState().agents.sandbox.networkPolicy).toBe('allowlist-proxy')
    expect(getState().agents.sandbox.denyNetwork).toBe(false)

    const domainInput = screen.getByLabelText('Allowed network domains')
    await user.type(domainInput, 'registry.npmjs.org')
    await user.click(screen.getByRole('button', { name: 'Add domain' }))
    expect(getState().agents.sandbox.allowedDomains).toEqual(['registry.npmjs.org'])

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

  it('user views and revokes saved approval grants when visiting Permissions, then single and bulk revocation update the list', async () => {
    const user = userEvent.setup()
    const { preferences } = createPreferencesFake()
    const grants: ApprovalGrant[] = [
      {
        id: 'grant-1',
        scope: 'session',
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test',
        createdAt: 1_700_000_000_000
      },
      {
        id: 'grant-2',
        scope: 'workspace',
        matcherKind: 'file_dir',
        matcherValue: 'src/renderer',
        createdAt: 1_700_000_001_000
      }
    ]
    const revokeGrant = vi.fn<ApprovalsAPI['revokeGrant']>().mockResolvedValue({ revoked: true })
    const revokeAllGrants = vi
      .fn<ApprovalsAPI['revokeAllGrants']>()
      .mockResolvedValue({ revokedCount: 1 })
    stubWindowApi({
      preferences,
      systemSettings: {
        manage: vi.fn<DesktopApi['systemSettings']['manage']>(async () => ({
          kind: 'about',
          version: '0.1.0',
          platform: 'darwin',
          electron: '35.0.0',
          chrome: '134.0.0',
          node: '22.0.0',
          bashSandbox: 'seatbelt'
        }))
      },
      approvals: {
        listGrants: vi.fn<ApprovalsAPI['listGrants']>().mockResolvedValue(grants),
        revokeGrant,
        revokeAllGrants,
        onGrantsChanged: () => () => undefined
      }
    })

    render(<PermissionsSettings />)

    expect(await screen.findByText('pnpm test')).toBeVisible()
    expect(screen.getByText('src/renderer')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Revoke grant for pnpm test' }))
    expect(revokeGrant).toHaveBeenCalledWith({
      grantId: 'grant-1',
      reason: 'Revoked in Settings'
    })
    expect(screen.queryByText('pnpm test')).not.toBeInTheDocument()
    expect(screen.getByText('src/renderer')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Revoke all' }))
    const dialog = screen.getByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Revoke all grants' }))
    expect(revokeAllGrants).toHaveBeenCalledWith({ reason: 'Revoked all in Settings' })
    expect(await screen.findByText(/No active approval grants/)).toBeVisible()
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
