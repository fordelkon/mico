import { stubWindowApi } from '@renderer/test/window-api'
import type { DesktopApi } from '@shared/ipc/contracts'
import {
  DEFAULT_TIMEOUTS,
  type SystemSettingsResult,
  type UsageRow
} from '@shared/ipc/schemas/system-settings'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { SettingsMain } from '../settings-main'
import type { NavigateSettings } from '../settings-navigation'
import { DataSettings } from './data-settings'
import { NetworkSettings } from './network-settings'
import { UsageSettings } from './usage-settings'

it('user enters a timeout when editing Network, then an invalid number explains how to recover', async () => {
  const manage = vi.fn<DesktopApi['systemSettings']['manage']>().mockResolvedValue({
    kind: 'network',
    settings: DEFAULT_TIMEOUTS
  })
  stubWindowApi({ systemSettings: { manage } })
  render(<NetworkSettings />)
  const input = await screen.findByRole('spinbutton', { name: 'First response in seconds' })
  const user = userEvent.setup()
  await user.type(input, '3601')
  expect(input).toHaveAccessibleDescription(/whole number.*1.*3,600/i)
  await user.keyboard('{Escape}')
  expect(input).toHaveValue('')
  expect(input).not.toHaveAttribute('aria-invalid')
  expect(manage).toHaveBeenCalledTimes(1)
})

it('user opens Data when there are no sessions, then the disabled backup explains why', async () => {
  stubWindowApi({
    systemSettings: {
      manage: async () => ({
        kind: 'storage',
        sessions: 0,
        sessionBytes: 0,
        providerBytes: 42,
        memoryBytes: 0,
        catalogBytes: 0,
        cacheBytes: 0
      })
    }
  })
  render(<DataSettings />)
  expect(await screen.findByRole('button', { name: 'Back up chats' })).toBeDisabled()
  expect(screen.getByText(/no conversations to back up/i)).toBeVisible()
})

it('user checks About when no command sandbox is available, then can review permissions', async () => {
  stubWindowApi({
    systemSettings: {
      manage: async () => ({
        kind: 'about',
        bashSandbox: 'none',
        version: '1.0',
        platform: 'win32',
        node: '26',
        chrome: '144',
        electron: '44'
      })
    }
  })
  const navigate = vi.fn<NavigateSettings>()
  render(<SettingsMain page="about" onNavigatePage={navigate} />)
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Review permissions' }))
  expect(navigate).toHaveBeenCalledWith('permissions')
})

it('user checks About when Windows detects MXC, then sees the offline process isolation capability', async () => {
  stubWindowApi({
    systemSettings: {
      manage: async () => ({
        kind: 'about',
        bashSandbox: 'mxc',
        version: '1.0',
        platform: 'win32 · x64',
        node: '26',
        chrome: '144',
        electron: '44'
      })
    }
  })
  render(<SettingsMain page="about" />)
  expect(await screen.findByText('Microsoft MXC')).toBeVisible()
  expect(screen.getByText(/process isolation with network access blocked/)).toBeVisible()
})

it('user changes periods when usage is loading, then the latest choice wins and only matching totals export', async () => {
  const row: UsageRow = {
    model: 'Local model',
    workspace: 'Project',
    runs: 1,
    failed: 0,
    calls: 0,
    checkpoints: 0,
    steps: 1,
    reportedSteps: 1,
    tokens: 17,
    input: 14,
    output: 3,
    cacheRead: null,
    cacheWrite: null
  }
  const pending = Promise.withResolvers<SystemSettingsResult>()
  const manage = vi
    .fn<DesktopApi['systemSettings']['manage']>()
    .mockResolvedValueOnce({ kind: 'usage', period: '30', rows: [row] })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      kind: 'usage',
      period: '90',
      rows: [{ ...row, model: 'Quarterly model' }]
    })
  stubWindowApi({ systemSettings: { manage } })
  render(<UsageSettings />)
  const user = userEvent.setup()
  const initial = await screen.findByText('Local model')
  const period = screen.getByRole('button', { name: 'Usage period' })
  await user.click(period)
  await user.click(screen.getByRole('menuitemradio', { name: 'Last 7 days' }))
  expect(initial).toBeVisible()
  expect(screen.getByRole('button', { name: 'Export JSON' })).toBeDisabled()
  expect(screen.getByText(/Showing.*30 days/i)).toBeVisible()
  await user.click(period)
  await user.click(screen.getByRole('menuitemradio', { name: 'Last 90 days' }))
  expect(await screen.findByText('Quarterly model')).toBeVisible()
  await act(async () => pending.resolve({ kind: 'usage', period: '7', rows: [] }))
  expect(screen.getByText('Quarterly model')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Export JSON' })).toBeEnabled()
})
