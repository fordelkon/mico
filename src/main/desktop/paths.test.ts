import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createPathRegistry } from './paths'

describe('PathRegistry', () => {
  it('user builds a path registry when starting Mico, then canonical paths resolve and the registry is frozen', () => {
    const root = join('/var/data', 'mico-profile')
    const paths = createPathRegistry(root)

    expect(paths.userDataDir).toBe(root)
    expect(paths.sessionsDb).toBe(join(root, 'sessions.db'))
    expect(paths.catalogDb).toBe(join(root, 'catalog.db'))
    expect(paths.providersDb).toBe(join(root, 'providers.db'))
    expect(paths.memoryDir).toBe(join(root, 'memory'))
    expect(paths.memoryDb).toBe(join(root, 'memory', 'memory.db'))
    expect(paths.settingsFile).toBe(join(root, 'settings.json'))
    expect(paths.networkFile).toBe(join(root, 'network.json'))
    expect(paths.appearanceFile).toBe(join(root, 'preferences.json'))
    expect(paths.tasksFile).toBe(join(root, 'tasks.json'))
    expect(paths.secretsFile).toBe(join(root, 'secrets.json'))

    expect(Object.isFrozen(paths)).toBe(true)
    expect(() => Object.assign(paths, { sessionsDb: '/tmp/override.db' })).toThrow(TypeError)
  })

  it('user passes an empty or NUL path when creating a path registry, then validation rejects immediately', () => {
    expect(() => createPathRegistry('')).toThrow('userDataDir')
    expect(() => createPathRegistry('   ')).toThrow('userDataDir')
    expect(() => createPathRegistry('/tmp/bad\0dir')).toThrow('userDataDir')
  })
})
