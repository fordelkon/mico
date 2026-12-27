import {
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconTooltipButton,
  Spinner,
  Toggle
} from '@mico/ui'
import type { McpDiscovery, McpSavedServer } from '@shared/ipc/schemas/mcp'
import { CheckIcon, ChevronRightIcon, CopyIcon, Trash2Icon, UnplugIcon } from 'lucide-react'
import * as React from 'react'

import { buildSanitizedServerJson } from './mcp-helpers'
import { ToolAnnotationBadges, ToolInputSummaryDisclosure } from './mcp-tool-badges'
import { MAX_MCP_ALLOWED_TOOLS } from './mcp-validation'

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

const ServerRow = React.memo(function ServerRow({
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
  onDisconnect: (serverId: string) => void
  onEdit: (server: McpSavedServer) => void
  onRemove: (server: McpSavedServer) => void
  onToggle: (server: McpSavedServer, enabled: boolean) => void
  onToggleTool: (server: McpSavedServer, toolName: string, allowed: boolean) => void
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
            if (!busy) onEdit(server)
          }}
        >
          <button
            aria-label={`Edit ${server.name}`}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            disabled={busy}
            onClick={() => onEdit(server)}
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
                onClick={() => onDisconnect(server.id)}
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
              onClick={() => onRemove(server)}
              size="icon-sm"
              type="button"
            />
            <Toggle
              aria-label={`Enable ${server.name}`}
              checked={server.enabled}
              disabled={busy || (!server.enabled && !canEnable)}
              ink={false}
              onCheckedChange={(enabled) => onToggle(server, enabled)}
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
                        onCheckedChange={(next) => onToggleTool(server, name, next === true)}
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
              onClick={() => onEdit(server)}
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
})

export { ConnectionStatusBadge, ServerRow }
