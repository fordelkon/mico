import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { type IpcEventSubscriber, useIpcEvent } from './use-ipc-event'

describe('useIpcEvent', () => {
  it('user re-renders with a fresh inline handler when listening to IPC events, then latest closure runs without re-subscribing', () => {
    let listener: ((payload: string) => void) | undefined
    const unsubscribe = vi.fn<() => void>()
    const subscribe = vi.fn<IpcEventSubscriber<string>>((nextListener) => {
      listener = nextListener
      return unsubscribe
    })
    const seen: string[] = []

    const { rerender, unmount } = renderHook(
      ({ prefix }: { prefix: string }) => {
        useIpcEvent(subscribe, (payload) => {
          seen.push(`${prefix}:${payload}`)
        })
      },
      { initialProps: { prefix: 'v1' } }
    )

    expect(subscribe).toHaveBeenCalledTimes(1)
    act(() => listener?.('alpha'))
    expect(seen).toEqual(['v1:alpha'])

    rerender({ prefix: 'v2' })
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(unsubscribe).not.toHaveBeenCalled()

    act(() => listener?.('beta'))
    expect(seen).toEqual(['v1:alpha', 'v2:beta'])

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('user toggles enabled on an IPC event hook when pausing listeners, then subscription detaches and re-attaches', () => {
    const unsubscribe = vi.fn<() => void>()
    const subscribe = vi.fn<IpcEventSubscriber<number>>(() => unsubscribe)

    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        useIpcEvent(subscribe, () => undefined, enabled)
      },
      { initialProps: { enabled: false } }
    )

    expect(subscribe).not.toHaveBeenCalled()

    rerender({ enabled: true })
    expect(subscribe).toHaveBeenCalledTimes(1)

    rerender({ enabled: false })
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
