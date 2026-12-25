import type { PreferencesAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { render, screen, waitFor } from '@testing-library/react'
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

describe('WorkspaceSettings', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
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

  it('user archives a workspace when persistence fails, then the dialog closes and the alert is visible', async () => {
    const user = userEvent.setup()
    const archive = vi
      .fn<WorkspacesAPI['archive']>()
      .mockRejectedValueOnce(new Error('Cannot archive'))
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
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

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The workspace could not be archived. Choose another default workspace first.'
    )
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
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
