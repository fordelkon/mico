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
  Badge,
  Button,
  Field,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Textarea,
  Toggle
} from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import {
  type CustomProvider,
  CustomProviderSchema,
  type ModelProvider,
  ProviderBaseUrlSchema,
  type ProviderConfiguration,
  ProviderHeadersSchema,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import { CheckCircle2Icon, CircleXIcon, EyeIcon, EyeOffIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsDetails, SettingsSectionCard } from '../settings-shell'
import { customProviderApiFormats } from './custom-provider-dialog'
import { GlidingRadioSelect } from './gliding-radio-select'
import { ProviderModelsSection } from './provider-models-section'
import { ProviderTestMenu, type ProviderTestState } from './provider-test-menu'

const CustomProviderUpdatesSchema = CustomProviderSchema.omit({ id: true }).partial()

function ProvidersSection({
  onCustomProviderRemoved,
  onProviderReorder,
  providerId
}: {
  onCustomProviderRemoved: (providerId: ModelProvider) => void
  onProviderReorder: () => void
  providerId: ModelProvider
}): React.JSX.Element {
  const { flushLibrary, removeCustomProvider, updateConfiguration, updateCustomProvider } =
    useProviderLibraryActions()
  const { library, saveError } = useProviderLibraryState()
  const [isApiKeyVisible, setIsApiKeyVisible] = React.useState(false)
  const [hasFetchedModels, setHasFetchedModels] = React.useState(false)
  const [isTestingModel, setIsTestingModel] = React.useState(false)
  const [testState, setTestState] = React.useState<ProviderTestState>('idle')
  const [customProviderHeadersDraft, setCustomProviderHeadersDraft] = React.useState<{
    providerId: ModelProvider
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
  const providerConfiguration: ProviderConfiguration = customProviderConfiguration ?? {
    provider: builtInProviderId,
    baseUrl: configuration.baseUrl
  }
  const testModel = async (modelId: string): Promise<void> => {
    setIsTestingModel(true)
    setStatus(null)
    setTestState('testing')

    try {
      const parameters = models.find((model) => model.modelId === modelId)?.parameters
      await window.api.providers.testModel({
        configuration: providerConfiguration,
        modelId,
        parameters
      })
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
    const parsed = CustomProviderUpdatesSchema.safeParse(updates)
    if (parsed.success) {
      updateCustomProvider(providerId, parsed.data)
      return true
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
    const parsed = ProviderBaseUrlSchema.safeParse(nextBaseUrl)
    if (parsed.success) {
      setFieldErrors((current) => ({ ...current, baseUrl: undefined }))
      updateCustomProvider(providerId, { baseUrl: parsed.data })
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
    <section aria-label="Provider configuration" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-6 py-5 sm:px-8">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-border-hairline bg-surface-well text-text-secondary"
            >
              <ProviderIcon
                className="size-5 rounded-sm"
                customIcon={customProvider?.icon}
                providerId={providerId}
              />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="truncate font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary">
                {providerLabel}
              </h2>
              <p className="mt-1 text-xs text-text-tertiary">
                {models.filter((model) => model.enabled).length} of {models.length}{' '}
                {models.length === 1 ? 'model' : 'models'} enabled
              </p>
              {status ? (
                <div className="mt-3 flex flex-wrap items-center gap-2" role="status">
                  {status.kind === 'success' ? (
                    <Badge ink={false} size="default" variant="success">
                      <CheckCircle2Icon aria-hidden="true" />
                      {status.message}
                    </Badge>
                  ) : (
                    <Badge ink={false} size="default" variant="destructive">
                      <CircleXIcon aria-hidden="true" />
                      {status.message}
                    </Badge>
                  )}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex h-9 shrink-0 items-center gap-2.5">
            {customProvider ? (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    aria-label={`Delete ${providerLabel}`}
                    className="rounded-lg text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-danger-surface hover:text-danger active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                    ink={false}
                    size="icon-sm"
                    title={`Delete ${providerLabel}`}
                    type="button"
                    variant="ghost"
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
                    <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      ink={false}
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
              ink={false}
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
                ink={false}
                onClick={() => saveCustomProvider()}
                size="sm"
                type="button"
                variant="outline"
              >
                Retry saving
              </Button>
            }
            className="mt-5"
            variant="destructive"
          >
            {saveError}
          </SettingsAlert>
        ) : null}
        <div className="mt-5 space-y-6">
          <SettingsSectionCard
            contentClassName="space-y-3 p-4"
            padded={false}
            aria-label="Connection"
          >
            {customProvider ? (
              <Field invalid={Boolean(fieldErrors.name)}>
                <FieldLabel htmlFor={`${providerId}-name`}>Provider name</FieldLabel>
                <Input
                  aria-describedby={fieldErrors.name ? `${providerId}-name-error` : undefined}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  id={`${providerId}-name`}
                  ink={false}
                  onBlur={() => saveCustomProvider()}
                  onChange={(event) => updateCustomName(event.target.value)}
                  value={fieldText.name ?? customProvider.name}
                />
                <FieldError id={`${providerId}-name-error`} ink={false}>
                  {fieldErrors.name}
                </FieldError>
              </Field>
            ) : null}
            <Field invalid={Boolean(fieldErrors.baseUrl)}>
              <FieldLabel htmlFor={`${providerId}-base-url`}>Base URL</FieldLabel>
              <Input
                aria-describedby={fieldErrors.baseUrl ? `${providerId}-base-url-error` : undefined}
                aria-invalid={fieldErrors.baseUrl ? true : undefined}
                className="font-mono"
                id={`${providerId}-base-url`}
                ink={false}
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
              <FieldError id={`${providerId}-base-url-error`} ink={false}>
                {fieldErrors.baseUrl}
              </FieldError>
            </Field>
            {customProvider ? (
              <Field>
                <FieldLabel htmlFor={`${providerId}-api-key`}>API Key (Optional)</FieldLabel>
                <InputGroup
                  className="border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupInput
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
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label={isApiKeyVisible ? 'Hide API key' : 'Show API key'}
                      aria-pressed={isApiKeyVisible}
                      ink={false}
                      onClick={() => setIsApiKeyVisible((visible) => !visible)}
                      size="icon-xs"
                    >
                      {isApiKeyVisible ? (
                        <EyeOffIcon aria-hidden="true" />
                      ) : (
                        <EyeIcon aria-hidden="true" />
                      )}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </Field>
            ) : null}
            {customProvider ? (
              <>
                <fieldset aria-label="API format" className="space-y-1.5">
                  <legend className="text-sm font-medium text-foreground">API format</legend>
                  <GlidingRadioSelect
                    aria-label="API format"
                    onValueChange={(apiFormat) => saveCustomProvider({ apiFormat })}
                    options={customProviderApiFormats}
                    value={customProvider.apiFormat}
                  />
                </fieldset>
                <SettingsDetails
                  title="Custom headers"
                  summary={Object.keys(customProvider.headers).length || 'Optional'}
                >
                  <Field>
                    <FieldLabel htmlFor={`${providerId}-headers`}>Custom headers (JSON)</FieldLabel>
                    <Textarea
                      className="min-h-24 font-mono"
                      id={`${providerId}-headers`}
                      ink={false}
                      onBlur={() => {
                        try {
                          saveCustomProvider({
                            headers: customProviderHeaders.trim()
                              ? ProviderHeadersSchema.parse(JSON.parse(customProviderHeaders))
                              : {}
                          })
                        } catch {
                          setStatus({
                            kind: 'error',
                            message: 'Custom headers must be valid JSON.'
                          })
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
                </SettingsDetails>
              </>
            ) : (
              <SettingsDetails title="Set up Ollama">
                <div className="space-y-2 text-xs leading-relaxed text-text-secondary">
                  <p>
                    <a
                      className="font-medium text-brand underline underline-offset-4"
                      href="https://ollama.com/download"
                      rel="noreferrer"
                      target="_blank"
                    >
                      Install Ollama
                    </a>{' '}
                    and start it locally with{' '}
                    <code className="rounded bg-inline-code px-1.5 py-0.5 font-mono text-[11px]">
                      ollama serve
                    </code>
                    .
                  </p>
                  <p>
                    Download a model with{' '}
                    <code className="rounded bg-inline-code px-1.5 py-0.5 font-mono text-[11px]">
                      ollama pull llama3.2
                    </code>
                    , then select Fetch below.
                  </p>
                </div>
              </SettingsDetails>
            )}
          </SettingsSectionCard>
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
    </section>
  )
}

export { ProvidersSection }
