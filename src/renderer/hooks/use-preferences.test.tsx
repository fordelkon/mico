import { stubWindowApi } from '@renderer/test/window-api'
import type { PreferencesAPI, TasksAPI } from '@shared/ipc/contracts'
import { type Preferences, PreferencesSchema } from '@shared/ipc/schemas/preferences'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { runLegacyStorageMigrations, usePreferences } from './use-preferences'

function createFakePreferencesApi() {
  let state: Preferences = PreferencesSchema.parse({
    desktop: {},
    skills: {},
    agents: {},
    workspace: {}
  })
  const listeners = new Set<(snapshot: Preferences) => void>()

  const api: PreferencesAPI = {
    get: vi.fn<PreferencesAPI['get']>(async () => state),
    update: vi.fn<PreferencesAPI['update']>(async (patch) => {
      state = PreferencesSchema.parse({
        desktop: { ...state.desktop, ...patch.desktop },
        skills: { ...state.skills, ...patch.skills },
        agents: { ...state.agents, ...patch.agents },
        workspace: { ...state.workspace, ...patch.workspace }
      })
      return state
    }),
    migrateLegacy: vi.fn<PreferencesAPI['migrateLegacy']>(async (legacy) => {
      state = PreferencesSchema.parse({
        ...state,
        agents: {
          ...state.agents,
          defaultPermissionMode: legacy.defaultPermissionMode ?? state.agents.defaultPermissionMode
        },
        desktop: {
          ...state.desktop,
          defaultThinkingDepth: legacy.thinkingDepth ?? state.desktop.defaultThinkingDepth
        }
      })
      return state
    }),
    onChange: vi.fn<PreferencesAPI['onChange']>((listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    })
  }

  return {
    api,
    emit(next: Preferences) {
      state = next
      for (const listener of listeners) listener(next)
    }
  }
}

describe('usePreferences store', () => {
  it('user updates two fields rapidly when multiple hooks subscribe, then patches queue without clobbering', async () => {
    const fake = createFakePreferencesApi()
    stubWindowApi({ preferences: fake.api })

    const first = renderHook(() => usePreferences('agents'))
    const second = renderHook(() => usePreferences('agents'))
    await waitFor(() => expect(first.result.current.value).toBeDefined())

    await act(async () => {
      await Promise.all([
        first.result.current.patch({ defaultPermissionMode: 'acceptEdits' }),
        second.result.current.patch({ promptPreset: 'frontier' })
      ])
    })

    expect(first.result.current.value?.defaultPermissionMode).toBe('acceptEdits')
    expect(first.result.current.value?.promptPreset).toBe('frontier')
    expect(second.result.current.value?.promptPreset).toBe('frontier')
  })

  it('user receives a host preference broadcast when another flow updates settings, then hook state syncs', async () => {
    const fake = createFakePreferencesApi()
    stubWindowApi({ preferences: fake.api })

    const hook = renderHook(() => usePreferences('desktop'))
    await waitFor(() => expect(hook.result.current.value).toBeDefined())

    const pushed = PreferencesSchema.parse({
      desktop: { cacheRetention: 'long' },
      skills: {},
      agents: {},
      workspace: {}
    })
    act(() => fake.emit(pushed))

    expect(hook.result.current.value?.cacheRetention).toBe('long')
  })

  it('user edits agent preferences when desktop consumers are mounted, then desktop consumers do not re-render', async () => {
    const fake = createFakePreferencesApi()
    stubWindowApi({ preferences: fake.api })

    let desktopRenders = 0
    let agentsRenders = 0
    const desktopHook = renderHook(() => {
      desktopRenders += 1
      return usePreferences('desktop')
    })
    const agentsHook = renderHook(() => {
      agentsRenders += 1
      return usePreferences('agents')
    })

    await waitFor(() => {
      expect(desktopHook.result.current.value).toBeDefined()
      expect(agentsHook.result.current.value).toBeDefined()
    })

    const baselineDesktopRenders = desktopRenders
    const baselineDesktopValue = desktopHook.result.current.value
    const baselineAgentsRenders = agentsRenders

    await act(async () => {
      const ok = await agentsHook.result.current.patch({ defaultPermissionMode: 'acceptEdits' })
      expect(ok).toBe(true)
    })

    expect(agentsHook.result.current.value?.defaultPermissionMode).toBe('acceptEdits')
    expect(agentsRenders).toBeGreaterThan(baselineAgentsRenders)
    expect(desktopRenders).toBe(baselineDesktopRenders)
    expect(desktopHook.result.current.value).toBe(baselineDesktopValue)
  })

  it('user receives a skills broadcast when desktop consumers are mounted, then desktop consumers do not re-render', async () => {
    const fake = createFakePreferencesApi()
    stubWindowApi({ preferences: fake.api })

    let desktopRenders = 0
    const desktopHook = renderHook(() => {
      desktopRenders += 1
      return usePreferences('desktop')
    })
    const skillsHook = renderHook(() => usePreferences('skills'))

    await waitFor(() => {
      expect(desktopHook.result.current.value).toBeDefined()
      expect(skillsHook.result.current.value).toBeDefined()
    })

    const baselineDesktopRenders = desktopRenders
    const pushed = PreferencesSchema.parse({
      desktop: {},
      skills: { trustPolicy: 'safe-only' },
      agents: {},
      workspace: {}
    })
    act(() => fake.emit(pushed))

    expect(skillsHook.result.current.value?.trustPolicy).toBe('safe-only')
    expect(desktopRenders).toBe(baselineDesktopRenders)
  })

  it('user launches with legacy localStorage reading and tasks when booting, then host migrations run and strip old keys', async () => {
    const fake = createFakePreferencesApi()
    const tasksManage = vi.fn<TasksAPI['manage']>(async () => ({ tasks: [] }))
    stubWindowApi({
      preferences: fake.api,
      tasks: { manage: tasksManage, onTriggered: () => () => undefined }
    })

    const storageMap = new Map<string, string>([
      [
        'mico.reading.v1',
        JSON.stringify({
          defaultPermissionMode: 'acceptEdits',
          thinkingDepth: 'high',
          density: 'compact'
        })
      ],
      [
        'mico.scheduled-tasks.v1',
        JSON.stringify([
          {
            id: '00000000-0000-4000-8000-000000000055',
            title: 'Old task',
            prompt: 'Check status',
            cadence: 'daily',
            time: '09:00',
            projectId: null,
            notes: '',
            enabled: true
          }
        ])
      ]
    ])
    const originalStorage = window.localStorage
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => storageMap.set(key, value),
        removeItem: (key: string) => storageMap.delete(key)
      }
    })

    try {
      await runLegacyStorageMigrations()
      expect(fake.api.migrateLegacy).toHaveBeenCalledWith({
        defaultPermissionMode: 'acceptEdits',
        thinkingDepth: 'high'
      })
      expect(tasksManage).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'migrate-legacy' })
      )
      const remainingReading: Record<string, string | number | boolean> = JSON.parse(
        storageMap.get('mico.reading.v1') ?? '{}'
      )
      expect(remainingReading).toMatchObject({ density: 'compact' })
      expect(remainingReading).not.toHaveProperty('defaultPermissionMode')
      expect(remainingReading).not.toHaveProperty('thinkingDepth')
      expect(storageMap.has('mico.scheduled-tasks.v1')).toBe(false)
    } finally {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: originalStorage
      })
    }
  })
})
