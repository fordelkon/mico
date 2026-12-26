import { Badge, Button, Input, RadioSelect } from '@mico/ui'
import type { ProviderSecretHeader } from '@shared/data/schemas/provider'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { ArrowRightIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsHelpTip } from '../settings-shell'
import { validateProviderSecretHeader } from './provider-validation'

const SECRET_PREFIX_OPTIONS: readonly { value: ProviderSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

interface SecretHeadersEditorProps {
  secretHeaders: readonly ProviderSecretHeader[]
  secrets: readonly SecretEntry[]
  onChange: (next: ProviderSecretHeader[]) => void
  onManageSecrets?: () => void
}

function SecretHeadersEditor({
  secretHeaders,
  secrets,
  onChange,
  onManageSecrets
}: SecretHeadersEditorProps): React.JSX.Element {
  const [headerName, setHeaderName] = React.useState('')
  const [prefix, setPrefix] = React.useState<ProviderSecretHeader['prefix']>('Bearer ')
  const [secretId, setSecretId] = React.useState('')
  const [error, setError] = React.useState<string>()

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

  const addHeader = (): void => {
    const parsed = validateProviderSecretHeader({
      name: headerName.trim(),
      secretId,
      prefix
    })
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    if (secretHeaders.some((item) => item.name.toLowerCase() === parsed.data.name.toLowerCase())) {
      setError('A secret header with that name already exists.')
      return
    }
    if (secretHeaders.length >= 16) {
      setError('Up to 16 secret headers are supported per provider.')
      return
    }
    setError(undefined)
    setHeaderName('')
    setSecretId('')
    onChange([...secretHeaders, parsed.data])
  }

  return (
    <div className="space-y-2.5 border-t border-border-hairline pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <p className="text-xs font-medium text-text-primary">Secret headers</p>
          <SettingsHelpTip
            content="Inject credentials from your Secrets vault into request headers without storing raw tokens in provider config."
            label="About secret headers"
          />
        </div>
        {onManageSecrets ? (
          <Button ink={false} onClick={onManageSecrets} size="xs" type="button" variant="ghost">
            Manage secrets
            <ArrowRightIcon className="size-3" />
          </Button>
        ) : null}
      </div>

      {secretHeaders.length > 0 ? (
        <div className="divide-y divide-border-hairline">
          {secretHeaders.map((item) => {
            const secretName = secretById.get(item.secretId)
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                key={item.name}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                  <code className="font-mono text-text-primary">{item.name}</code>
                  {item.prefix ? (
                    <span className="text-text-tertiary">{item.prefix.trim()}</span>
                  ) : null}
                  {secretName ? (
                    <span className="truncate text-text-secondary">{secretName}</span>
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
                  onClick={() =>
                    onChange(secretHeaders.filter((entry) => entry.name !== item.name))
                  }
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

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
        <Input
          aria-label="Secret header name"
          className="h-8 font-mono text-xs"
          ink={false}
          maxLength={128}
          onChange={(event) => {
            setError(undefined)
            setHeaderName(event.target.value)
          }}
          placeholder="X-API-Key"
          value={headerName}
        />
        <RadioSelect
          aria-label="Secret header prefix"
          ink={false}
          onValueChange={setPrefix}
          options={SECRET_PREFIX_OPTIONS}
          value={prefix}
        />
        <RadioSelect
          aria-label="Secret for header"
          className="w-full justify-between [&_span]:truncate"
          disabled={secrets.length === 0}
          ink={false}
          onValueChange={(next) => {
            setError(undefined)
            setSecretId(next)
          }}
          options={secretOptions}
          value={secretId}
        />
        <Button
          disabled={!headerName.trim() || !secretId}
          ink={false}
          onClick={addHeader}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon aria-hidden="true" />
          Add header
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export { SecretHeadersEditor }
