import { type McpSavedServer, McpServerSchema, type McpServer } from '@shared/ipc/schemas/mcp'
import * as React from 'react'

type McpServersState = {
  servers: McpSavedServer[] | undefined
  busy: boolean
  error: string
  reload: () => Promise<void>
  accept: (next: McpSavedServer[]) => void
  remove: (id: string) => Promise<boolean>
  toggleEnabled: (server: McpSavedServer, enabled: boolean) => Promise<boolean>
}

const loadErrorMessage =
  'Could not load MCP servers. Check mcp-servers.json in your application data folder, then reopen Mico.'

/** Owns the MCP server catalog lifecycle and its renderer-to-main seam. */
function useMcpServers(): McpServersState {
  const [servers, setServers] = React.useState<McpSavedServer[]>()
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState('')
  const fetchServers = React.useCallback((): Promise<McpSavedServer[]> => window.api.mcp.list(), [])

  const reload = React.useCallback(async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setServers(await fetchServers())
    } catch {
      setError(loadErrorMessage)
    } finally {
      setBusy(false)
    }
  }, [fetchServers])

  React.useEffect(() => {
    void fetchServers()
      .then(
        (loaded) => {
          setServers(loaded)
          setError('')
        },
        () => setError(loadErrorMessage)
      )
      .finally(() => setBusy(false))
  }, [fetchServers])

  const accept = React.useCallback((next: McpSavedServer[]): void => {
    setServers(next)
    setError('')
  }, [])

  const remove = React.useCallback(async (id: string): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      setServers(await window.api.mcp.remove(id))
      return true
    } catch {
      setError('Could not confirm removal. Reload servers before trying again.')
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  const toggleEnabled = React.useCallback(
    async (server: McpSavedServer, enabled: boolean): Promise<boolean> => {
      const parsed = McpServerSchema.safeParse({ ...server, enabled } satisfies McpServer)
      if (!parsed.success) {
        setError('Server configuration is invalid. Edit the server before changing its status.')
        return false
      }

      setBusy(true)
      setError('')
      try {
        setServers(await window.api.mcp.save(parsed.data))
        return true
      } catch {
        setError('Could not update server status. Reload servers before trying again.')
        return false
      } finally {
        setBusy(false)
      }
    },
    []
  )

  return { servers, busy, error, reload, accept, remove, toggleEnabled }
}

export { useMcpServers, type McpServersState }
