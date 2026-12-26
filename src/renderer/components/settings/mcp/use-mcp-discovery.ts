import { desktopApi } from '@renderer/api'
import type { McpDiscovery, McpServer } from '@shared/ipc/schemas/mcp'
import * as React from 'react'

function useMcpDiscovery(setBusy: (busy: boolean) => void, setError: (message: string) => void) {
  const active = React.useRef<string | null>(null)
  const cancel = React.useCallback(() => {
    const requestId = active.current
    active.current = null
    if (requestId) return desktopApi.mcp.cancelDiscovery(requestId)
    return undefined
  }, [])

  React.useEffect(
    () => () => {
      void cancel()?.catch(() => undefined)
    },
    [cancel]
  )

  const cancelDiscovery = (): void => {
    const cancellation = cancel()
    setBusy(false)
    void cancellation?.catch(() => {
      if (!active.current)
        setError('Could not confirm cancellation. The old results will be ignored.')
    })
  }

  const discover = async (
    server: McpServer,
    onFound: (catalog: McpDiscovery) => void
  ): Promise<void> => {
    if (active.current) return
    const requestId = crypto.randomUUID()
    active.current = requestId
    setBusy(true)
    setError('')
    try {
      const found = await desktopApi.mcp.discover({ ...server, requestId })
      if (active.current === requestId && found) onFound(found)
    } catch (cause) {
      if (active.current === requestId) throw cause
    } finally {
      if (active.current === requestId) {
        active.current = null
        setBusy(false)
      }
    }
  }
  return { discover, cancelDiscovery }
}

export { useMcpDiscovery }
