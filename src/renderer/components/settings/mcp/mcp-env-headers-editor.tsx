import { Badge, Button, Input, RadioSelect } from '@mico/ui'
import type { McpSecretEnv, McpSecretHeader, McpServer } from '@shared/ipc/schemas/mcp'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { ArrowRightIcon, PlusIcon, XIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsHelpTip } from '../settings-shell'
import { InlineSecretCreator } from './inline-secret-creator'

const SECRET_PREFIX_OPTIONS: readonly { value: McpSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

interface McpBindingsSectionProps {
  draft: McpServer
  busy: boolean
  plainBindingsEntries: ReadonlyArray<readonly [string, string]>
  plainFieldKey: string
  plainFieldValue: string
  plainBindingError: string
  secretFieldKey: string
  secretPrefix: McpSecretHeader['prefix']
  selectedSecretId: string
  secretBindingError: string
  secrets: readonly SecretEntry[]
  secretById: ReadonlyMap<string, string>
  secretOptions: ReadonlyArray<{ value: string; label: string }>
  onPlainFieldKeyChange: (value: string) => void
  onPlainFieldValueChange: (value: string) => void
  onAddPlainBinding: () => void
  onRemovePlainBinding: (key: string) => void
  onSecretFieldKeyChange: (value: string) => void
  onSecretPrefixChange: (value: McpSecretHeader['prefix']) => void
  onSelectedSecretIdChange: (value: string) => void
  onSecretCreated: (created: SecretEntry, allEntries: SecretEntry[]) => void
  onAddSecretBinding: () => void
  onRemoveSecretHeader: (name: string) => void
  onRemoveSecretEnv: (envVar: string) => void
  onManageSecrets?: () => void
}

function McpBindingsSection({
  draft,
  busy,
  plainBindingsEntries,
  plainFieldKey,
  plainFieldValue,
  plainBindingError,
  secretFieldKey,
  secretPrefix,
  selectedSecretId,
  secretBindingError,
  secrets,
  secretById,
  secretOptions,
  onPlainFieldKeyChange,
  onPlainFieldValueChange,
  onAddPlainBinding,
  onRemovePlainBinding,
  onSecretFieldKeyChange,
  onSecretPrefixChange,
  onSelectedSecretIdChange,
  onSecretCreated,
  onAddSecretBinding,
  onRemoveSecretHeader,
  onRemoveSecretEnv,
  onManageSecrets
}: McpBindingsSectionProps): React.JSX.Element {
  return (
    <>
      <div className="space-y-3 border-t border-border-hairline px-4 pt-4">
        <div className="flex items-center gap-1.5">
          <p className="text-[13px] font-medium text-text-primary">
            {draft.transport === 'http'
              ? 'Headers (non-secret)'
              : 'Environment variables (non-secret)'}
          </p>
          <SettingsHelpTip
            content={
              draft.transport === 'http'
                ? 'Plain HTTP headers sent with requests. Use Secret HTTP headers below for API keys or tokens.'
                : 'Non-secret environment variables passed to the command. Use Secret environment variables below for credentials.'
            }
            label="About non-secret configuration"
          />
        </div>

        {plainBindingsEntries.length > 0 ? (
          <div className="divide-y divide-border-hairline">
            {plainBindingsEntries.map(([key, value]) => (
              <div
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                key={key}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono text-text-primary">{key}</code>
                  <span className="truncate font-mono text-text-secondary">{value}</span>
                </div>
                <Button
                  aria-label={`Remove ${draft.transport === 'http' ? 'header' : 'env'} ${key}`}
                  className="size-6 rounded-md text-text-tertiary hover:bg-danger-surface hover:text-danger"
                  ink={false}
                  onClick={() => onRemovePlainBinding(key)}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Input
            aria-label={
              draft.transport === 'http' ? 'Plain header name' : 'Plain environment variable name'
            }
            className="h-8 font-mono text-xs"
            ink={false}
            maxLength={draft.transport === 'http' ? 128 : 64}
            onChange={(event) => onPlainFieldKeyChange(event.target.value)}
            placeholder={draft.transport === 'http' ? 'X-Region' : 'LOG_LEVEL'}
            value={plainFieldKey}
          />
          <Input
            aria-label={
              draft.transport === 'http' ? 'Plain header value' : 'Plain environment variable value'
            }
            className="h-8 font-mono text-xs"
            ink={false}
            maxLength={1024}
            onChange={(event) => onPlainFieldValueChange(event.target.value)}
            placeholder={draft.transport === 'http' ? 'us-east' : 'info'}
            value={plainFieldValue}
          />
          <Button
            disabled={!plainFieldKey.trim() || !plainFieldValue.trim()}
            ink={false}
            onClick={onAddPlainBinding}
            size="sm"
            type="button"
            variant="outline"
          >
            <PlusIcon aria-hidden="true" />
            {draft.transport === 'http' ? 'Add plain header' : 'Add plain variable'}
          </Button>
        </div>
        {plainBindingError ? (
          <p className="text-xs text-danger" role="alert">
            {plainBindingError}
          </p>
        ) : null}
      </div>

      <div className="space-y-3 border-t border-border-hairline px-4 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <p className="text-[13px] font-medium text-text-primary">
              {draft.transport === 'http' ? 'Secret HTTP headers' : 'Secret environment variables'}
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
          <div className="flex items-center gap-1.5">
            <InlineSecretCreator
              defaultName={secretFieldKey.trim()}
              description={draft.name ? `${draft.name} credential` : 'MCP server credential'}
              disabled={busy}
              existingSecrets={secrets}
              onCreated={onSecretCreated}
            />
            {onManageSecrets ? (
              <Button ink={false} onClick={onManageSecrets} size="xs" type="button" variant="ghost">
                Manage secrets
                <ArrowRightIcon className="size-3" />
              </Button>
            ) : null}
          </div>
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
                    onClick={() => onRemoveSecretHeader(item.name)}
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
                    onClick={() => onRemoveSecretEnv(item.envVar)}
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
            onChange={(event) => onSecretFieldKeyChange(event.target.value)}
            placeholder={draft.transport === 'http' ? 'Authorization' : 'GITHUB_TOKEN'}
            value={secretFieldKey}
          />
          {draft.transport === 'http' ? (
            <RadioSelect
              aria-label="Header value prefix"
              ink={false}
              onValueChange={onSecretPrefixChange}
              options={SECRET_PREFIX_OPTIONS}
              value={secretPrefix}
            />
          ) : null}
          <RadioSelect
            aria-label="Secret value"
            className="w-full justify-between [&_span]:truncate"
            disabled={secrets.length === 0}
            ink={false}
            onValueChange={onSelectedSecretIdChange}
            options={secretOptions}
            value={selectedSecretId}
          />
          <Button
            disabled={!secretFieldKey.trim() || !selectedSecretId}
            ink={false}
            onClick={onAddSecretBinding}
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
    </>
  )
}

export { McpBindingsSection }
