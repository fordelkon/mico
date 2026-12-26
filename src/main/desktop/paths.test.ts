import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPathRegistry } from './paths'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('PathRegistry', () => {
  it('user builds a path registry when starting Mico, then canonical paths resolve and the registry is frozen', () => {
    const root = join('/var/data', 'mico-profile')
    const paths = createPathRegistry(root)

    expect(paths.userDataDir).toBe(root)
    expect(paths.sessionsDb).toBe(join(root, 'sessions.db'))
    expect(paths.catalogDb).toBe(join(root, 'catalog.db'))
    expect(paths.providersDb).toBe(join(root, 'providers.db'))
    expect(paths.memoryDir).toBe(join(root, 'memory'))
    expect(paths.workspacesDir).toBe(join(root, 'workspaces'))
    expect(paths.settingsFile).toBe(join(root, 'settings.json'))
    expect(paths.networkFile).toBe(join(root, 'network.json'))
    expect(paths.appearanceFile).toBe(join(root, 'preferences.json'))

    expect(Object.isFrozen(paths)).toBe(true)
    expect(Object.isFrozen(paths.ensureDir)).toBe(true)
    expect(() => Object.assign(paths, { sessionsDb: '/tmp/override.db' })).toThrow(TypeError)
  })

  it('user ensures directories repeatedly when services initialize, then each directory is created at most once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-paths-test-'))
    tempDirs.push(root)
    const createdDirs: string[] = []
    const defaultPaths = createPathRegistry(root)

    await defaultPaths.ensureDir(defaultPaths.memoryDir)
    expect((await stat(defaultPaths.memoryDir)).isDirectory()).toBe(true)

    const mkdirGate = Promise.withResolvers<void>()
    const makeDir = vi.fn<(dirPath: string) => Promise<void>>(async (dirPath) => {
      createdDirs.push(dirPath)
      await mkdirGate.promise
    })
    const trackedPaths = createPathRegistry(root, { mkdir: makeDir })

    const first = trackedPaths.ensureDir(trackedPaths.workspacesDir)
    const concurrent = trackedPaths.ensureDir(`${trackedPaths.workspacesDir}${sep}`)
    mkdirGate.resolve()
    await Promise.all([first, concurrent])
    await trackedPaths.ensureDir(trackedPaths.workspacesDir)

    expect(makeDir).toHaveBeenCalledOnce()
    expect(createdDirs).toHaveLength(1)
  })

  it('user ensures a directory when the first creation fails, then a subsequent attempt retries cleanly', async () => {
    const makeDir = vi
      .fn<(dirPath: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('EACCES'))
      .mockResolvedValueOnce(undefined)
    const paths = createPathRegistry('/tmp/mico-retry', { mkdir: makeDir })

    await expect(paths.ensureDir(paths.memoryDir)).rejects.toThrow('EACCES')
    await expect(paths.ensureDir(paths.memoryDir)).resolves.toBeUndefined()
    expect(makeDir).toHaveBeenCalledTimes(2)
  })

  it('user passes an empty or NUL path when creating or ensuring paths, then validation rejects immediately', async () => {
    expect(() => createPathRegistry('')).toThrow('userDataDir')
    expect(() => createPathRegistry('   ')).toThrow('userDataDir')
    expect(() => createPathRegistry('/tmp/bad\0dir')).toThrow('userDataDir')

    const paths = createPathRegistry('/tmp/mico-valid')
    await expect(paths.ensureDir('')).rejects.toThrow('dirPath')
    await expect(paths.ensureDir('/tmp/bad\0subdir')).rejects.toThrow('dirPath')
  })
})
