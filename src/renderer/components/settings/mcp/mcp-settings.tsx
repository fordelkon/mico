import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldLabel,
  IconTooltipButton,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  Toggle
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_SERVERS,
  MAX_MCP_TIMEOUT_MS,
  type McpDiscovery,
  type McpMarketplaceServer,
  McpPlainEnvSchema,
  McpPlainHeadersSchema,
  type McpSavedServer,
  type McpSecretEnv,
  McpSecretEnvSchema,
  type McpSecretHeader,
  McpSecretHeaderSchema,
  type McpServer,
  McpServerSchema,
  MIN_MCP_TIMEOUT_MS
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  StoreIcon,
  Trash2Icon,
  UnplugIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { SettingsNumberInput, SettingsSegmentedControl } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsHelpTip,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { ImportServers } from './import-servers'
import {
  InlineSecretCreator,
  McpInstallDialog,
  ToolAnnotationBadges,
  ToolInputSummaryDisclosure
} from './mcp-install-dialog'
import { McpMarketplace } from './mcp-marketplace'
import { EMPTY_RUNTIMES, useMcpMarketplace, useMcpServers } from './use-mcp-servers'

const DEFAULT_MCP_POLICY = AgentSettingsSchema.parse({}).mcp
const SERVERS_VISIBLE_CAP = 10

const SECRET_PREFIX_OPTIONS: readonly { value: McpSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

type ExportedHttpServer = {
  url: string
  headers?: Record<string, string>
}

type ExportedStdioServer = {
  command: string
  args?: string[]
  env?: Record<string, string>
}

/** Builds a sanitized Claude Desktop-compatible `mcpServers` JSON export with secret placeholders. */
function buildSanitizedServerJson(server: McpSavedServer): string {
  if (server.transport === 'http') {
    const headers: Record<string, string> = server.headers ? { ...server.headers } : {}
    for (const item of server.secretHeaders ?? []) {
      const placeholderName = item.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
      headers[item.name] = `${item.prefix}\${${placeholderName}}`
    }
    const entry: ExportedHttpServer = { url: server.url }
    if (Object.keys(headers).length > 0) entry.headers = headers
    return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2)
  }

  const env: Record<string, string> = server.env ? { ...server.env } : {}
  for (const item of server.secretEnv ?? []) {
    env[item.envVar] = `\${${item.envVar}}`
  }
  const entry: ExportedStdioServer = {
    command: server.command
  }
  if (server.args.length > 0) entry.args = [...server.args]
  if (Object.keys(env).length > 0) entry.env = env
  return JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2)
}

function GlobalMcpDefaults(): React.JSX.Element | null {
  const { value: agents, saving, patch } = usePreferences('agents')
  const timeoutId = React.useId()
  const ttlId = React.useId()
  const onlineId = React.useId()

  if (!agents) return null
  const { mcp } = agents

  const customizedCount =
    (mcp.includeOnline ? 0 : 1) +
    (mcp.defaultTimeoutSeconds !== DEFAULT_MCP_POLICY.defaultTimeoutSeconds ? 1 : 0) +
    (mcp.catalogTtlSeconds !== DEFAULT_MCP_POLICY.catalogTtlSeconds ? 1 : 0)

  return (
    <div data-settings-anchor="settings-mcp-defaults" id="settings-mcp-defaults">
      <SettingsAdvancedDisclosure
        customizedCount={customizedCount}
        onReset={() => {
          void patch({ mcp: DEFAULT_MCP_POLICY })
        }}
        placement="standalone"
        resetDisabled={saving}
        resetLabel="Reset MCP defaults"
        title="Global MCP defaults"
      >
        <SettingsRow
          htmlFor={onlineId}
          title="Include online servers"
          help="Turn off to browse only built-in presets without contacting the marketplace."
        >
          <Toggle
            id={onlineId}
            ink={false}
            aria-label="Include online servers"
            checked={mcp.includeOnline}
            disabled={saving}
            onCheckedChange={(includeOnline) => void patch({ mcp: { ...mcp, includeOnline } })}
          />
        </SettingsRow>
        <SettingsRow
          help="Default timeout for discovery and tool calls unless overridden per server (5–120 sec)."
          htmlFor={timeoutId}
          title="Default request timeout"
        >
          <SettingsNumberInput
            aria-label="Default MCP request timeout (seconds)"
            coarseStep={15}
            id={timeoutId}
            max={120}
            min={5}
            onCommit={(next) => {
              if (next === null) return undefined
              return patch((current) => ({
                mcp: { ...current.mcp, defaultTimeoutSeconds: next }
              }))
            }}
            step={5}
            unit="sec"
            value={mcp.defaultTimeoutSeconds}
          />
        </SettingsRow>
        <SettingsRow
          help="How long a verified tool list is trusted before re-checking. Leave empty to check every call."
          htmlFor={ttlId}
          title="Re-verify tool list after"
        >
          <SettingsNumberInput
            aria-label="Re-verify tool list after (seconds)"
            clearLabel="Verify tool list on every call"
            coarseStep={60}
            emptyStartValue={30}
            id={ttlId}
            max={300}
            min={1}
            nullable
            onCommit={(next) =>
              patch((current) => ({
                mcp: { ...current.mcp, catalogTtlSeconds: next ?? 0 }
              }))
            }
            placeholder="Every call"
            step={10}
            unit="sec"
            value={mcp.catalogTtlSeconds === 0 ? null : mcp.catalogTtlSeconds}
          />
        </SettingsRow>
      </SettingsAdvancedDisclosure>
    </div>
  )
}

const transportOptions = [
  { value: 'http', label: 'HTTP' },
  { value: 'stdio', label: 'Local command' }
] as const

const statusFilterOptions = [
  { label: 'All servers', value: 'all' },
  { label: 'Enabled only', value: 'enabled' },
  { label: 'Disabled only', value: 'disabled' }
] as const

function blankServer(): McpServer {
  return {
    id: crypto.randomUUID(),
    name: '',
    enabled: false,
    allowedTools: [],
    transport: 'http',
    url: ''
  }
}

function countSelectedTools(servers: readonly McpSavedServer[], excludeId?: string): number {
  let count = 0
  for (const server of servers) {
    if (server.id === excludeId) continue
    count += server.allowedTools.length
  }
  return count
}

function McpSettings(): React.JSX.Element {
  const { servers, busy, error, reload, accept, remove, toggleEnabled, toggleTool, disconnect } =
    useMcpServers()
  const marketplace = useMcpMarketplace()
  const { value: policy } = usePreferences('agents')
  const includeOnline = policy?.mcp.includeOnline ?? false
  const [activeTab, setActiveTab] = React.useState<'installed' | 'marketplace'>('installed')
  const requestedOnline = React.useRef<boolean | undefined>(undefined)
  const [installPreset, setInstallPreset] = React.useState<McpMarketplaceServer | null>(null)
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [importQueue, setImportQueue] = React.useState<McpServer[]>([])
  const [importTotal, setImportTotal] = React.useState(0)
  const [serverToRemove, setServerToRemove] = React.useState<McpSavedServer | null>(null)
  const [query, setQuery] = React.useState('')
  const [status, setStatus] = React.useState<'all' | 'enabled' | 'disabled'>('all')
  const [showAllServers, setShowAllServers] = React.useState(false)

  const openMarketplaceTab = React.useCallback((): void => {
    setActiveTab('marketplace')
  }, [])
  const { load: loadMarketplace } = marketplace
  React.useEffect(() => {
    if (activeTab !== 'marketplace' || requestedOnline.current === includeOnline) return
    requestedOnline.current = includeOnline
    void loadMarketplace({ includeOnline })
  }, [activeTab, includeOnline, loadMarketplace])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleServers =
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
    }) ?? []

  const displayedServers = showAllServers
    ? visibleServers
    : visibleServers.slice(0, SERVERS_VISIBLE_CAP)
  const hiddenServersCount = visibleServers.length - displayedServers.length

  const serverCount = servers?.length ?? 0
  const totalAllowedTools = servers ? countSelectedTools(servers) : 0
  const approachingToolLimit = totalAllowedTools >= Math.floor(MAX_MCP_ALLOWED_TOOLS * 0.85)

  const startManualEdit = (server: McpSavedServer): void => {
    setImportQueue([])
    setImportTotal(0)
    setEditing(server)
  }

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

  const addServer = (
    <Button
      className="shrink-0 whitespace-nowrap"
      disabled={busy || serverCount >= MAX_MCP_SERVERS}
      ink={true}
      onClick={() => startManualEdit(blankServer())}
      size="sm"
      type="button"
    >
      <PlusIcon aria-hidden="true" />
      Add server
    </Button>
  )
  const importServers = (
    <ImportServers disabled={busy || serverCount >= MAX_MCP_SERVERS} onSelect={startImportReview} />
  )

  return (
    <>
      <SettingsPageShell
        actions={
          !editing && (activeTab === 'marketplace' || serverCount > 0) ? (
            <>
              {importServers}
              {addServer}
            </>
          ) : undefined
        }
        description="Browse curated MCP servers, connect custom endpoints, and approve exposed tools."
        title="MCP servers"
      >
        {editing ? (
          <ServerEditor
            importQueueBanner={
              importTotal > 1
                ? {
                    current: importTotal - importQueue.length,
                    total: importTotal,
                    hasNext: importQueue.length > 0,
                    onSkip: advanceImportQueue,
                    onStop: () => {
                      setImportQueue([])
                      setImportTotal(0)
                      setEditing(undefined)
                    }
                  }
                : undefined
            }
            initial={editing}
            key={editing.id}
            onClose={(updated) => {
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
              setImportQueue([])
              setImportTotal(0)
              setEditing(undefined)
            }}
            otherServersToolCount={servers ? countSelectedTools(servers, editing.id) : 0}
          />
        ) : (
          <>
            <Tabs
              onValueChange={(next) => {
                if (next === 'marketplace') {
                  openMarketplaceTab()
                } else {
                  setActiveTab('installed')
                }
              }}
              value={activeTab}
            >
              <TabsList aria-label="MCP sections" className="w-full sm:w-fit" variant="segmented">
                <TabsTrigger value="installed">
                  <ServerIcon aria-hidden="true" className="size-3.5" />
                  Installed ({serverCount})
                </TabsTrigger>
                <TabsTrigger value="marketplace">
                  <StoreIcon aria-hidden="true" className="size-3.5" />
                  Marketplace
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {activeTab === 'marketplace' ? (
              <McpMarketplace
                data={marketplace.data}
                disabled={busy || serverCount >= MAX_MCP_SERVERS}
                error={marketplace.error}
                installedServers={servers ?? []}
                loading={marketplace.loading}
                onInstall={(preset) => setInstallPreset(preset)}
                onRefresh={() => {
                  void marketplace.load({ refresh: true, includeOnline })
                }}
                refreshing={marketplace.refreshing}
              />
            ) : (
              <>
                {error ? (
                  <SettingsAlert
                    action={
                      <Button
                        disabled={busy}
                        ink={false}
                        onClick={() => {
                          void reload()
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        Reload servers
                      </Button>
                    }
                    variant="destructive"
                  >
                    {error}
                  </SettingsAlert>
                ) : null}
                {!servers && busy ? (
                  <SettingsSectionCard aria-label="Loading MCP servers" padded={false}>
                    <SettingsRowsSkeleton label="Loading MCP servers" />
                  </SettingsSectionCard>
                ) : null}
                {servers ? (
                  servers.length === 0 ? (
                    <SettingsSectionCard
                      anchorId="settings-mcp-servers"
                      aria-label="Empty MCP servers"
                      padded={false}
                    >
                      <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                        <EmptyHeader>
                          <EmptyTitle>No servers configured</EmptyTitle>
                          <EmptyDescription>
                            Install a curated server from the Marketplace, or connect an HTTP
                            endpoint or trusted local command to discover its tools.
                          </EmptyDescription>
                        </EmptyHeader>
                        <EmptyContent className="flex-row flex-wrap justify-center">
                          <Button
                            disabled={busy}
                            ink={true}
                            onClick={openMarketplaceTab}
                            size="sm"
                            type="button"
                          >
                            <StoreIcon aria-hidden="true" />
                            Browse Marketplace
                          </Button>
                          {addServer}
                          {importServers}
                        </EmptyContent>
                      </Empty>
                    </SettingsSectionCard>
                  ) : (
                    <SettingsSectionCard
                      anchorId="settings-mcp-servers"
                      aria-label="MCP servers list"
                      contentClassName="overflow-hidden rounded-xl"
                      padded={false}
                    >
                      <div className="flex flex-wrap items-center gap-2.5 border-b border-border-hairline bg-surface-well px-4 py-3">
                        <InputGroup
                          className="min-w-0 flex-1 basis-52 border-border-subtle bg-surface-primary shadow-none"
                          ink={false}
                        >
                          <InputGroupAddon>
                            <SearchIcon
                              aria-hidden="true"
                              className="size-3.5 text-text-tertiary"
                            />
                          </InputGroupAddon>
                          <InputGroupInput
                            aria-label="Search servers and tools"
                            onChange={(event) => setQuery(event.target.value)}
                            placeholder="Search servers and tools…"
                            value={query}
                          />
                          {query ? (
                            <InputGroupAddon align="inline-end">
                              <InputGroupButton
                                aria-label="Clear search"
                                onClick={() => setQuery('')}
                                size="icon-xs"
                              >
                                <XIcon aria-hidden="true" className="size-3" />
                              </InputGroupButton>
                            </InputGroupAddon>
                          ) : null}
                        </InputGroup>
                        <RadioSelect
                          aria-label="Filter by server status"
                          ink={false}
                          onValueChange={setStatus}
                          options={statusFilterOptions}
                          value={status}
                        />
                        <IconTooltipButton
                          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                          disabled={busy}
                          icon={<RefreshCwIcon aria-hidden="true" className="size-3.5" />}
                          ink={false}
                          label="Refresh server status"
                          onClick={() => void reload()}
                          size="icon"
                          type="button"
                          variant="ghost"
                        />
                      </div>
                      {visibleServers.length === 0 ? (
                        <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
                          <EmptyHeader>
                            <EmptyTitle>No matching servers</EmptyTitle>
                            <EmptyDescription>No servers match these filters.</EmptyDescription>
                          </EmptyHeader>
                          {query || status !== 'all' ? (
                            <EmptyContent>
                              <Button
                                ink={false}
                                onClick={() => {
                                  setQuery('')
                                  setStatus('all')
                                }}
                                size="xs"
                                type="button"
                                variant="outline"
                              >
                                Reset filters
                              </Button>
                            </EmptyContent>
                          ) : null}
                        </Empty>
                      ) : (
                        <div className="divide-y divide-border-hairline">
                          {displayedServers.map(({ server, destination, tools, matching }) => (
                            <ServerRow
                              busy={busy}
                              destination={destination}
                              key={server.id}
                              matching={matching}
                              onDisconnect={() => void disconnect(server.id)}
                              onEdit={() => startManualEdit(server)}
                              onRemove={() => setServerToRemove(server)}
                              onToggle={(enabled) => void toggleEnabled(server, enabled)}
                              onToggleTool={(toolName, allowed) =>
                                void toggleTool(server, toolName, allowed)
                              }
                              server={server}
                              tools={tools}
                              totalAllowedTools={totalAllowedTools}
                            />
                          ))}
                          {visibleServers.length > SERVERS_VISIBLE_CAP ? (
                            <div className="flex justify-center px-4 py-2">
                              <Button
                                ink={false}
                                onClick={() => setShowAllServers((prev) => !prev)}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                {showAllServers ? 'Show less' : `Show more (${hiddenServersCount})`}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </SettingsSectionCard>
                  )
                ) : null}
              </>
            )}

            {serverCount >= MAX_MCP_SERVERS ? (
              <SettingsAlert role="note" variant="warning">
                Server limit reached ({MAX_MCP_SERVERS}). Remove a server to add another.
              </SettingsAlert>
            ) : approachingToolLimit ? (
              <SettingsAlert role="note" variant="warning">
                {totalAllowedTools} of {MAX_MCP_ALLOWED_TOOLS} allowed MCP tools in use across all
                servers.
              </SettingsAlert>
            ) : null}
            <GlobalMcpDefaults />
          </>
        )}
      </SettingsPageShell>

      <McpInstallDialog
        availableRuntimes={marketplace.data?.availableRuntimes ?? EMPTY_RUNTIMES}
        onCustomize={(draft, discovery) => {
          setInstallPreset(null)
          startManualEdit(discovery ? { ...draft, discovery } : draft)
        }}
        onInstalled={(updated) => {
          accept(updated)
          setInstallPreset(null)
          setQuery('')
          setStatus('all')
          setActiveTab('installed')
        }}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setInstallPreset(null)
        }}
        open={installPreset !== null}
        otherServersToolCount={totalAllowedTools}
        server={installPreset}
      />

      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setServerToRemove(null)
        }}
        open={serverToRemove !== null}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {serverToRemove?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the server and its tool permissions. Existing conversations keep their
              history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              ink={false}
              onClick={() => {
                if (serverToRemove) {
                  void remove(serverToRemove.id).finally(() => setServerToRemove(null))
                }
              }}
              variant="destructive"
            >
              Remove server
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function ConnectionStatusBadge({ server }: { server: McpSavedServer }): React.JSX.Element | null {
  if (!server.enabled) {
    return <span className="text-xs text-text-tertiary">Disabled</span>
  }
  switch (server.connectionStatus) {
    case 'active':
      return (
        <Badge ink={false} size="sm" variant="success">
          Active
        </Badge>
      )
    case 'opening':
      return (
        <Badge ink={false} size="sm" variant="secondary">
          <Spinner className="size-2.5" />
          Connecting
        </Badge>
      )
    case 'changed':
      return (
        <Badge ink={false} size="sm" variant="warning">
          Catalog changed
        </Badge>
      )
    case 'idle':
      return (
        <Badge ink={false} size="sm" variant="outline">
          Idle
        </Badge>
      )
    default:
      return null
  }
}

function ServerRow({
  server,
  destination,
  tools,
  matching,
  busy,
  totalAllowedTools,
  onDisconnect,
  onEdit,
  onRemove,
  onToggle,
  onToggleTool
}: {
  server: McpSavedServer
  destination: string
  tools: McpDiscovery['tools']
  matching: boolean
  busy: boolean
  totalAllowedTools: number
  onDisconnect: () => void
  onEdit: () => void
  onRemove: () => void
  onToggle: (enabled: boolean) => void
  onToggleTool: (toolName: string, allowed: boolean) => void
}): React.JSX.Element {
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<number | null>(null)
  const canEnable = server.allowedTools.length > 0 && Boolean(server.catalogId)

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopyJson = (): void => {
    const json = buildSanitizedServerJson(server)
    if (!navigator.clipboard?.writeText) return
    void navigator.clipboard
      .writeText(json)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => undefined)
  }

  return (
    <section aria-label={server.name}>
      <Collapsible defaultOpen={matching} key={matching ? 'results' : 'catalog'}>
        <div
          className="group/server-row flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none"
          onClick={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest('button, [role="switch"]')
            ) {
              return
            }
            if (!busy) onEdit()
          }}
        >
          <button
            aria-label={`Edit ${server.name}`}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            disabled={busy}
            onClick={onEdit}
            type="button"
          >
            <span className="min-w-0 flex-1 space-y-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium text-text-primary wrap-anywhere">
                  {server.name}
                </span>
                <ConnectionStatusBadge server={server} />
                {server.protocolMode ? (
                  <Badge ink={false} size="sm" variant="outline">
                    {server.protocolMode === 'modern' ? 'Modern' : 'Legacy'}
                  </Badge>
                ) : null}
              </span>
              {server.description ? (
                <span className="block line-clamp-1 text-xs text-text-secondary">
                  {server.description}
                </span>
              ) : null}
              <span
                className="inline-block max-w-full truncate rounded-md bg-surface-well px-1.5 py-0.5 font-mono text-[11px] text-text-tertiary"
                dir="ltr"
              >
                {destination}
              </span>
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {tools.length ? (
              <CollapsibleTrigger
                aria-label={`Tools for ${server.name}, ${server.allowedTools.length} of ${server.discovery?.tools.length} selected`}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs text-text-secondary tabular-nums hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
                type="button"
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-3.5 transition-transform group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                />
                {matching
                  ? `${tools.length} matching ${tools.length === 1 ? 'tool' : 'tools'}`
                  : `${server.allowedTools.length} / ${tools.length} tools`}
              </CollapsibleTrigger>
            ) : (
              <span className="px-1.5 text-xs text-text-tertiary">No tools</span>
            )}
            {server.connectionStatus === 'active' ? (
              <IconTooltipButton
                className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={busy}
                icon={<UnplugIcon aria-hidden="true" className="size-3.5" />}
                ink={false}
                label={`Disconnect ${server.name}`}
                onClick={onDisconnect}
                size="icon-sm"
                type="button"
              />
            ) : null}
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={busy}
              icon={
                copied ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
                ) : (
                  <CopyIcon aria-hidden="true" className="size-3.5" />
                )
              }
              ink={false}
              label={`Copy JSON for ${server.name}`}
              onClick={handleCopyJson}
              size="icon-sm"
              type="button"
            />
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
              disabled={busy}
              icon={<Trash2Icon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={`Remove ${server.name}`}
              onClick={onRemove}
              size="icon-sm"
              type="button"
            />
            <Toggle
              aria-label={`Enable ${server.name}`}
              checked={server.enabled}
              disabled={busy || (!server.enabled && !canEnable)}
              ink={false}
              onCheckedChange={onToggle}
            />
          </div>
        </div>
        <CollapsibleContent ink={false}>
          <div className="border-t border-border-hairline px-4 pt-2 pb-3">
            <ul className="max-h-[36vh] divide-y divide-border-hairline overflow-y-auto">
              {tools.map(({ name, description, annotations, inputSummary }) => {
                const selected = server.allowedTools.includes(name)
                const atQuota = !selected && totalAllowedTools >= MAX_MCP_ALLOWED_TOOLS
                const checkboxId = `row-tool-${server.id}-${name}`
                return (
                  <li className="py-2 pr-2 wrap-anywhere" key={name}>
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        aria-label={`Allow ${name} on ${server.name}`}
                        checked={selected}
                        className="mt-0.5"
                        disabled={busy || !server.catalogId || atQuota}
                        id={checkboxId}
                        ink={false}
                        onCheckedChange={(next) => onToggleTool(name, next === true)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label
                            className="flex min-w-0 cursor-pointer flex-wrap items-center gap-1.5"
                            htmlFor={checkboxId}
                          >
                            <span className="font-mono text-xs font-medium text-text-primary">
                              {name}
                            </span>
                            <ToolAnnotationBadges annotations={annotations} />
                          </label>
                          <span
                            className={
                              selected
                                ? 'shrink-0 text-xs text-text-secondary'
                                : 'shrink-0 text-xs text-text-tertiary'
                            }
                          >
                            {selected ? 'Selected' : 'Not selected'}
                          </span>
                        </div>
                        {description ? (
                          <p className="mt-1 text-xs leading-relaxed whitespace-pre-wrap text-text-secondary">
                            {description}
                          </p>
                        ) : null}
                        <ToolInputSummaryDisclosure inputSummary={inputSummary} />
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
            <Button
              className="mt-2"
              disabled={busy}
              ink={false}
              onClick={onEdit}
              size="xs"
              type="button"
              variant="outline"
            >
              Manage tools
            </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}

function isUnchangedMcpTool(
  previous: McpDiscovery['tools'][number],
  next: McpDiscovery['tools'][number]
): boolean {
  return (
    previous.description === next.description &&
    previous.title === next.title &&
    previous.annotations?.title === next.annotations?.title &&
    previous.annotations?.readOnlyHint === next.annotations?.readOnlyHint &&
    previous.annotations?.destructiveHint === next.annotations?.destructiveHint &&
    previous.annotations?.idempotentHint === next.annotations?.idempotentHint &&
    previous.annotations?.openWorldHint === next.annotations?.openWorldHint
  )
}

function CatalogChanges({
  previous,
  current,
  selected,
  preserved
}: {
  previous: McpDiscovery
  current: McpDiscovery
  selected: string[]
  preserved: string[]
}): React.JSX.Element {
  const oldTools = new Map(previous.tools.map((tool) => [tool.name, tool]))
  const nextTools = new Map(current.tools.map((tool) => [tool.name, tool]))
  const added = [...nextTools.keys()].filter((name) => !oldTools.has(name))
  const removed = [...oldTools.keys()].filter((name) => !nextTools.has(name))
  const changed = [...nextTools.keys()].filter((name) => {
    const oldTool = oldTools.get(name)
    const nextTool = nextTools.get(name)
    return Boolean(oldTool && nextTool && !isUnchangedMcpTool(oldTool, nextTool))
  })

  return (
    <SettingsAlert role="status" title="Review refreshed tools" variant="info">
      <div className="space-y-1 wrap-anywhere">
        {selected.length ? <p>Previously selected: {selected.join(', ')}</p> : null}
        {added.length ? <p>Added tools: {added.join(', ')}</p> : null}
        {removed.length ? <p>Removed tools: {removed.join(', ')}</p> : null}
        {changed.length ? <p>Updated tools: {changed.join(', ')}</p> : null}
        <p>
          {preserved.length > 0
            ? 'Unchanged selected tools were kept. Review any changes before saving.'
            : 'Select tools again before enabling this server. Saved permissions stay in effect until you save.'}
        </p>
      </div>
    </SettingsAlert>
  )
}

type ImportQueueBanner = {
  readonly current: number
  readonly total: number
  readonly hasNext: boolean
  readonly onSkip: () => void
  readonly onStop: () => void
}

function ServerEditor({
  initial,
  onClose,
  otherServersToolCount,
  importQueueBanner
}: {
  initial: McpSavedServer
  onClose: (servers?: McpSavedServer[]) => void
  otherServersToolCount: number
  importQueueBanner?: ImportQueueBanner
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const editorRootRef = React.useRef<HTMLDivElement>(null)
  const [draft, setDraft] = React.useState<McpServer>(initial)
  const [catalog, setCatalog] = React.useState<McpDiscovery | undefined>(initial.discovery)
  const [busy, setBusy] = React.useState<'discover' | 'save'>()
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [readOnlyFilter, setReadOnlyFilter] = React.useState(false)
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [plainFieldKey, setPlainFieldKey] = React.useState('')
  const [plainFieldValue, setPlainFieldValue] = React.useState('')
  const [plainBindingError, setPlainBindingError] = React.useState('')
  const [secretFieldKey, setSecretFieldKey] = React.useState('')
  const [secretPrefix, setSecretPrefix] = React.useState<McpSecretHeader['prefix']>('Bearer ')
  const [selectedSecretId, setSelectedSecretId] = React.useState('')
  const [secretBindingError, setSecretBindingError] = React.useState('')
  const enableToggleId = React.useId()
  const timeoutInputId = React.useId()
  const saveHintId = React.useId()

  React.useLayoutEffect(() => {
    const scrollContainer = editorRootRef.current?.closest('.overflow-y-auto')
    if (scrollContainer instanceof HTMLElement) {
      scrollContainer.scrollTop = 0
    }
  }, [])

  React.useEffect(() => {
    let active = true
    if (!window.api?.secrets?.manage) return
    void window.api.secrets
      .manage({ action: 'list' })
      .then((result) => {
        if (active) setSecrets(result.entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const secretById = React.useMemo(
    () => new Map(secrets.map((entry) => [entry.id, entry.name])),
    [secrets]
  )

  const secretOptions = React.useMemo(
    () => [
      { value: '', label: secrets.length ? 'Choose a secret…' : 'No saved secrets' },
      ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
    ],
    [secrets]
  )

  const changeTarget = (next: McpServer): void => {
    setDraft({ ...next, allowedTools: [], enabled: false, catalogId: undefined })
    setCatalog(undefined)
    setQuery('')
    setReadOnlyFilter(false)
    setError('')
  }

  const submit = async (action: 'discover' | 'save'): Promise<void> => {
    const cleanedDraft: McpServer = {
      ...draft,
      description: draft.description?.trim() || undefined
    }
    const parsed = McpServerSchema.safeParse(cleanedDraft)
    if (!parsed.success) {
      setError(!draft.name.trim() ? 'Enter a server name.' : parsed.error.issues[0].message)
      return
    }
    setBusy(action)
    setError('')
    try {
      if (action === 'save') {
        onClose(await window.api.mcp.save(parsed.data))
        return
      }
      const found = await window.api.mcp.discover(parsed.data)
      if (!found) return
      const previousToolsByName = new Map((catalog?.tools ?? []).map((tool) => [tool.name, tool]))
      const foundToolsByName = new Map(found.tools.map((tool) => [tool.name, tool]))
      const preservedTools = parsed.data.allowedTools.filter((name) => {
        const previousTool = previousToolsByName.get(name)
        const nextTool = foundToolsByName.get(name)
        return Boolean(previousTool && nextTool && isUnchangedMcpTool(previousTool, nextTool))
      })
      setQuery('')
      setReadOnlyFilter(false)
      setCatalog(found)
      setDraft({
        ...parsed.data,
        catalogId: found.catalogId,
        allowedTools: preservedTools,
        enabled: parsed.data.enabled && preservedTools.length > 0
      })
    } catch (cause) {
      if (action === 'discover') {
        setCatalog(undefined)
        setDraft({ ...draft, allowedTools: [], enabled: false, catalogId: undefined })
        setError(
          cleanIpcMessage(
            cause,
            'Could not discover tools. Check the address, server availability and MCP support, then try again.'
          )
        )
      } else {
        setError(
          cleanIpcMessage(
            cause,
            `Could not confirm the saved server. Check the limit of ${MAX_MCP_ALLOWED_TOOLS.toLocaleString()} selected tools across all servers and rediscover tools before retrying.`
          )
        )
      }
    } finally {
      setBusy(undefined)
    }
  }

  const addPlainBinding = (): void => {
    const key = plainFieldKey.trim()
    const value = plainFieldValue.trim()
    if (draft.transport === 'http') {
      const nextHeaders = { ...draft.headers, [key]: value }
      const parsed = McpPlainHeadersSchema.safeParse(nextHeaders)
      if (!parsed.success) {
        setPlainBindingError(parsed.error.issues[0]?.message ?? 'Enter a valid non-secret header.')
        return
      }
      setPlainBindingError('')
      setPlainFieldKey('')
      setPlainFieldValue('')
      changeTarget({ ...draft, headers: parsed.data })
      return
    }

    const nextEnv = { ...draft.env, [key]: value }
    const parsed = McpPlainEnvSchema.safeParse(nextEnv)
    if (!parsed.success) {
      setPlainBindingError(
        parsed.error.issues[0]?.message ?? 'Enter a valid non-secret environment variable.'
      )
      return
    }
    setPlainBindingError('')
    setPlainFieldKey('')
    setPlainFieldValue('')
    changeTarget({ ...draft, env: parsed.data })
  }

  const addSecretBinding = (): void => {
    if (draft.transport === 'http') {
      const parsed = McpSecretHeaderSchema.safeParse({
        name: secretFieldKey.trim(),
        secretId: selectedSecretId,
        prefix: secretPrefix
      })
      if (!parsed.success) {
        setSecretBindingError(
          parsed.error.issues[0]?.message ?? 'Enter a valid header name and select a secret.'
        )
        return
      }
      const current = draft.secretHeaders ?? []
      if (current.some((item) => item.name.toLowerCase() === parsed.data.name.toLowerCase())) {
        setSecretBindingError('This header name is already bound.')
        return
      }
      if (current.length >= 8) {
        setSecretBindingError('Up to 8 secret headers are supported per HTTP server.')
        return
      }
      setSecretBindingError('')
      setSecretFieldKey('')
      setSelectedSecretId('')
      changeTarget({ ...draft, secretHeaders: [...current, parsed.data] })
      return
    }

    const parsed = McpSecretEnvSchema.safeParse({
      envVar: secretFieldKey.trim(),
      secretId: selectedSecretId
    })
    if (!parsed.success) {
      setSecretBindingError(
        parsed.error.issues[0]?.message ?? 'Enter a valid environment variable and select a secret.'
      )
      return
    }
    const current = draft.secretEnv ?? []
    if (current.some((item) => item.envVar === parsed.data.envVar)) {
      setSecretBindingError('This environment variable is already bound.')
      return
    }
    if (current.length >= 16) {
      setSecretBindingError('Up to 16 secret environment variables are supported.')
      return
    }
    setSecretBindingError('')
    setSecretFieldKey('')
    setSelectedSecretId('')
    changeTarget({ ...draft, secretEnv: [...current, parsed.data] })
  }

  const plainBindingsEntries =
    draft.transport === 'http'
      ? Object.entries(draft.headers ?? {})
      : Object.entries(draft.env ?? {})
  const secretBindingsCount =
    draft.transport === 'http' ? (draft.secretHeaders?.length ?? 0) : (draft.secretEnv?.length ?? 0)
  const editorAdvancedCount =
    (draft.timeoutMs !== undefined ? 1 : 0) + plainBindingsEntries.length + secretBindingsCount

  const hasReadOnlyAnnotations = Boolean(
    catalog?.tools.some((tool) => tool.annotations?.readOnlyHint)
  )
  const filtered = catalog?.tools.filter((tool) => {
    if (readOnlyFilter && !tool.annotations?.readOnlyHint) return false
    return `${tool.name} ${tool.description}`.toLowerCase().includes(query.trim().toLowerCase())
  })
  const totalSelectedTools = otherServersToolCount + draft.allowedTools.length
  const remainingQuota = Math.max(0, MAX_MCP_ALLOWED_TOOLS - otherServersToolCount)

  const selectAllFiltered = (): void => {
    if (!filtered?.length) return
    const nextAllowed = [...draft.allowedTools]
    for (const tool of filtered) {
      if (nextAllowed.length >= remainingQuota) break
      if (!nextAllowed.includes(tool.name)) nextAllowed.push(tool.name)
    }
    setDraft({ ...draft, allowedTools: nextAllowed })
  }

  const clearAllTools = (): void => {
    setDraft({ ...draft, allowedTools: [], enabled: false })
  }

  const canSelectMore = Boolean(
    filtered?.some((tool) => !draft.allowedTools.includes(tool.name)) &&
      draft.allowedTools.length < remainingQuota
  )

  return (
    <div className="space-y-5" ref={editorRootRef}>
      <div className="flex items-center gap-2">
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={busy !== undefined}
          icon={<ArrowLeftIcon aria-hidden="true" />}
          ink={false}
          label="Back to servers"
          onClick={() => onClose()}
          size="icon-sm"
          type="button"
        />
        <h2 className="font-serif text-lg font-semibold tracking-heading text-text-primary">
          {initial.discovery ? 'Edit server' : 'Add server'}
        </h2>
      </div>

      {importQueueBanner ? (
        <SettingsAlert
          action={
            <div className="flex items-center gap-1.5">
              {importQueueBanner.hasNext ? (
                <Button
                  disabled={busy !== undefined}
                  ink={false}
                  onClick={importQueueBanner.onSkip}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  Skip to next
                </Button>
              ) : null}
              <Button
                disabled={busy !== undefined}
                ink={false}
                onClick={importQueueBanner.onStop}
                size="xs"
                type="button"
                variant="ghost"
              >
                Stop importing
              </Button>
            </div>
          }
          role="status"
          variant="info"
        >
          Reviewing imported server {importQueueBanner.current} of {importQueueBanner.total}. Save
          to continue to the next server.
        </SettingsAlert>
      ) : null}

      <fieldset className="min-w-0 space-y-5 text-sm" disabled={busy !== undefined}>
        <SettingsSectionCard contentClassName="overflow-hidden" padded={false}>
          <div className="space-y-5 p-5">
            <div className="flex flex-wrap items-end gap-4">
              <Field className="min-w-48 flex-1">
                <FieldLabel htmlFor="mcp-name">Server name</FieldLabel>
                <Input
                  id="mcp-name"
                  ink={false}
                  maxLength={64}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  placeholder="Build service"
                  value={draft.name}
                />
              </Field>
              <SettingsSegmentedControl
                aria-label="Transport"
                disabled={busy !== undefined}
                onValueChange={(transport) => {
                  if (draft.transport === transport) return
                  setPlainBindingError('')
                  setSecretBindingError('')
                  changeTarget(
                    transport === 'http'
                      ? {
                          id: draft.id,
                          name: draft.name,
                          description: draft.description,
                          enabled: false,
                          allowedTools: [],
                          timeoutMs: draft.timeoutMs,
                          transport: 'http',
                          url: ''
                        }
                      : {
                          id: draft.id,
                          name: draft.name,
                          description: draft.description,
                          enabled: false,
                          allowedTools: [],
                          timeoutMs: draft.timeoutMs,
                          transport: 'stdio',
                          command: '',
                          args: []
                        }
                  )
                }}
                options={transportOptions}
                value={draft.transport}
              />
            </div>

            <Field>
              <FieldLabel htmlFor="mcp-description">Description</FieldLabel>
              <Input
                id="mcp-description"
                ink={false}
                maxLength={256}
                onChange={(event) =>
                  setDraft({ ...draft, description: event.target.value || undefined })
                }
                placeholder="Optional summary of what this server provides"
                value={draft.description ?? ''}
              />
            </Field>

            {draft.transport === 'http' ? (
              <Field>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="mcp-url">Server URL</FieldLabel>
                  <SettingsHelpTip
                    content="Use HTTPS or local HTTP. Keep credentials and query parameters out of the URL."
                    label="About server URL"
                  />
                </div>
                <Input
                  className="font-mono"
                  id="mcp-url"
                  ink={false}
                  onChange={(event) => changeTarget({ ...draft, url: event.target.value })}
                  placeholder="https://example.com/mcp"
                  spellCheck={false}
                  value={draft.url}
                />
              </Field>
            ) : (
              <>
                <Field>
                  <FieldLabel htmlFor="mcp-command">Executable</FieldLabel>
                  <Input
                    className="font-mono"
                    id="mcp-command"
                    ink={false}
                    onChange={(event) => changeTarget({ ...draft, command: event.target.value })}
                    placeholder="Absolute path or executable name"
                    spellCheck={false}
                    value={draft.command}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="mcp-args">Arguments, one per line</FieldLabel>
                  <Textarea
                    className="font-mono text-xs"
                    id="mcp-args"
                    ink={false}
                    onChange={(event) =>
                      changeTarget({
                        ...draft,
                        args: event.target.value ? event.target.value.split('\n') : []
                      })
                    }
                    rows={3}
                    value={draft.args.join('\n')}
                  />
                </Field>
                <SettingsAlert role="note" title="Runs locally outside a sandbox" variant="warning">
                  Discovery runs this program outside a sandbox after you confirm. Keep secrets out
                  of arguments and bind them under Advanced instead.
                </SettingsAlert>
              </>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button
                ink={false}
                onClick={() => void submit('discover')}
                size="sm"
                type="button"
                variant="outline"
              >
                {busy === 'discover' ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
                {busy === 'discover' ? 'Discovering…' : 'Discover tools'}
              </Button>
              {catalog ? (
                <p
                  className="min-w-0 text-xs text-text-secondary wrap-anywhere tabular-nums"
                  role="status"
                >
                  {catalog.name} ({catalog.version}), {catalog.tools.length}{' '}
                  {catalog.tools.length === 1 ? 'tool' : 'tools'}
                  {catalog.excluded ? `, ${catalog.excluded} excluded` : ''}
                </p>
              ) : null}
            </div>
          </div>

          <div className="border-t border-border-hairline">
            <SettingsAdvancedDisclosure
              customizedCount={editorAdvancedCount}
              onReset={() => {
                setPlainBindingError('')
                setSecretBindingError('')
                const hasTargetBindings = plainBindingsEntries.length > 0 || secretBindingsCount > 0
                if (draft.transport === 'http') {
                  const next: McpServer = {
                    ...draft,
                    timeoutMs: undefined,
                    headers: undefined,
                    secretHeaders: undefined
                  }
                  if (hasTargetBindings) changeTarget(next)
                  else setDraft(next)
                } else {
                  const next: McpServer = {
                    ...draft,
                    timeoutMs: undefined,
                    env: undefined,
                    secretEnv: undefined
                  }
                  if (hasTargetBindings) changeTarget(next)
                  else setDraft(next)
                }
              }}
              placement="card-footer"
              resetLabel="Reset advanced"
              title="Advanced"
            >
              <SettingsRow
                help="Leave empty to use the global MCP default timeout (5–120 sec)."
                htmlFor={timeoutInputId}
                title="Request timeout"
              >
                <SettingsNumberInput
                  aria-label="Request timeout override in seconds"
                  clearLabel="Reset request timeout override to default"
                  coarseStep={15}
                  emptyStartValue={DEFAULT_MCP_TIMEOUT_MS / 1_000}
                  id={timeoutInputId}
                  max={MAX_MCP_TIMEOUT_MS / 1_000}
                  min={MIN_MCP_TIMEOUT_MS / 1_000}
                  nullable
                  onCommit={(next) =>
                    setDraft({ ...draft, timeoutMs: next !== null ? next * 1_000 : undefined })
                  }
                  placeholder="Default"
                  step={5}
                  unit="sec"
                  value={draft.timeoutMs !== undefined ? Math.round(draft.timeoutMs / 1_000) : null}
                />
              </SettingsRow>

              <div className="space-y-3 border-t border-border-hairline px-4 pt-4">
                <div className="flex items-center gap-1.5">
                  <p className="text-[13px] font-medium text-text-primary">
                    {draft.transport === 'http'
                      ? 'Headers (non-secret)'
                      : 'Environment variables (non-secret)'}
                  </p>
                  <SettingsHelpTip
                    content={
                      draft.transport === 'http'
                        ? 'Plain HTTP headers sent with requests. Use Secret HTTP headers below for API keys or tokens.'
                        : 'Non-secret environment variables passed to the command. Use Secret environment variables below for credentials.'
                    }
                    label="About non-secret configuration"
                  />
                </div>

                {plainBindingsEntries.length > 0 ? (
                  <div className="divide-y divide-border-hairline">
                    {plainBindingsEntries.map(([key, value]) => (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                        key={key}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <code className="font-mono text-text-primary">{key}</code>
                          <span className="truncate font-mono text-text-secondary">{value}</span>
                        </div>
                        <Button
                          aria-label={`Remove ${draft.transport === 'http' ? 'header' : 'env'} ${key}`}
                          className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                          ink={false}
                          onClick={() => {
                            if (draft.transport === 'http') {
                              const next = { ...draft.headers }
                              delete next[key]
                              changeTarget({
                                ...draft,
                                headers: Object.keys(next).length ? next : undefined
                              })
                            } else {
                              const next = { ...draft.env }
                              delete next[key]
                              changeTarget({
                                ...draft,
                                env: Object.keys(next).length ? next : undefined
                              })
                            }
                          }}
                          size="icon-xs"
                          type="button"
                          variant="ghost"
                        >
                          <XIcon className="size-3" />
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <Input
                    aria-label={
                      draft.transport === 'http'
                        ? 'Plain header name'
                        : 'Plain environment variable name'
                    }
                    className="h-8 font-mono text-xs"
                    ink={false}
                    maxLength={draft.transport === 'http' ? 128 : 64}
                    onChange={(event) => {
                      setPlainBindingError('')
                      setPlainFieldKey(event.target.value)
                    }}
                    placeholder={draft.transport === 'http' ? 'X-Region' : 'LOG_LEVEL'}
                    value={plainFieldKey}
                  />
                  <Input
                    aria-label={
                      draft.transport === 'http'
                        ? 'Plain header value'
                        : 'Plain environment variable value'
                    }
                    className="h-8 font-mono text-xs"
                    ink={false}
                    maxLength={1024}
                    onChange={(event) => {
                      setPlainBindingError('')
                      setPlainFieldValue(event.target.value)
                    }}
                    placeholder={draft.transport === 'http' ? 'us-east' : 'info'}
                    value={plainFieldValue}
                  />
                  <Button
                    disabled={!plainFieldKey.trim() || !plainFieldValue.trim()}
                    ink={false}
                    onClick={addPlainBinding}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon aria-hidden="true" />
                    {draft.transport === 'http' ? 'Add plain header' : 'Add plain variable'}
                  </Button>
                </div>
                {plainBindingError ? (
                  <p className="text-xs text-danger" role="alert">
                    {plainBindingError}
                  </p>
                ) : null}
              </div>

              <div className="space-y-3 border-t border-border-hairline px-4 pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <p className="text-[13px] font-medium text-text-primary">
                      {draft.transport === 'http'
                        ? 'Secret HTTP headers'
                        : 'Secret environment variables'}
                    </p>
                    <SettingsHelpTip
                      content={
                        draft.transport === 'http'
                          ? 'Resolved in memory from your Secrets vault for discovery and tool calls.'
                          : 'Injected into the local command environment from your Secrets vault.'
                      }
                      label="About secret bindings"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <InlineSecretCreator
                      defaultName={secretFieldKey.trim()}
                      description={
                        draft.name ? `${draft.name} credential` : 'MCP server credential'
                      }
                      disabled={busy !== undefined}
                      existingSecrets={secrets}
                      onCreated={(created, allEntries) => {
                        setSecrets(allEntries)
                        setSelectedSecretId(created.id)
                        setSecretBindingError('')
                      }}
                    />
                    {navigate ? (
                      <Button
                        ink={false}
                        onClick={() => navigate('secrets')}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        Manage secrets
                        <ArrowRightIcon className="size-3" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {draft.transport === 'http' && (draft.secretHeaders?.length ?? 0) > 0 ? (
                  <div className="divide-y divide-border-hairline">
                    {draft.secretHeaders?.map((item) => {
                      const secretName = secretById.get(item.secretId)
                      return (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                          key={item.name}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-mono text-text-primary">{item.name}</code>
                            {item.prefix ? (
                              <span className="text-text-tertiary">{item.prefix.trim()}</span>
                            ) : null}
                            {secretName ? (
                              <span className="text-text-secondary">{secretName}</span>
                            ) : (
                              <Badge ink={false} size="sm" variant="warning">
                                Missing secret
                              </Badge>
                            )}
                          </div>
                          <Button
                            aria-label={`Remove secret header ${item.name}`}
                            className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                            ink={false}
                            onClick={() => {
                              const next = (draft.secretHeaders ?? []).filter(
                                (entry) => entry.name !== item.name
                              )
                              changeTarget({
                                ...draft,
                                secretHeaders: next.length ? next : undefined
                              })
                            }}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon className="size-3" />
                          </Button>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {draft.transport === 'stdio' && (draft.secretEnv?.length ?? 0) > 0 ? (
                  <div className="divide-y divide-border-hairline">
                    {draft.secretEnv?.map((item: McpSecretEnv) => {
                      const secretName = secretById.get(item.secretId)
                      return (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                          key={item.envVar}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-mono text-text-primary">{item.envVar}</code>
                            {secretName ? (
                              <span className="text-text-secondary">{secretName}</span>
                            ) : (
                              <Badge ink={false} size="sm" variant="warning">
                                Missing secret
                              </Badge>
                            )}
                          </div>
                          <Button
                            aria-label={`Remove secret env ${item.envVar}`}
                            className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                            ink={false}
                            onClick={() => {
                              const next = (draft.secretEnv ?? []).filter(
                                (entry) => entry.envVar !== item.envVar
                              )
                              changeTarget({
                                ...draft,
                                secretEnv: next.length ? next : undefined
                              })
                            }}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon className="size-3" />
                          </Button>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                <div
                  className={
                    draft.transport === 'http'
                      ? 'grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]'
                      : 'grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]'
                  }
                >
                  <Input
                    aria-label={
                      draft.transport === 'http'
                        ? 'Secret header name'
                        : 'Environment variable name'
                    }
                    className="h-8 font-mono text-xs"
                    ink={false}
                    maxLength={draft.transport === 'http' ? 128 : 64}
                    onChange={(event) => {
                      setSecretBindingError('')
                      setSecretFieldKey(event.target.value)
                    }}
                    placeholder={draft.transport === 'http' ? 'Authorization' : 'GITHUB_TOKEN'}
                    value={secretFieldKey}
                  />
                  {draft.transport === 'http' ? (
                    <RadioSelect
                      aria-label="Header value prefix"
                      ink={false}
                      onValueChange={setSecretPrefix}
                      options={SECRET_PREFIX_OPTIONS}
                      value={secretPrefix}
                    />
                  ) : null}
                  <RadioSelect
                    aria-label="Secret value"
                    className="w-full justify-between [&_span]:truncate"
                    disabled={secrets.length === 0}
                    ink={false}
                    onValueChange={(next) => {
                      setSecretBindingError('')
                      setSelectedSecretId(next)
                    }}
                    options={secretOptions}
                    value={selectedSecretId}
                  />
                  <Button
                    disabled={!secretFieldKey.trim() || !selectedSecretId}
                    ink={false}
                    onClick={addSecretBinding}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon aria-hidden="true" />
                    {draft.transport === 'http' ? 'Add header' : 'Add variable'}
                  </Button>
                </div>
                {secretBindingError ? (
                  <p className="text-xs text-danger" role="alert">
                    {secretBindingError}
                  </p>
                ) : null}
              </div>
            </SettingsAdvancedDisclosure>
          </div>
        </SettingsSectionCard>

        {catalog && initial.discovery && catalog.catalogId !== initial.discovery.catalogId ? (
          <CatalogChanges
            current={catalog}
            preserved={draft.allowedTools}
            previous={initial.discovery}
            selected={initial.allowedTools}
          />
        ) : null}

        {catalog ? (
          <SettingsSectionCard
            action={
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1">
                  <Button
                    disabled={!canSelectMore}
                    ink={false}
                    onClick={selectAllFiltered}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Select all
                  </Button>
                  <Button
                    disabled={draft.allowedTools.length === 0}
                    ink={false}
                    onClick={clearAllTools}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Clear all
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <FieldLabel className="cursor-pointer text-xs" htmlFor={enableToggleId}>
                    Enable server
                  </FieldLabel>
                  <Toggle
                    aria-label="Enable server"
                    checked={draft.enabled}
                    disabled={!draft.allowedTools.length}
                    id={enableToggleId}
                    ink={false}
                    onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                  />
                </div>
              </div>
            }
            aria-label="Tool permissions"
            contentClassName="overflow-hidden"
            description="Only selected tools are exposed to the model. Each call still requires approval."
            padded={false}
            title="Allowed tools"
          >
            {catalog.tools.length > 6 || hasReadOnlyAnnotations ? (
              <div className="flex flex-wrap items-center gap-2 border-b border-border-hairline bg-surface-well px-4 py-2.5">
                <InputGroup
                  className="min-w-44 flex-1 border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupAddon>
                    <SearchIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
                  </InputGroupAddon>
                  <InputGroupInput
                    aria-label="Filter tools"
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Filter tools…"
                    value={query}
                  />
                  {query ? (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label="Clear search"
                        onClick={() => setQuery('')}
                        size="icon-xs"
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </InputGroupButton>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
                {hasReadOnlyAnnotations ? (
                  <Button
                    aria-pressed={readOnlyFilter}
                    className={
                      readOnlyFilter
                        ? 'border-brand-border bg-brand-surface text-brand hover:bg-brand-surface'
                        : undefined
                    }
                    ink={false}
                    onClick={() => setReadOnlyFilter((current) => !current)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    Read-only only
                  </Button>
                ) : null}
              </div>
            ) : null}
            <div className="max-h-[30vh] divide-y divide-border-hairline overflow-y-auto overscroll-contain">
              {!filtered?.length ? (
                <p className="px-4 py-6 text-center text-xs text-text-secondary">
                  {query ? 'No matching tools.' : 'No tools reported by this server.'}
                </p>
              ) : null}
              {filtered?.map((tool) => {
                const checkboxId = `mcp-tool-${tool.name}`
                const checked = draft.allowedTools.includes(tool.name)
                const atQuota = !checked && totalSelectedTools >= MAX_MCP_ALLOWED_TOOLS

                return (
                  <div
                    className="flex items-start gap-3 px-4 py-2.5 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 focus-within:bg-surface-hover/60 motion-reduce:transition-none"
                    key={tool.name}
                  >
                    <Checkbox
                      aria-label={tool.name}
                      checked={checked}
                      className="mt-0.5"
                      disabled={atQuota}
                      id={checkboxId}
                      ink={false}
                      onCheckedChange={(nextChecked) => {
                        const isChecked = nextChecked === true
                        const allowedTools = isChecked
                          ? [...draft.allowedTools, tool.name]
                          : draft.allowedTools.filter((name) => name !== tool.name)
                        setDraft({
                          ...draft,
                          allowedTools,
                          enabled: draft.enabled && allowedTools.length > 0
                        })
                      }}
                    />
                    <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                      <label
                        className="flex cursor-pointer flex-wrap items-center gap-1.5"
                        htmlFor={checkboxId}
                      >
                        <span className="font-mono text-xs font-medium text-foreground">
                          {tool.name}
                        </span>
                        <ToolAnnotationBadges annotations={tool.annotations} />
                      </label>
                      {tool.description ? (
                        <p className="whitespace-pre-wrap text-xs leading-relaxed text-text-secondary">
                          {tool.description}
                        </p>
                      ) : null}
                      <ToolInputSummaryDisclosure inputSummary={tool.inputSummary} />
                    </div>
                  </div>
                )
              })}
            </div>
          </SettingsSectionCard>
        ) : null}
      </fieldset>
      {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!catalog ? (
          <span className="mr-auto text-xs text-text-tertiary" id={saveHintId}>
            Discover tools first to save
          </span>
        ) : null}
        <Button
          className="rounded-lg"
          disabled={busy !== undefined}
          ink={false}
          onClick={() => onClose()}
          size="sm"
          type="button"
          variant="ghost"
        >
          Cancel
        </Button>
        <Button
          aria-describedby={!catalog ? saveHintId : undefined}
          className="shrink-0 whitespace-nowrap"
          disabled={!catalog || busy !== undefined}
          ink={true}
          onClick={() => void submit('save')}
          size="sm"
          type="button"
          variant="default"
        >
          {busy === 'save' ? <Spinner /> : <CheckIcon aria-hidden="true" />}
          Save server
        </Button>
      </div>
    </div>
  )
}

export { McpSettings, buildSanitizedServerJson }
