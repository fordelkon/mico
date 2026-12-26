import * as React from 'react'

type IpcEventSubscriber<TPayload> = (listener: (payload: TPayload) => void) => () => void

/**
 * Subscribes to a push-style desktop IPC event channel while reading the latest
 * handler through React 19 `useEffectEvent`, so changing inline handler closures
 * never tears down and re-registers the underlying IPC listener.
 */
function useIpcEvent<TPayload>(
  subscribe: IpcEventSubscriber<TPayload> | undefined,
  handler: (payload: TPayload) => void,
  enabled = true
): void {
  const onEvent = React.useEffectEvent(handler)

  React.useEffect(() => {
    if (!enabled || !subscribe) return
    return subscribe((payload) => {
      onEvent(payload)
    })
  }, [enabled, subscribe])
}

export { type IpcEventSubscriber, useIpcEvent }
