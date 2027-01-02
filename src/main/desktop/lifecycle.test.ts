import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_DISPOSE_TIMEOUT_MS,
  disposeServicesLifo,
  LifoDisposer,
  runStartupPhases
} from './lifecycle'

afterEach(() => {
  vi.useRealTimers()
})

describe('runStartupPhases', () => {
  it('user starts desktop services when tasks span multiple phases, then tasks run in parallel within phases and phases wait in order', async () => {
    const events: string[] = []
    const dbGate = Promise.withResolvers<void>()
    const vaultGate = Promise.withResolvers<void>()

    const startup = runStartupPhases([
      {
        name: 'storage',
        tasks: [
          {
            name: 'sessions-db',
            run: async () => {
              events.push('start:sessions-db')
              await dbGate.promise
              events.push('done:sessions-db')
            }
          },
          {
            name: 'secret-vault',
            run: async () => {
              events.push('start:secret-vault')
              await vaultGate.promise
              events.push('done:secret-vault')
            }
          }
        ]
      },
      {
        name: 'empty-phase',
        tasks: []
      },
      {
        name: 'services',
        tasks: [
          {
            name: 'session-host',
            run: () => {
              events.push('run:session-host')
            }
          }
        ]
      }
    ])

    await Promise.resolve()
    expect(events).toEqual(['start:sessions-db', 'start:secret-vault'])

    vaultGate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['start:sessions-db', 'start:secret-vault', 'done:secret-vault'])

    dbGate.resolve()
    await startup
    expect(events).toEqual([
      'start:sessions-db',
      'start:secret-vault',
      'done:secret-vault',
      'done:sessions-db',
      'run:session-host'
    ])
  })

  it('user starts desktop services when an early phase task fails, then subsequent phases never begin', async () => {
    const laterTask = vi.fn<() => void>()

    await expect(
      runStartupPhases([
        {
          name: 'phase-1',
          tasks: [
            {
              name: 'failing-init',
              run: () => {
                throw new Error('Schema incompatible')
              }
            }
          ]
        },
        {
          name: 'phase-2',
          tasks: [{ name: 'later', run: laterTask }]
        }
      ])
    ).rejects.toThrow('Schema incompatible')

    expect(laterTask).not.toHaveBeenCalled()
  })
})

describe('LifoDisposer and disposeServicesLifo', () => {
  it('user shuts down registered services when quitting normally, then disposers execute once in LIFO order', async () => {
    const order: string[] = []
    const disposer = new LifoDisposer()
    disposer.register('sessions-db', () => {
      order.push('sessions-db')
    })
    disposer.register('mcp', async () => {
      order.push('mcp')
    })
    disposer.register('terminal', () => {
      order.push('terminal')
    })

    const first = await disposer.disposeAll()
    const second = await disposer.disposeAll()

    expect(order).toEqual(['terminal', 'mcp', 'sessions-db'])
    expect(first).toEqual({ timedOut: [], failed: [] })
    expect(second).toEqual({ timedOut: [], failed: [] })
    expect(() => disposer.register('late', () => undefined)).toThrow(
      'Cannot register disposer "late" after disposal has started.'
    )
  })

  it('user shuts down services when disposers throw or reject, then errors are isolated and remaining disposers still run', async () => {
    const order: string[] = []
    const summary = await disposeServicesLifo([
      {
        name: 'sessions-db',
        dispose: () => {
          order.push('sessions-db')
        }
      },
      {
        name: 'mcp',
        dispose: async () => {
          order.push('mcp')
          throw new Error('MCP pipe broken')
        }
      },
      {
        name: 'terminal',
        dispose: () => {
          order.push('terminal')
          throw new Error('PTY already gone')
        }
      }
    ])

    expect(order).toEqual(['terminal', 'mcp', 'sessions-db'])
    expect(summary).toEqual({
      timedOut: [],
      failed: [
        { name: 'terminal', message: 'PTY already gone' },
        { name: 'mcp', message: 'MCP pipe broken' }
      ]
    })
  })

  it('user shuts down services when a disposer hangs past its budget, then timeout prevents starvation of downstream cleanups', async () => {
    vi.useFakeTimers()
    const order: string[] = []
    const lateReject = Promise.withResolvers<void>()
    const disposer = new LifoDisposer()

    disposer.register('sessions-db', () => {
      order.push('sessions-db')
    })
    disposer.register('hung-mcp', async () => {
      order.push('hung-mcp')
      await lateReject.promise
    })
    disposer.register('tray', () => {
      order.push('tray')
    })

    const teardown = disposer.disposeAll()

    await vi.advanceTimersByTimeAsync(DEFAULT_DISPOSE_TIMEOUT_MS - 1)
    expect(order).toEqual(['tray', 'hung-mcp'])

    await vi.advanceTimersByTimeAsync(1)
    const summary = await teardown

    expect(order).toEqual(['tray', 'hung-mcp', 'sessions-db'])
    expect(summary).toEqual({
      timedOut: ['hung-mcp'],
      failed: []
    })

    // A late rejection after timeout must never surface as an unhandled rejection.
    lateReject.reject(new Error('Late failure after timeout'))
    await Promise.resolve()
  })
})
