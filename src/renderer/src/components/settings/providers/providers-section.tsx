import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  AlertTitle,
  Badge,
  Button,
  Card,
  Field,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  Stamp,
  Textarea,
  Toggle
} from '@mico/ui'
import {
  type CustomProvider,
  CustomProviderSchema,
  type ProviderConfiguration as ProviderConnection,
  ProviderHeadersSchema
} from '@shared/data/schemas/provider'
import {
  BookOpenIcon,
  CheckCircle2Icon,
  CircleXIcon,
  EyeIcon,
  EyeOffIcon,
  Trash2Icon
} from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsSectionCard } from '../settings-shell'
import { customProviderApiFormats } from './custom-provider-dialog'
import { GlidingRadioSelect } from './gliding-radio-select'
import { useProviderLibraryActions, useProviderLibraryState } from './provider-library'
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
    <Card
      aria-label="Provider configuration"
      as="section"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden py-0"
      shadow="hair"
      stock="paper"
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="font-serif text-xl font-semibold text-text-primary">{providerLabel}</h2>
            <p className="mt-1 text-sm text-text-secondary">
              {customProvider
                ? `Use the configured ${customProvider.apiFormat} endpoint.`
                : 'Run open-source LLMs locally with Ollama.'}
            </p>
            {status ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2" role="status">
                {status.kind === 'success' ? (
                  <>
                    <Stamp size="sm" text="READY" tone="green" />
                    <Badge ink={false} size="default" variant="success">
                      <CheckCircle2Icon aria-hidden="true" />
                      {status.message}
                    </Badge>
                  </>
                ) : (
                  <Badge ink={false} size="default" variant="destructive">
                    <CircleXIcon aria-hidden="true" />
                    {status.message}
                  </Badge>
                )}
              </div>
            ) : null}
          </div>
          <div className="flex h-8 shrink-0 items-center gap-3">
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
        {saveError ? (
          <SettingsAlert
            action={
              <Button
                onClick={() => saveCustomProvider()}
                size="sm"
                type="button"
                variant="outline"
              >
                Retry saving
              </Button>
            }
            className="mt-4"
            variant="destructive"
          >
            {saveError}
          </SettingsAlert>
        ) : null}
        <div className="mt-6 space-y-5">
          {!customProvider ? (
            <Alert aria-labelledby="getting-started-heading" role="note" variant="note">
              <BookOpenIcon aria-hidden="true" />
              <AlertTitle>
                <h3 className="text-sm font-semibold" id="getting-started-heading">
                  Getting Started
                </h3>
              </AlertTitle>
              <AlertDescription className="space-y-1">
                <p>Make sure Ollama is installed and running locally.</p>
                <p>
                  Install:{' '}
                  <a
                    className="font-medium text-ll-link underline underline-offset-4 hover:text-ll-link-hover"
                    href="https://ollama.com/download"
                    rel="noreferrer"
                    target="_blank"
                  >
                    ollama.com/download
                  </a>
                </p>
                <p>
                  Pull a model: <code className="font-mono text-ll-ink">ollama pull llama3.2</code>
                </p>
                <p>
                  Run: <code className="font-mono text-ll-ink">ollama serve</code>
                </p>
              </AlertDescription>
            </Alert>
          ) : null}
          {customProvider ? (
            <SettingsSectionCard
              contentClassName="space-y-4"
              headingId="provider-details-heading"
              headingLevel="h3"
              shadow="hair"
              stock="card"
              title="Provider details"
            >
              <Field invalid={Boolean(fieldErrors.name)}>
                <FieldLabel htmlFor={`${providerId}-name`}>Provider name</FieldLabel>
                <Input
                  aria-describedby={fieldErrors.name ? `${providerId}-name-error` : undefined}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  id={`${providerId}-name`}
                  onBlur={() => saveCustomProvider()}
                  onChange={(event) => updateCustomName(event.target.value)}
                  value={fieldText.name ?? customProvider.name}
                />
                <FieldError id={`${providerId}-name-error`}>{fieldErrors.name}</FieldError>
              </Field>
            </SettingsSectionCard>
          ) : null}
          <SettingsSectionCard
            contentClassName="space-y-4"
            headingId="connection-heading"
            headingLevel="h3"
            shadow="hair"
            stock="card"
            title="Connection"
          >
            <Field invalid={Boolean(fieldErrors.baseUrl)}>
              <FieldLabel htmlFor={`${providerId}-base-url`}>Base URL</FieldLabel>
              <Input
                aria-describedby={fieldErrors.baseUrl ? `${providerId}-base-url-error` : undefined}
                aria-invalid={fieldErrors.baseUrl ? true : undefined}
                className="font-mono"
                id={`${providerId}-base-url`}
                onBlur={() => {
                  if (customProvider) saveCustomProvider()
                  else void flushLibrary().catch(() => undefined)
                }}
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
                value={fieldText.baseUrl ?? customProvider?.baseUrl ?? configuration.baseUrl}
              />
              <FieldError id={`${providerId}-base-url-error`}>{fieldErrors.baseUrl}</FieldError>
            </Field>
            {customProvider ? (
              <Field>
                <FieldLabel htmlFor={`${providerId}-api-key`}>API Key (Optional)</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    className="font-mono"
                    id={`${providerId}-api-key`}
                    onBlur={() => saveCustomProvider()}
                    onChange={(event) => {
                      setFieldText((current) => ({ ...current, apiKey: event.target.value }))
                      editCustomProvider({ apiKey: event.target.value.trim() || undefined })
                    }}
                    type={isApiKeyVisible ? 'text' : 'password'}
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
              </Field>
            ) : null}
          </SettingsSectionCard>
          {customProvider ? (
            <SettingsSectionCard
              contentClassName="space-y-4"
              headingId="custom-connection-heading"
              headingLevel="h3"
              shadow="hair"
              stock="card"
              title="Custom connection settings"
            >
              <fieldset aria-label="API format" className="space-y-1.5">
                <legend className="text-sm font-medium text-foreground">API format</legend>
                <GlidingRadioSelect
                  aria-label="API format"
                  onValueChange={(apiFormat) => saveCustomProvider({ apiFormat })}
                  options={customProviderApiFormats}
                  value={customProvider.apiFormat}
                />
              </fieldset>
              <Field>
                <FieldLabel htmlFor={`${providerId}-headers`}>Custom headers (JSON)</FieldLabel>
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
              </Field>
            </SettingsSectionCard>
          ) : null}
          <ProviderModelsSection
            isCustomProvider={Boolean(customProvider)}
            onFetchStart={() => {
              setStatus(null)
              setTestState('idle')
            }}
            onModelsFetched={() => setHasFetchedModels(true)}
            onStatusChange={setStatus}
            providerConfiguration={providerConfiguration}
            providerId={providerId}
            providerLabel={providerLabel}
          />
        </div>
      </div>
    </Card>
  )
}

export { ProvidersSection }
