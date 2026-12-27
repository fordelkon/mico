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
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import type { ScheduledTaskView } from '@shared/ipc/schemas/tasks'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NewChatSettings } from '../chat/new-chat-settings'
import { SettingsMain } from '../settings-main'
import { GeneralSettings } from '../general/general-settings'
import { GitSettings } from '../more/git-settings'
import { HooksSettings } from '../more/hooks-settings'
import { TasksSettings } from '../more/tasks-settings'
import { AgentsSettings } from './agents-settings'
import { PermissionsSettings } from './permissions-settings'
import { PermissionsGrantsSection } from './permissions-grants-section'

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

function windowsDiagnostics(backend: 'mxc' | 'none'): DesktopApi['systemSettings'] {
  return {
    manage: async () => ({
      kind: 'about',
      version: '1',
      platform: 'win32 · x64',
      electron: '1',
      chrome: '1',
      node: '1',
      bashSandbox: backend
    })
  }
}

describe('Settings alignment UI', () => {
  beforeEach(() => {
    resetWorkspaceStoreForTests()
    resetApprovalGrantsStoreForTests()
  })

  afterEach(() => {
    resetApprovalGrantsStoreForTests()
  })

  it('user sets new chat access when tools are restricted, then existing tool restrictions remain visible and unchanged', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ toolAccess: 'read-only' })
    })
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('mxc'),
      providers: {
        getLibrary: async () => createProviderLibraryFixture({ selectedModelId: null })
      },
      windowControls: { onProviderDraftFlush: () => () => undefined }
    })
    render(
      <ProviderLibraryProvider>
        <NewChatSettings />
      </ProviderLibraryProvider>
    )
    const approval = await screen.findByRole('group', { name: 'Default approval mode' })
    const access = screen.getByRole('group', { name: 'Default sandbox mode' })
    await user.click(within(approval).getByRole('button', { name: 'Auto' }))
    await user.click(within(access).getByRole('button', { name: 'Read-only' }))
    expect(getState().agents).toMatchObject({
      defaultApprovalMode: 'auto',
      defaultSandboxMode: 'read-only',
      toolAccess: 'read-only'
    })
    expect(screen.getByText(/limit every chat to file reads and searches/)).toBeVisible()
  })

  it('user checks permissions when tools are off, then the warning links to global tool availability', async () => {
    const user = userEvent.setup()
    const { preferences } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ toolAccess: 'none' })
    })
    const navigate = vi.fn<NonNullable<Parameters<typeof SettingsMain>[0]['onNavigatePage']>>()
    stubWindowApi({ preferences, systemSettings: windowsDiagnostics('mxc') })
    render(<SettingsMain page="permissions" onNavigatePage={navigate} />)
    await user.click(await screen.findByRole('button', { name: 'Manage tools' }))
    expect(navigate).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ id: 'chat-tools', anchor: 'settings-chat-tools' })
    )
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
    const reviewDetails = await screen.findByRole('button', { name: /Models, guidance and limits/ })
    expect(reviewDetails).toHaveAttribute('aria-expanded', 'false')
    await user.click(reviewDetails)
    expect(screen.getByText(/may incur charges/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Approval model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    await user.click(screen.getByRole('button', { name: 'Fast review model' }))
    await user.click(screen.getByRole('menuitemradio', { name: /Qwen 3 8B/ }))
    await user.click(screen.getByRole('button', { name: 'Increase Consecutive denials' }))

    expect(screen.getByText(/suggestions apply only during model review/)).toBeVisible()
    await user.type(screen.getByLabelText('When to approve'), 'Allow pnpm vitest')
    await user.click(screen.getByRole('button', { name: 'Add When to approve' }))
    await user.type(screen.getByLabelText('When to deny'), 'Never push to main')
    await user.click(screen.getByRole('button', { name: 'Add When to deny' }))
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
    expect(screen.getByText(/Saved approvals and hooks stay in place/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(getState().agents.permissions.autoClassify.model).toBeUndefined()
    expect(getState().agents.permissions.autoClassify.stage1Model).toBeUndefined()
    expect(getState().agents.permissions.autoClassify.rules.allow).toEqual([])
  })

  it('user requires MXC when Windows lacks support, then commands stay blocked and offline', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({
        sandbox: { networkPolicy: 'allowlist-proxy', allowedDomains: ['example.org'] }
      })
    })
    const original = getState().agents.sandbox
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('none'),
      windowControls: { platform: 'win32' }
    })
    render(<PermissionsSettings />)
    const isolation = await screen.findByRole('group', { name: 'OS isolation' })
    await user.click(within(isolation).getByRole('button', { name: 'MXC' }))
    expect(getState().agents.sandbox).toEqual({ ...original, mode: 'mxc' })
    expect(
      await screen.findByText(/Microsoft MXC is unavailable. Commands are blocked/)
    ).toBeVisible()
    const block = screen.getByRole('switch', { name: 'Block commands if isolation fails' })
    expect(block).toBeChecked()
    expect(block).toBeDisabled()
    const network = screen.getByRole('group', { name: 'Network access' })
    expect(within(network).getByRole('button', { name: 'Deny all' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(within(network).getByRole('button', { name: 'Unrestricted' })).toBeDisabled()
    await user.click(within(isolation).getByRole('button', { name: 'Automatic' }))
    expect(getState().agents.sandbox).toEqual(original)
    expect(block).toBeEnabled()
  })

  it.each(['mxc', 'seatbelt'] as const)(
    'user selects another Node version when %s is active, then that installation is preferred',
    async (backend) => {
      const user = userEvent.setup()
      const { preferences, getState } = createPreferencesFake()
      const windows = backend === 'mxc'
      const roots = windows
        ? ['D:\\NVM\\v26.0.0', 'D:\\NVM\\v24.0.0']
        : ['/opt/node/v26', '/opt/node/v24']
      const folder = roots[1] + (windows ? '' : '/bin')
      stubWindowApi({
        preferences,
        systemSettings: {
          manage: async ({ action }) => {
            if (action === 'toolchains') {
              return {
                kind: 'toolchains',
                installations: roots.map((root) => ({
                  name: 'node',
                  root,
                  bin: windows ? root : root + '/bin'
                }))
              }
            }
            return {
              kind: 'about',
              version: '1',
              platform: windows ? 'win32' : 'darwin',
              electron: '1',
              chrome: '1',
              node: '1',
              bashSandbox: backend
            }
          }
        },
        windowControls: { platform: windows ? 'win32' : 'darwin' }
      })
      render(<PermissionsSettings />)
      await user.click(await screen.findByRole('button', { name: /Tool installations/ }))
      await user.click(await screen.findByRole('button', { name: 'Show other installations' }))
      expect(getState().agents.sandbox.mxcToolRoots).toBeUndefined()
      await user.click(screen.getByRole('button', { name: 'Prefer ' + folder }))
      const sandbox = getState().agents.sandbox
      expect(windows ? sandbox.mxcToolRoots : sandbox.macToolBins).toEqual([folder])
      expect(sandbox.mxcReadGitMetadata).toBeUndefined()
    }
  )

  it('user adds a tool folder when MXC is active, then read access requires confirmation and can be revoked', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('mxc'),
      windowControls: { platform: 'win32' }
    })
    render(<PermissionsSettings />)
    await user.click(await screen.findByRole('button', { name: /Tool installations/ }))
    const input = screen.getByLabelText('Windows tool folders')
    const add = screen.getByRole('button', { name: 'Allow read access' })
    const root = 'D:\\Rust\\.rustup'
    await user.type(input, root + '{Enter}')
    expect(getState().agents.sandbox.mxcToolRoots).toBeUndefined()
    await user.click(add)
    expect(getState().agents.sandbox.mxcToolRoots).toEqual([root])
    await user.type(input, root.toLowerCase())
    await user.click(add)
    expect(screen.getByText('This tool folder is already listed.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Remove tool folder ' + root }))
    expect(getState().agents.sandbox.mxcToolRoots).toEqual([])
    await user.click(add)
    await user.click(screen.getByRole('button', { name: 'Reset tool preferences' }))
    expect(getState().agents.sandbox.mxcToolRoots).toEqual([])
  })

  it('user enables Git reads when MXC is active, then the credential warning requires explicit consent', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('mxc'),
      windowControls: { platform: 'win32' }
    })
    render(<PermissionsSettings />)
    await user.click(await screen.findByRole('button', { name: /Advanced/ }))
    const access = await screen.findByRole('switch', { name: 'Read Git metadata' })
    expect(access).not.toBeChecked()
    await user.click(access)
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/may contain credentials/)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(getState().agents.sandbox.mxcReadGitMetadata).toBeUndefined()
    await user.click(access)
    await user.click(screen.getByRole('button', { name: 'Allow Git reads' }))
    expect(getState().agents.sandbox.mxcReadGitMetadata).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(getState().agents.sandbox.mxcReadGitMetadata).toBe(false)
  })

  it('user opens Permissions when Automatic detects MXC, then network controls show the effective offline policy', async () => {
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ sandbox: { networkPolicy: 'allowlist-proxy' } })
    })
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('mxc'),
      windowControls: { platform: 'win32' }
    })
    render(<PermissionsSettings />)
    expect(await screen.findByText('Microsoft MXC')).toBeVisible()
    const network = screen.getByRole('group', { name: 'Network access' })
    expect(within(network).getByRole('button', { name: 'Deny all' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(within(network).getByRole('button', { name: 'Allowlist only' })).toBeDisabled()
    expect(screen.queryByLabelText('Allowed network domains')).not.toBeInTheDocument()
    expect(getState().agents.sandbox.networkPolicy).toBe('allowlist-proxy')
  })

  it.each(['mxc', 'none'] as const)(
    'user views Windows workers when the backend is %s, then Coder availability and effective step limits are shown',
    async (backend) => {
      const { preferences } = createPreferencesFake({
        agents: AgentSettingsSchema.parse({ research: { steps: 3 } })
      })
      stubWindowApi({
        preferences,
        systemSettings: windowsDiagnostics(backend),
        windowControls: { platform: 'win32' }
      })
      render(<AgentsSettings />)
      expect(
        await screen.findByText(/Coder requires Microsoft MXC and a writable workspace/)
      ).toBeVisible()
      expect(
        await screen.findByText(backend === 'mxc' ? 'Isolated worktree' : 'Unavailable')
      ).toBeVisible()
      expect(screen.getAllByText(/3 steps ·/)).toHaveLength(4)
      expect(screen.getByText('64,000 input tokens')).toBeVisible()
      expect(screen.queryByText(/10 steps ·/)).not.toBeInTheDocument()
      const limits = screen.getByRole('button', { name: /Worker limits/ })
      await userEvent.setup().click(limits)
      expect(limits).toHaveTextContent('Up to 3 steps per read-only worker')
      expect(limits).not.toHaveTextContent(/active time/)
      expect(limits).toHaveTextContent('1 changed')
    }
  )

  it('user upgrades short worker limits when other budgets are customized, then only steps and time change', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({
        research: { steps: 5, timeout: 120, tasks: 3, workerTokens: 90000 }
      })
    })
    stubWindowApi({ preferences, systemSettings: windowsDiagnostics('mxc') })
    render(<AgentsSettings />)
    const limits = await screen.findByRole('button', { name: /Worker limits/ })
    const timeHelp = screen.getByText(/Workers stop when the task is done/)
    expect(timeHelp).toBeVisible()
    expect(timeHelp).toHaveTextContent('Waiting for approval pauses the timer.')
    expect(timeHelp).toHaveTextContent('A wait request that times out does not cancel the worker.')
    await user.click(limits)
    await user.click(screen.getByRole('button', { name: 'Use longer limits' }))
    expect(getState().agents.research).toMatchObject({
      steps: 24,
      timeout: 600,
      tasks: 3,
      workerTokens: 90000
    })
    expect(await screen.findByText('600s · 64,000 input tokens')).toBeVisible()
    expect(screen.getByText(/10 steps · 24 tool calls · 300s ·/)).toBeVisible()
    expect(limits).toHaveTextContent('Up to 24 steps per read-only worker · 600s active time')
    expect(screen.queryByRole('button', { name: 'Use longer limits' })).not.toBeInTheDocument()
  })

  it('user enables Coder limits when using a saved step count, then reset removes the caps', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ research: { steps: 17, timeout: 420 } })
    })
    stubWindowApi({ preferences, systemSettings: windowsDiagnostics('mxc') })
    render(<AgentsSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Limit Coder steps and tool calls' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('Steps per read-only worker')).toBeVisible()
    expect(screen.getByText('420s · 64,000 input tokens')).toBeVisible()
    await user.click(toggle)
    expect(getState().agents.research).toMatchObject({
      limitCoderSteps: true,
      steps: 17,
      timeout: 420
    })
    expect(screen.getByText('Steps per worker')).toBeVisible()
    expect(screen.getByText(/17 steps · 64 tool calls · 420s/)).toBeVisible()
    expect(screen.getByText(/10 steps · 24 tool calls · 300s/)).toBeVisible()
    const limits = screen.getByRole('button', { name: /Worker limits/ })
    await user.click(limits)
    expect(limits).toHaveTextContent('Up to 17 steps per worker · 420s active time')
    expect(limits).toHaveTextContent('3 changed')
    await user.click(limits)
    await user.click(screen.getByRole('button', { name: 'Reset worker limits' }))
    expect(getState().agents.research.limitCoderSteps).toBe(false)
    expect(
      screen.getByRole('switch', { name: 'Limit Coder steps and tool calls' })
    ).not.toBeChecked()
    expect(screen.getByText('64,000 input tokens')).toBeVisible()
    expect(screen.getAllByText('48,000 input tokens')).toHaveLength(4)
    expect(screen.queryByText('Steps per worker')).not.toBeInTheDocument()
    expect(screen.queryByText('Active time per worker')).not.toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: 'Limit read-only steps and tool calls' }))
    await user.click(screen.getByRole('switch', { name: 'Limit worker active time' }))
    expect(getState().agents.research).toMatchObject({
      limitReaderSteps: true,
      limitWorkerTime: true,
      steps: 24,
      timeout: 600
    })
    expect(screen.getByText('Steps per read-only worker')).toBeVisible()
    expect(screen.getByText('Active time per worker')).toBeVisible()
  })

  it('user enables a per-turn start limit when a previous value exists, then can edit or remove it', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ research: { tasks: 3 } })
    })
    stubWindowApi({ preferences, systemSettings: windowsDiagnostics('mxc') })
    render(<AgentsSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Limit worker starts per turn' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText(/Up to 8 workers can run at once/)).toBeVisible()
    expect(screen.queryByLabelText('Starts per turn')).not.toBeInTheDocument()
    await user.click(toggle)
    expect(getState().agents.research).toMatchObject({ limitWorkerStarts: true, tasks: 3 })
    const starts = screen.getByLabelText('Starts per turn')
    await user.clear(starts)
    await user.type(starts, '12{Enter}')
    expect(getState().agents.research.tasks).toBe(12)
    await user.click(toggle)
    expect(getState().agents.research).toMatchObject({ limitWorkerStarts: false, tasks: 12 })
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Reset worker limits' }))
    expect(getState().agents.research).toMatchObject({ limitWorkerStarts: false, tasks: 6 })
    expect(screen.queryByLabelText('Starts per turn')).not.toBeInTheDocument()
  })

  it('user selects read-only access when MXC is available, then Coder still requires write access', async () => {
    const { preferences } = createPreferencesFake({
      agents: AgentSettingsSchema.parse({ defaultSandboxMode: 'read-only' })
    })
    stubWindowApi({
      preferences,
      systemSettings: windowsDiagnostics('mxc'),
      windowControls: { platform: 'win32' }
    })
    render(<AgentsSettings />)
    expect(await screen.findByText('Requires write access')).toBeVisible()
    expect(screen.queryByText('Isolated worktree')).not.toBeInTheDocument()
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
    const automatic = screen.getByRole('switch', { name: 'Automatic delegation' })
    expect(automatic).toBeChecked()
    await user.click(automatic)
    expect(getState().agents.delegateTask).toBe(false)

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

  it('user restricts tool access to read-only when visiting Agents, then Code Mode shows Off without losing the saved loadout', async () => {
    const { preferences, getState } = createPreferencesFake({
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
    expect(within(codeModeGroup).getByRole('button', { name: 'Off', pressed: true })).toBeVisible()
    expect(screen.getByText(/Hybrid will resume/)).toBeVisible()
    expect(getState().agents.codeMode).toBe('hybrid')
    expect(screen.getByText(/Delegation is paused/)).toBeVisible()
    expect(getState().agents.research.enabled).toBe(true)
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
    const toolDetails = screen.getByRole('button', { name: 'Permissions by tool' })
    expect(toolDetails).toHaveAttribute('aria-expanded', 'false')
    await user.click(toolDetails)
    const shellGroup = screen.getByRole('group', { name: 'Shell commands' })
    await user.click(within(shellGroup).getByRole('button', { name: 'Always ask' }))
    expect(getState().agents.permissions.shell).toBe('ask')

    const networkGroup = screen.getByRole('group', { name: 'Network access' })
    await user.click(within(networkGroup).getByRole('button', { name: 'Allowlist only' }))
    expect(getState().agents.sandbox.networkPolicy).toBe('allowlist-proxy')
    expect(getState().agents.sandbox.denyNetwork).toBe(false)
    const emptyAllowlist = /sandbox proxy blocks all domains/i
    expect(screen.getByText(emptyAllowlist)).toBeVisible()

    const domainInput = screen.getByLabelText('Allowed network domains')
    await user.type(domainInput, 'registry.npmjs.org')
    await user.click(screen.getByRole('button', { name: 'Add domain' }))
    expect(getState().agents.sandbox.allowedDomains).toEqual(['registry.npmjs.org'])
    expect(screen.queryByText(emptyAllowlist)).not.toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: 'Remove allowed domain registry.npmjs.org' })
    )
    expect(getState().agents.sandbox.allowedDomains).toEqual([])
    expect(screen.getByText(emptyAllowlist)).toBeVisible()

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

  it('user opens approvals when loading fails, then a reload confirms the empty list', async () => {
    const listGrants = vi
      .fn<ApprovalsAPI['listGrants']>()
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce([])
    stubWindowApi({ approvals: { listGrants } })
    render(<PermissionsGrantsSection />)
    expect(await screen.findByText(/Could not load approval grants/)).toBeVisible()
    expect(screen.queryByText('No active approval grants.')).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reload approvals' }))
    expect(await screen.findByText('No active approval grants.')).toBeVisible()
  })

  it('user tabs to Discard when editing title instructions, then keyboard activation cancels the draft', async () => {
    const user = userEvent.setup()
    const { preferences } = createPreferencesFake()
    stubWindowApi({
      preferences,
      providers: { getLibrary: async () => createProviderLibraryFixture() },
      windowControls: { onProviderDraftFlush: () => () => undefined }
    })
    render(
      <ProviderLibraryProvider>
        <GeneralSettings />
      </ProviderLibraryProvider>
    )
    await user.click(await screen.findByRole('button', { name: /Title instructions/ }))
    const text = screen.getByRole('textbox', { name: 'Title instructions' })
    await user.type(text, 'Draft')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(text).toHaveValue('')
    expect(preferences.update).not.toHaveBeenCalled()
  })

  it('user tabs between Git fields when editing, then both changes can still be discarded', async () => {
    const user = userEvent.setup()
    const { preferences } = createPreferencesFake()
    stubWindowApi({ preferences, workspaces: { list: async () => [] } })
    render(<GitSettings />)
    const language = await screen.findByLabelText('Language')
    await user.type(language, 'English')
    await user.tab()
    const template = screen.getByLabelText('Commit template or instructions')
    expect(template).toHaveFocus()
    await user.keyboard('Draft')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Discard changes' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(language).toHaveValue('')
    expect(template).toHaveValue('')
    expect(preferences.update).not.toHaveBeenCalled()
  })

  it('user leaves the instruction group when editing Agents, then only the retained draft auto-saves', async () => {
    const user = userEvent.setup()
    const { preferences, getState } = createPreferencesFake()
    stubWindowApi({ preferences })

    render(<AgentsSettings />)

    await screen.findByRole('switch', { name: 'Verify before finishing' })
    await user.click(screen.getByRole('button', { name: /Advanced/ }))

    const extraInstructions = screen.getByLabelText('Extra system instructions')
    await user.type(extraInstructions, 'Temporary')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(preferences.update).not.toHaveBeenCalled()
    await user.type(extraInstructions, 'Always explain trade-offs.')
    await user.tab()
    await user.tab()
    await user.tab()

    expect(getState().agents.appendSystemPrompt).toBe('Always explain trade-offs.')
    expect(await screen.findByText('Instructions saved.')).toBeVisible()
  })

  it('user tests a command when the matching rule is collapsed, then opens that rule without losing the sample', async () => {
    const user = userEvent.setup()
    const hooks = Array.from({ length: 11 }, (_, index) => ({
      id: crypto.randomUUID(),
      name: `Check ${index + 1}`,
      tool: 'Bash',
      field: 'command',
      contains: `action-${index + 1}.`,
      enabled: true,
      projectId: null,
      action: 'ask',
      reason: ''
    }))
    const { preferences } = createPreferencesFake(
      PreferencesSchema.parse({
        desktop: {},
        workspace: {},
        skills: {},
        agents: { hooks }
      })
    )
    stubWindowApi({ preferences, workspaces: { list: async () => [] } })
    render(<HooksSettings />)
    const sample = await screen.findByLabelText('Command (optional)')
    await user.type(sample, 'action-11.')
    await user.click(screen.getByRole('button', { name: 'Edit matching rule Check 11' }))
    const dialog = within(screen.getByRole('dialog', { name: 'Edit hook rule' }))
    expect(dialog.getByLabelText('Name')).toHaveValue('Check 11')
    await user.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(sample).toHaveValue('action-11.')
    expect(preferences.update).not.toHaveBeenCalled()
  })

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
  it('user sends a reminder when another task is running, then the background run stays visible', async () => {
    const user = userEvent.setup()
    const other = { ...task, id: crypto.randomUUID(), title: 'Another check' }
    const reminder = {
      ...task,
      id: crypto.randomUUID(),
      title: 'Reminder',
      mode: 'remind' as const
    }
    const tasks = [task, other, reminder]
    const running = Promise.withResolvers<Awaited<ReturnType<TasksAPI['manage']>>>()
    const manage = vi
      .fn<TasksAPI['manage']>()
      .mockResolvedValueOnce({ tasks })
      .mockReturnValueOnce(running.promise)
      .mockResolvedValueOnce({ tasks: [task, other, { ...reminder, lastRunStatus: 'reminded' }] })
    stubWindowApi({ tasks: { manage }, workspaces: { list: async () => [] } })
    render(<TasksSettings />)
    const [first, second, notify] = await screen.findAllByRole('button', { name: 'Run now' })
    await user.click(first)
    expect(second).toBeDisabled()
    expect(notify).toBeEnabled()
    await user.click(notify)
    expect(first).toHaveTextContent('Running')
    expect(second).toBeDisabled()
    await act(async () => running.resolve({ tasks }))
    expect(first).toBeEnabled()
    expect(second).toBeEnabled()
  })

  it('user reopens tasks when a scheduled run ends mid-load, then stale results cannot block the next run', async () => {
    const listed = Promise.withResolvers<Awaited<ReturnType<TasksAPI['manage']>>>()
    const onRunningChanged = vi.fn<TasksAPI['onRunningChanged']>(() => () => undefined)
    stubWindowApi({
      tasks: { manage: () => listed.promise, onRunningChanged },
      workspaces: { list: async () => [] }
    })
    render(<TasksSettings />)
    const notify = onRunningChanged.mock.calls.at(-1)?.[0]
    if (!notify) throw new Error('No task listener')
    await act(async () => {
      notify(null)
      listed.resolve({ runningTaskId: task.id, tasks: [task] })
    })
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled()
    act(() => notify(task.id))
    expect(screen.getByRole('button', { name: /Running/ })).toBeDisabled()
    act(() => notify(null))
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled()
  })

  it('user triggers a host scheduled task when viewing Tasks settings, then run-now and Open chat work', async () => {
    const user = userEvent.setup()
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
