import {
  Badge,
  Button,
  Card,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect
} from '@mico/ui'
import type {
  McpAvailableRuntimes,
  McpMarketplaceResponse,
  McpMarketplaceServer,
  McpSavedServer
} from '@shared/ipc/schemas/mcp'
import {
  CheckCircle2Icon,
  CircleDashedIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'

const MARKETPLACE_VISIBLE_CAP = 24
const DISPLAYED_RUNTIMES = ['npx', 'uvx', 'docker'] as const
const EMPTY_MARKETPLACE_SERVERS: readonly McpMarketplaceServer[] = []

function normalizeUrlForMatch(raw?: string): string {
  return (raw ?? '').trim().toLowerCase().replace(/\/+$/, '')
}

function primaryPackageArg(args?: readonly string[]): string {
  if (!args) return ''
  for (const arg of args) {
    const trimmed = arg.trim()
    if (!trimmed || trimmed.startsWith('-')) continue
    return trimmed.toLowerCase()
  }
  return ''
}

function isSafeExternalUrl(raw?: string): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/** Checks whether a marketplace entry matches an already-installed MCP server. */
function isMarketplaceServerInstalled(
  preset: McpMarketplaceServer,
  installedServers: readonly McpSavedServer[]
): boolean {
  const presetName = preset.name.trim().toLowerCase()
  for (const installed of installedServers) {
    if (installed.name.trim().toLowerCase() === presetName) return true
    for (const method of preset.installations) {
      if (method.transport === 'http' && installed.transport === 'http') {
        const methodUrl = normalizeUrlForMatch(method.url)
        if (methodUrl && methodUrl === normalizeUrlForMatch(installed.url)) return true
      }
      if (method.transport === 'stdio' && installed.transport === 'stdio') {
        const presetCmd = (method.command ?? '').trim().toLowerCase()
        const installedCmd = installed.command.trim().toLowerCase()
        const presetPkg = primaryPackageArg(method.args)
        const installedPkg = primaryPackageArg(installed.args)
        if (presetCmd && presetCmd === installedCmd && presetPkg && presetPkg === installedPkg) {
          return true
        }
      }
    }
  }
  return false
}

function RuntimePill({
  name,
  available
}: {
  name: (typeof DISPLAYED_RUNTIMES)[number]
  available: boolean
}): React.JSX.Element {
  return (
    <span
      className={
        available
          ? 'inline-flex items-center gap-1 rounded-full border border-success/35 bg-success-surface/60 px-2 py-0.5 font-mono text-[11px] font-medium text-success'
          : 'inline-flex items-center gap-1 rounded-full border border-border-hairline bg-surface-well px-2 py-0.5 font-mono text-[11px] text-text-tertiary'
      }
      title={available ? `${name} detected on PATH` : `${name} not detected on PATH`}
    >
      {available ? (
        <CheckCircle2Icon aria-hidden="true" className="size-3" />
      ) : (
        <CircleDashedIcon aria-hidden="true" className="size-3" />
      )}
      {name}
    </span>
  )
}

function McpMarketplace({
  installedServers,
  data,
  loading,
  refreshing,
  error,
  disabled = false,
  onRefresh,
  onInstall
}: {
  installedServers: readonly McpSavedServer[]
  data: McpMarketplaceResponse | undefined
  loading: boolean
  refreshing: boolean
  error: string
  disabled?: boolean
  onRefresh: () => void
  onInstall: (server: McpMarketplaceServer) => void
}): React.JSX.Element {
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('all')
  const [showAll, setShowAll] = React.useState(false)

  const servers = data?.servers ?? EMPTY_MARKETPLACE_SERVERS
  const runtimes: McpAvailableRuntimes | undefined = data?.availableRuntimes

  const categoryOptions = React.useMemo(() => {
    const categories = [
      ...new Set(servers.map((server) => server.category).filter((item) => item.trim().length > 0))
    ].sort((a, b) => a.localeCompare(b))
    return [
      { value: 'all', label: 'All categories' },
      ...categories.map((item) => ({ value: item, label: item }))
    ]
  }, [servers])

  const filteredServers = React.useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    const matches = servers.filter((server) => {
      if (category !== 'all' && server.category !== category) return false
      if (!normalizedQuery) return true
      const haystack = [
        server.name,
        server.description,
        server.author,
        server.category,
        ...server.tags
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })

    return matches.toSorted((left, right) => {
      if (left.featured !== right.featured) return left.featured ? -1 : 1
      if (left.verified !== right.verified) return left.verified ? -1 : 1
      return left.name.localeCompare(right.name)
    })
  }, [servers, category, query])

  const displayedServers = showAll
    ? filteredServers
    : filteredServers.slice(0, MARKETPLACE_VISIBLE_CAP)
  const hiddenCount = filteredServers.length - displayedServers.length

  if (loading && !data) {
    return (
      <SettingsSectionCard aria-label="Loading MCP marketplace" padded={false}>
        <SettingsRowsSkeleton label="Loading MCP marketplace" rows={4} />
      </SettingsSectionCard>
    )
  }

  if (error && !data) {
    return (
      <SettingsAlert
        action={
          <Button
            disabled={refreshing}
            ink={false}
            onClick={onRefresh}
            size="sm"
            type="button"
            variant="outline"
          >
            Retry
          </Button>
        }
        variant="destructive"
      >
        {error}
      </SettingsAlert>
    )
  }

  return (
    <div className="space-y-4">
      {data?.warning ? (
        <SettingsAlert role="status" variant="warning">
          {data.warning}
        </SettingsAlert>
      ) : null}

      <SettingsSectionCard
        aria-label="MCP marketplace controls"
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
              aria-label="Search marketplace servers"
              onChange={(event) => {
                setQuery(event.target.value)
                setShowAll(false)
              }}
              placeholder="Search MCP servers by name, author, or tag…"
              value={query}
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear marketplace search"
                  onClick={() => setQuery('')}
                  size="icon-xs"
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          <RadioSelect
            aria-label="Filter marketplace by category"
            ink={false}
            onValueChange={(next) => {
              setCategory(next)
              setShowAll(false)
            }}
            options={categoryOptions}
            value={category}
          />
          <IconTooltipButton
            className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={refreshing}
            icon={
              <RefreshCwIcon
                aria-hidden="true"
                className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'}
              />
            }
            ink={false}
            label="Refresh marketplace"
            onClick={onRefresh}
            size="icon"
            type="button"
            variant="ghost"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge ink={false} size="sm" variant="secondary">
              {data?.source === 'online' ? 'Online + Built-in' : 'Built-in presets'}
            </Badge>
            <span className="text-text-tertiary tabular-nums">
              {filteredServers.length} {filteredServers.length === 1 ? 'server' : 'servers'}
            </span>
          </div>
          {runtimes ? (
            <div
              aria-label="Detected local runtimes"
              className="flex flex-wrap items-center gap-1.5"
            >
              <span className="text-text-tertiary">Runtimes:</span>
              {DISPLAYED_RUNTIMES.map((name) => (
                <RuntimePill available={runtimes[name]} key={name} name={name} />
              ))}
            </div>
          ) : null}
        </div>
      </SettingsSectionCard>

      {filteredServers.length === 0 ? (
        <SettingsSectionCard aria-label="Empty marketplace results" padded={false}>
          <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
            <EmptyHeader>
              <EmptyTitle>No matching MCP servers</EmptyTitle>
              <EmptyDescription>
                Try a different search term or switch back to all categories.
              </EmptyDescription>
            </EmptyHeader>
            {query || category !== 'all' ? (
              <EmptyContent>
                <Button
                  ink={false}
                  onClick={() => {
                    setQuery('')
                    setCategory('all')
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
        </SettingsSectionCard>
      ) : (
        <div className="grid grid-cols-1 gap-3" role="list">
          {displayedServers.map((server) => {
            const installed = isMarketplaceServerInstalled(server, installedServers)
            const hasSafeDocs = isSafeExternalUrl(server.url)
            const visibleTags = server.tags.slice(0, 5)
            const extraTagCount = Math.max(0, server.tags.length - visibleTags.length)
            const hasRemote = server.installations.some((method) => method.transport === 'http')
            const hasLocal = server.installations.some((method) => method.transport === 'stdio')

            return (
              <Card
                className="gap-2.5 rounded-xl p-4 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/35 motion-reduce:transition-none"
                ink={false}
                key={server.id}
                radius={12}
                role="listitem"
                shadow="hair"
                stock="card"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-semibold text-text-primary wrap-anywhere">
                        {server.name}
                      </h3>
                      {server.verified ? (
                        <Badge ink={false} size="sm" variant="secondary">
                          <CheckCircle2Icon aria-hidden="true" className="size-3" />
                          Verified
                        </Badge>
                      ) : null}
                      {server.featured ? (
                        <Badge ink={false} size="sm" variant="outline">
                          Featured
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
                      <span>by {server.author}</span>
                      <span aria-hidden="true">·</span>
                      <span>{server.category}</span>
                      {hasRemote ? (
                        <span className="inline-flex items-center gap-1 text-text-secondary">
                          <GlobeIcon aria-hidden="true" className="size-3" />
                          Remote HTTP
                        </span>
                      ) : null}
                      {hasLocal ? (
                        <span className="inline-flex items-center gap-1 text-text-secondary">
                          <TerminalIcon aria-hidden="true" className="size-3" />
                          Local
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hasSafeDocs && server.url ? (
                      <Button
                        asChild
                        className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                        ink={false}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <a
                          aria-label={`View documentation for ${server.name}`}
                          href={server.url}
                          rel="noreferrer"
                          target="_blank"
                          title="View documentation"
                        >
                          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                        </a>
                      </Button>
                    ) : null}
                    {installed ? (
                      <Badge ink={false} size="sm" variant="success">
                        <CheckCircle2Icon aria-hidden="true" className="size-3" />
                        Installed
                      </Badge>
                    ) : (
                      <Button
                        aria-label={`Install ${server.name}`}
                        disabled={disabled}
                        ink={true}
                        onClick={() => onInstall(server)}
                        size="sm"
                        type="button"
                      >
                        <DownloadIcon aria-hidden="true" />
                        Install
                      </Button>
                    )}
                  </div>
                </div>

                {server.description ? (
                  <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary">
                    {server.description}
                  </p>
                ) : null}

                {visibleTags.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {visibleTags.map((tag) => (
                      <Badge ink={false} key={tag} size="sm" variant="outline">
                        {tag}
                      </Badge>
                    ))}
                    {extraTagCount > 0 ? (
                      <Badge ink={false} size="sm" variant="outline">
                        +{extraTagCount}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
              </Card>
            )
          })}

          {hiddenCount > 0 ? (
            <div className="flex justify-center pt-1">
              <Button
                ink={false}
                onClick={() => setShowAll(true)}
                size="xs"
                type="button"
                variant="outline"
              >
                Show more ({hiddenCount})
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

export { McpMarketplace, isMarketplaceServerInstalled }
