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
import {
  MAX_MCP_ALLOWED_TOOLS,
  MAX_MCP_SERVERS,
  type McpDiscovery,
  type McpSavedServer,
  type McpServer,
  McpServerSchema
} from '@shared/ipc/schemas/mcp'
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  GlobeIcon,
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
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { ImportServers } from './import-servers'
import { useMcpServers } from './use-mcp-servers'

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
              {tools.map(({ name, description }) => {
                const selected = server.allowedTools.includes(name)
                return (
                  <li className="py-2 pr-2 wrap-anywhere" key={name}>
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-mono text-xs font-medium text-text-primary">
                        {name}
                      </span>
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
  const [draft, setDraft] = React.useState<McpServer>(initial)
  const [catalog, setCatalog] = React.useState<McpDiscovery | undefined>(initial.discovery)
  const [busy, setBusy] = React.useState<'discover' | 'save'>()
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  const enableToggleId = React.useId()

  const changeTarget = (next: McpServer): void => {
    setDraft({ ...next, allowedTools: [], enabled: false, catalogId: undefined })
    setCatalog(undefined)
    setQuery('')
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
      setQuery('')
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
          'Could not confirm the saved server. Check the limit of 32 selected tools across all servers and rediscover tools before retrying.'
        )
      }
    } finally {
      setBusy(undefined)
    }
  }

  const filtered = catalog?.tools.filter((tool) =>
    `${tool.name} ${tool.description}`.toLowerCase().includes(query.trim().toLowerCase())
  )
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
                locally in plain text. Keep secrets out.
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
              {catalog.tools.length > 6 ? (
                <InputGroup
                  className="border-border-subtle bg-surface-primary shadow-none"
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
                        <span className="block font-mono text-xs font-medium text-foreground">
                          {tool.name}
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
