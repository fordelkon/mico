import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_DISPOSE_TIMEOUT_MS,
  disposeServicesLifo,
  LifoDisposer,
  registerAppQuitHandler,
  registerWindowClosingHandlers,
  runStartupPhases
} from './lifecycle'

afterEach(() => {
  vi.useRealTimers()
})

function createQuitFixture(prepareToQuit: () => Promise<void>, confirm?: () => boolean) {
  // Electron's native application event loop is the external seam.
  const app = Object.assign(new EventEmitter(), {
    quit: vi.fn<() => void>(() => app.emit('before-quit', event))
  })
  const event = { preventDefault: vi.fn<() => void>() }
  const dispose = vi.fn<() => void>()
  registerAppQuitHandler({ app, confirm, dispose, prepareToQuit })
  return { app, dispose, event }
}

describe('application quit lifecycle', () => {
  it('user quits with pending drafts when quit repeats, then releases resources only after saving', async () => {
    const drain = Promise.withResolvers<void>()
    const prepareToQuit = vi.fn<() => Promise<void>>(() => drain.promise)
    const fixture = createQuitFixture(prepareToQuit)

    fixture.app.emit('before-quit', fixture.event)
    fixture.app.emit('before-quit', fixture.event)
    expect(fixture.event.preventDefault).toHaveBeenCalledTimes(2)
    expect(prepareToQuit).toHaveBeenCalledOnce()
    expect(fixture.dispose).not.toHaveBeenCalled()

    drain.resolve()
    await drain.promise
    await Promise.resolve()
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect(fixture.app.quit).toHaveBeenCalledOnce()
    expect(fixture.event.preventDefault).toHaveBeenCalledTimes(2)
  })

  it('user declines quit when confirmation returns false, then shutdown aborts and a subsequent quit succeeds', async () => {
    const prepareToQuit = vi.fn<() => Promise<void>>(async () => undefined)
    const confirm = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const fixture = createQuitFixture(prepareToQuit, confirm)

    fixture.app.emit('before-quit', fixture.event)
    await Promise.resolve()
    expect(fixture.event.preventDefault).toHaveBeenCalledTimes(1)
    expect(prepareToQuit).not.toHaveBeenCalled()
    expect(fixture.dispose).not.toHaveBeenCalled()
    expect(fixture.app.quit).not.toHaveBeenCalled()

    fixture.app.emit('before-quit', fixture.event)
    await Promise.resolve()
    await Promise.resolve()
    expect(prepareToQuit).toHaveBeenCalledOnce()
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect(fixture.app.quit).toHaveBeenCalledOnce()
  })

  it('user quits when resource disposal fails, then native shutdown still resumes', async () => {
    const fixture = createQuitFixture(async () => undefined)
    fixture.dispose.mockImplementation(() => {
      throw new Error('Resource already closed')
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      fixture.app.emit('before-quit', fixture.event)
      await Promise.resolve()
      await Promise.resolve()

      expect(fixture.app.quit).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith(
        'Failed to dispose application resources before quitting',
        expect.any(Error)
      )
    } finally {
      log.mockRestore()
    }
  })

  it('user quits when draft preparation fails, then shutdown still completes', async () => {
    const drain = Promise.withResolvers<void>()
    const fixture = createQuitFixture(() => drain.promise)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      fixture.app.emit('before-quit', fixture.event)
      drain.reject(new Error('Renderer unavailable'))
      await drain.promise.catch(() => undefined)
      await Promise.resolve()

      expect(fixture.dispose).toHaveBeenCalledOnce()
      expect(fixture.app.quit).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith(
        'Failed to drain provider drafts before quitting',
        expect.any(Error)
      )
    } finally {
      log.mockRestore()
    }
  })
})

type CloseEvent = { preventDefault: () => void }

class TestWindow {
  private closeListeners: ((event: CloseEvent) => void)[] = []
  private closedListeners: (() => void)[] = []

  private destroyed = false

  private readonly contents = {
    id: 1
  }

  get webContents() {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    return this.contents
  }

  on(event: 'close', listener: (event: CloseEvent) => void): void
  on(event: 'closed', listener: () => void): void
  on(event: 'close' | 'closed', listener: (event: CloseEvent) => void): void {
    if (event === 'close') {
      this.closeListeners = [...this.closeListeners, listener]
    } else {
      this.closedListeners = [
        ...this.closedListeners,
        () => listener({ preventDefault: () => undefined })
      ]
    }
  }

  emit(_event: 'closed'): void {
    for (const listener of this.closedListeners) listener()
  }

  destroyForTest(): void {
    this.destroyed = true
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  readonly close = vi.fn<() => void>()

  readonly hide = vi.fn<() => void>()

  requestClose() {
    const event = { preventDefault: vi.fn<() => void>() }
    for (const listener of this.closeListeners) listener(event)
    return event
  }
}

describe('registerWindowClosingHandlers', () => {
  it('user closes with a tray when drafts exist, then the window hides without saving', () => {
    const window = new TestWindow()
    const flushProviderDraft = vi.fn<(window: TestWindow) => Promise<void>>()
    registerWindowClosingHandlers({
      closingWindowIds: new Set(),
      flushProviderDraft,
      shouldKeepWindowOpen: () => true,
      window
    })

    const event = window.requestClose()

    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(window.hide).toHaveBeenCalledOnce()
    expect(flushProviderDraft).not.toHaveBeenCalled()
  })

  it('user closes twice when drafts are saving, then the renderer stays until the save settles', async () => {
    const window = new TestWindow()
    const drain = Promise.withResolvers<void>()
    const flushProviderDraft = vi.fn<(window: TestWindow) => Promise<void>>(() => drain.promise)
    registerWindowClosingHandlers({
      closingWindowIds: new Set(),
      flushProviderDraft,
      shouldKeepWindowOpen: () => false,
      window
    })

    window.requestClose()
    const repeated = window.requestClose()
    expect(repeated.preventDefault).toHaveBeenCalledOnce()
    expect(window.close).not.toHaveBeenCalled()
    expect(flushProviderDraft).toHaveBeenCalledOnce()

    drain.resolve()
    await drain.promise
    expect(window.close).toHaveBeenCalledOnce()
    expect(window.requestClose().preventDefault).not.toHaveBeenCalled()
  })

  it('user closes when the renderer disappears during saving, then no destroyed window is closed', async () => {
    const window = new TestWindow()
    const drain = Promise.withResolvers<void>()
    registerWindowClosingHandlers({
      closingWindowIds: new Set(),
      flushProviderDraft: () => drain.promise,
      shouldKeepWindowOpen: () => false,
      window
    })
    window.requestClose()
    window.destroyForTest()
    drain.resolve()
    await drain.promise

    expect(window.close).not.toHaveBeenCalled()
  })

  it('user sees safe cleanup when the window is destroyed, then the closing set clears', () => {
    const window = new TestWindow()
    const closingWindowIds = new Set([1])
    registerWindowClosingHandlers({
      closingWindowIds,
      flushProviderDraft: async () => undefined,
      shouldKeepWindowOpen: () => false,
      window
    })

    window.destroyForTest()

    expect(() => window.emit('closed')).not.toThrow()
    expect(closingWindowIds).toEqual(new Set())
  })

  it('user closes a window when draft flush rejects, then the error is logged and the window still closes', async () => {
    const window = new TestWindow()
    const drain = Promise.withResolvers<void>()
    registerWindowClosingHandlers({
      closingWindowIds: new Set(),
      flushProviderDraft: () => drain.promise,
      shouldKeepWindowOpen: () => false,
      window
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      window.requestClose()
      drain.reject(new Error('Draft flush failed'))
      await drain.promise.catch(() => undefined)
      await Promise.resolve()

      expect(log).toHaveBeenCalledWith(
        'Failed to drain provider drafts before closing the window',
        expect.any(Error)
      )
      expect(window.close).toHaveBeenCalledOnce()
      expect(window.requestClose().preventDefault).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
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
