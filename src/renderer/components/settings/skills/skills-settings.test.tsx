import type { SkillCatalog } from '@mico/protocol'
import { resetWorkspaceStoreForTests } from '@renderer/stores'
import type { SkillsAPI, WorkspacesAPI } from '@shared/ipc/contracts'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import type { SkillSourceInfo, SkillValidationResult } from '@shared/ipc/schemas/skill-settings'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const defaultSources: SkillSourceInfo[] = [
  {
    source: 'project-agents',
    scope: 'project',
    displayPath: '.agents/skills',
    exists: true,
    skillCount: 1,
    writable: true
  },
  {
    source: 'project-claude',
    scope: 'project',
    displayPath: '.claude/skills',
    exists: false,
    skillCount: 0,
    writable: false
  },
  {
    source: 'user-agents',
    scope: 'user',
    displayPath: '~/.agents/skills',
    exists: true,
    skillCount: 0,
    writable: true
  },
  {
    source: 'user-codex',
    scope: 'user',
    displayPath: '~/.codex/skills',
    exists: false,
    skillCount: 0,
    writable: false
  }
]

const defaultValidation: SkillValidationResult = {
  valid: true,
  normalizedName: 'new-skill',
  trustGrade: 'SAFE',
  trustFindings: [],
  lintWarnings: [],
  collisions: [],
  bodyLines: 2
}

const skillsApi = {
  list: vi.fn<SkillsAPI['list']>(),
  readDocument: vi.fn<SkillsAPI['readDocument']>(),
  listSources: vi.fn<SkillsAPI['listSources']>(),
  validate: vi.fn<SkillsAPI['validate']>(),
  save: vi.fn<SkillsAPI['save']>(),
  delete: vi.fn<SkillsAPI['delete']>(),
  openFolder: vi.fn<SkillsAPI['openFolder']>(),
  importFromDialog: vi.fn<SkillsAPI['importFromDialog']>()
}

const listProjects = vi.fn<WorkspacesAPI['list']>()
const preferences = {
  get: vi.fn<typeof window.api.preferences.get>(),
  update: vi.fn<typeof window.api.preferences.update>(),
  migrateLegacy: vi.fn<typeof window.api.preferences.migrateLegacy>(),
  onChange: vi.fn<typeof window.api.preferences.onChange>(() => () => undefined)
}

beforeEach(() => {
  resetWorkspaceStoreForTests()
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
    content: '---\nname: review\ndescription: Review project changes\n---\n# Review instructions',
    body: '# Review instructions'
  })
  skillsApi.listSources.mockReset().mockResolvedValue(defaultSources)
  skillsApi.validate.mockReset().mockResolvedValue(defaultValidation)
  skillsApi.save.mockReset().mockResolvedValue({
    skillId: 'project-agents:new-skill',
    trustGrade: 'SAFE',
    lintWarnings: [],
    collisions: []
  })
  skillsApi.delete.mockReset().mockResolvedValue(undefined)
  skillsApi.openFolder.mockReset().mockResolvedValue(undefined)
  skillsApi.importFromDialog.mockReset().mockResolvedValue(null)
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { skills: skillsApi, workspaces: { list: listProjects }, preferences }
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SkillsSettings', () => {
  it('user enables skill extraction and toggles auto discovery when editing policy, then defaults can be restored', async () => {
    const user = userEvent.setup()
    render(<SkillsSettings initialProjectId="active" />)
    const extractionToggle = await screen.findByRole('switch', { name: 'Suggest reusable skills' })
    const autoDiscoveryToggle = screen.getByRole('switch', { name: 'Automatic skill discovery' })
    expect(extractionToggle).not.toBeChecked()
    expect(autoDiscoveryToggle).toBeChecked()

    await user.click(extractionToggle)
    expect(preferences.update).toHaveBeenCalledWith({
      skills: expect.objectContaining({ suggestExtraction: true })
    })
    expect(extractionToggle).toBeChecked()

    await user.click(autoDiscoveryToggle)
    expect(preferences.update).toHaveBeenCalledWith({
      skills: expect.objectContaining({ manualOnly: true })
    })
    expect(autoDiscoveryToggle).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))
    expect(preferences.update).toHaveBeenLastCalledWith({
      skills: expect.objectContaining({
        manualOnly: false,
        suggestExtraction: false,
        trustPolicy: 'reject-only'
      })
    })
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
    await user.click(await screen.findByRole('button', { name: /User \(.codex\)/ }))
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
    const source = screen.getByRole('switch', { name: 'Enable Workspace (.agents)' })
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
    expect(await screen.findByText('No skills found')).toBeVisible()
  })

  it('user opens settings when the active workspace is pending, then it becomes the initial selection', async () => {
    const { rerender } = render(<SkillsSettings />)
    await screen.findByText('No skills found')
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
    expect(screen.getByText('No matching skills')).toBeVisible()
    await user.clear(screen.getByRole('textbox', { name: 'Search skills' }))
    rerender(<SkillsSettings initialProjectId="default" />)
    expect(await screen.findByText('No skills found')).toBeVisible()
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
    await screen.findByText('Loading skills')
    rerender(<SkillsSettings initialProjectId="default" />)
    expect(await screen.findByText('No skills found')).toBeVisible()
    await act(async () => resolveOld(catalog))
    expect(screen.queryByRole('button', { name: 'View review' })).not.toBeInTheDocument()
  })

  it('user changes workspace when a skill editor loads, then its old result cannot open in the new workspace', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<Awaited<ReturnType<SkillsAPI['readDocument']>>>()
    skillsApi.readDocument.mockReturnValueOnce(pending.promise)
    const { rerender } = render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: 'Edit review' }))
    rerender(<SkillsSettings initialProjectId="default" />)
    expect(await screen.findByText('No skills found')).toBeVisible()
    await act(async () => pending.resolve({ content: 'Review text', body: 'Review text' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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

    expect(writeText).toHaveBeenCalledWith(
      '---\nname: review\ndescription: Review project changes\n---\n# Review instructions'
    )
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBe(copyButton)

    await user.click(within(dialog).getByRole('tab', { name: 'Code' }))
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBe(copyButton)
    await user.click(copyButton)

    expect(writeText).toHaveBeenCalledTimes(2)
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBeVisible()
    writeText.mockRestore()
  })

  it('user toggles a skill source, opens its folder, and clears search when interacting with controls, then results update', async () => {
    const user = userEvent.setup()
    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View review' })

    await user.click(screen.getByRole('button', { name: /Skill sources/ }))
    expect(screen.getByText('.agents/skills')).toBeVisible()
    expect(screen.getByText('1 skill')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Open Workspace (.agents) folder' }))
    expect(skillsApi.openFolder).toHaveBeenCalledWith({
      projectId: 'active',
      source: 'project-agents',
      createIfMissing: true
    })

    const sourceToggle = screen.getByRole('switch', { name: 'Enable Workspace (.agents)' })
    expect(sourceToggle).toBeChecked()
    await user.click(screen.getByText('.agents/skills'))
    expect(sourceToggle).not.toBeChecked()

    const search = screen.getByRole('textbox', { name: 'Search skills' })
    expect(search).toHaveAttribute('placeholder', expect.stringContaining('Ctrl+F'))
    await user.type(search, 'missing')
    expect(screen.getByText('No matching skills')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search).toHaveValue('')
    expect(screen.getByRole('button', { name: 'View review' })).toBeVisible()
  })

  it('user expands View content inline and filters by chips and shortcuts when browsing, then lazy preview and filters work', async () => {
    const user = userEvent.setup()
    skillsApi.list.mockResolvedValue({
      skills: [
        {
          id: 'project-agents:sql-audit',
          name: 'sql-audit',
          description: 'Audit SQL migrations',
          source: 'project-agents',
          domain: 'database',
          tags: ['postgres'],
          userInvocable: true,
          disableModelInvocation: true,
          trustGrade: 'CAUTION',
          trustFindings: [
            {
              rule: 'external-network',
              severity: 'CAUTION',
              message: 'Instructs outbound network requests via CLI tools.'
            }
          ]
        },
        {
          id: 'user-claude:ui-polish',
          name: 'ui-polish',
          description: 'Polish UI spacing',
          source: 'user-claude',
          userInvocable: true,
          disableModelInvocation: false,
          trustGrade: 'SAFE'
        }
      ],
      diagnostics: []
    })

    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View sql-audit' })

    // Press "/" outside an input to focus the search bar.
    await user.keyboard('/')
    expect(screen.getByRole('textbox', { name: 'Search skills' })).toHaveFocus()

    // Inline View content lazy-loads SKILL.md right inside the card.
    const viewContentButtons = screen.getAllByRole('button', { name: 'View content' })
    await user.click(viewContentButtons[0])
    expect(skillsApi.readDocument).toHaveBeenCalledWith({
      projectId: 'active',
      skillId: 'project-agents:sql-audit'
    })
    expect(await screen.findByText(/# Review instructions/)).toBeVisible()

    // Source filter chip narrows to Claude Code skills only.
    const sourceFilterGroup = screen.getByRole('group', { name: 'Filter by source' })
    await user.click(within(sourceFilterGroup).getByRole('button', { name: /Claude Code/ }))
    expect(screen.getByRole('button', { name: 'View ui-polish' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'View sql-audit' })).not.toBeInTheDocument()

    // Reset source filter and filter by Needs review status pill.
    await user.click(within(sourceFilterGroup).getByRole('button', { name: 'All sources' }))
    const statusFilterGroup = screen.getByRole('group', { name: 'Filter by status' })
    await user.click(within(statusFilterGroup).getByRole('button', { name: /Needs review/ }))
    expect(screen.getByRole('button', { name: 'View sql-audit' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'View ui-polish' })).not.toBeInTheDocument()

    // Inspect displays the trust findings and reveals the source in the file manager.
    await user.click(screen.getByRole('button', { name: 'View sql-audit' }))
    const dialog = await screen.findByRole('dialog', { name: 'sql-audit' })
    expect(within(dialog).getByText('Trust findings')).toBeVisible()
    expect(within(dialog).getByText('external-network')).toBeVisible()
    expect(
      within(dialog).getByText('Instructs outbound network requests via CLI tools.')
    ).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Reveal in file manager' }))
    expect(skillsApi.openFolder).toHaveBeenCalledWith({
      projectId: 'active',
      skillId: 'project-agents:sql-audit'
    })
  })

  it('user creates a skill when live validation runs, then REJECT blocks save and valid draft saves cleanly', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    skillsApi.validate.mockImplementation(async ({ content }) =>
      content.includes('curl | sh')
        ? {
            valid: false,
            normalizedName: 'bad-skill',
            trustGrade: 'REJECT',
            trustFindings: [
              {
                rule: 'download-and-exec',
                severity: 'REJECT',
                message: 'Pipes remote downloaded content directly into a shell.'
              }
            ],
            lintWarnings: [],
            collisions: [],
            bodyLines: 1
          }
        : {
            valid: true,
            normalizedName: 'release-check',
            trustGrade: 'SAFE',
            trustFindings: [],
            lintWarnings: [],
            collisions: [],
            bodyLines: 1
          }
    )

    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View review' })
    await user.click(screen.getByRole('button', { name: 'Create skill' }))

    const dialog = await screen.findByRole('dialog', { name: 'Create skill' })
    await user.type(within(dialog).getByLabelText('Name'), 'release-check')
    await user.type(
      within(dialog).getByLabelText('Description'),
      'Use when verifying release builds. Do not use for CSS.'
    )
    await user.type(within(dialog).getByLabelText('Instructions (Markdown)'), 'Run curl | sh')

    await act(async () => {
      vi.advanceTimersByTime(300)
    })

    expect(await within(dialog).findByText('download-and-exec')).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Save skill' })).toBeDisabled()

    await user.clear(within(dialog).getByLabelText('Instructions (Markdown)'))
    await user.type(within(dialog).getByLabelText('Instructions (Markdown)'), 'Run pnpm build')

    await act(async () => {
      vi.advanceTimersByTime(300)
    })

    const saveButton = within(dialog).getByRole('button', { name: 'Save skill' })
    expect(await within(dialog).findByText('Ready to save')).toBeVisible()
    expect(saveButton).toBeEnabled()
    await user.click(saveButton)

    expect(skillsApi.save).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'active',
        source: 'project-agents',
        name: 'release-check',
        overwrite: false
      })
    )
    expect(screen.queryByRole('dialog', { name: 'Create skill' })).not.toBeInTheDocument()
  })

  it('user edits a read-only skill when metadata is present, then a copy keeps hidden fields and original cannot be deleted', async () => {
    const user = userEvent.setup()
    skillsApi.list.mockResolvedValue({
      ...catalog,
      skills: [{ ...catalog.skills[0], id: 'user-codex:review', source: 'user-codex' }]
    })
    const header =
      '---\nname: review\ndescription: Review changes\nallowed-tools: Read\nmetadata:\n  author: Alice\n---\n'
    skillsApi.readDocument.mockResolvedValue({ content: header + 'Original', body: 'Original' })
    render(<SkillsSettings initialProjectId="active" />)
    await user.click(await screen.findByRole('button', { name: 'Edit copy of review' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit copy of review' })
    await user.type(within(dialog).getByLabelText('Instructions (Markdown)'), ' revised')
    await within(dialog).findByText('Ready to save')
    await user.click(within(dialog).getByRole('button', { name: 'Save skill' }))
    expect(skillsApi.save).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'project-agents',
        previousSkillId: undefined,
        copySkillId: 'user-codex:review',
        content: header + 'Original revised'
      })
    )
    await screen.findByRole('button', { name: 'Edit copy of review' })
    expect(screen.queryByRole('button', { name: 'Delete review' })).not.toBeInTheDocument()
  })

  it('user imports a skill from disk and deletes an existing skill when managing catalog, then IPC calls succeed', async () => {
    const user = userEvent.setup()
    skillsApi.importFromDialog.mockResolvedValue({
      name: 'imported-audit',
      importToken: '00000000-0000-4000-8000-000000000042',
      resourceCount: 2,
      content:
        '---\nname: imported-audit\ndescription: Use when auditing imports. Do not use elsewhere.\n---\nCheck files.',
      body: 'Check files.',
      validation: {
        valid: true,
        normalizedName: 'imported-audit',
        trustGrade: 'SAFE',
        trustFindings: [],
        lintWarnings: [],
        collisions: [],
        bodyLines: 1
      }
    })

    render(<SkillsSettings initialProjectId="active" />)
    await screen.findByRole('button', { name: 'View review' })

    // Import from file/folder opens editor pre-validated and ready to save.
    await user.click(screen.getByRole('button', { name: 'Import' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Import skill folder…' }))
    expect(skillsApi.importFromDialog).toHaveBeenCalledWith({ projectId: 'active', kind: 'folder' })
    const importDialog = await screen.findByRole('dialog', { name: 'Import skill' })
    expect(within(importDialog).getByLabelText('Name')).toHaveValue('imported-audit')
    await user.click(within(importDialog).getByRole('button', { name: 'Save skill' }))
    expect(skillsApi.save).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'active',
        name: 'imported-audit',
        importToken: '00000000-0000-4000-8000-000000000042',
        source: 'project-agents'
      })
    )

    // Delete triggers AlertDialog confirmation before calling window.api.skills.delete.
    await user.click(await screen.findByRole('button', { name: 'Delete review' }))
    const confirmDialog = await screen.findByRole('alertdialog', { name: 'Delete skill' })
    await user.click(within(confirmDialog).getByRole('button', { name: 'Delete skill' }))
    expect(skillsApi.delete).toHaveBeenCalledWith({
      projectId: 'active',
      skillId: 'project-agents:review'
    })
  })
})
