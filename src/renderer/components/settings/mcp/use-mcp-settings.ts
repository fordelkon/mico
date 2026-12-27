import { usePreferences } from '@renderer/hooks/use-preferences'
import type {
  McpDiscovery,
  McpMarketplaceServer,
  McpSavedServer,
  McpServer
} from '@shared/ipc/schemas/mcp'
import * as React from 'react'

import { useSettingsSearchState } from '../settings-search-target'
import { countSelectedTools } from './mcp-helpers'
import { MAX_MCP_ALLOWED_TOOLS } from './mcp-validation'
import { useMcpMarketplace, useMcpServers } from './use-mcp-servers'

const SERVERS_VISIBLE_CAP = 10

function useMcpSettings() {
  const { servers, busy, error, reload, accept, remove, toggleEnabled, toggleTool, disconnect } =
    useMcpServers()
  const marketplace = useMcpMarketplace()
  const { value: policy } = usePreferences('agents')
  const includeOnline = policy?.mcp.includeOnline ?? false
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [activeTab, setActiveTab] = useSettingsSearchState<'installed' | 'marketplace'>(
    'installed',
    (id) => (!editing && id === 'mcp-marketplace' ? 'marketplace' : undefined)
  )
  const requestedOnline = React.useRef<boolean | undefined>(undefined)
  const [installPreset, setInstallPreset] = React.useState<McpMarketplaceServer | null>(null)
  const [importQueue, setImportQueue] = React.useState<McpServer[]>([])
  const [importTotal, setImportTotal] = React.useState(0)
  const [serverToRemove, setServerToRemove] = React.useState<McpSavedServer | null>(null)
  const [query, setQuery] = React.useState('')
  const [status, setStatus] = React.useState<'all' | 'enabled' | 'disabled'>('all')
  const [showAllServers, setShowAllServers] = React.useState(false)

  const openMarketplaceTab = React.useCallback((): void => {
    setActiveTab('marketplace')
  }, [setActiveTab])

  const { load: loadMarketplace } = marketplace
  React.useEffect(() => {
    if (activeTab !== 'marketplace' || requestedOnline.current === includeOnline) return
    requestedOnline.current = includeOnline
    void loadMarketplace({ includeOnline })
  }, [activeTab, includeOnline, loadMarketplace])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleServers = React.useMemo(
    () =>
      servers?.flatMap((server) => {
        if (status !== 'all' && (status === 'enabled') !== server.enabled) return []
        const destination =
          server.transport === 'http'
            ? server.url
            : server.args.length > 0
              ? `${server.command} ${server.args.join(' ')}`
              : server.command
        const matchesServer = [server.name, server.description ?? '', destination].some((value) =>
          value.toLowerCase().includes(normalizedQuery)
        )
        const tools = server.discovery?.tools ?? []
        const matches = normalizedQuery
          ? tools.filter((tool) =>
              `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(normalizedQuery)
            )
          : []
        if (!matchesServer && !matches.length) return []
        return [
          {
            server,
            destination,
            tools: matches.length ? matches : tools,
            matching: matches.length > 0
          }
        ]
      }) ?? [],
    [normalizedQuery, servers, status]
  )

  const displayedServers = React.useMemo(
    () => (showAllServers ? visibleServers : visibleServers.slice(0, SERVERS_VISIBLE_CAP)),
    [showAllServers, visibleServers]
  )
  const hiddenServersCount = visibleServers.length - displayedServers.length

  const serverCount = servers?.length ?? 0
  const totalAllowedTools = React.useMemo(
    () => (servers ? countSelectedTools(servers) : 0),
    [servers]
  )
  const approachingToolLimit = totalAllowedTools >= Math.floor(MAX_MCP_ALLOWED_TOOLS * 0.85)

  const startManualEdit = React.useCallback((server: McpSavedServer): void => {
    setImportQueue([])
    setImportTotal(0)
    setEditing(server)
  }, [])

  const startImportReview = (first: McpServer, remainingQueue?: McpServer[]): void => {
    const queue = remainingQueue ?? []
    setImportQueue(queue)
    setImportTotal(queue.length > 0 ? queue.length + 1 : 0)
    setEditing(first)
  }

  const advanceImportQueue = (): void => {
    const [next, ...rest] = importQueue
    if (next) {
      setImportQueue(rest)
      setEditing(next)
      return
    }
    setImportQueue([])
    setImportTotal(0)
    setEditing(undefined)
  }

  const stopImportQueue = (): void => {
    setImportQueue([])
    setImportTotal(0)
    setEditing(undefined)
  }

  const handleEditorClose = (updated?: McpSavedServer[]): void => {
    if (updated) {
      accept(updated)
      setQuery('')
      setStatus('all')
      setActiveTab('installed')
    }
    if (updated && importQueue.length > 0) {
      advanceImportQueue()
      return
    }
    stopImportQueue()
  }

  const handleCustomizeInstall = (draft: McpServer, discovery?: McpDiscovery): void => {
    setInstallPreset(null)
    startManualEdit(discovery ? { ...draft, discovery } : draft)
  }

  const handleInstallComplete = (updated: McpSavedServer[]): void => {
    accept(updated)
    setInstallPreset(null)
    setQuery('')
    setStatus('all')
    setActiveTab('installed')
  }

  const confirmRemoveServer = (): void => {
    if (!serverToRemove) return
    void remove(serverToRemove.id).finally(() => setServerToRemove(null))
  }

  return {
    servers,
    busy,
    error,
    reload,
    toggleEnabled,
    toggleTool,
    disconnect,
    marketplace,
    includeOnline,
    activeTab,
    setActiveTab,
    openMarketplaceTab,
    installPreset,
    setInstallPreset,
    editing,
    importQueue,
    importTotal,
    serverToRemove,
    setServerToRemove,
    query,
    setQuery,
    status,
    setStatus,
    showAllServers,
    toggleShowAllServers: () => setShowAllServers((prev) => !prev),
    visibleServers,
    displayedServers,
    hiddenServersCount,
    serverCount,
    totalAllowedTools,
    approachingToolLimit,
    startManualEdit,
    startImportReview,
    advanceImportQueue,
    stopImportQueue,
    handleEditorClose,
    handleCustomizeInstall,
    handleInstallComplete,
    confirmRemoveServer,
    otherServersToolCount: editing && servers ? countSelectedTools(servers, editing.id) : 0
  }
}

export { SERVERS_VISIBLE_CAP, useMcpSettings }
