import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

import { registerAppQuitHandler, registerWindowClosingHandlers } from './lifecycle'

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
