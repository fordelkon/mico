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
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldLabel,
  IconTooltipButton,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Spinner,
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
  MIN_MCP_TIMEOUT_MS,
  type McpDiscovery,
  type McpSavedServer,
  type McpSecretEnv,
  McpSecretEnvSchema,
  type McpSecretHeader,
  McpSecretHeaderSchema,
  type McpServer,
  McpServerSchema,
  type McpToolAnnotations
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  GlobeIcon,
  KeyRoundIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { SettingsSegmentedControl } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { ImportServers } from './import-servers'
import { useMcpServers } from './use-mcp-servers'

const DEFAULT_MCP_POLICY = AgentSettingsSchema.parse({}).mcp

const SECRET_PREFIX_OPTIONS: readonly { value: McpSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

function parseIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return null
  return num
}

function ToolAnnotationBadges({
  annotations
}: {
  annotations?: McpToolAnnotations
}): React.JSX.Element | null {
  if (!annotations) return null
  return (
    <>
      {annotations.readOnlyHint ? (
        <Badge ink={false} size="sm" variant="success">
          Read-only
        </Badge>
      ) : null}
      {annotations.destructiveHint ? (
        <Badge ink={false} size="sm" variant="destructive">
          Destructive
        </Badge>
      ) : null}
      {annotations.openWorldHint ? (
        <Badge
          className="border-border-hairline bg-surface-well text-text-secondary"
          ink={false}
          size="sm"
          variant="outline"
        >
          Open-world
        </Badge>
      ) : null}
    </>
  )
}

function GlobalMcpDefaults(): React.JSX.Element | null {
  const { value: agents, saving, patch } = usePreferences('agents')
  const [timeoutDraft, setTimeoutDraft] = React.useState<string | null>(null)
  const [ttlDraft, setTtlDraft] = React.useState<string | null>(null)
  const timeoutId = React.useId()
  const ttlId = React.useId()

  if (!agents) return null
  const { mcp } = agents

  const rawTimeout = timeoutDraft ?? String(mcp.defaultTimeoutSeconds)
  const parsedTimeout = parseIntInRange(rawTimeout, 5, 120)
  const rawTtl = ttlDraft ?? String(mcp.catalogTtlSeconds)
  const parsedTtl = parseIntInRange(rawTtl, 0, 300)

  const customizedCount =
    (mcp.defaultTimeoutSeconds !== DEFAULT_MCP_POLICY.defaultTimeoutSeconds ? 1 : 0) +
    (mcp.catalogTtlSeconds !== DEFAULT_MCP_POLICY.catalogTtlSeconds ? 1 : 0)

  const commitTimeout = (): void => {
    if (timeoutDraft === null) return
    if (parsedTimeout !== null && parsedTimeout !== mcp.defaultTimeoutSeconds) {
      void patch((current) => ({
        mcp: { ...current.mcp, defaultTimeoutSeconds: parsedTimeout }
      }))
    }
    setTimeoutDraft(null)
  }

  const commitTtl = (): void => {
    if (ttlDraft === null) return
    if (parsedTtl !== null && parsedTtl !== mcp.catalogTtlSeconds) {
      void patch((current) => ({
        mcp: { ...current.mcp, catalogTtlSeconds: parsedTtl }
      }))
    }
    setTtlDraft(null)
  }

  return (
    <SettingsAdvancedDisclosure
      customizedCount={customizedCount}
      onReset={() => {
        setTimeoutDraft(null)
        setTtlDraft(null)
        void patch({ mcp: DEFAULT_MCP_POLICY })
      }}
      placement="standalone"
      resetDisabled={saving}
      resetLabel="Reset MCP defaults"
      summary={`${DEFAULT_MCP_POLICY.defaultTimeoutSeconds}s timeout · ${DEFAULT_MCP_POLICY.catalogTtlSeconds}s verify cache`}
      title="Global MCP defaults"
    >
      <SettingsRow
        help="Default timeout for MCP discovery and tool calls unless overridden per server (5–120 sec)."
        htmlFor={timeoutId}
        title="Default request timeout"
      >
        <InputGroup aria-invalid={parsedTimeout === null || undefined} className="w-32" ink={false}>
          <InputGroupInput
            aria-invalid={parsedTimeout === null || undefined}
            aria-label="Default MCP request timeout (seconds)"
            className="text-right font-mono text-xs tabular-nums"
            disabled={saving}
            id={timeoutId}
            inputMode="numeric"
            max={120}
            min={5}
            onBlur={commitTimeout}
            onChange={(event) => setTimeoutDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitTimeout()
              }
              if (event.key === 'Escape') setTimeoutDraft(null)
            }}
            step={1}
            type="number"
            value={rawTimeout}
          />
          <InputGroupAddon
            align="inline-end"
            className="font-mono text-[11px] font-normal text-text-tertiary"
          >
            sec
          </InputGroupAddon>
        </InputGroup>
      </SettingsRow>
      <SettingsRow
        help="How long a verified server tool catalog is trusted before re-checking (0–300 sec; 0 verifies every call)."
        htmlFor={ttlId}
        title="Catalog verification cache TTL"
      >
        <InputGroup aria-invalid={parsedTtl === null || undefined} className="w-32" ink={false}>
          <InputGroupInput
            aria-invalid={parsedTtl === null || undefined}
            aria-label="MCP catalog verification cache TTL (seconds)"
            className="text-right font-mono text-xs tabular-nums"
            disabled={saving}
            id={ttlId}
            inputMode="numeric"
            max={300}
            min={0}
            onBlur={commitTtl}
            onChange={(event) => setTtlDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitTtl()
              }
              if (event.key === 'Escape') setTtlDraft(null)
            }}
            step={1}
            type="number"
            value={rawTtl}
          />
          <InputGroupAddon
            align="inline-end"
            className="font-mono text-[11px] font-normal text-text-tertiary"
          >
            sec
          </InputGroupAddon>
        </InputGroup>
      </SettingsRow>
    </SettingsAdvancedDisclosure>
  )
}

type ConnectionStatus = NonNullable<McpSavedServer['connectionStatus']>

type ConnectionStatusStyle = {
  label: string
  variant: 'outline' | 'success' | 'warning'
  badgeClassName: string | undefined
  dotClassName: string
}

const connectionStatusMeta = {
  idle: {
    label: 'Idle',
    variant: 'outline',
    badgeClassName: 'border-border-hairline bg-surface-well text-text-secondary',
    dotClassName: 'bg-text-tertiary'
  },
  active: {
    label: 'Session open',
    variant: 'success',
    badgeClassName: undefined,
    dotClassName: 'bg-success'
  },
  changed: {
    label: 'Catalog changed',
    variant: 'warning',
    badgeClassName: undefined,
    dotClassName: 'bg-warning'
  },
  opening: {
    label: 'Connecting',
    variant: 'outline',
    badgeClassName: 'border-border-hairline bg-surface-well text-text-secondary',
    dotClassName: 'bg-brand animate-pulse motion-reduce:animate-none'
  }
} satisfies Record<ConnectionStatus, ConnectionStatusStyle>

const transportOptions = [
  { value: 'http', label: 'Streamable HTTP' },
  { value: 'stdio', label: 'Local stdio' }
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
  const { servers, busy, error, reload, accept, remove, toggleEnabled } = useMcpServers()
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [serverToRemove, setServerToRemove] = React.useState<McpSavedServer | null>(null)
  const [query, setQuery] = React.useState('')
  const [status, setStatus] = React.useState<'all' | 'enabled' | 'disabled'>('all')

  const normalizedQuery = query.trim().toLowerCase()
  const visibleServers =
    servers?.flatMap((server) => {
      if (status !== 'all' && (status === 'enabled') !== server.enabled) return []
      const destination = server.transport === 'http' ? server.url : server.command
      const matchesServer = [server.name, destination].some((value) =>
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

  const serverCount = servers?.length ?? 0
  const totalAllowedTools = servers ? countSelectedTools(servers) : 0
  const addServer = (
    <Button
      className="shrink-0 whitespace-nowrap"
      disabled={busy || serverCount >= MAX_MCP_SERVERS}
      ink={true}
      onClick={() => setEditing(blankServer())}
      size="sm"
      type="button"
    >
      <PlusIcon aria-hidden="true" />
      Add server
    </Button>
  )
  const importServers = (
    <ImportServers disabled={busy || serverCount >= MAX_MCP_SERVERS} onSelect={setEditing} />
  )
  const quota = (
    <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-text-tertiary tabular-nums">
      <span>
        {serverCount} / {MAX_MCP_SERVERS} servers
      </span>
      <span aria-hidden="true">·</span>
      <span>
        {totalAllowedTools} / {MAX_MCP_ALLOWED_TOOLS} tools
      </span>
    </div>
  )

  return (
    <>
      <SettingsPageShell
        actions={
          !editing && serverCount > 0 ? (
            <>
              {importServers}
              {addServer}
            </>
          ) : undefined
        }
        description="Search by server, tool or description. Mico loads tool details on demand and asks before each call."
        icon={<PlugIcon />}
        title="MCP servers"
      >
        {editing ? (
          <ServerEditor
            initial={editing}
            key={editing.id}
            onClose={(updated) => {
              if (updated) {
                accept(updated)
                setQuery('')
                setStatus('all')
              }
              setEditing(undefined)
            }}
            otherServersToolCount={servers ? countSelectedTools(servers, editing.id) : 0}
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
              <div className="flex min-h-40 items-center justify-center">
                <Spinner className="size-5 text-text-tertiary" />
              </div>
            ) : null}
            {servers ? (
              servers.length === 0 ? (
                <SettingsSectionCard aria-label="Empty MCP servers" padded={false}>
                  <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                    <EmptyHeader>
                      <EmptyMedia
                        className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                        ink={false}
                        variant="icon"
                      >
                        <PlugIcon aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle>No servers configured</EmptyTitle>
                      <EmptyDescription>
                        Connect a Streamable HTTP endpoint or a trusted local program to discover
                        its tools.
                      </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent className="flex-row flex-wrap justify-center">
                      {addServer}
                      {importServers}
                    </EmptyContent>
                    {quota}
                  </Empty>
                </SettingsSectionCard>
              ) : (
                <SettingsSectionCard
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
                        <SearchIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
                      </InputGroupAddon>
                      <InputGroupInput
                        aria-label="Search servers and tools"
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Search servers and tools..."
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
                    <div className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-hairline bg-surface-primary px-2.5 font-mono text-[11px] text-text-secondary tabular-nums">
                      <span>
                        {serverCount} / {MAX_MCP_SERVERS} servers
                      </span>
                      <span aria-hidden="true" className="text-text-tertiary">
                        ·
                      </span>
                      <span>
                        {totalAllowedTools} / {MAX_MCP_ALLOWED_TOOLS} tools
                      </span>
                    </div>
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
                        <EmptyMedia
                          className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                          ink={false}
                          variant="icon"
                        >
                          <SearchIcon aria-hidden="true" />
                        </EmptyMedia>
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
                      {visibleServers.map(({ server, destination, tools, matching }) => (
                        <ServerRow
                          busy={busy}
                          destination={destination}
                          key={server.id}
                          matching={matching}
                          onEdit={() => setEditing(server)}
                          onRemove={() => setServerToRemove(server)}
                          onToggle={(enabled) => void toggleEnabled(server, enabled)}
                          server={server}
                          tools={tools}
                        />
                      ))}
                    </div>
                  )}
                </SettingsSectionCard>
              )
            ) : null}
            {serverCount >= MAX_MCP_SERVERS ? (
              <SettingsAlert role="note" variant="info">
                Remove a server to add another.
              </SettingsAlert>
            ) : null}
            <GlobalMcpDefaults />
          </>
        )}
      </SettingsPageShell>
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
              Confirm removal
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function ServerRow({
  server,
  destination,
  tools,
  matching,
  busy,
  onEdit,
  onRemove,
  onToggle
}: {
  server: McpSavedServer
  destination: string
  tools: McpDiscovery['tools']
  matching: boolean
  busy: boolean
  onEdit: () => void
  onRemove: () => void
  onToggle: (enabled: boolean) => void
}): React.JSX.Element {
  const canEnable = server.allowedTools.length > 0 && Boolean(server.catalogId)
  const connection =
    server.enabled && server.connectionStatus ? connectionStatusMeta[server.connectionStatus] : null

  return (
    <section aria-label={server.name} className="px-4 py-3">
      <Collapsible defaultOpen={matching} key={matching ? 'results' : 'catalog'}>
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-well text-text-secondary"
          >
            {server.transport === 'http' ? (
              <GlobeIcon className="size-4" />
            ) : (
              <TerminalIcon className="size-4" />
            )}
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="text-sm font-medium text-text-primary wrap-anywhere">{server.name}</h3>
              <span
                className={server.enabled ? 'text-xs text-success' : 'text-xs text-text-tertiary'}
              >
                {server.enabled ? 'Enabled' : 'Disabled'}
              </span>
              {connection ? (
                <Badge
                  className={connection.badgeClassName}
                  ink={false}
                  size="sm"
                  variant={connection.variant}
                >
                  <span
                    aria-hidden="true"
                    className={`size-1.5 rounded-full ${connection.dotClassName}`}
                  />
                  {connection.label}
                </Badge>
              ) : null}
              {tools.length ? (
                <CollapsibleTrigger
                  aria-label={`Tools for ${server.name}, ${server.allowedTools.length} of ${server.discovery?.tools.length} selected`}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-xs text-text-secondary tabular-nums hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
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
                <span className="text-xs text-text-tertiary">No tools</span>
              )}
            </div>
            <p className="font-mono text-xs text-text-tertiary wrap-anywhere" dir="ltr">
              {destination}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={busy}
              icon={<PencilIcon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={`Edit ${server.name}`}
              onClick={onEdit}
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
          <div className="mt-3 border-t border-border-hairline pt-2 sm:ml-11">
            <ul className="max-h-[36vh] divide-y divide-border-hairline overflow-y-auto">
              {tools.map(({ name, description, annotations }) => {
                const selected = server.allowedTools.includes(name)
                return (
                  <li className="py-2 pr-2 wrap-anywhere" key={name}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-medium text-text-primary">
                          {name}
                        </span>
                        <ToolAnnotationBadges annotations={annotations} />
                      </div>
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

function CatalogChanges({
  previous,
  current,
  selected
}: {
  previous: McpDiscovery
  current: McpDiscovery
  selected: string[]
}): React.JSX.Element {
  const oldTools = new Map(previous.tools.map((tool) => [tool.name, tool.description]))
  const nextTools = new Map(current.tools.map((tool) => [tool.name, tool.description]))
  const added = [...nextTools.keys()].filter((name) => !oldTools.has(name))
  const removed = [...oldTools.keys()].filter((name) => !nextTools.has(name))
  const changed = [...nextTools.keys()].filter(
    (name) => oldTools.has(name) && oldTools.get(name) !== nextTools.get(name)
  )

  return (
    <SettingsAlert role="status" title="Review refreshed tools" variant="info">
      <div className="space-y-1 wrap-anywhere">
        {selected.length ? <p>Previously selected: {selected.join(', ')}</p> : null}
        {added.length ? <p>Added tools: {added.join(', ')}</p> : null}
        {removed.length ? <p>Removed tools: {removed.join(', ')}</p> : null}
        {changed.length ? <p>Updated descriptions: {changed.join(', ')}</p> : null}
        <p>
          Select tools again before enabling this server. Saved permissions stay in effect until you
          save.
        </p>
      </div>
    </SettingsAlert>
  )
}

function ServerEditor({
  initial,
  onClose,
  otherServersToolCount
}: {
  initial: McpSavedServer
  onClose: (servers?: McpSavedServer[]) => void
  otherServersToolCount: number
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const [draft, setDraft] = React.useState<McpServer>(initial)
  const [catalog, setCatalog] = React.useState<McpDiscovery | undefined>(initial.discovery)
  const [busy, setBusy] = React.useState<'discover' | 'save'>()
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [readOnlyFilter, setReadOnlyFilter] = React.useState(false)
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [secretFieldKey, setSecretFieldKey] = React.useState('')
  const [secretPrefix, setSecretPrefix] = React.useState<McpSecretHeader['prefix']>('Bearer ')
  const [selectedSecretId, setSelectedSecretId] = React.useState('')
  const [secretBindingError, setSecretBindingError] = React.useState('')
  const [timeoutText, setTimeoutText] = React.useState(() =>
    initial.timeoutMs !== undefined ? String(Math.round(initial.timeoutMs / 1_000)) : ''
  )
  const enableToggleId = React.useId()
  const timeoutInputId = React.useId()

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

  const parsedTimeoutSeconds =
    timeoutText.trim() === ''
      ? undefined
      : parseIntInRange(timeoutText, MIN_MCP_TIMEOUT_MS / 1_000, MAX_MCP_TIMEOUT_MS / 1_000)

  const submit = async (action: 'discover' | 'save'): Promise<void> => {
    if (timeoutText.trim() !== '' && parsedTimeoutSeconds === null) {
      setError(
        `Timeout must be a whole number between ${MIN_MCP_TIMEOUT_MS / 1_000} and ${MAX_MCP_TIMEOUT_MS / 1_000} seconds.`
      )
      return
    }
    const candidate: McpServer = {
      ...draft,
      timeoutMs:
        parsedTimeoutSeconds !== undefined && parsedTimeoutSeconds !== null
          ? parsedTimeoutSeconds * 1_000
          : undefined
    }
    const parsed = McpServerSchema.safeParse(candidate)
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
      setQuery('')
      setReadOnlyFilter(false)
      setCatalog(found)
      setDraft({ ...parsed.data, catalogId: found.catalogId, allowedTools: [], enabled: false })
    } catch {
      if (action === 'discover') {
        setCatalog(undefined)
        setDraft({ ...draft, allowedTools: [], enabled: false, catalogId: undefined })
        setError(
          'Could not discover tools. Check the address, server availability and MCP support, then try again.'
        )
      } else {
        setError(
          `Could not confirm the saved server. Check the limit of ${MAX_MCP_ALLOWED_TOOLS.toLocaleString()} selected tools across all servers and rediscover tools before retrying.`
        )
      }
    } finally {
      setBusy(undefined)
    }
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
      setDraft({ ...draft, secretHeaders: [...current, parsed.data] })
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
    setDraft({ ...draft, secretEnv: [...current, parsed.data] })
  }

  const secretBindingsCount =
    draft.transport === 'http' ? (draft.secretHeaders?.length ?? 0) : (draft.secretEnv?.length ?? 0)
  const editorAdvancedCount = (timeoutText.trim() ? 1 : 0) + secretBindingsCount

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
    <div className="space-y-5">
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
      <SettingsSectionCard contentClassName="space-y-5">
        <fieldset className="min-w-0 space-y-5 text-sm" disabled={busy !== undefined}>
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
                changeTarget(
                  transport === 'http'
                    ? { ...draft, transport, url: '' }
                    : { ...draft, transport, command: '', args: [] }
                )
              }}
              options={transportOptions}
              value={draft.transport}
            />
          </div>
          {draft.transport === 'http' ? (
            <Field>
              <FieldLabel htmlFor="mcp-url">Server URL</FieldLabel>
              <Input
                className="font-mono"
                id="mcp-url"
                ink={false}
                onChange={(event) => changeTarget({ ...draft, url: event.target.value })}
                placeholder="https://example.com/mcp"
                spellCheck={false}
                value={draft.url}
              />
              <FieldDescription>
                Use HTTPS or local HTTP. Leave out credentials and query parameters.
              </FieldDescription>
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
                Discovery runs this program outside a sandbox after you confirm. Arguments are saved
                locally in plain text. Keep secrets out — use secret environment variables below
                instead.
              </SettingsAlert>
            </>
          )}

          <SettingsAdvancedDisclosure
            customizedCount={editorAdvancedCount}
            onReset={() => {
              setTimeoutText('')
              setSecretBindingError('')
              setDraft(
                draft.transport === 'http'
                  ? { ...draft, timeoutMs: undefined, secretHeaders: undefined }
                  : { ...draft, timeoutMs: undefined, secretEnv: undefined }
              )
            }}
            placement="dialog"
            resetLabel="Reset advanced"
            summary={`Timeout (${DEFAULT_MCP_TIMEOUT_MS / 1_000}s default) & secrets`}
            title="Advanced"
          >
            <Field invalid={timeoutText.trim() !== '' && parsedTimeoutSeconds === null}>
              <FieldLabel htmlFor={timeoutInputId}>Request timeout override (optional)</FieldLabel>
              <InputGroup className="max-w-44" ink={false}>
                <InputGroupInput
                  className="text-right font-mono text-xs tabular-nums"
                  id={timeoutInputId}
                  inputMode="numeric"
                  max={MAX_MCP_TIMEOUT_MS / 1_000}
                  min={MIN_MCP_TIMEOUT_MS / 1_000}
                  onChange={(event) => setTimeoutText(event.target.value)}
                  placeholder={String(DEFAULT_MCP_TIMEOUT_MS / 1_000)}
                  step={1}
                  type="number"
                  value={timeoutText}
                />
                <InputGroupAddon
                  align="inline-end"
                  className="font-mono text-[11px] font-normal text-text-tertiary"
                >
                  sec
                </InputGroupAddon>
              </InputGroup>
              <FieldDescription>
                Leave blank to follow the global MCP default timeout (5–120 sec).
              </FieldDescription>
            </Field>

            <div className="space-y-2.5 border-t border-border-hairline pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-medium text-text-primary">
                    {draft.transport === 'http'
                      ? 'Secret HTTP headers'
                      : 'Secret environment variables'}
                  </p>
                  <p className="text-[11px] leading-relaxed text-text-tertiary">
                    {draft.transport === 'http'
                      ? 'Resolved in-memory from your Secrets vault for discovery and tool calls.'
                      : 'Injected into the stdio child process environment from your Secrets vault.'}
                  </p>
                </div>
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

              {draft.transport === 'http' && (draft.secretHeaders?.length ?? 0) > 0 ? (
                <div className="space-y-1.5">
                  {draft.secretHeaders?.map((item) => {
                    const secretName = secretById.get(item.secretId)
                    return (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-hairline bg-surface-primary px-2.5 py-1.5 text-xs"
                        key={item.name}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="font-mono text-text-primary">{item.name}</code>
                          {item.prefix ? (
                            <Badge ink={false} size="sm" variant="secondary">
                              {item.prefix.trim()}
                            </Badge>
                          ) : null}
                          <Badge ink={false} size="sm" variant={secretName ? 'outline' : 'warning'}>
                            <KeyRoundIcon aria-hidden="true" className="size-2.5" />
                            {secretName ?? 'Missing secret'}
                          </Badge>
                        </div>
                        <Button
                          aria-label={`Remove secret header ${item.name}`}
                          className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                          ink={false}
                          onClick={() => {
                            const next = (draft.secretHeaders ?? []).filter(
                              (entry) => entry.name !== item.name
                            )
                            setDraft({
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
                <div className="space-y-1.5">
                  {draft.secretEnv?.map((item: McpSecretEnv) => {
                    const secretName = secretById.get(item.secretId)
                    return (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-hairline bg-surface-primary px-2.5 py-1.5 text-xs"
                        key={item.envVar}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="font-mono text-text-primary">{item.envVar}</code>
                          <Badge ink={false} size="sm" variant={secretName ? 'outline' : 'warning'}>
                            <KeyRoundIcon aria-hidden="true" className="size-2.5" />
                            {secretName ?? 'Missing secret'}
                          </Badge>
                        </div>
                        <Button
                          aria-label={`Remove secret env ${item.envVar}`}
                          className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                          ink={false}
                          onClick={() => {
                            const next = (draft.secretEnv ?? []).filter(
                              (entry) => entry.envVar !== item.envVar
                            )
                            setDraft({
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
                    draft.transport === 'http' ? 'Secret header name' : 'Environment variable name'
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
                  Add
                </Button>
              </div>
              {secretBindingError ? (
                <p className="text-xs text-danger" role="alert">
                  {secretBindingError}
                </p>
              ) : null}
            </div>
          </SettingsAdvancedDisclosure>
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
              <p className="min-w-0 text-xs text-text-secondary wrap-anywhere" role="status">
                {catalog.catalogId === initial.discovery?.catalogId
                  ? 'Saved catalog'
                  : 'Discovery successful'}{' '}
                · {catalog.name} · {catalog.version} · {catalog.tools.length} tools
                {catalog.excluded
                  ? ` · ${catalog.excluded} excluded due to unsupported schemas`
                  : ''}
              </p>
            ) : null}
          </div>
          {catalog && initial.discovery && catalog.catalogId !== initial.discovery.catalogId ? (
            <CatalogChanges
              current={catalog}
              previous={initial.discovery}
              selected={initial.allowedTools}
            />
          ) : null}
          {catalog ? (
            <section
              aria-label="Tool permissions"
              className="space-y-3 border-t border-border-hairline pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium text-text-primary">Allowed tools</h3>
                  <Badge
                    className="border-border-hairline bg-surface-well font-mono text-[11px] text-text-secondary tabular-nums"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {totalSelectedTools} / {MAX_MCP_ALLOWED_TOOLS} tools
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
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
                    <FieldLabel className="cursor-pointer text-sm" htmlFor={enableToggleId}>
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
              </div>
              <p className="text-xs leading-relaxed text-text-tertiary">
                Only selected tools are available to the model. Refreshing discovery clears this
                selection for review. Each call requires approval.
              </p>
              {catalog.tools.length > 6 || hasReadOnlyAnnotations ? (
                <div className="flex flex-wrap items-center gap-2">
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
                      placeholder="Filter tools..."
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
              <div className="max-h-[30vh] divide-y divide-border-hairline overflow-y-auto overscroll-contain rounded-lg border border-border-hairline bg-surface-well">
                {!filtered?.length ? (
                  <p className="px-3 py-6 text-center text-xs text-text-secondary">
                    {query ? 'No matching tools.' : 'No tools reported by this server.'}
                  </p>
                ) : null}
                {filtered?.map((tool) => {
                  const checkboxId = `mcp-tool-${tool.name}`
                  const checked = draft.allowedTools.includes(tool.name)
                  const atQuota = !checked && totalSelectedTools >= MAX_MCP_ALLOWED_TOOLS

                  return (
                    <div
                      className="flex items-start gap-3 p-2.5 transition-colors duration-150 ease-out hover:bg-surface-hover focus-within:bg-surface-hover motion-reduce:transition-none"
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
                      <label
                        className="min-w-0 flex-1 cursor-pointer space-y-1 wrap-anywhere"
                        htmlFor={checkboxId}
                      >
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-medium text-foreground">
                            {tool.name}
                          </span>
                          <ToolAnnotationBadges annotations={tool.annotations} />
                        </span>
                        {tool.description ? (
                          <span className="block whitespace-pre-wrap text-xs leading-relaxed text-text-secondary">
                            {tool.description}
                          </span>
                        ) : null}
                      </label>
                    </div>
                  )
                })}
              </div>
            </section>
          ) : null}
        </fieldset>
      </SettingsSectionCard>
      {error ? <SettingsAlert variant="destructive">{error}</SettingsAlert> : null}
      <div className="flex justify-end gap-2">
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

export { McpSettings }
