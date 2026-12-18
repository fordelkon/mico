import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  Card,
  Checkbox,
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
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  GlobeIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'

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
  const [servers, setServers] = React.useState<McpSavedServer[]>()
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [serverToRemove, setServerToRemove] = React.useState<McpSavedServer | null>(null)
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState('')

  const load = React.useCallback(() => {
    void window.api.mcp
      .list()
      .then(
        (loaded) => {
          setServers(loaded)
          setError('')
        },
        () =>
          setError(
            'Could not load MCP servers. Check mcp-servers.json in your application data folder, then reopen Mico.'
          )
      )
      .finally(() => setBusy(false))
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  const remove = async (id: string): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setServers(await window.api.mcp.remove(id))
      setServerToRemove(null)
    } catch {
      setServerToRemove(null)
      setError('Could not confirm removal. Reload servers before trying again.')
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = async (server: McpSavedServer, enabled: boolean): Promise<void> => {
    const parsed = McpServerSchema.safeParse({ ...server, enabled })
    if (!parsed.success) {
      setError('Server configuration is invalid. Edit the server before changing its status.')
      return
    }
    setBusy(true)
    setError('')
    try {
      setServers(await window.api.mcp.save(parsed.data))
    } catch {
      setError('Could not update server status. Reload servers before trying again.')
    } finally {
      setBusy(false)
    }
  }

  const serverCount = servers?.length ?? 0
  const totalAllowedTools = servers ? countSelectedTools(servers) : 0
  const showHeaderAdd = Boolean(!editing && servers && servers.length > 0)

  return (
    <>
      <SettingsPageShell
        actions={
          showHeaderAdd ? (
            <Button
              className="shrink-0 whitespace-nowrap"
              disabled={busy || serverCount >= MAX_MCP_SERVERS}
              ink={true}
              onClick={() => {
                setServerToRemove(null)
                setEditing(blankServer())
              }}
              size="sm"
              type="button"
              variant="default"
            >
              <PlusIcon aria-hidden="true" />
              Add server
            </Button>
          ) : undefined
        }
        description="Select tools for project conversations. Mico shows the destination and arguments for approval before each call. Changes apply to new turns."
        icon={<PlugIcon />}
        title="MCP servers"
      >
        {editing ? (
          <ServerEditor
            initial={editing}
            key={editing.id}
            onClose={(updated) => {
              if (updated) setServers(updated)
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
                      setBusy(true)
                      load()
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
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                  <span className="text-xs font-medium text-text-secondary">
                    {servers.length === 0 ? 'Configured servers' : 'Connected servers'}
                  </span>
                  <div className="flex shrink-0 flex-nowrap items-center gap-2">
                    <Badge
                      className="border-border-subtle bg-surface-primary/80 font-mono text-[11px] text-text-secondary"
                      ink={false}
                      size="sm"
                      variant="outline"
                    >
                      {serverCount} / {MAX_MCP_SERVERS} servers
                    </Badge>
                    <Badge
                      className="border-border-subtle bg-surface-primary/80 font-mono text-[11px] text-text-secondary"
                      ink={false}
                      size="sm"
                      variant="outline"
                    >
                      {totalAllowedTools} / {MAX_MCP_ALLOWED_TOOLS} tools
                    </Badge>
                  </div>
                </div>
                {servers.length === 0 ? (
                  <Card
                    className="gap-0 rounded-xl py-0"
                    ink={true}
                    radius={12}
                    shadow="hair"
                    stock="card"
                  >
                    <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                      <EmptyHeader>
                        <EmptyMedia
                          className="size-10 rounded-xl bg-surface-secondary/80 text-text-tertiary"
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
                      <EmptyContent>
                        <Button
                          className="shrink-0 whitespace-nowrap"
                          disabled={busy}
                          ink={true}
                          onClick={() => {
                            setServerToRemove(null)
                            setEditing(blankServer())
                          }}
                          size="sm"
                          type="button"
                          variant="default"
                        >
                          <PlusIcon aria-hidden="true" />
                          Add server
                        </Button>
                      </EmptyContent>
                    </Empty>
                  </Card>
                ) : (
                  <Card
                    className="gap-0 rounded-xl py-0"
                    ink={true}
                    radius={12}
                    shadow="hair"
                    stock="card"
                  >
                    <div className="divide-y divide-border-subtle/70 overflow-hidden rounded-xl">
                      {servers.map((server) => {
                        const canEnable =
                          server.allowedTools.length > 0 && Boolean(server.catalogId)

                        return (
                          <section
                            aria-label={server.name}
                            className="px-4 py-3.5 transition-colors hover:bg-surface-secondary/40"
                            key={server.id}
                          >
                            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                              <div className="flex min-w-0 flex-1 items-start gap-3">
                                <span
                                  aria-hidden="true"
                                  className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand"
                                >
                                  {server.transport === 'http' ? (
                                    <GlobeIcon className="size-4" />
                                  ) : (
                                    <TerminalIcon className="size-4" />
                                  )}
                                </span>
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <h3 className="wrap-anywhere text-sm font-medium text-text-primary">
                                      {server.name}
                                    </h3>
                                    <Badge
                                      ink={false}
                                      size="sm"
                                      variant={server.enabled ? 'success' : 'secondary'}
                                    >
                                      {server.enabled ? 'Enabled' : 'Disabled'}
                                    </Badge>
                                    <Badge
                                      className="border-border-subtle/80 bg-surface-secondary/50 font-mono text-[11px] text-text-secondary"
                                      ink={false}
                                      size="sm"
                                      variant="outline"
                                    >
                                      {server.allowedTools.length} /{' '}
                                      {server.discovery?.tools.length ?? 0} tools
                                    </Badge>
                                  </div>
                                  <p
                                    className="wrap-anywhere font-mono text-xs text-text-tertiary"
                                    dir="ltr"
                                  >
                                    {server.transport === 'http' ? server.url : server.command}
                                  </p>
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-center">
                                <Toggle
                                  aria-label={`Enable ${server.name}`}
                                  checked={server.enabled}
                                  disabled={busy || (!server.enabled && !canEnable)}
                                  ink={false}
                                  onCheckedChange={(enabled) => void toggleEnabled(server, enabled)}
                                />
                                <IconTooltipButton
                                  className="size-7 rounded-lg text-text-tertiary hover:bg-muted/70 hover:text-text-primary"
                                  disabled={busy}
                                  icon={<PencilIcon aria-hidden="true" className="size-3.5" />}
                                  ink={false}
                                  label={`Edit ${server.name}`}
                                  onClick={() => {
                                    setServerToRemove(null)
                                    setEditing(server)
                                  }}
                                  size="icon-xs"
                                />
                                <IconTooltipButton
                                  className="size-7 rounded-lg text-text-tertiary hover:bg-danger-surface hover:text-danger"
                                  disabled={busy}
                                  icon={<Trash2Icon aria-hidden="true" className="size-3.5" />}
                                  ink={false}
                                  label={`Remove ${server.name}`}
                                  onClick={() => setServerToRemove(server)}
                                  size="icon-xs"
                                />
                              </div>
                            </div>
                          </section>
                        )
                      })}
                    </div>
                  </Card>
                )}
              </div>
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
                if (serverToRemove) void remove(serverToRemove.id)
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
      } else
        setError(
          'Could not confirm the saved server. Check the limit of 32 selected tools across all servers and rediscover tools before retrying.'
        )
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
          className="rounded-lg text-text-secondary hover:bg-surface-secondary hover:text-text-primary"
          disabled={busy !== undefined}
          icon={<ArrowLeftIcon aria-hidden="true" />}
          ink={false}
          label="Back to servers"
          onClick={() => onClose()}
          size="icon-sm"
        />
        <h2 className="font-serif text-lg font-semibold tracking-[-0.015em] text-text-primary">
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
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="Build service"
                value={draft.name}
              />
            </Field>
            <div
              aria-label="Transport"
              className="inline-flex rounded-lg border border-border-subtle/70 bg-surface-secondary p-1"
              role="group"
            >
              {(['http', 'stdio'] as const).map((transport) => {
                const isSelected = draft.transport === transport
                return (
                  <Button
                    aria-pressed={isSelected}
                    className={
                      isSelected
                        ? 'h-7 rounded-md bg-surface-primary px-3 text-text-primary shadow-xs hover:bg-surface-primary'
                        : 'h-7 rounded-md px-3 text-text-secondary hover:bg-transparent hover:text-text-primary'
                    }
                    ink={false}
                    key={transport}
                    onClick={() => {
                      if (draft.transport === transport) return
                      changeTarget(
                        transport === 'http'
                          ? { ...draft, transport, url: '' }
                          : { ...draft, transport, command: '', args: [] }
                      )
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {transport === 'http' ? 'Streamable HTTP' : 'Local stdio'}
                  </Button>
                )
              })}
            </div>
          </div>
          {draft.transport === 'http' ? (
            <Field>
              <FieldLabel htmlFor="mcp-url">Server URL</FieldLabel>
              <Input
                className="font-mono"
                id="mcp-url"
                ink={false}
                onChange={(e) => changeTarget({ ...draft, url: e.target.value })}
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
                  onChange={(e) => changeTarget({ ...draft, command: e.target.value })}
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
                  onChange={(e) =>
                    changeTarget({
                      ...draft,
                      args: e.target.value ? e.target.value.split('\n') : []
                    })
                  }
                  rows={3}
                  value={draft.args.join('\n')}
                />
              </Field>
              <Alert className="rounded-xl" ink={false} role="note" variant="warning">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>Runs locally outside a sandbox</AlertTitle>
                <AlertDescription>
                  Discovery runs this program outside a sandbox after you confirm. Arguments are
                  saved locally in plain text. Keep secrets out.
                </AlertDescription>
              </Alert>
            </>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              className="rounded-lg border-border-subtle bg-surface-primary hover:bg-surface-secondary/70"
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
              <p className="min-w-0 wrap-anywhere text-xs text-text-secondary" role="status">
                {catalog.name} · {catalog.version} · {catalog.tools.length} tools
                {catalog.excluded
                  ? ` · ${catalog.excluded} excluded due to unsupported schemas`
                  : ''}
              </p>
            ) : null}
          </div>
          {catalog ? (
            <section
              aria-label="Tool permissions"
              className="space-y-3 border-t border-border-subtle/70 pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium text-text-primary">Allowed tools</h3>
                  <Badge
                    className="border-border-subtle bg-surface-secondary/60 font-mono text-[11px] text-text-secondary"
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
                <Input
                  aria-label="Filter tools"
                  ink={false}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter tools"
                  value={query}
                />
              ) : null}
              <div className="max-h-[30vh] divide-y divide-border-subtle/60 overflow-y-auto overscroll-contain rounded-lg border border-border-subtle/80 bg-surface-secondary/35">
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
                      className="flex items-start gap-3 p-2.5 transition-colors hover:bg-surface-secondary/70 focus-within:bg-surface-secondary/70"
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
