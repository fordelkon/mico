import { __resetPreferencesStoreForTests } from '@renderer/hooks/use-preferences'
import { resetWorkspaceStoreForTests } from '@renderer/stores'
import type { PreferencesAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WorkspaceSettings } from './workspace-settings'

const projects = [
  {
    id: 'project-1',
    name: 'Project one',
    rootPath: '/projects/one',
    isDefault: false,
    available: true
  },
  {
    id: 'default',
    name: 'Default',
    rootPath: '/workspaces/default',
    isDefault: true,
    available: true
  }
]
const projectsWithProjectOneAsDefault = [
  {
    id: 'project-1',
    name: 'Project one',
    rootPath: '/projects/one',
    isDefault: true,
    available: true
  },
  {
    id: 'default',
    name: 'Default',
    rootPath: '/workspaces/default',
    isDefault: false,
    available: true
  }
]

function createDefaultPreferencesApi(): PreferencesAPI {
  const prefs = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  return {
    get: vi.fn<PreferencesAPI['get']>(async () => prefs),
    update: vi.fn<PreferencesAPI['update']>(async () => prefs),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => prefs),
    onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
  }
}

describe('WorkspaceSettings', () => {
  beforeEach(() => {
    __resetPreferencesStoreForTests()
    resetWorkspaceStoreForTests()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        preferences: createDefaultPreferencesApi(),
        workspaces: {
          addFromDialog: vi.fn<WorkspacesAPI['addFromDialog']>(),
          archive: vi.fn<WorkspacesAPI['archive']>().mockResolvedValue(undefined),
          list: vi
            .fn<WorkspacesAPI['list']>()
            .mockResolvedValueOnce(projects)
            .mockResolvedValueOnce(projectsWithProjectOneAsDefault),
          rename: vi.fn<WorkspacesAPI['rename']>(),
          reveal: vi.fn<WorkspacesAPI['reveal']>(),
          setDefault: vi
            .fn<WorkspacesAPI['setDefault']>()
            .mockResolvedValue({ ...projects[0], isDefault: true })
        }
      }
    })
  })

  it('user renames a workspace when composing text, then only a confirmed valid name saves', async () => {
    const user = userEvent.setup()
    render(<WorkspaceSettings />)
    await user.click(await screen.findByRole('button', { name: 'Rename Project one' }))
    const input = screen.getByRole('textbox', { name: 'Workspace name' })
    await user.clear(input)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: 'Save Project one name' })).toBeDisabled()
    fireEvent.change(input, { target: { value: ' New workspace ' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(window.api.workspaces.rename).not.toHaveBeenCalled()
    expect(input).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(window.api.workspaces.rename).toHaveBeenCalledWith({
      projectId: 'project-1',
      name: 'New workspace'
    })
  })

  it('user sees Project one become default when set, then only it cannot be archived', async () => {
    const user = userEvent.setup()
    render(<WorkspaceSettings />)

    await screen.findByText('/projects/one')
    await user.click(screen.getByRole('button', { name: 'Set Project one as default' }))

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Project one is the default workspace' })
      ).toBeVisible()
    )
    expect(screen.getByRole('button', { name: 'Archive Project one' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Archive Default' })).toBeEnabled()
  })

  it('user archives a workspace when persistence fails, then the dialog closes and the cleaned IPC alert is visible', async () => {
    const user = userEvent.setup()
    const archive = vi
      .fn<WorkspacesAPI['archive']>()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'workspaces:archive': Error: Choose another default workspace first."
        )
      )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        preferences: createDefaultPreferencesApi(),
        workspaces: {
          addFromDialog: vi.fn<WorkspacesAPI['addFromDialog']>(),
          archive,
          list: vi.fn<WorkspacesAPI['list']>().mockResolvedValue(projects),
          rename: vi.fn<WorkspacesAPI['rename']>(),
          reveal: vi.fn<WorkspacesAPI['reveal']>(),
          setDefault: vi.fn<WorkspacesAPI['setDefault']>()
        }
      }
    })

    render(<WorkspaceSettings />)

    expect(await screen.findByRole('heading', { level: 3, name: 'Project one' })).toBeVisible()
    expect(screen.queryByRole('main')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Archive Project one' }))
    await user.click(screen.getByRole('button', { name: 'Archive workspace' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Choose another default workspace first.')
    expect(alert).not.toHaveTextContent('Error invoking remote method')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('user sees retry controls when workspace loading or guidance preferences fail, then retrying recovers', async () => {
    const user = userEvent.setup()
    const prefs = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: {},
      workspace: {}
    })
    const getPrefs = vi
      .fn<PreferencesAPI['get']>()
      .mockRejectedValueOnce(new Error('Preferences read failed'))
      .mockResolvedValueOnce(prefs)
    const listWorkspaces = vi
      .fn<WorkspacesAPI['list']>()
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'workspaces:list': Error: Disk unavailable.")
      )
      .mockResolvedValueOnce(projects)
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        preferences: {
          get: getPrefs,
          update: vi.fn<PreferencesAPI['update']>(async () => prefs),
          migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => prefs),
          onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
        },
        workspaces: {
          addFromDialog: vi.fn<WorkspacesAPI['addFromDialog']>(),
          archive: vi.fn<WorkspacesAPI['archive']>(),
          list: listWorkspaces,
          rename: vi.fn<WorkspacesAPI['rename']>(),
          reveal: vi.fn<WorkspacesAPI['reveal']>(),
          setDefault: vi.fn<WorkspacesAPI['setDefault']>()
        }
      }
    })

    render(<WorkspaceSettings />)

    expect(await screen.findByText('Disk unavailable.')).toBeVisible()
    expect(await screen.findByRole('heading', { name: 'Workspace guidance' })).toBeVisible()
    const retryButtons = screen.getAllByRole('button', { name: 'Retry' })
    expect(retryButtons).toHaveLength(2)

    await user.click(retryButtons[0])
    expect(await screen.findByRole('heading', { level: 3, name: 'Project one' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByRole('switch', { name: 'Auto-load repository guidance' })
    ).toBeVisible()
  })

  it('user views workspaces when one is default with pinned references, then Default badge and pinned count appear', async () => {
    const prefs = PreferencesSchema.parse({
      desktop: {},
      skills: {},
      agents: {},
      workspace: {
        projects: [
          {
            id: 'project-1',
            references: [{ name: 'Spec', content: 'Key requirements' }]
          }
        ]
      }
    })
    const preferences: PreferencesAPI = {
      get: vi.fn<PreferencesAPI['get']>(async () => prefs),
      update: vi.fn<PreferencesAPI['update']>(async () => prefs),
      migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async () => prefs),
      onChange: vi.fn<PreferencesAPI['onChange']>(() => () => undefined)
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        preferences,
        workspaces: {
          addFromDialog: vi.fn<WorkspacesAPI['addFromDialog']>(),
          archive: vi.fn<WorkspacesAPI['archive']>(),
          list: vi.fn<WorkspacesAPI['list']>().mockResolvedValue(projects),
          rename: vi.fn<WorkspacesAPI['rename']>(),
          reveal: vi.fn<WorkspacesAPI['reveal']>(),
          setDefault: vi.fn<WorkspacesAPI['setDefault']>()
        }
      }
    })

    render(<WorkspaceSettings />)

    expect(await screen.findByText('Pinned (1)')).toBeVisible()
    expect(screen.getAllByText('Default').length).toBeGreaterThanOrEqual(2)
  })
})
