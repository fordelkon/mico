import {
  Badge,
  Button,
  Checkbox,
  Field,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect
} from '@mico/ui'
import type {
  McpAvailableRuntimes,
  McpDiscovery,
  McpMarketplaceMethod,
  McpMarketplaceParam,
  McpMarketplaceServer,
  McpRuntimeName
} from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { AlertTriangleIcon, CheckCircle2Icon, SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert } from '../settings-shell'
import { InlineSecretCreator } from './inline-secret-creator'
import { ToolAnnotationBadges, ToolInputSummaryDisclosure } from './mcp-tool-badges'
import { isMcpRuntimeName } from './mcp-validation'

function ParameterRow({
  param,
  serverName,
  value,
  secretId,
  secrets,
  busy,
  onValueChange,
  onSecretChange,
  onSecretCreated
}: {
  param: McpMarketplaceParam
  serverName: string
  value: string
  secretId: string
  secrets: readonly SecretEntry[]
  busy: boolean
  onValueChange: (next: string) => void
  onSecretChange: (nextId: string) => void
  onSecretCreated: (created: SecretEntry, allEntries: SecretEntry[]) => void
}): React.JSX.Element {
  const inputId = React.useId()
  const isSecret = param.secret || param.kind === 'secret'

  const secretOptions = React.useMemo(
    () => [
      { value: '', label: secrets.length ? 'Choose a secret…' : 'No saved secrets' },
      ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
    ],
    [secrets]
  )

  return (
    <Field className="gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel className="text-xs font-medium text-text-primary" htmlFor={inputId}>
          {param.name}
          {param.required ? <span className="ml-0.5 text-danger">*</span> : null}
        </FieldLabel>
        {isSecret && (param.envVar || param.headerName) ? (
          <code className="font-mono text-[11px] text-text-tertiary">
            {param.envVar ??
              `${param.headerName}${param.headerPrefix ? ` (${param.headerPrefix.trim()})` : ''}`}
          </code>
        ) : null}
      </div>

      {isSecret ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <RadioSelect
              aria-label={param.name}
              className="min-w-48 flex-1 justify-between [&_span]:truncate"
              disabled={busy || secrets.length === 0}
              ink={false}
              onValueChange={onSecretChange}
              options={secretOptions}
              size="sm"
              value={secretId}
            />
            <InlineSecretCreator
              defaultName={param.envVar ?? param.key}
              description={`${serverName} credential`}
              disabled={busy}
              existingSecrets={secrets}
              onCreated={onSecretCreated}
            />
          </div>
        </div>
      ) : (
        <Input
          className={
            param.kind === 'path' || param.kind === 'url' ? 'h-8 font-mono text-xs' : 'h-8 text-xs'
          }
          disabled={busy}
          id={inputId}
          ink={false}
          onChange={(event) => onValueChange(event.target.value)}
          placeholder={param.placeholder ?? param.defaultValue ?? ''}
          spellCheck={false}
          value={value}
        />
      )}

      {param.description ? (
        <p className="text-[11px] leading-snug text-text-tertiary">{param.description}</p>
      ) : null}
    </Field>
  )
}

function McpInstallConfigureStep({
  server,
  activeMethod,
  methodOptions,
  availableRuntimes,
  missingRuntimePrereqs,
  requiredParams,
  optionalParams,
  paramValues,
  secretIds,
  secrets,
  busy,
  onSwitchMethod,
  onParamChange,
  onSecretChange,
  onSecretCreated
}: {
  server: McpMarketplaceServer
  activeMethod: McpMarketplaceMethod
  methodOptions: ReadonlyArray<{ value: string; label: string }>
  availableRuntimes: McpAvailableRuntimes
  missingRuntimePrereqs: readonly McpRuntimeName[]
  requiredParams: readonly McpMarketplaceParam[]
  optionalParams: readonly McpMarketplaceParam[]
  paramValues: Readonly<Record<string, string>>
  secretIds: Readonly<Record<string, string>>
  secrets: readonly SecretEntry[]
  busy: boolean
  onSwitchMethod: (methodId: string) => void
  onParamChange: (key: string, nextVal: string) => void
  onSecretChange: (key: string, nextId: string) => void
  onSecretCreated: (key: string, created: SecretEntry, allEntries: SecretEntry[]) => void
}): React.JSX.Element {
  return (
    <>
      {server.installations.length > 1 ? (
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-text-primary">Installation method</span>
          {server.installations.length <= 3 ? (
            <SettingsSegmentedControl
              aria-label="Installation method"
              disabled={busy}
              onValueChange={onSwitchMethod}
              options={methodOptions}
              value={activeMethod.id}
            />
          ) : (
            <RadioSelect
              aria-label="Installation method"
              disabled={busy}
              ink={false}
              onValueChange={onSwitchMethod}
              options={methodOptions}
              size="sm"
              value={activeMethod.id}
            />
          )}
          {activeMethod.description ? (
            <p className="text-xs text-text-tertiary">{activeMethod.description}</p>
          ) : null}
        </div>
      ) : activeMethod.description ? (
        <p className="text-xs text-text-secondary">{activeMethod.description}</p>
      ) : null}

      {activeMethod.prerequisites.length > 0 ? (
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-text-primary">Prerequisites</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {activeMethod.prerequisites.map((prereq) => {
              const detected = isMcpRuntimeName(prereq) ? availableRuntimes[prereq] : undefined
              return (
                <Badge
                  className="font-mono"
                  ink={false}
                  key={prereq}
                  size="sm"
                  variant={
                    detected === true ? 'success' : detected === false ? 'warning' : 'outline'
                  }
                >
                  {detected === true ? (
                    <CheckCircle2Icon aria-hidden="true" className="size-3" />
                  ) : detected === false ? (
                    <AlertTriangleIcon aria-hidden="true" className="size-3" />
                  ) : null}
                  {prereq}
                </Badge>
              )
            })}
          </div>
          {missingRuntimePrereqs.length > 0 ? (
            <p className="text-xs text-warning">
              {missingRuntimePrereqs.join(', ')} not detected on PATH. Install the runtime before
              discovering tools, or switch to a Remote HTTP method if available.
            </p>
          ) : null}
        </div>
      ) : null}

      {requiredParams.length > 0 ? (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold tracking-wide text-text-primary uppercase">
            Required parameters
          </h4>
          <div className="space-y-3 border-l-2 border-border-hairline pl-3.5">
            {requiredParams.map((param) => (
              <ParameterRow
                busy={busy}
                key={param.key}
                onSecretChange={(nextId) => onSecretChange(param.key, nextId)}
                onSecretCreated={(created, allEntries) =>
                  onSecretCreated(param.key, created, allEntries)
                }
                onValueChange={(nextVal) => onParamChange(param.key, nextVal)}
                param={param}
                secretId={secretIds[param.key] ?? ''}
                secrets={secrets}
                serverName={server.name}
                value={paramValues[param.key] ?? ''}
              />
            ))}
          </div>
        </div>
      ) : null}

      {optionalParams.length > 0 ? (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold tracking-wide text-text-tertiary uppercase">
            Optional parameters
          </h4>
          <div className="space-y-3 border-l-2 border-border-hairline pl-3.5">
            {optionalParams.map((param) => (
              <ParameterRow
                busy={busy}
                key={param.key}
                onSecretChange={(nextId) => onSecretChange(param.key, nextId)}
                onSecretCreated={(created, allEntries) =>
                  onSecretCreated(param.key, created, allEntries)
                }
                onValueChange={(nextVal) => onParamChange(param.key, nextVal)}
                param={param}
                secretId={secretIds[param.key] ?? ''}
                secrets={secrets}
                serverName={server.name}
                value={paramValues[param.key] ?? ''}
              />
            ))}
          </div>
        </div>
      ) : null}

      {activeMethod.transport === 'stdio' ? (
        <SettingsAlert role="note" variant="warning">
          Local MCP commands run outside a sandbox after you confirm the native OS prompt during
          tool discovery.
        </SettingsAlert>
      ) : null}
    </>
  )
}

function McpInstallReviewStep({
  discovery,
  filteredTools,
  selectedTools,
  toolQuery,
  readOnlyOnly,
  hasReadOnlyTools,
  remainingQuota,
  canSelectMore,
  busy,
  onToolQueryChange,
  onToggleReadOnly,
  onSelectAllFiltered,
  onClearSelected,
  onToggleTool
}: {
  discovery: McpDiscovery
  filteredTools: McpDiscovery['tools']
  selectedTools: readonly string[]
  toolQuery: string
  readOnlyOnly: boolean
  hasReadOnlyTools: boolean
  remainingQuota: number
  canSelectMore: boolean
  busy: boolean
  onToolQueryChange: (value: string) => void
  onToggleReadOnly: () => void
  onSelectAllFiltered: () => void
  onClearSelected: () => void
  onToggleTool: (toolName: string, checked: boolean) => void
}): React.JSX.Element {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-hairline bg-surface-well px-3 py-2 text-xs">
        <div className="space-y-0.5">
          <p className="font-medium text-text-primary">
            {discovery.name}{' '}
            <span className="font-mono text-text-tertiary">({discovery.version})</span>
          </p>
          <p className="text-text-secondary tabular-nums">
            {discovery.tools.length} {discovery.tools.length === 1 ? 'tool' : 'tools'} discovered
            {discovery.excluded ? ` · ${discovery.excluded} excluded` : ''} · {selectedTools.length}{' '}
            selected
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            disabled={!canSelectMore || busy}
            ink={false}
            onClick={onSelectAllFiltered}
            size="xs"
            type="button"
            variant="ghost"
          >
            Select all
          </Button>
          <Button
            disabled={selectedTools.length === 0 || busy}
            ink={false}
            onClick={onClearSelected}
            size="xs"
            type="button"
            variant="ghost"
          >
            Clear all
          </Button>
        </div>
      </div>

      {discovery.tools.length > 4 || hasReadOnlyTools ? (
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup
            className="min-w-44 flex-1 border-border-subtle bg-surface-primary shadow-none"
            ink={false}
          >
            <InputGroupAddon>
              <SearchIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Filter discovered tools"
              onChange={(event) => onToolQueryChange(event.target.value)}
              placeholder="Filter discovered tools…"
              value={toolQuery}
            />
            {toolQuery ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear tool filter"
                  onClick={() => onToolQueryChange('')}
                  size="icon-xs"
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          {hasReadOnlyTools ? (
            <Button
              aria-pressed={readOnlyOnly}
              className={
                readOnlyOnly
                  ? 'border-brand-border bg-brand-surface text-brand hover:bg-brand-surface'
                  : undefined
              }
              ink={false}
              onClick={onToggleReadOnly}
              size="sm"
              type="button"
              variant="outline"
            >
              Read-only only
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="max-h-64 divide-y divide-border-hairline overflow-y-auto rounded-lg border border-border-hairline">
        {filteredTools.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-text-secondary">
            {toolQuery || readOnlyOnly
              ? 'No tools match your filter.'
              : 'No tools reported by this server.'}
          </p>
        ) : (
          filteredTools.map((tool) => {
            const checkboxId = `install-tool-${tool.name}`
            const checked = selectedTools.includes(tool.name)
            const atQuota = !checked && selectedTools.length >= remainingQuota
            return (
              <div className="flex items-start gap-2.5 px-3 py-2.5" key={tool.name}>
                <Checkbox
                  aria-label={tool.name}
                  checked={checked}
                  className="mt-0.5"
                  disabled={atQuota || busy}
                  id={checkboxId}
                  ink={false}
                  onCheckedChange={(next) => onToggleTool(tool.name, next === true)}
                />
                <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                  <label
                    className="flex cursor-pointer flex-wrap items-center gap-1.5"
                    htmlFor={checkboxId}
                  >
                    <span className="font-mono text-xs font-medium text-text-primary">
                      {tool.name}
                    </span>
                    <ToolAnnotationBadges annotations={tool.annotations} />
                  </label>
                  {tool.description ? (
                    <p className="text-xs leading-relaxed text-text-secondary">
                      {tool.description}
                    </p>
                  ) : null}
                  <ToolInputSummaryDisclosure inputSummary={tool.inputSummary} />
                </div>
              </div>
            )
          })
        )}
      </div>

      {selectedTools.length === 0 ? (
        <p className="text-xs text-text-tertiary">
          Select tools to enable the server right away, or install it disabled to review later.
        </p>
      ) : null}
    </div>
  )
}

export { McpInstallConfigureStep, McpInstallReviewStep }
