import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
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
  RadioSelect,
  Tabs,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import type { McpSavedServer } from '@shared/ipc/schemas/mcp'
import { PlusIcon, RefreshCwIcon, SearchIcon, ServerIcon, StoreIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { ImportServers } from './import-servers'
import { GlobalMcpDefaults } from './mcp-defaults-section'
import { McpInstallDialog } from './mcp-install-dialog'
import { McpMarketplace } from './mcp-marketplace'
import { ServerRow } from './mcp-server-card'
import { ServerEditor } from './mcp-server-editor'
import { blankServer, buildSanitizedServerJson } from './mcp-helpers'
import { MAX_MCP_ALLOWED_TOOLS, MAX_MCP_SERVERS } from './mcp-validation'
import { EMPTY_RUNTIMES } from './use-mcp-servers'
import { SERVERS_VISIBLE_CAP, useMcpSettings } from './use-mcp-settings'

const statusFilterOptions = [
  { label: 'All servers', value: 'all' },
  { label: 'Enabled only', value: 'enabled' },
  { label: 'Disabled only', value: 'disabled' }
] as const

function McpSettings(): React.JSX.Element {
  const state = useMcpSettings()
  const { disconnect, toggleEnabled, toggleTool } = state
  const handleDisconnectServer = React.useCallback(
    (serverId: string): void => {
      void disconnect(serverId)
    },
    [disconnect]
  )
  const handleToggleServer = React.useCallback(
    (server: McpSavedServer, enabled: boolean): void => {
      void toggleEnabled(server, enabled)
    },
    [toggleEnabled]
  )
  const handleToggleServerTool = React.useCallback(
    (server: McpSavedServer, toolName: string, allowed: boolean): void => {
      void toggleTool(server, toolName, allowed)
    },
    [toggleTool]
  )

  const addServer = (
    <Button
      className="shrink-0 whitespace-nowrap"
      disabled={state.busy || state.serverCount >= MAX_MCP_SERVERS}
      ink={true}
      onClick={() => state.startManualEdit(blankServer())}
      size="sm"
      type="button"
    >
      <PlusIcon aria-hidden="true" />
      Add server
    </Button>
  )

  const importServers = (
    <ImportServers
      disabled={state.busy || state.serverCount >= MAX_MCP_SERVERS}
      onSelect={state.startImportReview}
    />
  )

  return (
    <>
      <SettingsPageShell
        actions={
          !state.editing && (state.activeTab === 'marketplace' || state.serverCount > 0) ? (
            <>
              {importServers}
              {addServer}
            </>
          ) : undefined
        }
        description="Browse curated MCP servers, connect custom endpoints, and approve exposed tools."
        title="MCP servers"
      >
        {state.editing ? (
          <ServerEditor
            importQueueBanner={
              state.importTotal > 1
                ? {
                    current: state.importTotal - state.importQueue.length,
                    total: state.importTotal,
                    hasNext: state.importQueue.length > 0,
                    onSkip: state.advanceImportQueue,
                    onStop: state.stopImportQueue
                  }
                : undefined
            }
            initial={state.editing}
            key={state.editing.id}
            onClose={state.handleEditorClose}
            otherServersToolCount={state.otherServersToolCount}
          />
        ) : (
          <>
            <Tabs
              onValueChange={(next) => {
                if (next === 'marketplace') {
                  state.openMarketplaceTab()
                } else {
                  state.setActiveTab('installed')
                }
              }}
              value={state.activeTab}
            >
              <TabsList aria-label="MCP sections" className="w-full sm:w-fit" variant="segmented">
                <TabsTrigger value="installed">
                  <ServerIcon aria-hidden="true" className="size-3.5" />
                  Installed ({state.serverCount})
                </TabsTrigger>
                <TabsTrigger data-settings-anchor="settings-mcp-marketplace" value="marketplace">
                  <StoreIcon aria-hidden="true" className="size-3.5" />
                  Marketplace
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {state.activeTab === 'marketplace' ? (
              <McpMarketplace
                data={state.marketplace.data}
                disabled={state.busy || state.serverCount >= MAX_MCP_SERVERS}
                error={state.marketplace.error}
                installedServers={state.servers ?? []}
                loading={state.marketplace.loading}
                onInstall={(preset) => state.setInstallPreset(preset)}
                onRefresh={() => {
                  void state.marketplace.load({ refresh: true, includeOnline: state.includeOnline })
                }}
                refreshing={state.marketplace.refreshing}
              />
            ) : (
              <>
                {state.error ? (
                  <SettingsAlert
                    action={
                      <Button
                        disabled={state.busy}
                        ink={false}
                        onClick={() => void state.reload()}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        Reload servers
                      </Button>
                    }
                    variant="destructive"
                  >
                    {state.error}
                  </SettingsAlert>
                ) : null}

                {!state.servers && state.busy ? (
                  <SettingsSectionCard aria-label="Loading MCP servers" padded={false}>
                    <SettingsRowsSkeleton label="Loading MCP servers" />
                  </SettingsSectionCard>
                ) : null}

                {state.servers ? (
                  state.servers.length === 0 ? (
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
                        <EmptyContent className="max-w-full flex-row flex-wrap justify-center gap-2">
                          <Button
                            disabled={state.busy}
                            ink={false}
                            onClick={state.openMarketplaceTab}
                            size="sm"
                            type="button"
                            variant="outline"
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
                            onChange={(event) => state.setQuery(event.target.value)}
                            placeholder="Search servers and tools…"
                            value={state.query}
                          />
                          {state.query ? (
                            <InputGroupAddon align="inline-end">
                              <InputGroupButton
                                aria-label="Clear search"
                                onClick={() => state.setQuery('')}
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
                          onValueChange={state.setStatus}
                          options={statusFilterOptions}
                          value={state.status}
                        />
                        <IconTooltipButton
                          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                          disabled={state.busy}
                          icon={<RefreshCwIcon aria-hidden="true" className="size-3.5" />}
                          ink={false}
                          label="Refresh server status"
                          onClick={() => void state.reload()}
                          size="icon"
                          type="button"
                          variant="ghost"
                        />
                      </div>

                      {state.visibleServers.length === 0 ? (
                        <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
                          <EmptyHeader>
                            <EmptyTitle>No matching servers</EmptyTitle>
                            <EmptyDescription>No servers match these filters.</EmptyDescription>
                          </EmptyHeader>
                          {state.query || state.status !== 'all' ? (
                            <EmptyContent>
                              <Button
                                ink={false}
                                onClick={() => {
                                  state.setQuery('')
                                  state.setStatus('all')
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
                          {state.displayedServers.map(
                            ({ server, destination, tools, matching }) => (
                              <ServerRow
                                busy={state.busy}
                                destination={destination}
                                key={server.id}
                                matching={matching}
                                onDisconnect={handleDisconnectServer}
                                onEdit={state.startManualEdit}
                                onRemove={state.setServerToRemove}
                                onToggle={handleToggleServer}
                                onToggleTool={handleToggleServerTool}
                                server={server}
                                tools={tools}
                                totalAllowedTools={state.totalAllowedTools}
                              />
                            )
                          )}
                          {state.visibleServers.length > SERVERS_VISIBLE_CAP ? (
                            <div className="flex justify-center px-4 py-2">
                              <Button
                                ink={false}
                                onClick={state.toggleShowAllServers}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                {state.showAllServers
                                  ? 'Show less'
                                  : `Show more (${state.hiddenServersCount})`}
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

            {state.serverCount >= MAX_MCP_SERVERS ? (
              <SettingsAlert role="note" variant="warning">
                Server limit reached ({MAX_MCP_SERVERS}). Remove a server to add another.
              </SettingsAlert>
            ) : state.approachingToolLimit ? (
              <SettingsAlert role="note" variant="warning">
                {state.totalAllowedTools} of {MAX_MCP_ALLOWED_TOOLS} allowed MCP tools in use across
                all servers.
              </SettingsAlert>
            ) : null}

            <GlobalMcpDefaults />
          </>
        )}
      </SettingsPageShell>

      <McpInstallDialog
        availableRuntimes={state.marketplace.data?.availableRuntimes ?? EMPTY_RUNTIMES}
        onCustomize={state.handleCustomizeInstall}
        onInstalled={state.handleInstallComplete}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) state.setInstallPreset(null)
        }}
        open={state.installPreset !== null}
        otherServersToolCount={state.totalAllowedTools}
        server={state.installPreset}
      />

      <AlertDialog
        onOpenChange={(open) => {
          if (!open) state.setServerToRemove(null)
        }}
        open={state.serverToRemove !== null}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {state.serverToRemove?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the server and its tool permissions. Existing conversations keep their
              history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={state.busy} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={state.busy}
              ink={false}
              onClick={state.confirmRemoveServer}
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

export { McpSettings, buildSanitizedServerJson }
