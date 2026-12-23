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
  RadioSelect,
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
  CustomProviderUpdateSchema,
  type ModelProvider,
  ProviderBaseUrlSchema,
  type ProviderConfiguration,
  ProviderHeadersSchema,
  type ProviderSecretHeader,
  ProviderSecretHeaderSchema,
  toBuiltinOllamaConfiguration,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import type { ProviderTestResult } from '@shared/ipc/schemas/providers'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  CircleXIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  PlusIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsDetails,
  SettingsSectionCard
} from '../settings-shell'
import { ProviderIconPicker, customProviderApiFormats } from './custom-provider-dialog'
import { GlidingRadioSelect } from './gliding-radio-select'
import { ProviderModelsSection } from './provider-models-section'
import { ProviderTestMenu, type ProviderTestState } from './provider-test-menu'

type ApiKeySource = 'manual' | 'secret'

const API_KEY_SOURCE_OPTIONS: readonly SegmentedOption<ApiKeySource>[] = [
  { value: 'manual', label: 'Manual key' },
  { value: 'secret', label: 'Saved secret' }
]

const SECRET_PREFIX_OPTIONS: readonly { value: ProviderSecretHeader['prefix']; label: string }[] = [
  { value: '', label: 'Raw value' },
  { value: 'Bearer ', label: 'Bearer' },
  { value: 'Basic ', label: 'Basic' }
]

type ProviderStatus = {
  kind: 'error' | 'success'
  message: string
  metrics?: ProviderTestResult
} | null

function formatDuration(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)} s` : `${Math.round(ms)} ms`
}

function SecretHeadersEditor({
  secretHeaders,
  secrets,
  onChange,
  onManageSecrets
}: {
  secretHeaders: readonly ProviderSecretHeader[]
  secrets: readonly SecretEntry[]
  onChange: (next: ProviderSecretHeader[]) => void
  onManageSecrets?: () => void
}): React.JSX.Element {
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
    const parsed = ProviderSecretHeaderSchema.safeParse({
      name: headerName.trim(),
      secretId,
      prefix
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Enter a header name and select a saved secret.')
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
        <div>
          <p className="text-xs font-medium text-text-primary">Secret headers</p>
          <p className="text-[11px] leading-relaxed text-text-tertiary">
            Inject credentials from your Secrets vault into request headers without storing raw
            tokens in provider config.
          </p>
        </div>
        {onManageSecrets ? (
          <Button ink={false} onClick={onManageSecrets} size="xs" type="button" variant="ghost">
            Manage secrets
            <ArrowRightIcon className="size-3" />
          </Button>
        ) : null}
      </div>

      {secretHeaders.length > 0 ? (
        <div className="space-y-1.5">
          {secretHeaders.map((item) => {
            const secretName = secretById.get(item.secretId)
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-hairline bg-surface-primary px-2.5 py-1.5 text-xs"
                key={item.name}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <code className="font-mono text-text-primary">{item.name}</code>
                  {item.prefix ? (
                    <Badge ink={false} size="sm" variant="secondary">
                      {item.prefix.trim()}
                    </Badge>
                  ) : null}
                  {secretName ? (
                    <Badge ink={false} size="sm" variant="outline">
                      <KeyRoundIcon aria-hidden="true" className="size-2.5" />
                      {secretName}
                    </Badge>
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
          Add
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

function ProvidersSection({
  onCustomProviderRemoved,
  onProviderReorder,
  providerId
}: {
  onCustomProviderRemoved: (providerId: ModelProvider) => void
  onProviderReorder: () => void
  providerId: ModelProvider
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const { flushLibrary, removeCustomProvider, updateConfiguration, updateCustomProvider } =
    useProviderLibraryActions()
  const { library, saveError } = useProviderLibraryState()
  const [isApiKeyVisible, setIsApiKeyVisible] = React.useState(false)
  const [hasFetchedModels, setHasFetchedModels] = React.useState(false)
  const [isTestingModel, setIsTestingModel] = React.useState(false)
  const [testState, setTestState] = React.useState<ProviderTestState>('idle')
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [headersDraft, setHeadersDraft] = React.useState<{
    providerId: ModelProvider
    value: string
  } | null>(null)
  const [fieldText, setFieldText] = React.useState<
    Partial<Pick<CustomProvider, 'name' | 'baseUrl' | 'apiKey'>>
  >({})
  const [fieldErrors, setFieldErrors] = React.useState<{
    baseUrl?: string
    name?: string
    headers?: string
  }>({})
  const [status, setStatus] = React.useState<ProviderStatus>(null)
  const [preferredKeyMode, setPreferredKeyMode] = React.useState<ApiKeySource | null>(null)

  React.useEffect(() => {
    let active = true
    if (!window.api?.secrets?.manage) return
    void window.api.secrets
      .manage({ action: 'list' })
      .then((result) => {
        if (active) setSecrets(result.entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [providerId])

  const customProvider = library.customProviders.find(({ id }) => id === providerId)
  const providerLabel = customProvider?.name ?? 'Ollama'
  const configuration = library.configurations[providerId] ?? {
    apiKey: '',
    baseUrl: 'http://localhost:11434',
    enabled: false,
    headers: {}
  }
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = hasFetchedModels || models.length > 0

  const activeHeaders = customProvider ? customProvider.headers : (configuration.headers ?? {})
  const activeSecretHeaders = customProvider
    ? (customProvider.secretHeaders ?? [])
    : (configuration.secretHeaders ?? [])

  const headersText =
    headersDraft?.providerId === providerId
      ? headersDraft.value
      : Object.keys(activeHeaders).length === 0
        ? ''
        : JSON.stringify(activeHeaders, null, 2)

  const headerCustomizedCount = Object.keys(activeHeaders).length + activeSecretHeaders.length

  const providerConfiguration: ProviderConfiguration = customProvider
    ? toCustomProviderConfiguration(customProvider)
    : toBuiltinOllamaConfiguration(configuration)

  const apiKeySecretId = customProvider?.apiKeySecretId
  const keyMode: ApiKeySource = preferredKeyMode ?? (apiKeySecretId ? 'secret' : 'manual')

  const secretOptions = [
    { value: '', label: secrets.length ? 'Choose a saved secret…' : 'No saved secrets yet' },
    ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
  ]
  if (apiKeySecretId && !secrets.some((entry) => entry.id === apiKeySecretId)) {
    secretOptions.push({
      value: apiKeySecretId,
      label: 'Deleted secret (select another)'
    })
  }

  const missingBoundSecret = Boolean(
    apiKeySecretId && secrets.length > 0 && !secrets.some((entry) => entry.id === apiKeySecretId)
  )

  const testModel = async (modelId: string): Promise<void> => {
    setIsTestingModel(true)
    setStatus(null)
    setTestState('testing')

    try {
      const parameters = models.find((model) => model.modelId === modelId)?.parameters
      const metrics = await window.api.providers.testModel({
        configuration: providerConfiguration,
        modelId,
        parameters
      })
      setStatus({ kind: 'success', message: `${modelId} is ready to use.`, metrics })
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
    const parsed = CustomProviderUpdateSchema.safeParse(updates)
    if (parsed.success) {
      updateCustomProvider(providerId, parsed.data)
      return true
    }
    return false
  }

  const updateCustomName = (nextName: string): void => {
    setFieldText((current) => ({ ...current, name: nextName }))
    const parsed = CustomProviderUpdateSchema.safeParse({ name: nextName })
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

  const updateBaseUrl = (nextBaseUrl: string): void => {
    setFieldText((current) => ({ ...current, baseUrl: nextBaseUrl }))
    const parsed = ProviderBaseUrlSchema.safeParse(nextBaseUrl)
    if (parsed.success) {
      setFieldErrors((current) => ({ ...current, baseUrl: undefined }))
      if (customProvider) {
        updateCustomProvider(providerId, { baseUrl: parsed.data })
      } else {
        updateConfiguration(providerId, { ...configuration, baseUrl: parsed.data })
      }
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

  const applyHeaders = (nextHeaders: Record<string, string>, flush = false): void => {
    if (customProvider) {
      editCustomProvider({ headers: nextHeaders })
      if (flush) void flushLibrary().catch(() => undefined)
    } else {
      updateConfiguration(providerId, { ...configuration, headers: nextHeaders })
      if (flush) void flushLibrary().catch(() => undefined)
    }
  }

  const applySecretHeaders = (nextSecretHeaders: ProviderSecretHeader[]): void => {
    if (customProvider) {
      saveCustomProvider({
        secretHeaders: nextSecretHeaders.length ? nextSecretHeaders : undefined
      })
    } else {
      updateConfiguration(providerId, {
        ...configuration,
        secretHeaders: nextSecretHeaders.length ? nextSecretHeaders : undefined
      })
      void flushLibrary().catch(() => undefined)
    }
  }

  const switchKeyMode = (nextMode: ApiKeySource): void => {
    setPreferredKeyMode(nextMode)
    if (!customProvider) return
    if (nextMode === 'secret') {
      setFieldText((current) => ({ ...current, apiKey: '' }))
      saveCustomProvider({ apiKey: undefined })
    } else {
      saveCustomProvider({ apiKeySecretId: undefined })
    }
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
                <div className="mt-3 flex flex-wrap items-center gap-1.5" role="status">
                  {status.kind === 'success' ? (
                    <>
                      <Badge ink={false} size="default" variant="success">
                        <CheckCircle2Icon aria-hidden="true" />
                        {status.message}
                      </Badge>
                      {status.metrics ? (
                        <>
                          <Badge
                            className="font-mono text-[11px] tabular-nums"
                            ink={false}
                            size="sm"
                            variant="secondary"
                          >
                            {formatDuration(status.metrics.durationMs)}
                          </Badge>
                          {status.metrics.timeToFirstTokenMs !== undefined ? (
                            <Badge
                              className="font-mono text-[11px] tabular-nums"
                              ink={false}
                              size="sm"
                              variant="outline"
                            >
                              TTFT {formatDuration(status.metrics.timeToFirstTokenMs)}
                            </Badge>
                          ) : null}
                          {status.metrics.tokensPerSecond !== undefined ? (
                            <Badge
                              className="font-mono text-[11px] tabular-nums"
                              ink={false}
                              size="sm"
                              variant="outline"
                            >
                              {status.metrics.tokensPerSecond.toFixed(1)} tok/s
                            </Badge>
                          ) : null}
                        </>
                      ) : null}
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
            contentClassName="overflow-hidden rounded-xl"
            padded={false}
            aria-label="Connection"
          >
            <div className="space-y-3 p-4">
              {customProvider ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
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
                  <fieldset aria-label="Provider icon" className="space-y-1.5">
                    <legend className="text-sm font-medium text-foreground">Icon</legend>
                    <ProviderIconPicker
                      onValueChange={(icon) => saveCustomProvider({ icon })}
                      value={customProvider.icon}
                    />
                  </fieldset>
                </div>
              ) : null}
              <Field invalid={Boolean(fieldErrors.baseUrl)}>
                <FieldLabel htmlFor={`${providerId}-base-url`}>Base URL</FieldLabel>
                <Input
                  aria-describedby={
                    fieldErrors.baseUrl ? `${providerId}-base-url-error` : undefined
                  }
                  aria-invalid={fieldErrors.baseUrl ? true : undefined}
                  className="font-mono"
                  id={`${providerId}-base-url`}
                  ink={false}
                  onBlur={() => {
                    if (fieldErrors.baseUrl) return
                    if (customProvider) saveCustomProvider()
                    else void flushLibrary().catch(() => undefined)
                  }}
                  onChange={(event) => updateBaseUrl(event.target.value)}
                  value={fieldText.baseUrl ?? customProvider?.baseUrl ?? configuration.baseUrl}
                />
                <FieldError id={`${providerId}-base-url-error`} ink={false}>
                  {fieldErrors.baseUrl}
                </FieldError>
              </Field>
              {customProvider ? (
                <>
                  <Field>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <FieldLabel htmlFor={`${providerId}-api-key`}>API Key (Optional)</FieldLabel>
                      <SettingsSegmentedControl
                        aria-label="API key source"
                        onValueChange={switchKeyMode}
                        options={API_KEY_SOURCE_OPTIONS}
                        value={keyMode}
                      />
                    </div>
                    {keyMode === 'manual' ? (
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
                            editCustomProvider({
                              apiKey: event.target.value.trim() || undefined,
                              apiKeySecretId: undefined
                            })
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
                    ) : (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <RadioSelect
                            aria-label="Saved API key secret"
                            className="min-w-0 flex-1 justify-between [&_span]:truncate"
                            disabled={secrets.length === 0 && !customProvider.apiKeySecretId}
                            ink={false}
                            onValueChange={(nextId) => {
                              saveCustomProvider({
                                apiKey: undefined,
                                apiKeySecretId: nextId || undefined
                              })
                            }}
                            options={secretOptions}
                            value={customProvider.apiKeySecretId ?? ''}
                          />
                          {navigate ? (
                            <Button
                              ink={false}
                              onClick={() => navigate('secrets')}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              Manage secrets
                              <ArrowRightIcon className="size-3.5" />
                            </Button>
                          ) : null}
                        </div>
                        {missingBoundSecret ? (
                          <SettingsAlert role="note" variant="warning">
                            The previously bound secret was deleted. Choose another secret or switch
                            back to a manual key.
                          </SettingsAlert>
                        ) : null}
                      </div>
                    )}
                  </Field>
                  <fieldset aria-label="API format" className="space-y-1.5">
                    <legend className="text-sm font-medium text-foreground">API format</legend>
                    <GlidingRadioSelect
                      aria-label="API format"
                      onValueChange={(apiFormat) => saveCustomProvider({ apiFormat })}
                      options={customProviderApiFormats}
                      value={customProvider.apiFormat}
                    />
                  </fieldset>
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
            </div>

            <SettingsAdvancedDisclosure
              contentClassName="space-y-3 divide-y-0 p-4"
              customizedCount={headerCustomizedCount}
              onReset={() => {
                setHeadersDraft(null)
                setFieldErrors((current) => ({ ...current, headers: undefined }))
                applyHeaders({}, false)
                applySecretHeaders([])
              }}
              resetLabel="Clear headers"
              summary="Optional"
              title="Custom headers & secrets"
            >
              <Field invalid={Boolean(fieldErrors.headers)}>
                <FieldLabel htmlFor={`${providerId}-headers`}>Custom headers (JSON)</FieldLabel>
                <Textarea
                  aria-invalid={Boolean(fieldErrors.headers) || undefined}
                  className="min-h-24 font-mono text-xs"
                  id={`${providerId}-headers`}
                  ink={false}
                  onBlur={() => {
                    try {
                      const nextHeaders = headersText.trim()
                        ? ProviderHeadersSchema.parse(JSON.parse(headersText))
                        : {}
                      setFieldErrors((current) => ({ ...current, headers: undefined }))
                      applyHeaders(nextHeaders, true)
                    } catch {
                      setFieldErrors((current) => ({
                        ...current,
                        headers: 'Custom headers must be valid JSON mapping strings to strings.'
                      }))
                    }
                  }}
                  onChange={(event) => {
                    setHeadersDraft({ providerId, value: event.target.value })
                    try {
                      const nextHeaders = event.target.value.trim()
                        ? ProviderHeadersSchema.parse(JSON.parse(event.target.value))
                        : {}
                      setFieldErrors((current) => ({ ...current, headers: undefined }))
                      applyHeaders(nextHeaders, false)
                    } catch {
                      // Keep invalid JSON local until corrected or blurred.
                    }
                  }}
                  placeholder={'{\n  "User-Agent": "Mico"\n}'}
                  spellCheck={false}
                  value={headersText}
                />
                <FieldError ink={false}>{fieldErrors.headers}</FieldError>
              </Field>
              <SecretHeadersEditor
                onChange={applySecretHeaders}
                onManageSecrets={navigate ? () => navigate('secrets') : undefined}
                secretHeaders={activeSecretHeaders}
                secrets={secrets}
              />
            </SettingsAdvancedDisclosure>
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
