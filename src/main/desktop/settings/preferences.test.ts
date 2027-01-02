import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PreferencePatchSchema } from '@shared/ipc/schemas/preferences'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPathRegistry } from '../paths'
import { PreferencesStore } from './preferences'

describe('PreferencesStore', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createStore(): Promise<{ store: PreferencesStore; settingsFile: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'mico-prefs-'))
    dirs.push(dir)
    const { settingsFile } = createPathRegistry(dir)
    const store = await PreferencesStore.open(settingsFile)
    return { store, settingsFile }
  }

  it('user updates partial nested sections when saving, then sibling fields survive and listeners fire', async () => {
    const { store, settingsFile } = await createStore()
    const listener = vi.fn<() => void>()
    const stop = store.onChange(listener)

    await store.update({
      agents: {
        defaultApprovalMode: 'auto',
        sandbox: { denyNetwork: true },
        harness: { reasoningSandwich: { enabled: true } }
      }
    })
    const afterSecond = await store.update({
      agents: {
        sandbox: { failClosed: true }
      }
    })

    expect(afterSecond.agents.defaultApprovalMode).toBe('auto')
    expect(afterSecond.agents.sandbox.denyNetwork).toBe(true)
    expect(afterSecond.agents.sandbox.failClosed).toBe(true)
    expect(afterSecond.agents.harness.reasoningSandwich.enabled).toBe(true)
    expect(listener).toHaveBeenCalledTimes(2)
    stop()

    const reloaded = await PreferencesStore.open(settingsFile)
    expect(reloaded.get().agents.sandbox).toMatchObject({
      mode: 'auto',
      denyNetwork: true,
      failClosed: true
    })
  })

  it('user parses partial IPC patches when updating sibling desktop and sandbox fields, then defaults never clobber saved values', async () => {
    const { store } = await createStore()

    await store.update(
      PreferencePatchSchema.parse({
        desktop: { applicationInputBudgetTokens: 48_000 },
        agents: { sandbox: { failClosed: true, deniedReadPaths: ['~/.aws'] } }
      })
    )
    const afterSibling = await store.update(
      PreferencePatchSchema.parse({
        desktop: { cacheRetention: 'long' },
        agents: { sandbox: { denyNetwork: true } }
      })
    )

    expect(afterSibling.desktop.applicationInputBudgetTokens).toBe(48_000)
    expect(afterSibling.desktop.cacheRetention).toBe('long')
    expect(afterSibling.agents.sandbox).toMatchObject({
      mode: 'auto',
      failClosed: true,
      denyNetwork: true,
      deniedReadPaths: ['~/.aws']
    })
  })

  it('user migrates legacy reading host keys when launching twice, then migration applies once only', async () => {
    const { store } = await createStore()
    const migrated = await store.migrateLegacy({
      thinkingDepth: 'high'
    })
    expect(migrated.agents.defaultApprovalMode).toBe('ask')
    expect(migrated.desktop.defaultThinkingDepth).toBe('high')

    await store.update({
      agents: { defaultApprovalMode: 'turbo' },
      desktop: { defaultThinkingDepth: 'low' }
    })

    const second = await store.migrateLegacy({
      thinkingDepth: 'high'
    })
    expect(second.agents.defaultApprovalMode).toBe('turbo')
    expect(second.desktop.defaultThinkingDepth).toBe('low')
  })

  it('user upgrades from legacy settings when reserved prompts or blank titleModel exist, then normalization preserves data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-prefs-legacy-'))
    dirs.push(dir)
    const { settingsFile } = createPathRegistry(dir)
    await writeFile(
      settingsFile,
      JSON.stringify({
        desktop: { titleModel: '   ', compactionModel: '' },
        skills: {},
        agents: {
          defaultPermissionMode: 'acceptEdits',
          defaultApprovalMode: 'accept-edits',
          permissions: { autoClassify: { enabled: true, timeoutMs: 8000 } }
        },
        workspace: {
          prompts: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              name: 'compact',
              description: 'Custom compact',
              content: 'Summarize gently',
              projectId: null
            }
          ]
        }
      }),
      'utf8'
    )

    const store = await PreferencesStore.open(settingsFile)
    expect(store.get().agents.defaultApprovalMode).toBe('ask')
    expect(store.get().agents.permissions.autoClassify.timeoutMs).toBe(8000)
    expect(store.get().desktop.titleModel).toBeNull()
    expect(store.get().desktop.compactionModel).toBeNull()
    expect(store.get().workspace.prompts[0]?.name).toBe('compact-custom')
  })
})
