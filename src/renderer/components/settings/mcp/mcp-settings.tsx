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
  type McpSavedServer,
  type McpSecretEnv,
  McpSecretEnvSchema,
  type McpSecretHeader,
  McpSecretHeaderSchema,
  type McpServer,
  McpServerSchema,
  type McpToolAnnotations,
  MIN_MCP_TIMEOUT_MS
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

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
import { useMcpServers } from './use-mcp-servers'

const DEFAULT_MCP_POLICY = AgentSettingsSchema.parse({}).mcp
const SERVERS_VISIBLE_CAP = 10

const SECRET_PREFIX_OPTIONS: readonly { value: McpSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

function ToolAnnotationBadges({
  annotations
}: {
  annotations?: McpToolAnnotations
}): React.JSX.Element | null {
  if (!annotations?.destructiveHint) return null
  return (
    <Badge ink={false} size="sm" variant="destructive">
      Destructive
    </Badge>
  )
}

function GlobalMcpDefaults(): React.JSX.Element | null {
  const { value: agents, saving, patch } = usePreferences('agents')
  const timeoutId = React.useId()
  const ttlId = React.useId()

  if (!agents) return null
  const { mcp } = agents

  const customizedCount =
    (mcp.defaultTimeoutSeconds !== DEFAULT_MCP_POLICY.defaultTimeoutSeconds ? 1 : 0) +
    (mcp.catalogTtlSeconds !== DEFAULT_MCP_POLICY.catalogTtlSeconds ? 1 : 0)

  return (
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
  const { servers, busy, error, reload, accept, remove, toggleEnabled } = useMcpServers()
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [serverToRemove, setServerToRemove] = React.useState<McpSavedServer | null>(null)
  const [query, setQuery] = React.useState('')
  const [status, setStatus] = React.useState<'all' | 'enabled' | 'disabled'>('all')
  const [showAllServers, setShowAllServers] = React.useState(false)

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

  const displayedServers = showAllServers
    ? visibleServers
    : visibleServers.slice(0, SERVERS_VISIBLE_CAP)
  const hiddenServersCount = visibleServers.length - displayedServers.length

  const serverCount = servers?.length ?? 0
  const totalAllowedTools = servers ? countSelectedTools(servers) : 0
  const approachingToolLimit = totalAllowedTools >= Math.floor(MAX_MCP_ALLOWED_TOOLS * 0.85)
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
        description="Connect external MCP servers and approve the tools they expose."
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
              <SettingsSectionCard aria-label="Loading MCP servers" padded={false}>
                <SettingsRowsSkeleton label="Loading MCP servers" />
              </SettingsSectionCard>
            ) : null}
            {servers ? (
              servers.length === 0 ? (
                <SettingsSectionCard aria-label="Empty MCP servers" padded={false}>
                  <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                    <EmptyHeader>
                      <EmptyTitle>No servers configured</EmptyTitle>
                      <EmptyDescription>
                        Connect an HTTP endpoint or a trusted local command to discover its tools.
                      </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent className="flex-row flex-wrap justify-center">
                      {addServer}
                      {importServers}
                    </EmptyContent>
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
                          onEdit={() => setEditing(server)}
                          onRemove={() => setServerToRemove(server)}
                          onToggle={(enabled) => void toggleEnabled(server, enabled)}
                          server={server}
                          tools={tools}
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
  const catalogChanged = server.enabled && server.connectionStatus === 'changed'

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
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium text-text-primary wrap-anywhere">
                  {server.name}
                </span>
                {!server.enabled ? (
                  <span className="text-xs text-text-tertiary">Disabled</span>
                ) : null}
                {catalogChanged ? (
                  <Badge ink={false} size="sm" variant="warning">
                    Catalog changed
                  </Badge>
                ) : null}
              </span>
              <span className="block font-mono text-xs text-text-tertiary wrap-anywhere" dir="ltr">
                {destination}
              </span>
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-1.5">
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
  const editorRootRef = React.useRef<HTMLDivElement>(null)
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
    const parsed = McpServerSchema.safeParse(draft)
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
  const editorAdvancedCount = (draft.timeoutMs !== undefined ? 1 : 0) + secretBindingsCount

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
                setSecretBindingError('')
                setDraft(
                  draft.transport === 'http'
                    ? { ...draft, timeoutMs: undefined, secretHeaders: undefined }
                    : { ...draft, timeoutMs: undefined, secretEnv: undefined }
                )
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

              <div className="space-y-3 px-4">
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
                    <label
                      className="min-w-0 flex-1 cursor-pointer space-y-0.5 wrap-anywhere"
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

export { McpSettings }
