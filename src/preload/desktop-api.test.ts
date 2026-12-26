import { EventEmitter } from 'node:events'
import { IpcError, ipcErr, ipcOk } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { EventChannel, IpcEventPayload } from '@shared/ipc/contracts'
import type { IpcRendererEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { createDesktopApi, type PreloadTransport } from './desktop-api'

function createFakeTransport() {
  const emitter = new EventEmitter()
  const invoke = vi.fn<PreloadTransport['invoke']>()
  const send = vi.fn<PreloadTransport['send']>()
  const on = vi.fn<PreloadTransport['on']>((channel, listener) => {
    emitter.on(channel, listener)
  })
  const removeListener = vi.fn<PreloadTransport['removeListener']>((channel, listener) => {
    emitter.removeListener(channel, listener)
  })

  // SAFETY: preload event wrappers ignore the Electron event metadata object.
  const dummyEvent = Object.create(null) as IpcRendererEvent

  return {
    transport: { invoke, on, removeListener, send } satisfies PreloadTransport,
    invoke,
    on,
    removeListener,
    send,
    emitEvent<C extends EventChannel>(channel: C, payload: IpcEventPayload<C>) {
      emitter.emit(channel, dummyEvent, payload)
    },
    emitSignal(channel: string) {
      emitter.emit(channel, dummyEvent)
    },
    listenerCount(channel: string) {
      return emitter.listenerCount(channel)
    }
  }
}

describe('createDesktopApi', () => {
  it('user calls preload invoke methods when main returns IpcResult envelopes, then data unwraps and channels forward', async () => {
    const fake = createFakeTransport()
    fake.invoke
      .mockResolvedValueOnce(ipcOk(true))
      .mockResolvedValueOnce(
        ipcOk({
          id: 'session-1',
          title: 'Renamed',
          defaultProfile: null,
          createdAt: 1,
          updatedAt: 2,
          lastActivityAt: 2
        })
      )
      .mockResolvedValueOnce(ipcOk(undefined))
    const api = createDesktopApi(fake.transport, 'darwin')

    expect(api.windowControls.platform).toBe('darwin')
    await expect(api.windowControls.isFocused()).resolves.toBe(true)
    await expect(
      api.sessions.rename({ sessionId: 'session-1', title: 'Renamed' })
    ).resolves.toMatchObject({ id: 'session-1', title: 'Renamed' })
    await expect(api.windowControls.minimize()).resolves.toBeUndefined()

    expect(fake.invoke).toHaveBeenNthCalledWith(1, IpcChannel.WindowControls_IsFocused)
    expect(fake.invoke).toHaveBeenNthCalledWith(2, IpcChannel.Sessions_Rename, {
      sessionId: 'session-1',
      title: 'Renamed'
    })
    expect(fake.invoke).toHaveBeenNthCalledWith(3, IpcChannel.WindowControls_Minimize)
  })

  it('user calls a preload invoke method when main returns an error IpcResult, then IpcError preserves code, message, and details', async () => {
    const fake = createFakeTransport()
    fake.invoke.mockResolvedValueOnce(
      ipcErr('INVALID_INPUT', 'Invalid session rename', { field: 'title', maxLength: 120 })
    )
    const api = createDesktopApi(fake.transport, 'darwin')

    let caught: IpcError | undefined
    try {
      await api.sessions.rename({ sessionId: 'session-1', title: '' })
    } catch (error) {
      if (error instanceof IpcError) {
        caught = error
      }
    }

    expect(caught).toBeInstanceOf(IpcError)
    expect(caught).toBeInstanceOf(Error)
    expect(caught?.code).toBe('INVALID_INPUT')
    expect(caught?.message).toBe('Invalid session rename')
    expect(caught?.details).toEqual({ field: 'title', maxLength: 120 })
  })

  it('user runs on an unrecognized platform when creating preload API, then platform falls back to linux', () => {
    const fake = createFakeTransport()

    expect(createDesktopApi(fake.transport, 'win32').windowControls.platform).toBe('win32')
    expect(createDesktopApi(fake.transport, 'freebsd').windowControls.platform).toBe('linux')
  })

  it('user subscribes and unsubscribes to push events when listening in renderer, then payloads route and listeners detach cleanly', () => {
    const fake = createFakeTransport()
    const api = createDesktopApi(fake.transport, 'linux')
    const onFocus = vi.fn<(isFocused: boolean) => void>()
    const onTitle = vi.fn<(update: { sessionId: string; title: string }) => void>()
    const onTurn = vi.fn<(event: IpcEventPayload<IpcChannel.Chat_TurnEvent>) => void>()
    const onTask = vi.fn<(event: IpcEventPayload<IpcChannel.Tasks_Triggered>) => void>()

    const stopFocus = api.windowControls.onFocusChange(onFocus)
    const stopTitle = api.sessions.onTitleUpdated(onTitle)
    const stopTurn = api.chat.onTurnEvent(onTurn)
    const stopTask = api.tasks.onTriggered(onTask)

    fake.emitEvent(IpcChannel.WindowControls_FocusChanged, true)
    fake.emitEvent(IpcChannel.Sessions_TitleUpdated, { sessionId: 's-1', title: 'Hello' })
    fake.emitEvent(IpcChannel.Chat_TurnEvent, { type: 'finish', requestId: 'req-1' })
    fake.emitEvent(IpcChannel.Tasks_Triggered, {
      taskId: '00000000-0000-4000-8000-000000000001',
      title: 'Daily check',
      prompt: 'Check status',
      projectId: null,
      mode: 'remind',
      sessionId: null,
      status: 'reminded'
    })

    expect(onFocus).toHaveBeenCalledWith(true)
    expect(onTitle).toHaveBeenCalledWith({ sessionId: 's-1', title: 'Hello' })
    expect(onTurn).toHaveBeenCalledWith({ type: 'finish', requestId: 'req-1' })
    expect(onTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Daily check', status: 'reminded' })
    )

    stopFocus()
    stopTitle()
    stopTurn()
    stopTask()

    fake.emitEvent(IpcChannel.WindowControls_FocusChanged, false)
    fake.emitEvent(IpcChannel.Sessions_TitleUpdated, { sessionId: 's-1', title: 'Later' })
    fake.emitEvent(IpcChannel.Chat_TurnEvent, { type: 'finish', requestId: 'req-2' })

    expect(onFocus).toHaveBeenCalledTimes(1)
    expect(onTitle).toHaveBeenCalledTimes(1)
    expect(onTurn).toHaveBeenCalledTimes(1)
    expect(onTask).toHaveBeenCalledTimes(1)
    expect(fake.listenerCount(IpcChannel.WindowControls_FocusChanged)).toBe(0)
    expect(fake.listenerCount(IpcChannel.Sessions_TitleUpdated)).toBe(0)
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(0)
    expect(fake.listenerCount(IpcChannel.Tasks_Triggered)).toBe(0)
  })

  it('user registers three subscribers on one channel when multiplexing events, then IPC attaches once and detaches after all unsubscribe', () => {
    const fake = createFakeTransport()
    const api = createDesktopApi(fake.transport, 'darwin')
    const first = vi.fn<(event: IpcEventPayload<IpcChannel.Chat_TurnEvent>) => void>()
    const second = vi.fn<(event: IpcEventPayload<IpcChannel.Chat_TurnEvent>) => void>()
    const third = vi.fn<(event: IpcEventPayload<IpcChannel.Chat_TurnEvent>) => void>()

    const stopFirst = api.chat.onTurnEvent(first)
    const stopSecond = api.chat.onTurnEvent(second)
    const stopThird = api.chat.onTurnEvent(third)

    expect(fake.on).toHaveBeenCalledTimes(1)
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(1)

    const payload = { type: 'finish', requestId: 'req-1' } as const
    fake.emitEvent(IpcChannel.Chat_TurnEvent, payload)
    expect(first).toHaveBeenCalledWith(payload)
    expect(second).toHaveBeenCalledWith(payload)
    expect(third).toHaveBeenCalledWith(payload)

    stopFirst()
    expect(fake.removeListener).not.toHaveBeenCalled()
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(1)

    stopSecond()
    expect(fake.removeListener).not.toHaveBeenCalled()
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(1)

    fake.emitEvent(IpcChannel.Chat_TurnEvent, { type: 'finish', requestId: 'req-2' })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(third).toHaveBeenCalledTimes(2)

    stopThird()
    expect(fake.removeListener).toHaveBeenCalledTimes(1)
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(0)

    // Re-subscribing after complete teardown attaches a fresh underlying listener.
    const stopFourth = api.chat.onTurnEvent(first)
    expect(fake.on).toHaveBeenCalledTimes(2)
    expect(fake.listenerCount(IpcChannel.Chat_TurnEvent)).toBe(1)
    stopFourth()
    expect(fake.removeListener).toHaveBeenCalledTimes(2)
  })

  it('user subscribes the same callback twice when using independent handles, then unsubscribing one leaves the other active', () => {
    const fake = createFakeTransport()
    const api = createDesktopApi(fake.transport, 'darwin')
    const shared = vi.fn<(isFocused: boolean) => void>()

    const stopA = api.windowControls.onFocusChange(shared)
    const stopB = api.windowControls.onFocusChange(shared)

    expect(fake.on).toHaveBeenCalledTimes(1)
    fake.emitEvent(IpcChannel.WindowControls_FocusChanged, true)
    expect(shared).toHaveBeenCalledTimes(2)

    // Calling stopA twice must be idempotent and must not cancel stopB.
    stopA()
    stopA()
    expect(fake.removeListener).not.toHaveBeenCalled()

    fake.emitEvent(IpcChannel.WindowControls_FocusChanged, false)
    expect(shared).toHaveBeenCalledTimes(3)

    stopB()
    expect(fake.removeListener).toHaveBeenCalledTimes(1)
    expect(fake.listenerCount(IpcChannel.WindowControls_FocusChanged)).toBe(0)

    fake.emitEvent(IpcChannel.WindowControls_FocusChanged, true)
    expect(shared).toHaveBeenCalledTimes(3)
  })

  it('user flushes provider drafts when main requests shutdown, then acknowledgement sends after both resolution and rejection', async () => {
    const fake = createFakeTransport()
    const api = createDesktopApi(fake.transport, 'darwin')
    const resolvedFlush = Promise.withResolvers<void>()
    const rejectedFlush = Promise.withResolvers<void>()

    const stopFirst = api.windowControls.onProviderDraftFlush(() => resolvedFlush.promise)
    fake.emitSignal(IpcChannel.Providers_FlushDraft)
    expect(fake.send).not.toHaveBeenCalled()

    resolvedFlush.resolve()
    await resolvedFlush.promise
    await Promise.resolve()
    expect(fake.send).toHaveBeenCalledTimes(1)
    expect(fake.send).toHaveBeenCalledWith(IpcChannel.Providers_DraftFlushed)
    stopFirst()

    const stopSecond = api.windowControls.onProviderDraftFlush(() => rejectedFlush.promise)
    fake.emitSignal(IpcChannel.Providers_FlushDraft)
    expect(fake.send).toHaveBeenCalledTimes(1)

    rejectedFlush.reject(new Error('Disk unavailable'))
    await rejectedFlush.promise.catch(() => undefined)
    await Promise.resolve()
    expect(fake.send).toHaveBeenCalledTimes(2)
    expect(fake.send).toHaveBeenLastCalledWith(IpcChannel.Providers_DraftFlushed)
    stopSecond()

    const stopThird = api.windowControls.onProviderDraftFlush(() => {
      throw new Error('Listener crashed synchronously')
    })
    fake.emitSignal(IpcChannel.Providers_FlushDraft)
    expect(fake.send).toHaveBeenCalledTimes(3)
    expect(fake.send).toHaveBeenLastCalledWith(IpcChannel.Providers_DraftFlushed)
    stopThird()
    expect(fake.listenerCount(IpcChannel.Providers_FlushDraft)).toBe(0)
  })

  it('user calls preload agents invoke and event APIs when monitoring subagents, then channels forward and listeners detach cleanly', async () => {
    const fake = createFakeTransport()
    fake.invoke.mockResolvedValueOnce(ipcOk([])).mockResolvedValueOnce(
      ipcOk({
        runId: 'srun-1',
        workerId: 'worker-1',
        mode: 'wrap_up',
        state: 'completed'
      })
    )
    const api = createDesktopApi(fake.transport, 'darwin')

    await expect(api.agents.listRuns({ sessionId: 'session-1' })).resolves.toEqual([])
    await expect(
      api.agents.wrapUp({ sessionId: 'session-1', runId: 'srun-1', reason: 'done' })
    ).resolves.toMatchObject({ runId: 'srun-1', mode: 'wrap_up', state: 'completed' })

    expect(fake.invoke).toHaveBeenNthCalledWith(1, IpcChannel.Agents_ListRuns, {
      sessionId: 'session-1'
    })
    expect(fake.invoke).toHaveBeenNthCalledWith(2, IpcChannel.Agents_WrapUp, {
      sessionId: 'session-1',
      runId: 'srun-1',
      reason: 'done'
    })

    const received: Array<IpcEventPayload<IpcChannel.Agents_Event>> = []
    const stop = api.agents.onEvent((event) => received.push(event))
    const frame: IpcEventPayload<IpcChannel.Agents_Event> = {
      type: 'subagent.delta',
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-1',
      stream: 'output',
      step: 1,
      delta: 'Checking files...',
      timestamp: 1_000
    }
    fake.emitEvent(IpcChannel.Agents_Event, frame)
    expect(received).toEqual([frame])

    stop()
    fake.emitEvent(IpcChannel.Agents_Event, frame)
    expect(received).toHaveLength(1)
    expect(fake.listenerCount(IpcChannel.Agents_Event)).toBe(0)
  })
})
