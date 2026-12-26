import {
  Button,
  Checkbox,
  FieldLabel,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Toggle
} from '@mico/ui'
import type { McpDiscovery } from '@shared/ipc/schemas/mcp'
import { SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { isUnchangedMcpTool } from './mcp-helpers'
import { ToolAnnotationBadges, ToolInputSummaryDisclosure } from './mcp-tool-badges'
import { MAX_MCP_ALLOWED_TOOLS } from './mcp-validation'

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

function McpEditorToolsCard({
  catalog,
  filteredTools,
  allowedTools,
  enabled,
  query,
  readOnlyFilter,
  hasReadOnlyAnnotations,
  canSelectMore,
  totalSelectedTools,
  onQueryChange,
  onToggleReadOnlyFilter,
  onSelectAllFiltered,
  onClearAllTools,
  onToggleServerEnabled,
  onToggleTool
}: {
  catalog: McpDiscovery
  filteredTools: McpDiscovery['tools']
  allowedTools: readonly string[]
  enabled: boolean
  query: string
  readOnlyFilter: boolean
  hasReadOnlyAnnotations: boolean
  canSelectMore: boolean
  totalSelectedTools: number
  onQueryChange: (value: string) => void
  onToggleReadOnlyFilter: () => void
  onSelectAllFiltered: () => void
  onClearAllTools: () => void
  onToggleServerEnabled: (enabled: boolean) => void
  onToggleTool: (toolName: string, checked: boolean) => void
}): React.JSX.Element {
  const enableToggleId = React.useId()

  return (
    <SettingsSectionCard
      action={
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1">
            <Button
              disabled={!canSelectMore}
              ink={false}
              onClick={onSelectAllFiltered}
              size="xs"
              type="button"
              variant="ghost"
            >
              Select all
            </Button>
            <Button
              disabled={allowedTools.length === 0}
              ink={false}
              onClick={onClearAllTools}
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
              checked={enabled}
              disabled={!allowedTools.length}
              id={enableToggleId}
              ink={false}
              onCheckedChange={onToggleServerEnabled}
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
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder="Filter tools…"
              value={query}
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear search"
                  onClick={() => onQueryChange('')}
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
              onClick={onToggleReadOnlyFilter}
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
        {!filteredTools.length ? (
          <p className="px-4 py-6 text-center text-xs text-text-secondary">
            {query ? 'No matching tools.' : 'No tools reported by this server.'}
          </p>
        ) : null}
        {filteredTools.map((tool) => {
          const checkboxId = `mcp-tool-${tool.name}`
          const checked = allowedTools.includes(tool.name)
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
                onCheckedChange={(nextChecked) => onToggleTool(tool.name, nextChecked === true)}
              />
              <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                <label
                  className="flex cursor-pointer flex-wrap items-center gap-1.5"
                  htmlFor={checkboxId}
                >
                  <span className="font-mono text-xs font-medium text-foreground">{tool.name}</span>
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
  )
}

export { CatalogChanges, McpEditorToolsCard }
