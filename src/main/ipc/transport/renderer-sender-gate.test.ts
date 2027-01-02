import { EventEmitter } from 'node:events'
import { IpcChannel } from '@shared/IpcChannel'
import type { CompactionOutcome } from '@shared/ipc/schemas/sessions'
import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import type { EventSender } from './event-emitter'
import { RendererSenderGate } from './renderer-sender-gate'

function createFakeEvent({
  id,
  frameDestroyed = false,
  senderDestroyed = false
}: {
  id: number
  frameDestroyed?: boolean
  senderDestroyed?: boolean
}) {
  const emitter = new EventEmitter()
  const senderFrame = {
    isDestroyed: vi.fn<() => boolean>(() => frameDestroyed)
  }
  const onSpy = vi.fn<(event: string, listener: Parameters<EventEmitter['on']>[1]) => void>(
    (event, listener) => {
      emitter.on(event, listener)
    }
  )
  const onceSpy = vi.fn<(event: string, listener: Parameters<EventEmitter['once']>[1]) => void>(
    (event, listener) => {
      emitter.once(event, listener)
    }
  )
  const sendSpy = vi.fn<EventSender['send']>()
  const sender = {
    id,
    mainFrame: senderFrame,
    isDestroyed: vi.fn<() => boolean>(() => senderDestroyed),
    on: onSpy,
    once: onceSpy,
    send: sendSpy
  }
  // SAFETY: RendererSenderGate consumes only sender identity, liveness, event hooks, and send.
  const event = Object.assign(Object.create(null) as IpcMainInvokeEvent, {
    sender,
    senderFrame
  })
  return { emitter, event, onSpy, onceSpy, sendSpy, sender, senderFrame }
}

describe('RendererSenderGate', () => {
  it('user starts both turns and compactions from one window when lifecycle events attach, then listeners register once and tear down both', async () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const first = createFakeEvent({ id: 7 })
    const second = createFakeEvent({ id: 8 })
    const pendingFirst = Promise.withResolvers<CompactionOutcome>()
    const pendingSecond = Promise.withResolvers<CompactionOutcome>()

    gate.connectTurn(first.event)
    gate.connectTurn(first.event)
    const firstCompaction = gate.runCompaction(
      first.event,
      { sessionId: 'session-a', requestId: 'req-a' },
      () => pendingFirst.promise
    )
    const secondCompaction = gate.runCompaction(
      second.event,
      { sessionId: 'session-b', requestId: 'req-b' },
      () => pendingSecond.promise
    )

    expect(first.onSpy).toHaveBeenCalledTimes(2)
    expect(first.onceSpy).toHaveBeenCalledTimes(1)

    // Same-document and subframe navigations must not tear down active work.
    first.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    first.emitter.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(abortAllTurns).not.toHaveBeenCalled()
    expect(cancelCompaction).not.toHaveBeenCalled()

    // Main-frame cross-document navigation tears down only the navigating sender's turns and compactions.
    first.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(abortAllTurns).toHaveBeenCalledTimes(1)
    expect(abortAllTurns).toHaveBeenCalledWith('7')
    expect(cancelCompaction).toHaveBeenCalledTimes(1)
    expect(cancelCompaction).toHaveBeenCalledWith('session-a')

    // Renderer crash tears down the crashed sender's work as well.
    first.emitter.emit('render-process-gone')
    expect(abortAllTurns).toHaveBeenCalledTimes(2)
    expect(cancelCompaction).toHaveBeenCalledTimes(2)

    pendingFirst.resolve({ status: 'cancelled' })
    pendingSecond.resolve({ status: 'cancelled' })
    await Promise.all([firstCompaction, secondCompaction])
  })

  it('user registers keyed sender cleanups when sharing one window, then teardown runs them without duplicate listeners', () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const fake = createFakeEvent({ id: 15 })
    const firstTerminalCleanup = vi.fn<() => void>()
    const replacementTerminalCleanup = vi.fn<() => void>()
    const manualCleanup = vi.fn<() => void>()

    gate.connectTurn(fake.event)
    gate.registerCleanup(fake.event.sender, 'terminal:events', firstTerminalCleanup)
    gate.registerCleanup(fake.event.sender, 'terminal:events', replacementTerminalCleanup)
    const unregisterManual = gate.registerCleanup(fake.event.sender, 'manual', manualCleanup)

    // Replacing a key invokes the prior cleanup so no subscription leaks, and listeners stay singular.
    expect(firstTerminalCleanup).toHaveBeenCalledTimes(1)
    expect(fake.onSpy).toHaveBeenCalledTimes(2)
    expect(fake.onceSpy).toHaveBeenCalledTimes(1)

    unregisterManual()
    fake.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(replacementTerminalCleanup).not.toHaveBeenCalled()

    fake.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(replacementTerminalCleanup).toHaveBeenCalledTimes(1)
    expect(manualCleanup).not.toHaveBeenCalled()

    // Re-registering after navigation reuses the existing lifecycle hooks and runs on crash/destroy.
    const afterReload = vi.fn<() => void>()
    gate.registerCleanup(fake.event.sender, 'terminal:events', afterReload)
    expect(fake.onSpy).toHaveBeenCalledTimes(2)
    fake.emitter.emit('render-process-gone')
    expect(afterReload).toHaveBeenCalledTimes(1)

    // Registering on an already-destroyed sender runs cleanup immediately.
    const destroyed = createFakeEvent({ id: 16, senderDestroyed: true })
    const immediateCleanup = vi.fn<() => void>()
    gate.registerCleanup(destroyed.event.sender, 'terminal:events', immediateCleanup)
    expect(immediateCleanup).toHaveBeenCalledTimes(1)
    expect(destroyed.onSpy).not.toHaveBeenCalled()
  })

  it('user subscribes lazily with ensureSubscription when sender stays alive, throws, or navigates, then lifecycle detaches idempotently', () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })

    // Destroyed frame is skipped before attaching.
    const deadFrame = createFakeEvent({ id: 50, frameDestroyed: true })
    const skippedAttach = vi.fn<() => () => void>()
    gate.ensureSubscription(deadFrame.event.sender, 'stream:a', skippedAttach)
    expect(skippedAttach).not.toHaveBeenCalled()

    // Idempotent attachment: second call for the same key is a no-op.
    const live = createFakeEvent({ id: 51 })
    const stopFirst = vi.fn<() => void>()
    let emitFocus: ((focused: boolean) => void) | undefined
    const attach = vi.fn<
      (ctx: {
        send: (ch: IpcChannel.WindowControls_FocusChanged, v: boolean) => void
      }) => () => void
    >(({ send }) => {
      emitFocus = (focused) => send(IpcChannel.WindowControls_FocusChanged, focused)
      return stopFirst
    })

    gate.ensureSubscription(live.event.sender, 'stream:a', attach)
    gate.ensureSubscription(live.event.sender, 'stream:a', attach)
    expect(attach).toHaveBeenCalledTimes(1)

    emitFocus?.(true)
    expect(live.sendSpy).toHaveBeenCalledWith(IpcChannel.WindowControls_FocusChanged, true)

    // Throwing during send detaches once and allows clean re-attachment.
    live.sendSpy.mockImplementationOnce(() => {
      throw new Error('Frame disposed')
    })
    emitFocus?.(false)
    expect(stopFirst).toHaveBeenCalledTimes(1)

    const stopSecond = vi.fn<() => void>()
    gate.ensureSubscription(live.event.sender, 'stream:a', () => stopSecond)
    live.emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(stopSecond).toHaveBeenCalledTimes(1)

    // Failed attach cleans up its slot so subsequent attach attempts can succeed.
    expect(() =>
      gate.ensureSubscription(live.event.sender, 'stream:b', () => {
        throw new Error('Attach boom')
      })
    ).toThrow('Attach boom')
    const stopAfterFailure = vi.fn<() => void>()
    gate.ensureSubscription(live.event.sender, 'stream:b', () => stopAfterFailure)
    live.emitter.emit('destroyed')
    expect(stopAfterFailure).toHaveBeenCalledTimes(1)
  })

  it('user loses a window when one registered cleanup throws, then sibling cleanups and teardown still complete', () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const fake = createFakeEvent({ id: 19 })
    const siblingCleanup = vi.fn<() => void>()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      gate.connectTurn(fake.event)
      gate.registerCleanup(fake.event.sender, 'failing', () => {
        throw new Error('Cleanup failed')
      })
      gate.registerCleanup(fake.event.sender, 'sibling', siblingCleanup)

      fake.emitter.emit('destroyed')

      expect(abortAllTurns).toHaveBeenCalledWith('19')
      expect(siblingCleanup).toHaveBeenCalledTimes(1)
      expect(errorLog).toHaveBeenCalledOnce()
    } finally {
      errorLog.mockRestore()
    }
  })

  it('user receives push events when a turn streams, then valid events deliver and send failures abort', () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const fake = createFakeEvent({ id: 12 })

    const connection = gate.connectTurn(fake.event)
    connection.emitTurnEvent({ type: 'finish', requestId: 'req-1' })
    connection.emitTitleUpdate({ sessionId: 'session-1', title: 'Summary title' })

    expect(fake.sendSpy).toHaveBeenNthCalledWith(1, IpcChannel.Chat_TurnEvent, {
      type: 'finish',
      requestId: 'req-1'
    })
    expect(fake.sendSpy).toHaveBeenNthCalledWith(2, IpcChannel.Sessions_TitleUpdated, {
      sessionId: 'session-1',
      title: 'Summary title'
    })

    fake.sendSpy.mockImplementationOnce(() => {
      throw new Error('Frame disposed')
    })
    connection.emitTitleUpdate({ sessionId: 'session-1', title: 'Ignored failure' })
    expect(abortAllTurns).not.toHaveBeenCalled()

    fake.sendSpy.mockImplementationOnce(() => {
      throw new Error('Frame disposed')
    })
    connection.emitTurnEvent({ type: 'finish', requestId: 'req-2' })
    expect(abortAllTurns).toHaveBeenCalledWith('12')
  })

  it('user runs competing compactions or cancels from another window when one is active, then ownership and concurrency are enforced', async () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const owner = createFakeEvent({ id: 21 })
    const intruder = createFakeEvent({ id: 22 })
    const pending = Promise.withResolvers<CompactionOutcome>()

    const running = gate.runCompaction(
      owner.event,
      { sessionId: 'session-1', requestId: 'req-1' },
      () => pending.promise
    )

    await expect(
      gate.runCompaction(owner.event, { sessionId: 'session-1', requestId: 'req-2' }, async () => ({
        status: 'cancelled'
      }))
    ).rejects.toThrow('A summary is already running for this session.')

    await expect(
      gate.cancelCompaction(intruder.event, { sessionId: 'session-1', requestId: 'req-1' })
    ).rejects.toThrow('another window')
    expect(cancelCompaction).not.toHaveBeenCalled()

    await gate.cancelCompaction(owner.event, { sessionId: 'session-1', requestId: 'other-req' })
    expect(cancelCompaction).not.toHaveBeenCalled()

    await gate.cancelCompaction(owner.event, { sessionId: 'session-1', requestId: 'req-1' })
    expect(cancelCompaction).toHaveBeenCalledWith('session-1')

    pending.resolve({ status: 'cancelled' })
    await expect(running).resolves.toEqual({ status: 'cancelled' })
  })

  it('user loses the render frame when turn events emit, then active turns abort and nothing sends', () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockResolvedValue(undefined)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const fake = createFakeEvent({ id: 31, frameDestroyed: true })

    const connection = gate.connectTurn(fake.event)
    connection.emitTitleUpdate({ sessionId: 'session-1', title: 'Skipped' })
    expect(fake.sendSpy).not.toHaveBeenCalled()
    expect(abortAllTurns).not.toHaveBeenCalled()

    connection.emitTurnEvent({ type: 'finish', requestId: 'req-1' })
    expect(fake.sendSpy).not.toHaveBeenCalled()
    expect(abortAllTurns).toHaveBeenCalledWith('31')
  })

  it('user closes a window when turns and compactions are active, then teardown untracks the sender and logs cancel failures', async () => {
    const abortAllTurns = vi.fn<(ownerId: string) => void>()
    const failedCancel = Promise.withResolvers<void>()
    const cancelCompaction = vi
      .fn<(sessionId: string) => Promise<void>>()
      .mockReturnValue(failedCancel.promise)
    const gate = new RendererSenderGate({ abortAllTurns, cancelCompaction })
    const owner = createFakeEvent({ id: 41 })
    const pending = Promise.withResolvers<CompactionOutcome>()
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      gate.connectTurn(owner.event)
      const running = gate.runCompaction(
        owner.event,
        { sessionId: 'session-1', requestId: 'req-1' },
        () => pending.promise
      )

      owner.emitter.emit('destroyed')
      expect(abortAllTurns).toHaveBeenCalledWith('41')
      expect(cancelCompaction).toHaveBeenCalledWith('session-1')

      failedCancel.reject(new Error('Storage closed'))
      await failedCancel.promise.catch(() => undefined)
      await Promise.resolve()
      expect(log).toHaveBeenCalledWith(
        'Could not settle a conversation summary after renderer teardown.',
        expect.any(Error)
      )

      // Sender was removed from trackedSenders on 'destroyed', so reconnecting attaches fresh listeners.
      gate.connectTurn(owner.event)
      expect(owner.onceSpy).toHaveBeenCalledTimes(2)

      pending.resolve({ status: 'cancelled' })
      await expect(running).resolves.toEqual({ status: 'cancelled' })
    } finally {
      log.mockRestore()
    }
  })
})
