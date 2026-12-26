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
  it.each([
    { outcome: 'succeeds', saved: true, mode: 'auto', preset: 'frontier' },
    { outcome: 'fails', saved: false, mode: 'ask', preset: 'standard' }
  ])(
    'user queues a change when the prior save $outcome, then it uses the last saved value',
    async ({ saved, mode, preset }) => {
      const fake = createFakePreferencesApi()
      const started = Promise.withResolvers<void>()
      const firstSave = Promise.withResolvers<void>()
      const update = vi
        .fn<PreferencesAPI['update']>(fake.api.update)
        .mockImplementationOnce(async (patch) => {
          started.resolve()
          await firstSave.promise
          if (!saved) throw new Error('Storage unavailable')
          return fake.api.update(patch)
        })
      stubWindowApi({ preferences: { ...fake.api, update } })
      const first = renderHook(() => usePreferences('agents'))
      const second = renderHook(() => usePreferences('agents'))
      await waitFor(() => expect(first.result.current.value).toBeDefined())

      await act(async () => {
        const initial = first.result.current.patch({ defaultApprovalMode: 'auto' })
        const queued = second.result.current.patch((current) => ({
          promptPreset: current.defaultApprovalMode === 'auto' ? 'frontier' : 'standard'
        }))
        await started.promise
        expect(update).toHaveBeenCalledOnce()
        firstSave.resolve()
        expect(await Promise.all([initial, queued])).toEqual([saved, true])
      })

      expect(update).toHaveBeenLastCalledWith({ agents: { promptPreset: preset } })
      expect(first.result.current.value?.defaultApprovalMode).toBe(mode)
      expect(second.result.current.value?.promptPreset).toBe(preset)
      expect(second.result.current.saving).toBe(false)
      expect(second.result.current.error).toBeUndefined()
    }
  )

  it('user receives a host broadcast when the initial read is pending, then a late read cannot undo it', async () => {
    const fake = createFakePreferencesApi()
    const pendingRead = Promise.withResolvers<Preferences>()
    const previous = await fake.api.get()
    stubWindowApi({ preferences: { ...fake.api, get: () => pendingRead.promise } })
    const hook = renderHook(() => usePreferences('desktop'))
    const pushed = PreferencesSchema.parse({
      ...previous,
      desktop: { ...previous.desktop, cacheRetention: 'long' }
    })
    act(() => fake.emit(pushed))
    expect(hook.result.current.value?.cacheRetention).toBe('long')
    await act(async () => pendingRead.resolve(previous))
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
      const ok = await agentsHook.result.current.patch({ defaultApprovalMode: 'auto' })
      expect(ok).toBe(true)
    })

    expect(agentsHook.result.current.value?.defaultApprovalMode).toBe('auto')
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
