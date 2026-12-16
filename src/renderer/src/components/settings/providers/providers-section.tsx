import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  IconTooltipButton,
  Input,
  Textarea,
  Toggle
} from '@mico/ui'
import {
  CustomProviderSchema,
  ProviderHeadersSchema,
  type CustomProvider,
  type ProviderConfiguration as ProviderConnection
} from '@shared/data/schemas/provider'
import { CheckCircle2Icon, EyeIcon, EyeOffIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { customProviderApiFormats } from './custom-provider-dialog'
import { useProviderLibraryActions, useProviderLibraryState } from './provider-library'
import { GlidingRadioSelect } from './gliding-radio-select'
import { ProviderModelsSection } from './provider-models-section'
import { ProviderTestMenu, type ProviderTestState } from './provider-test-menu'
import type { ProviderId } from './providers-sidebar'

const CustomProviderUpdatesSchema = CustomProviderSchema.omit({ id: true }).partial()

function toCustomProviderConfiguration(provider: CustomProvider): ProviderConnection {
  switch (provider.apiFormat) {
    case 'openai-compatible': {
      const configuration: Extract<ProviderConnection, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
    case 'openai-responses': {
      const configuration: Extract<ProviderConnection, { provider: 'openai-responses' }> = {
        provider: 'openai-responses',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConnection, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
  }
}

function ProvidersSection({
  onCustomProviderRemoved,
  onProviderReorder,
  providerId
}: {
  onCustomProviderRemoved: (providerId: ProviderId) => void
  onProviderReorder: () => void
  providerId: ProviderId
}): React.JSX.Element {
  const { flushLibrary, removeCustomProvider, updateConfiguration, updateCustomProvider } =
    useProviderLibraryActions()
  const { library, saveError } = useProviderLibraryState()
  const [isApiKeyVisible, setIsApiKeyVisible] = React.useState(false)
  const [hasFetchedModels, setHasFetchedModels] = React.useState(false)
  const [isTestingModel, setIsTestingModel] = React.useState(false)
  const [testState, setTestState] = React.useState<ProviderTestState>('idle')
  const [customProviderHeadersDraft, setCustomProviderHeadersDraft] = React.useState<{
    providerId: ProviderId
    value: string
  } | null>(null)
  const [fieldText, setFieldText] = React.useState<
    Partial<Pick<CustomProvider, 'name' | 'baseUrl' | 'apiKey'>>
  >({})
  const [fieldErrors, setFieldErrors] = React.useState<{ baseUrl?: string; name?: string }>({})
  const [status, setStatus] = React.useState<{ kind: 'error' | 'success'; message: string } | null>(
    null
  )
  const customProvider = library.customProviders.find(({ id }) => id === providerId)
  const builtInProviderId = 'ollama'
  const providerLabel = customProvider?.name ?? 'Ollama'
  const configuration = library.configurations[providerId] ?? {
    apiKey: '',
    baseUrl: 'http://localhost:11434',
    enabled: false
  }
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = hasFetchedModels || models.length > 0

  const customProviderHeaders =
    customProviderHeadersDraft?.providerId === providerId
      ? customProviderHeadersDraft.value
      : customProvider
        ? Object.keys(customProvider.headers).length === 0
          ? ''
          : JSON.stringify(customProvider.headers, null, 2)
        : ''
  const customProviderConfiguration = customProvider
    ? toCustomProviderConfiguration(customProvider)
    : undefined
  const providerConfiguration: ProviderConnection = customProviderConfiguration ?? {
    provider: builtInProviderId,
    baseUrl: configuration.baseUrl
  }
  const testModel = async (modelId: string): Promise<void> => {
    setIsTestingModel(true)
    setStatus(null)
    setTestState('testing')

    try {
      await window.api.providers.testModel({ configuration: providerConfiguration, modelId })
      setStatus({ kind: 'success', message: `${modelId} is ready to use.` })
      setTestState('success')
    } catch (error) {
      setStatus({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The provider returned an unknown error.'
      })
      setTestState('error')
    } finally {
      setIsTestingModel(false)
    }
  }
  const deleteCustomProvider = async (): Promise<void> => {
    if (!customProvider) return

    try {
      await removeCustomProvider(customProvider.id)
      onCustomProviderRemoved(customProvider.id)
    } catch (error) {
      setStatus({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Unable to delete the custom provider.'
      })
    }
  }
  const editCustomProvider = (updates: Partial<Omit<CustomProvider, 'id'>>): boolean => {
    try {
      const parsed = CustomProviderUpdatesSchema.safeParse(updates)
      if (parsed.success) {
        updateCustomProvider(providerId, parsed.data)
        return true
      }
    } catch {
      return false
    }
    return false
  }
  const updateCustomName = (nextName: string): void => {
    setFieldText((current) => ({ ...current, name: nextName }))
    const parsed = CustomProviderUpdatesSchema.safeParse({ name: nextName })
    if (parsed.success) {
      setFieldErrors((current) => ({ ...current, name: undefined }))
      updateCustomProvider(providerId, parsed.data)
    } else {
      setFieldErrors((current) => ({
        ...current,
        name: nextName.trim()
          ? (parsed.error.issues[0]?.message ?? 'Enter a valid provider name.')
          : 'Provider name is required.'
      }))
    }
  }
  const updateCustomBaseUrl = (nextBaseUrl: string): void => {
    setFieldText((current) => ({ ...current, baseUrl: nextBaseUrl }))
    // Validate URL syntax before Zod refine calls `new URL(...)`, which throws on malformed strings.
    let parsedUrl: URL
    try {
      parsedUrl = new URL(nextBaseUrl.trim())
    } catch {
      setFieldErrors((current) => ({
        ...current,
        baseUrl: 'Enter a valid HTTP or HTTPS base URL.'
      }))
      return
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      setFieldErrors((current) => ({
        ...current,
        baseUrl: 'Base URL must use HTTP or HTTPS.'
      }))
      return
    }

    const parsed = CustomProviderUpdatesSchema.safeParse({ baseUrl: nextBaseUrl })
    if (parsed.success) {
      setFieldErrors((current) => ({ ...current, baseUrl: undefined }))
      updateCustomProvider(providerId, parsed.data)
    } else {
      setFieldErrors((current) => ({
        ...current,
        baseUrl: parsed.error.issues[0]?.message ?? 'Enter a valid HTTP or HTTPS base URL.'
      }))
    }
  }
  const saveCustomProvider = (updates: Partial<Omit<CustomProvider, 'id'>> = {}): void => {
    if (Object.keys(updates).length) editCustomProvider(updates)
    void flushLibrary().catch(() => undefined)
  }

  return (
    <section
      aria-label="Provider configuration"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border-subtle bg-surface-primary shadow-sm"
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <header className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-text-primary">{providerLabel}</h2>
            <p className="mt-1 text-sm text-text-secondary">
              {customProvider
                ? `Use the configured ${customProvider.apiFormat} endpoint.`
                : 'Run open-source LLMs locally with Ollama.'}
            </p>
            {status ? (
              <p
                className={
                  status.kind === 'error'
                    ? 'mt-2 flex items-center gap-1.5 text-sm text-destructive'
                    : 'mt-2 flex items-center gap-1.5 text-sm text-emerald-600'
                }
                role="status"
              >
                {status.kind === 'success' ? (
                  <CheckCircle2Icon aria-hidden="true" className="size-4" />
                ) : null}
                {status.message}
              </p>
            ) : null}
          </div>
          <div className="flex h-8 items-center gap-3">
            {customProvider ? (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    aria-label={`Delete ${providerLabel}`}
                    size="icon-sm"
                    title={`Delete ${providerLabel}`}
                    type="button"
                    variant="outline"
                  >
                    <Trash2Icon aria-hidden="true" />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {providerLabel}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      This removes the provider and its fetched models from Mico.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => void deleteCustomProvider()}
                      variant="destructive"
                    >
                      Delete provider
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : null}
            {configuration.enabled ? (
              <ProviderTestMenu
                hasModels={hasModels}
                isTesting={isTestingModel}
                models={models}
                onTestModel={(modelId) => void testModel(modelId)}
                providerLabel={providerLabel}
                testState={testState}
              />
            ) : null}
            <Toggle
              aria-label={`Enable ${providerLabel}`}
              checked={configuration.enabled}
              onCheckedChange={(enabled) => {
                onProviderReorder()
                updateConfiguration(providerId, { ...configuration, enabled })
              }}
            />
          </div>
        </header>
        {saveError && (
          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive"
            role="alert"
          >
            <p>{saveError}</p>
            <Button size="sm" variant="outline" onClick={() => saveCustomProvider()}>
              Retry saving
            </Button>
          </div>
        )}
        <div className="mt-8 space-y-6">
          {!customProvider ? (
            <section aria-labelledby="getting-started-heading" className="space-y-1">
              <h3 className="text-sm font-medium" id="getting-started-heading">
                Getting Started:
              </h3>
              <p className="text-sm text-text-secondary">
                Make sure Ollama is installed and running locally.
              </p>
              <div className="pt-1 text-sm text-text-secondary">
                <p>
                  Install:{' '}
                  <a
                    className="text-brand underline-offset-2 hover:underline focus-visible:underline"
                    href="https://ollama.com/download"
                    rel="noreferrer"
                    target="_blank"
                  >
                    ollama.com/download
                  </a>
                </p>
                <p>
                  Pull a model:{' '}
                  <code className="font-mono text-text-primary">ollama pull llama3.2</code>
                </p>
                <p>
                  Run: <code className="font-mono text-text-primary">ollama serve</code>
                </p>
              </div>
            </section>
          ) : null}
          {customProvider ? (
            <section aria-labelledby="provider-details-heading" className="space-y-3">
              <h3 className="font-medium" id="provider-details-heading">
                Provider details
              </h3>
              <label className="flex flex-col gap-2 text-sm" htmlFor={`${providerId}-name`}>
                <span>Provider name</span>
                <Input
                  aria-describedby={fieldErrors.name ? `${providerId}-name-error` : undefined}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  id={`${providerId}-name`}
                  onBlur={() => saveCustomProvider()}
                  onChange={(event) => updateCustomName(event.target.value)}
                  value={fieldText.name ?? customProvider.name}
                />
                {fieldErrors.name ? (
                  <p
                    className="text-xs text-destructive"
                    id={`${providerId}-name-error`}
                    role="alert"
                  >
                    {fieldErrors.name}
                  </p>
                ) : null}
              </label>
            </section>
          ) : null}
          <section aria-labelledby="connection-heading" className="space-y-3">
            <h3 className="font-medium" id="connection-heading">
              Connection
            </h3>
            <label className="flex flex-col gap-2 text-sm" htmlFor={`${providerId}-base-url`}>
              <span>Base URL</span>
              <Input
                aria-describedby={fieldErrors.baseUrl ? `${providerId}-base-url-error` : undefined}
                aria-invalid={fieldErrors.baseUrl ? true : undefined}
                className="font-mono"
                id={`${providerId}-base-url`}
                onChange={(event) => {
                  if (customProvider) {
                    updateCustomBaseUrl(event.target.value)
                  } else {
                    updateConfiguration(providerId, {
                      ...configuration,
                      baseUrl: event.target.value
                    })
                  }
                }}
                onBlur={() => {
                  if (customProvider) saveCustomProvider()
                  else void flushLibrary().catch(() => undefined)
                }}
                value={fieldText.baseUrl ?? customProvider?.baseUrl ?? configuration.baseUrl}
              />
              {fieldErrors.baseUrl ? (
                <p
                  className="text-xs text-destructive"
                  id={`${providerId}-base-url-error`}
                  role="alert"
                >
                  {fieldErrors.baseUrl}
                </p>
              ) : null}
            </label>
            {customProvider ? (
              <label className="flex flex-col gap-2 text-sm" htmlFor={`${providerId}-api-key`}>
                <span>API Key (Optional)</span>
                <div className="flex gap-2">
                  <Input
                    className="font-mono"
                    id={`${providerId}-api-key`}
                    onChange={(event) => {
                      setFieldText((current) => ({ ...current, apiKey: event.target.value }))
                      editCustomProvider({ apiKey: event.target.value.trim() || undefined })
                    }}
                    type={isApiKeyVisible ? 'text' : 'password'}
                    onBlur={() => saveCustomProvider()}
                    value={fieldText.apiKey ?? customProvider.apiKey ?? ''}
                  />
                  <IconTooltipButton
                    icon={
                      isApiKeyVisible ? (
                        <EyeOffIcon aria-hidden="true" />
                      ) : (
                        <EyeIcon aria-hidden="true" />
                      )
                    }
                    label={isApiKeyVisible ? 'Hide API key' : 'Show API key'}
                    onClick={() => setIsApiKeyVisible((visible) => !visible)}
                    variant="outline"
                  />
                </div>
              </label>
            ) : null}
          </section>
          {customProvider ? (
            <section aria-labelledby="custom-connection-heading" className="space-y-3">
              <h3 className="font-medium" id="custom-connection-heading">
                Custom connection settings
              </h3>
              <fieldset aria-label="API format" className="space-y-1">
                <legend className="text-sm">API format</legend>
                <GlidingRadioSelect
                  aria-label="API format"
                  onValueChange={(apiFormat) => saveCustomProvider({ apiFormat })}
                  options={customProviderApiFormats}
                  value={customProvider.apiFormat}
                />
              </fieldset>
              <label className="flex flex-col gap-2 text-sm" htmlFor={`${providerId}-headers`}>
                <span>Custom headers (JSON)</span>
                <Textarea
                  className="min-h-24 font-mono"
                  id={`${providerId}-headers`}
                  onBlur={() => {
                    try {
                      saveCustomProvider({
                        headers: customProviderHeaders.trim()
                          ? ProviderHeadersSchema.parse(JSON.parse(customProviderHeaders))
                          : {}
                      })
                    } catch {
                      setStatus({ kind: 'error', message: 'Custom headers must be valid JSON.' })
                    }
                  }}
                  onChange={(event) => {
                    setCustomProviderHeadersDraft({ providerId, value: event.target.value })
                    try {
                      editCustomProvider({
                        headers: event.target.value.trim()
                          ? ProviderHeadersSchema.parse(JSON.parse(event.target.value))
                          : {}
                      })
                    } catch {
                      // Keep the invalid draft local until the user corrects it.
                    }
                  }}
                  placeholder={'{\n  "User-Agent": "Mico"\n}'}
                  spellCheck={false}
                  value={customProviderHeaders}
                />
              </label>
            </section>
          ) : null}
          <ProviderModelsSection
            isCustomProvider={Boolean(customProvider)}
            onFetchStart={() => {
              setStatus(null)
              setTestState('idle')
            }}
            onStatusChange={setStatus}
            onModelsFetched={() => setHasFetchedModels(true)}
            providerConfiguration={providerConfiguration}
            providerId={providerId}
            providerLabel={providerLabel}
          />
        </div>
      </div>
    </section>
  )
}

export { ProvidersSection }
