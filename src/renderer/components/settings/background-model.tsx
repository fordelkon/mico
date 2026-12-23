import { Badge, Button, RadioSelect, Spinner } from '@mico/ui'
import { getEligibleModels } from '@renderer/components/chat/composer/chat-model-selector'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { toCustomProviderConfiguration } from '@shared/data/schemas/provider'
import { FlaskConicalIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsRow } from './settings-row'

function BackgroundModel({
  title,
  help,
  value,
  disabled,
  onChange
}: {
  title: string
  help: string
  value: string | null
  disabled: boolean
  onChange: (modelId: string | null) => void
}): React.JSX.Element {
  const { library, isLoaded, loadError } = useProviderLibraryState()
  const models = getEligibleModels(library)
  const selected = library.models.find((model) => model.id === value)
  const custom = library.customProviders.find((provider) => provider.id === selected?.providerId)
  const unavailable = Boolean(value && !models.some((model) => model.id === value))
  const [test, setTest] = React.useState<'idle' | 'testing' | 'ok' | 'failed'>('idle')
  const options: Array<{ value: string; label: React.ReactNode }> = [
    { value: '', label: 'Follow conversation model' }
  ]
  if (unavailable && value) {
    options.push({
      value,
      label: <span className="truncate">{selected?.name ?? value} (unavailable)</span>
    })
  }
  for (const model of models) {
    options.push({
      value: model.id,
      label: (
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="truncate">{model.displayName}</span>
          <Badge
            className="shrink-0 font-normal text-text-secondary"
            ink={false}
            size="sm"
            variant="secondary"
          >
            {model.providerLabel}
          </Badge>
        </span>
      )
    })
  }
  async function testModel(): Promise<void> {
    if (!selected || unavailable) return
    setTest('testing')
    try {
      await window.api.providers.testModel({
        configuration: custom
          ? toCustomProviderConfiguration(custom)
          : {
              provider: 'ollama',
              baseUrl: library.configurations.ollama.baseUrl
            },
        modelId: selected.modelId,
        parameters: selected.parameters
      })
      setTest('ok')
    } catch {
      setTest('failed')
    }
  }
  return (
    <SettingsRow
      title={title}
      help={
        <>
          {help}
          {loadError ? (
            <p role="alert" className="text-danger">
              {loadError}
            </p>
          ) : isLoaded && unavailable ? (
            <p role="alert" className="text-warning">
              Enable the saved model in Providers or choose another model.
            </p>
          ) : null}
          {test === 'ok' && (
            <p role="status" className="text-success">
              Model responded.
            </p>
          )}
          {test === 'failed' && (
            <p role="alert" className="text-danger">
              Test failed. Check the connection in Providers and try again.
            </p>
          )}
        </>
      }
    >
      <RadioSelect
        align="end"
        aria-label={title}
        className="min-w-0 max-w-64"
        contentClassName="max-h-72 max-w-80 overflow-y-auto"
        disabled={disabled || !isLoaded}
        ink={false}
        onValueChange={(id) => onChange(id || null)}
        options={options}
        value={value ?? ''}
      />
      {selected && !unavailable && (custom || selected.providerId === 'ollama') && (
        <Button
          aria-label={`Test ${title.toLowerCase()}`}
          disabled={disabled || test === 'testing'}
          ink={false}
          onClick={() => void testModel()}
          size="icon-sm"
          title="Send a short test prompt to this provider"
          type="button"
          variant="outline"
        >
          {test === 'testing' ? <Spinner /> : <FlaskConicalIcon aria-hidden="true" />}
        </Button>
      )}
    </SettingsRow>
  )
}

export { BackgroundModel }
