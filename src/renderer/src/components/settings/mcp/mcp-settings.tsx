import { Button, IconTooltipButton, Input, Separator, Spinner, Textarea } from '@mico/ui'
import {
  McpServerSchema,
  type McpDiscovery,
  type McpSavedServer,
  type McpServer
} from '@shared/ipc/schemas/mcp'
import {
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

function McpSettings(): React.JSX.Element {
  const [servers, setServers] = React.useState<McpSavedServer[]>()
  const [editing, setEditing] = React.useState<McpSavedServer>()
  const [removeId, setRemoveId] = React.useState<string>()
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
      setRemoveId(undefined)
    } catch {
      setError('Could not confirm removal. Reload servers before trying again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 px-8 py-6">
        <PlugIcon aria-hidden="true" className="size-5 text-text-secondary" />
        <h1 className="text-xl font-semibold">MCP servers</h1>
      </header>
      <Separator className="bg-border-subtle" />
      <div className="min-h-0 flex-1 overflow-y-auto p-6 sm:p-8">
        <div className="mx-auto max-w-3xl space-y-4">
          {editing ? (
            <ServerEditor
              key={editing.id}
              initial={editing}
              onClose={(updated) => {
                if (updated) setServers(updated)
                setEditing(undefined)
              }}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-base font-semibold">Tool access</h2>
                <Button
                  size="sm"
                  disabled={busy || !servers || servers.length >= 16}
                  onClick={() => {
                    setRemoveId(undefined)
                    setEditing(blankServer())
                  }}
                >
                  <PlusIcon aria-hidden="true" /> Add server
                </Button>
              </div>
              <p className="text-sm leading-relaxed text-text-secondary">
                Select tools for project conversations. Mico shows the destination and arguments for
                approval before each call. Changes apply to new turns.
              </p>
              {error && (
                <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
                  <p>{error}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      load()
                    }}
                  >
                    Reload servers
                  </Button>
                </div>
              )}
              {!servers && busy && <Spinner className="size-5" />}
              {servers?.length === 0 && (
                <section className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border px-6 py-12 text-center">
                  <PlugIcon aria-hidden="true" className="mb-1 size-6 text-text-secondary" />
                  <h3 className="text-sm font-medium">No servers configured</h3>
                  <p className="max-w-sm text-sm text-text-secondary">
                    Connect a Streamable HTTP endpoint or a trusted local program to discover its
                    tools.
                  </p>
                </section>
              )}
              {servers?.map((server) => (
                <section
                  key={server.id}
                  aria-label={server.name}
                  className="space-y-3 rounded-2xl border border-border-subtle bg-surface-primary p-4 shadow-hairline"
                >
                  <div className="flex items-start gap-3">
                    {server.transport === 'http' ? (
                      <GlobeIcon aria-hidden="true" className="mt-1 size-4 shrink-0" />
                    ) : (
                      <TerminalIcon aria-hidden="true" className="mt-1 size-4 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="wrap-anywhere text-sm font-semibold">{server.name}</h3>
                        <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-text-secondary">
                          {server.enabled ? 'Enabled' : 'Disabled'}
                        </span>
                      </div>
                      <p className="wrap-anywhere font-mono text-xs text-text-secondary" dir="ltr">
                        {server.transport === 'http' ? server.url : server.command}
                      </p>
                      <p className="text-xs text-text-secondary">
                        {server.allowedTools.length} of {server.discovery?.tools.length ?? 0} tools
                        selected
                      </p>
                    </div>
                    <IconTooltipButton
                      label={`Edit ${server.name}`}
                      icon={<PencilIcon aria-hidden="true" />}
                      size="icon-sm"
                      disabled={busy}
                      onClick={() => {
                        setRemoveId(undefined)
                        setEditing(server)
                      }}
                    />
                    <IconTooltipButton
                      label={`Remove ${server.name}`}
                      icon={<Trash2Icon aria-hidden="true" />}
                      size="icon-sm"
                      disabled={busy}
                      onClick={() => setRemoveId(server.id)}
                    />
                  </div>
                  {removeId === server.id && (
                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
                      <p className="mr-auto text-sm">
                        Remove this server and its tool permissions?
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => setRemoveId(undefined)}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={busy}
                        onClick={() => void remove(server.id)}
                      >
                        Confirm removal
                      </Button>
                    </div>
                  )}
                </section>
              ))}
              {servers?.length === 16 && <p className="text-sm">Remove a server to add another.</p>}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function ServerEditor({
  initial,
  onClose
}: {
  initial: McpSavedServer
  onClose: (servers?: McpSavedServer[]) => void
}): React.JSX.Element {
  const [draft, setDraft] = React.useState<McpServer>(initial)
  const [catalog, setCatalog] = React.useState<McpDiscovery | undefined>(initial.discovery)
  const [busy, setBusy] = React.useState<'discover' | 'save'>()
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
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
    (tool.name + ' ' + tool.description).toLowerCase().includes(query.trim().toLowerCase())
  )
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <IconTooltipButton
          label="Back to servers"
          size="icon-sm"
          disabled={busy !== undefined}
          icon={<ArrowLeftIcon aria-hidden="true" />}
          onClick={() => onClose()}
        />
        <h2 className="font-semibold">{initial.discovery ? 'Edit server' : 'Add server'}</h2>
      </div>
      <fieldset
        disabled={busy !== undefined}
        className="min-w-0 space-y-4 rounded-2xl border border-border-subtle bg-surface-primary p-5 text-sm shadow-hairline"
      >
        <div className="flex flex-wrap items-end gap-4">
          <label className="min-w-40 flex-1 space-y-1.5">
            Server name
            <Input
              value={draft.name}
              maxLength={64}
              placeholder="Build service"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <div
            className="inline-flex rounded-lg bg-muted p-0.5"
            role="group"
            aria-label="Transport"
          >
            {(['http', 'stdio'] as const).map((transport) => (
              <Button
                key={transport}
                type="button"
                size="sm"
                variant={draft.transport === transport ? 'outline' : 'ghost'}
                aria-pressed={draft.transport === transport}
                onClick={() => {
                  if (draft.transport === transport) return
                  changeTarget(
                    transport === 'http'
                      ? { ...draft, transport, url: '' }
                      : { ...draft, transport, command: '', args: [] }
                  )
                }}
              >
                {transport === 'http' ? 'Streamable HTTP' : 'Local stdio'}
              </Button>
            ))}
          </div>
        </div>
        {draft.transport === 'http' ? (
          <div className="space-y-1.5">
            <label htmlFor="mcp-url">Server URL</label>
            <Input
              id="mcp-url"
              value={draft.url}
              onChange={(e) => changeTarget({ ...draft, url: e.target.value })}
              placeholder="https://example.com/mcp"
              spellCheck={false}
            />
            <p className="text-xs leading-relaxed text-text-secondary">
              Use HTTPS or local HTTP. Leave out credentials and query parameters.
            </p>
          </div>
        ) : (
          <>
            <label className="block space-y-1.5">
              Executable
              <Input
                value={draft.command}
                onChange={(e) => changeTarget({ ...draft, command: e.target.value })}
                placeholder="Absolute path or executable name"
                spellCheck={false}
              />
            </label>
            <label className="block space-y-1.5">
              Arguments, one per line
              <Textarea
                rows={3}
                value={draft.args.join('\n')}
                onChange={(e) =>
                  changeTarget({ ...draft, args: e.target.value ? e.target.value.split('\n') : [] })
                }
                className="font-mono text-xs"
              />
            </label>
            <p className="text-xs leading-relaxed text-text-secondary">
              Discovery runs this program outside a sandbox after you confirm. Arguments are saved
              locally in plain text. Keep secrets out.
            </p>
          </>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" onClick={() => void submit('discover')}>
            {busy === 'discover' ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
            {busy === 'discover' ? 'Discovering…' : 'Discover tools'}
          </Button>
          {catalog && (
            <p className="min-w-0 wrap-anywhere text-xs text-text-secondary" role="status">
              {catalog.name} · {catalog.version} · {catalog.tools.length} tools
              {catalog.excluded ? ` · ${catalog.excluded} excluded due to unsupported schemas` : ''}
            </p>
          )}
        </div>
        {catalog && (
          <section
            aria-label="Tool permissions"
            className="space-y-3 border-t border-border-subtle pt-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">Allowed tools · {draft.allowedTools.length}</h3>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4 accent-foreground"
                  checked={draft.enabled}
                  disabled={!draft.allowedTools.length}
                  onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                />
                Enable server
              </label>
            </div>
            <p className="text-xs leading-relaxed text-text-secondary">
              Only selected tools are available to the model. Refreshing discovery clears this
              selection for review. Each call requires approval.
            </p>
            {catalog.tools.length > 6 && (
              <Input
                aria-label="Filter tools"
                placeholder="Filter tools"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            <div className="max-h-[30vh] divide-y divide-border-subtle overflow-y-auto overscroll-contain">
              {!filtered?.length && (
                <p className="py-2 text-xs text-text-secondary">
                  {query ? 'No matching tools.' : 'No tools reported by this server.'}
                </p>
              )}
              {filtered?.map((tool) => (
                <label
                  key={tool.name}
                  className="flex cursor-pointer items-start gap-3 p-2 hover:bg-muted focus-within:bg-muted"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-foreground"
                    aria-label={tool.name}
                    checked={draft.allowedTools.includes(tool.name)}
                    onChange={(e) => {
                      const allowedTools = e.target.checked
                        ? [...draft.allowedTools, tool.name]
                        : draft.allowedTools.filter((name) => name !== tool.name)
                      setDraft({
                        ...draft,
                        allowedTools,
                        enabled: draft.enabled && allowedTools.length > 0
                      })
                    }}
                  />
                  <span className="min-w-0 space-y-1 wrap-anywhere">
                    <span className="block font-mono text-xs font-medium">{tool.name}</span>
                    {tool.description && (
                      <span className="block whitespace-pre-wrap text-xs leading-relaxed text-text-secondary">
                        {tool.description}
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          </section>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={busy !== undefined} onClick={() => onClose()}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={!catalog || busy !== undefined}
          onClick={() => void submit('save')}
        >
          {busy === 'save' ? <Spinner /> : <CheckIcon aria-hidden="true" />}Save server
        </Button>
      </div>
    </div>
  )
}

export { McpSettings }
