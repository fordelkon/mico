import { __resetPreferencesStoreForTests } from '@renderer/hooks/use-preferences'
import { PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { ToolSettings } from './tool-settings'

beforeEach(() => {
  __resetPreferencesStoreForTests()
})

it('user selects read-only when shell access is blocked, then the saved policy keeps that block', async () => {
  const user = userEvent.setup()
  const initial = PreferencesSchema.parse({
    agents: { permissions: { shell: 'block' } },
    desktop: {},
    skills: {},
    workspace: {}
  })
  let current = initial
  const preferences = {
    get: vi.fn<typeof window.api.preferences.get>().mockImplementation(async () => current),
    update: vi.fn<typeof window.api.preferences.update>(async (patch) => {
      current = PreferencesSchema.parse({
        desktop: { ...current.desktop, ...patch.desktop },
        skills: { ...current.skills, ...patch.skills },
        agents: { ...current.agents, ...patch.agents },
        workspace: { ...current.workspace, ...patch.workspace }
      })
      return current
    }),
    migrateLegacy: vi.fn<typeof window.api.preferences.migrateLegacy>(async () => current),
    onChange: vi.fn<typeof window.api.preferences.onChange>(() => () => undefined)
  }
  Object.defineProperty(window, 'api', { configurable: true, value: { preferences } })
  render(<ToolSettings />)
  const auto = await screen.findByRole('button', { name: 'Auto' })
  expect(auto).toHaveAttribute('aria-pressed', 'true')
  const readOnly = await screen.findByRole('button', { name: 'Read-only' })
  await user.click(readOnly)
  expect(preferences.update).toHaveBeenCalledWith({
    agents: { toolAccess: 'read-only' }
  })
  expect(current.agents.permissions.shell).toBe('block')
  expect(readOnly).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('button', { name: 'Auto' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Manual' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Default' }))
  expect(await screen.findByRole('button', { name: 'Auto' })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await user.click(screen.getByRole('button', { name: 'Manual' }))
  expect(preferences.update).toHaveBeenLastCalledWith({
    skills: { manualOnly: true }
  })
})
