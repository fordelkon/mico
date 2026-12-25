import { BUILTIN_MCP_PRESETS } from '@shared/data/mcp-presets'
import {
  type McpAvailableRuntimes,
  type McpMarketplaceRequest,
  type McpMarketplaceResponse,
  type McpSavedServer,
  type McpServer,
  McpServerSchema
} from '@shared/ipc/schemas/mcp'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'

const EMPTY_RUNTIMES: McpAvailableRuntimes = {
  npx: false,
  uvx: false,
  docker: false,
  node: false,
  python3: false
}

type McpServersState = {
  servers: McpSavedServer[] | undefined
  busy: boolean
  error: string
  reload: () => Promise<void>
  accept: (next: McpSavedServer[]) => void
  remove: (id: string) => Promise<boolean>
  toggleEnabled: (server: McpSavedServer, enabled: boolean) => Promise<boolean>
  toggleTool: (server: McpSavedServer, toolName: string, allowed: boolean) => Promise<boolean>
  disconnect: (id: string) => Promise<boolean>
}

type McpMarketplaceState = {
  data: McpMarketplaceResponse | undefined
  loading: boolean
  refreshing: boolean
  error: string
  load: (request?: McpMarketplaceRequest) => Promise<void>
}

const loadErrorMessage = 'Could not load MCP servers. Restart Mico and try again.'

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
    } catch (cause) {
      setError(cleanIpcMessage(cause, loadErrorMessage))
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
        (cause) => setError(cleanIpcMessage(cause, loadErrorMessage))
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
    } catch (cause) {
      setError(
        cleanIpcMessage(cause, 'Could not confirm removal. Reload servers before trying again.')
      )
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
      } catch (cause) {
        setError(
          cleanIpcMessage(
            cause,
            'Could not update server status. Reload servers before trying again.'
          )
        )
        return false
      } finally {
        setBusy(false)
      }
    },
    []
  )

  const toggleTool = React.useCallback(
    async (server: McpSavedServer, toolName: string, allowed: boolean): Promise<boolean> => {
      const nextAllowed = allowed
        ? server.allowedTools.includes(toolName)
          ? server.allowedTools
          : [...server.allowedTools, toolName]
        : server.allowedTools.filter((name) => name !== toolName)
      const nextEnabled = nextAllowed.length > 0 ? server.enabled : false
      const parsed = McpServerSchema.safeParse({
        ...server,
        allowedTools: nextAllowed,
        enabled: nextEnabled
      } satisfies McpServer)
      if (!parsed.success) {
        setError('Server configuration is invalid. Edit the server before changing tool access.')
        return false
      }

      setBusy(true)
      setError('')
      try {
        setServers(await window.api.mcp.save(parsed.data))
        return true
      } catch (cause) {
        setError(
          cleanIpcMessage(
            cause,
            'Could not update tool permissions. Rediscover tools in the editor before saving.'
          )
        )
        return false
      } finally {
        setBusy(false)
      }
    },
    []
  )

  const disconnect = React.useCallback(async (id: string): Promise<boolean> => {
    if (!window.api?.mcp?.disconnect) return false
    setBusy(true)
    setError('')
    try {
      setServers(await window.api.mcp.disconnect(id))
      return true
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not disconnect server session.'))
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  return { servers, busy, error, reload, accept, remove, toggleEnabled, toggleTool, disconnect }
}

/** Lazily loads and caches MCP marketplace servers and detected local runtimes. */
function useMcpMarketplace(): McpMarketplaceState {
  const [data, setData] = React.useState<McpMarketplaceResponse>()
  const [loading, setLoading] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState('')
  const requestIdRef = React.useRef(0)

  const load = React.useCallback(async (request?: McpMarketplaceRequest): Promise<void> => {
    const reqId = ++requestIdRef.current
    const isRefresh = Boolean(request?.refresh)
    if (isRefresh) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }
    setError('')

    try {
      const response: McpMarketplaceResponse = window.api?.mcp?.marketplace
        ? await window.api.mcp.marketplace(request)
        : {
            servers: [...BUILTIN_MCP_PRESETS],
            source: 'builtin',
            fetchedAt: new Date().toISOString(),
            availableRuntimes: EMPTY_RUNTIMES
          }
      if (requestIdRef.current !== reqId) return
      setData(response)
      setError('')
    } catch (cause) {
      if (requestIdRef.current !== reqId) return
      setError(cleanIpcMessage(cause, 'Could not load the MCP marketplace.'))
    } finally {
      if (requestIdRef.current === reqId) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  return { data, loading, refreshing, error, load }
}

export {
  EMPTY_RUNTIMES,
  type McpMarketplaceState,
  type McpServersState,
  useMcpMarketplace,
  useMcpServers
}
