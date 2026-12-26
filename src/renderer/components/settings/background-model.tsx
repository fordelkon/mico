import { Button, RadioSelect, Spinner } from '@mico/ui'
import { desktopApi } from '@renderer/api'
import { getEligibleModels } from '@renderer/components/chat/composer/chat-model-selector'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import {
  toBuiltinOllamaConfiguration,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import type { ProviderTestResult } from '@shared/ipc/schemas/providers'
import * as React from 'react'

import { SettingsRow } from './settings-row'

function formatDuration(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)} s` : `${Math.round(ms)} ms`
}

type BackgroundModelProps = {
  title: string
  defaultLabel?: string
  tooltip?: React.ReactNode
  help?: React.ReactNode
  value: string | null
  disabled: boolean
  onChange: (modelId: string | null) => void
}

function BackgroundModel({
  title,
  defaultLabel = 'Follow conversation model',
  tooltip,
  help,
  value,
  disabled,
  onChange
}: BackgroundModelProps): React.JSX.Element {
  const { library, isLoaded, loadError } = useProviderLibraryState()
  const models = getEligibleModels(library)
  const selected = library.models.find((model) => model.id === value)
  const custom = library.customProviders.find((provider) => provider.id === selected?.providerId)
  const unavailable = Boolean(value && !models.some((model) => model.id === value))
  const [test, setTest] = React.useState<
    | { status: 'idle' }
    | { status: 'testing' }
    | { status: 'ok'; metrics: ProviderTestResult }
    | { status: 'failed' }
  >({ status: 'idle' })
  const options: Array<{ value: string; label: React.ReactNode }> = [
    { value: '', label: defaultLabel }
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
          <ProviderIcon
            className="size-3.5 shrink-0 rounded-sm"
            customIcon={model.providerIcon}
            providerId={model.provider}
          />
          <span className="truncate">{model.displayName}</span>
          <span className="shrink-0 text-xs text-text-tertiary">{model.providerLabel}</span>
        </span>
      )
    })
  }
  async function testModel(): Promise<void> {
    if (!selected || unavailable) return
    setTest({ status: 'testing' })
    try {
      const metrics = await desktopApi.providers.testModel({
        configuration: custom
          ? toCustomProviderConfiguration(custom)
          : toBuiltinOllamaConfiguration(library.configurations.ollama),
        modelId: selected.modelId,
        parameters: selected.parameters,
        capabilities: selected.capabilities
      })
      setTest({ status: 'ok', metrics })
    } catch {
      setTest({ status: 'failed' })
    }
  }

  const availabilityAlert = loadError ? (
    <p role="alert" className="text-danger">
      {loadError}
    </p>
  ) : isLoaded && unavailable ? (
    <p role="alert" className="text-warning">
      Enable the saved model in Providers or choose another model.
    </p>
  ) : null

  const testFeedback =
    test.status === 'ok' ? (
      <p
        role="status"
        className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-success tabular-nums"
      >
        <span>Ready</span>
        <span>{formatDuration(test.metrics.durationMs)}</span>
        {test.metrics.timeToFirstTokenMs !== undefined ? (
          <span>{formatDuration(test.metrics.timeToFirstTokenMs)} first token</span>
        ) : null}
        {test.metrics.tokensPerSecond !== undefined ? (
          <span>{test.metrics.tokensPerSecond.toFixed(1)} tokens/sec</span>
        ) : null}
      </p>
    ) : test.status === 'failed' ? (
      <p role="alert" className="text-danger">
        Test failed. Check the connection in Providers and try again.
      </p>
    ) : null

  const resolvedHelp =
    help || availabilityAlert || testFeedback ? (
      <>
        {help}
        {availabilityAlert}
        {testFeedback}
      </>
    ) : undefined

  return (
    <SettingsRow title={title} tooltip={tooltip} help={resolvedHelp}>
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
          disabled={disabled || test.status === 'testing'}
          ink={false}
          onClick={() => void testModel()}
          size="sm"
          title="Send a short test prompt to this provider"
          type="button"
          variant="outline"
        >
          {test.status === 'testing' ? <Spinner className="size-3.5" /> : null}
          Test
        </Button>
      )}
    </SettingsRow>
  )
}

export { BackgroundModel, type BackgroundModelProps }
