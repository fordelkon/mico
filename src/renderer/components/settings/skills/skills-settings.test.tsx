import type { SkillCatalog } from '@mico/coding-agent/contracts'
import type { SkillsAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SkillsSettings } from './skills-settings'

const projects = [
  {
    id: 'default',
    name: 'Default',
    rootPath: '/workspaces/default',
    isDefault: true,
    available: true
  },
  {
    id: 'active',
    name: 'Active project',
    rootPath: '/projects/active',
    isDefault: false,
    available: true
  }
]
const catalog: SkillCatalog = {
  skills: [
    {
      id: 'project-agents:review',
      name: 'review',
      description: 'Review project changes',
      source: 'project-agents',
      userInvocable: false,
      disableModelInvocation: false
    }
  ],
  diagnostics: []
}
const skillsApi = {
  list: vi.fn<SkillsAPI['list']>(),
  readDocument: vi.fn<SkillsAPI['readDocument']>()
}

const listProjects = vi.fn<WorkspacesAPI['list']>()
const preferences = {
  get: vi.fn<typeof window.api.preferences.get>(),
  update: vi.fn<typeof window.api.preferences.update>(),
  migrateLegacy: vi.fn<typeof window.api.preferences.migrateLegacy>(),
  onChange: vi.fn<typeof window.api.preferences.onChange>(() => () => undefined)
}

beforeEach(() => {
  let current = PreferencesSchema.parse({ skills: {}, desktop: {}, agents: {}, workspace: {} })
  preferences.get.mockReset().mockImplementation(async () => current)
  preferences.update.mockReset().mockImplementation(async (patch) => {
    current = PreferencesSchema.parse({
      desktop: { ...current.desktop, ...patch.desktop },
      skills: { ...current.skills, ...patch.skills },
      agents: { ...current.agents, ...patch.agents },
      workspace: { ...current.workspace, ...patch.workspace }
    })
    return current
  })
  preferences.migrateLegacy.mockReset().mockImplementation(async () => current)
  preferences.onChange.mockReset().mockImplementation(() => () => undefined)
  listProjects.mockReset().mockResolvedValue(projects)
  skillsApi.list
    .mockReset()
    .mockImplementation(async ({ projectId }) =>
      projectId === 'active' ? catalog : { skills: [], diagnostics: [] }
    )
  skillsApi.readDocument.mockReset().mockResolvedValue({
    content: '---\nname: review\n---\n# Review instructions',
    body: '# Review instructions'
  })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { skills: skillsApi, workspaces: { list: listProjects }, preferences }
  })
})

describe('SkillsSettings', () => {
  it('user enables skill extraction when editing preferences, then the opt-in is saved', async () => {
    const user = userEvent.setup()
    render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: /Trust & extraction policy/ }))
    const toggle = await screen.findByRole('switch', { name: 'Suggest reusable skills' })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    expect(preferences.update).toHaveBeenCalledWith({
      skills: expect.objectContaining({ suggestExtraction: true })
    })
    expect(toggle).toBeChecked()
  })

  it('user disables visible skills when a source is collapsed, then finds its skills still enabled', async () => {
    const user = userEvent.setup()
    skillsApi.list.mockResolvedValue({
      ...catalog,
      skills: [
        ...catalog.skills,
        { ...catalog.skills[0], id: 'project-agents:check', name: 'check' },
        { ...catalog.skills[0], source: 'user-codex', id: 'user-codex:plan', name: 'plan' }
      ]
    })
    render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: /User · .codex/ }))
    expect(screen.queryByRole('switch', { name: 'Enable plan' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Disable visible' }))
    expect(screen.getByRole('switch', { name: 'Enable review' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable check' })).not.toBeChecked()

    await user.type(screen.getByRole('textbox', { name: 'Search skills' }), 'plan')
    expect(screen.getByRole('switch', { name: 'Enable plan' })).toBeChecked()
    expect(screen.queryByRole('button', { name: 'View review' })).not.toBeInTheDocument()
  })

  it('user disables a source when a skill is off, then reopening the source preserves the skill choice', async () => {
    const user = userEvent.setup()
    render(<SkillsSettings initialProjectId="active" />)
    const toggle = await screen.findByRole('switch', { name: 'Enable review' })
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: /Skill sources/ }))
    const source = screen.getByRole('switch', { name: 'Enable Workspace · .agents' })
    await user.click(source)
    expect(toggle).toBeDisabled()
    expect(preferences.update).toHaveBeenLastCalledWith({
      skills: {
        trustPolicy: 'reject-only',
        disabledSources: ['project-agents'],
        disabledSkills: ['project-agents:review'],
        favorites: []
      }
    })
    await user.click(source)
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
  })

  it('user refreshes when the active workspace was removed, then the default catalog appears', async () => {
    const user = userEvent.setup()
    listProjects
      .mockResolvedValueOnce(projects)
      .mockResolvedValueOnce([{ ...projects[0], name: 'Renamed workspace' }])
    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View review' })
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Add your first skill')).toBeVisible()
  })

  it('user opens settings when the active workspace is pending, then it becomes the initial selection', async () => {
    const { rerender } = render(<SkillsSettings />)
    await screen.findByText('Add your first skill')
    rerender(<SkillsSettings initialProjectId="active" />)
    expect(await screen.findByRole('button', { name: 'View review' })).toBeVisible()
    expect(screen.queryByRole('combobox', { name: 'Workspace' })).not.toBeInTheDocument()
  })
  it('user opens a skill when browsing the active workspace, then can read preview and source', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: 'View review' }))
    const dialog = await screen.findByRole('dialog', { name: 'review' })
    expect(dialog).toHaveAccessibleDescription('Review project changes')
    expect(
      await within(dialog).findByRole('heading', { name: 'Review instructions' })
    ).toBeVisible()
    await user.click(within(dialog).getByRole('tab', { name: 'Code' }))
    expect(within(dialog).getByLabelText('SKILL.md source')).toHaveTextContent('name: review')
    await user.click(within(dialog).getByRole('tab', { name: 'Preview' }))
    expect(within(dialog).getByRole('heading', { name: 'Review instructions' })).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: /^Close$/ }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Search skills' }), 'missing')
    expect(screen.getByText('No matching skills.')).toBeVisible()
    await user.clear(screen.getByRole('textbox', { name: 'Search skills' }))
    rerender(<SkillsSettings initialProjectId="default" />)
    expect(await screen.findByText('Add your first skill')).toBeVisible()
  })

  it.each(['Escape', 'Close'])(
    'user dismisses with %s when viewing a filtered skill, then retains focus and search',
    async (dismissal) => {
      const user = userEvent.setup()
      render(<SkillsSettings initialProjectId="active" />)
      const row = await screen.findByRole('button', { name: 'View review' })
      const search = screen.getByRole('textbox', { name: 'Search skills' })
      await user.type(search, 'review')
      await user.click(row)
      const dialog = await screen.findByRole('dialog', { name: 'review' })
      expect(row).toBeInTheDocument()
      if (dismissal === 'Escape') {
        await user.keyboard('{Escape}')
      } else {
        await user.click(within(dialog).getByRole('button', { name: /^Close$/ }))
      }
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(row).toHaveFocus()
      expect(search).toHaveValue('review')
      expect(screen.getByRole('button', { name: 'View review' })).toBe(row)
    }
  )

  it('user changes workspace when an older request is pending, then only the new catalog appears', async () => {
    let resolveOld: (value: SkillCatalog) => void = () => undefined
    skillsApi.list.mockImplementation(({ projectId }) =>
      projectId === 'active'
        ? new Promise((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve({ skills: [], diagnostics: [] })
    )
    const { rerender } = render(<SkillsSettings initialProjectId="active" />)
    await screen.findByLabelText('Loading skills')
    rerender(<SkillsSettings initialProjectId="default" />)
    expect(await screen.findByText('Add your first skill')).toBeVisible()
    await act(async () => resolveOld(catalog))
    expect(screen.queryByRole('button', { name: 'View review' })).not.toBeInTheDocument()
  })

  it('user retries when reading a skill fails, then the document becomes readable', async () => {
    const user = userEvent.setup()
    skillsApi.readDocument.mockRejectedValueOnce(new Error('Skill moved'))
    render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: 'View review' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Skill moved')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Review instructions' })).toBeVisible()
  })

  it('user clicks Copy when viewing a skill in Preview or Code mode, then SKILL.md source is copied without shifting Copy', async () => {
    const user = userEvent.setup()
    // SAFETY: jsdom exposes no real clipboard; the spy verifies the source copied by the user.
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()

    render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: 'View review' }))
    const dialog = await screen.findByRole('dialog', { name: 'review' })
    await within(dialog).findByRole('heading', { name: 'Review instructions' })

    const copyButton = within(dialog).getByRole('button', { name: 'Copy' })
    expect(copyButton).toBeVisible()
    await user.click(copyButton)

    expect(writeText).toHaveBeenCalledWith('---\nname: review\n---\n# Review instructions')
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBe(copyButton)

    await user.click(within(dialog).getByRole('tab', { name: 'Code' }))
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBe(copyButton)
    await user.click(copyButton)

    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith('---\nname: review\n---\n# Review instructions')
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBeVisible()
    writeText.mockRestore()
  })

  it('user toggles a skill source and clears search when interacting with controls, then results update', async () => {
    const user = userEvent.setup()
    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View review' })

    await user.click(screen.getByRole('button', { name: /Skill sources/ }))
    const sourceToggle = screen.getByRole('switch', { name: 'Enable Workspace · .agents' })
    expect(sourceToggle).toBeChecked()
    await user.click(screen.getAllByText('.agents')[0])
    expect(sourceToggle).not.toBeChecked()

    const search = screen.getByRole('textbox', { name: 'Search skills' })
    await user.type(search, 'missing')
    expect(screen.getByText('No matching skills.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search).toHaveValue('')
    expect(screen.getByRole('button', { name: 'View review' })).toBeVisible()
  })
})
