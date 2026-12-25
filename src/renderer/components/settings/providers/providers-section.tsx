import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Field,
  FieldError,
  FieldLabel,
  IconTooltipButton,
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
import { type SecretEntry, SecretNameSchema, SecretValueSchema } from '@shared/ipc/schemas/secrets'
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  PlusIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { useSettingsNavigation } from '../settings-main'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsHelpTip,
  SettingsSectionCard
} from '../settings-shell'
import {
  apiFormatHints,
  customProviderApiFormats,
  ProviderIconPicker
} from './custom-provider-dialog'
import {
  findProviderApiKeyLink,
  resolveProviderEndpointPreview,
  suggestSecretName
} from './provider-endpoint'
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

function ProvidersSection({
  onCustomProviderRemoved,
  providerId
}: {
  onCustomProviderRemoved: (providerId: ModelProvider) => void
  providerId: ModelProvider
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const { flushLibrary, removeCustomProvider, updateConfiguration, updateCustomProvider } =
    useProviderLibraryActions()
  const { library, saveError } = useProviderLibraryState()
  const [isApiKeyVisible, setIsApiKeyVisible] = React.useState(false)
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = React.useState(false)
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
  const [isCreatingSecret, setIsCreatingSecret] = React.useState(false)
  const [newSecretName, setNewSecretName] = React.useState('')
  const [newSecretValue, setNewSecretValue] = React.useState('')
  const [newSecretError, setNewSecretError] = React.useState<string | null>(null)
  const [savingSecret, setSavingSecret] = React.useState(false)

  React.useEffect(() => {
    let active = true
    const secretsApi = window.api?.secrets
    if (!secretsApi) return
    void secretsApi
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
    enabled: false
  }
  const models = library.models.filter((model) => model.providerId === providerId)
  const hasModels = models.length > 0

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

  const { baseUrl, headers, secretHeaders } = configuration
  const providerConfiguration = React.useMemo<ProviderConfiguration>(
    () =>
      customProvider
        ? toCustomProviderConfiguration(customProvider)
        : toBuiltinOllamaConfiguration({ baseUrl, headers, secretHeaders }),
    [customProvider, baseUrl, headers, secretHeaders]
  )
  const testRevision = React.useRef(0)
  const [previousConfiguration, setPreviousConfiguration] = React.useState(providerConfiguration)
  if (previousConfiguration !== providerConfiguration) {
    setPreviousConfiguration(providerConfiguration)
    setStatus(null)
    setIsTestingModel(false)
    setTestState('idle')
  }
  React.useLayoutEffect(() => {
    return () => {
      testRevision.current += 1
    }
  }, [providerConfiguration])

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

  const displayedBaseUrl = fieldText.baseUrl ?? customProvider?.baseUrl ?? configuration.baseUrl
  const endpointPreview = !fieldErrors.baseUrl
    ? resolveProviderEndpointPreview(providerConfiguration.provider, displayedBaseUrl)
    : null
  const apiKeyLink = customProvider
    ? findProviderApiKeyLink(displayedBaseUrl, customProvider.icon)
    : null

  const openInlineNewSecret = (): void => {
    setNewSecretName(suggestSecretName(providerLabel))
    setNewSecretValue('')
    setNewSecretError(null)
    setIsCreatingSecret(true)
  }

  const createInlineSecret = async (): Promise<void> => {
    const secretsApi = window.api?.secrets
    if (savingSecret || !secretsApi) return
    const nameResult = SecretNameSchema.safeParse(newSecretName)
    if (!nameResult.success) {
      setNewSecretError(nameResult.error.issues[0]?.message ?? 'Enter a valid secret name.')
      return
    }
    const valueResult = SecretValueSchema.safeParse(newSecretValue)
    if (!valueResult.success) {
      setNewSecretError(valueResult.error.issues[0]?.message ?? 'Enter a secret value.')
      return
    }
    setSavingSecret(true)
    setNewSecretError(null)
    try {
      const result = await secretsApi.manage({
        action: 'save',
        name: nameResult.data,
        description: '',
        value: valueResult.data
      })
      setSecrets(result.entries)
      const created = result.entries.find((entry) => entry.name === nameResult.data)
      if (created && customProvider) {
        saveCustomProvider({ apiKey: undefined, apiKeySecretId: created.id })
      }
      setIsCreatingSecret(false)
      setNewSecretName('')
      setNewSecretValue('')
    } catch (error) {
      setNewSecretError(cleanIpcMessage(error, 'Could not save secret.'))
    } finally {
      setSavingSecret(false)
    }
  }

  const testModel = async (modelId: string): Promise<void> => {
    const revision = ++testRevision.current
    setIsTestingModel(true)
    setStatus(null)
    setTestState('testing')

    try {
      const targetModel = models.find((model) => model.modelId === modelId)
      const metrics = await window.api.providers.testModel({
        configuration: providerConfiguration,
        modelId,
        parameters: targetModel?.parameters,
        capabilities: targetModel?.capabilities
      })
      if (revision !== testRevision.current) return
      setStatus({ kind: 'success', message: `${modelId} ready`, metrics })
      setTestState('success')
    } catch (error) {
      if (revision !== testRevision.current) return
      setStatus({
        kind: 'error',
        message: cleanIpcMessage(error, 'The provider returned an unknown error.')
      })
      setTestState('error')
    } finally {
      if (revision === testRevision.current) setIsTestingModel(false)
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
    if (updates.apiFormat === 'anthropic-compatible') {
      const incompatible = models.find((model) => (model.parameters?.temperature ?? 0) > 1)
      if (incompatible) {
        setStatus({
          kind: 'error',
          message: `Lower the temperature for ${incompatible.name} to 1 or less before switching to Anthropic Messages.`
        })
        return
      }
    }
    if (updates.apiFormat) setStatus(null)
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
        secretHeaders: nextSecretHeaders
      })
      void flushLibrary().catch(() => undefined)
    }
  }

  const switchKeyMode = (nextMode: ApiKeySource): void => {
    setPreferredKeyMode(nextMode)
    setIsApiKeyVisible(false)
    setFieldText((current) => ({ ...current, apiKey: undefined }))
  }

  return (
    <section aria-label="Provider configuration" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-6 py-5 sm:px-8">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <ProviderIcon
              className="size-6 shrink-0 rounded-md"
              customIcon={customProvider?.icon}
              providerId={providerId}
            />
            <h2 className="min-w-0 truncate font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary">
              {providerLabel}
            </h2>
          </div>
          <div className="flex h-9 shrink-0 items-center gap-2.5">
            {customProvider ? (
              <>
                <IconTooltipButton
                  className="rounded-lg text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-danger-surface hover:text-danger active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                  icon={<Trash2Icon aria-hidden="true" />}
                  ink={false}
                  label={`Delete ${providerLabel}`}
                  onClick={() => setIsDeleteDialogOpen(true)}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                />
                <AlertDialog onOpenChange={setIsDeleteDialogOpen} open={isDeleteDialogOpen}>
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
              </>
            ) : null}
            {Boolean(
              (fieldText.baseUrl ?? customProvider?.baseUrl ?? configuration.baseUrl).trim()
            ) && !fieldErrors.baseUrl ? (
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
                updateConfiguration(providerId, { ...configuration, enabled })
              }}
            />
          </div>
        </header>
        {status?.kind === 'success' ? (
          <div
            className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums"
            role="status"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-success">
              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
              {status.message}
            </span>
            {status.metrics ? (
              <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5 text-text-tertiary">
                <span>{formatDuration(status.metrics.durationMs)}</span>
                {status.metrics.timeToFirstTokenMs !== undefined ? (
                  <span>{formatDuration(status.metrics.timeToFirstTokenMs)} first token</span>
                ) : null}
                {status.metrics.tokensPerSecond !== undefined ? (
                  <span>{status.metrics.tokensPerSecond.toFixed(1)} tokens/sec</span>
                ) : null}
              </span>
            ) : null}
          </div>
        ) : status?.kind === 'error' ? (
          <SettingsAlert className="mt-4" variant="destructive">
            {status.message}
          </SettingsAlert>
        ) : null}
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
        <div className="mt-5 space-y-7">
          <SettingsSectionCard
            anchorId="settings-providers-connection"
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
                {endpointPreview ? (
                  <p
                    className="truncate font-mono text-[11px] text-text-tertiary"
                    title={endpointPreview}
                  >
                    Resolved endpoint: {endpointPreview}
                  </p>
                ) : null}
              </Field>
              {customProvider ? (
                <>
                  <Field>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <FieldLabel htmlFor={`${providerId}-api-key`}>API key (optional)</FieldLabel>
                      <SettingsSegmentedControl
                        aria-label="API key source"
                        onValueChange={switchKeyMode}
                        options={API_KEY_SOURCE_OPTIONS}
                        value={keyMode}
                      />
                    </div>
                    {keyMode === 'manual' && apiKeySecretId ? (
                      <p className="text-xs text-text-secondary">
                        Your saved secret remains active until you enter a manual key.
                      </p>
                    ) : keyMode === 'secret' && customProvider.apiKey ? (
                      <p className="text-xs text-text-secondary">
                        Your manual key remains active until you select a saved secret.
                      </p>
                    ) : null}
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
                          {window.api?.secrets ? (
                            <Button
                              ink={false}
                              onClick={() => {
                                if (isCreatingSecret) setIsCreatingSecret(false)
                                else openInlineNewSecret()
                              }}
                              size="sm"
                              type="button"
                              variant="outline"
                            >
                              <PlusIcon aria-hidden="true" className="size-3.5" />
                              New secret
                            </Button>
                          ) : null}
                          {navigate ? (
                            <Button
                              ink={false}
                              onClick={() => navigate('secrets')}
                              size="sm"
                              type="button"
                              variant="ghost"
                            >
                              Manage secrets
                              <ArrowRightIcon className="size-3.5" />
                            </Button>
                          ) : null}
                        </div>
                        {isCreatingSecret ? (
                          <div className="space-y-2.5 rounded-lg border border-border-subtle bg-surface-well p-3">
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <Input
                                aria-label="New secret name"
                                className="h-8 font-mono text-xs"
                                disabled={savingSecret}
                                ink={false}
                                onChange={(event) => {
                                  setNewSecretName(event.target.value)
                                  setNewSecretError(null)
                                }}
                                placeholder="OPENAI_API_KEY"
                                value={newSecretName}
                              />
                              <Input
                                aria-label="New secret value"
                                autoComplete="off"
                                className="h-8 font-mono text-xs"
                                disabled={savingSecret}
                                ink={false}
                                onChange={(event) => {
                                  setNewSecretValue(event.target.value)
                                  setNewSecretError(null)
                                }}
                                placeholder="Paste API key value"
                                type="password"
                                value={newSecretValue}
                              />
                            </div>
                            {newSecretError ? (
                              <p className="text-xs text-danger" role="alert">
                                {newSecretError}
                              </p>
                            ) : null}
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                disabled={savingSecret}
                                ink={false}
                                onClick={() => setIsCreatingSecret(false)}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                Cancel
                              </Button>
                              <Button
                                disabled={savingSecret || !newSecretName.trim() || !newSecretValue}
                                ink={false}
                                onClick={() => void createInlineSecret()}
                                size="xs"
                                type="button"
                                variant="default"
                              >
                                {savingSecret ? 'Saving…' : 'Save secret'}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {missingBoundSecret ? (
                          <SettingsAlert role="note" variant="warning">
                            The previously bound secret was deleted. Choose another secret or switch
                            back to a manual key.
                          </SettingsAlert>
                        ) : null}
                      </div>
                    )}
                    {apiKeyLink ? (
                      <p className="text-xs text-text-tertiary">
                        Get API key from{' '}
                        <a
                          className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
                          href={apiKeyLink.url}
                          rel="noreferrer"
                          target="_blank"
                        >
                          <span>{apiKeyLink.label}</span>
                          <ExternalLinkIcon aria-hidden="true" className="size-3" />
                        </a>
                      </p>
                    ) : null}
                  </Field>
                  <fieldset aria-label="API format" className="space-y-1.5">
                    <legend className="text-sm font-medium text-foreground">API format</legend>
                    <RadioSelect
                      align="start"
                      aria-label="API format"
                      ink={false}
                      onValueChange={(apiFormat) => saveCustomProvider({ apiFormat })}
                      options={customProviderApiFormats}
                      value={customProvider.apiFormat}
                    />
                    <p className="text-[12px] leading-[1.45] text-text-tertiary">
                      {apiFormatHints[customProvider.apiFormat]}
                    </p>
                  </fieldset>
                </>
              ) : null}
            </div>

            <div className="border-t border-border-hairline">
              <SettingsAdvancedDisclosure
                contentClassName="space-y-3 p-4"
                customizedCount={headerCustomizedCount}
                onReset={() => {
                  setHeadersDraft(null)
                  setFieldErrors((current) => ({ ...current, headers: undefined }))
                  if (customProvider) saveCustomProvider({ headers: {}, secretHeaders: undefined })
                  else {
                    updateConfiguration(providerId, {
                      ...configuration,
                      headers: {},
                      secretHeaders: []
                    })
                    void flushLibrary().catch(() => undefined)
                  }
                }}
                resetLabel="Clear headers"
                title="Custom headers & secrets"
              >
                <Field invalid={Boolean(fieldErrors.headers)}>
                  <div className="flex items-center gap-1.5">
                    <FieldLabel htmlFor={`${providerId}-headers`}>Custom headers</FieldLabel>
                    <SettingsHelpTip
                      content="Provide a JSON object mapping header names to string values."
                      label="About custom headers"
                    />
                  </div>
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
            </div>
          </SettingsSectionCard>
          <ProviderModelsSection
            isCustomProvider={Boolean(customProvider)}
            onFetchStart={() => {
              testRevision.current += 1
              setIsTestingModel(false)
              setStatus(null)
              setTestState('idle')
            }}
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
