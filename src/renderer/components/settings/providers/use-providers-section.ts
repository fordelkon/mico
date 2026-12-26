import { desktopApi, getDesktopApi } from '@renderer/api'
import {
  useProviderLibraryActions,
  useProviderLibraryState
} from '@renderer/components/providers/provider-library'
import type {
  CustomProvider,
  ModelProvider,
  ProviderConfiguration,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import type { ProviderTestResult } from '@shared/ipc/schemas/providers'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  findProviderApiKeyLink,
  resolveProviderEndpointPreview,
  suggestSecretName
} from './provider-endpoint'
import type { ProviderTestState } from './provider-test-menu'
import {
  toBuiltinOllamaConfiguration,
  toCustomProviderConfiguration,
  validateCustomProviderUpdate,
  validateProviderBaseUrl,
  validateProviderHeadersJson,
  validateSecretName,
  validateSecretValue
} from './provider-validation'

type ApiKeySource = 'manual' | 'secret'

type ProviderStatus = {
  kind: 'error' | 'success'
  message: string
  metrics?: ProviderTestResult
} | null

type ProviderFieldErrors = {
  baseUrl?: string
  name?: string
  headers?: string
}

function useProvidersSection({
  providerId,
  onCustomProviderRemoved
}: {
  providerId: ModelProvider
  onCustomProviderRemoved: (providerId: ModelProvider) => void
}) {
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
  const [fieldErrors, setFieldErrors] = React.useState<ProviderFieldErrors>({})
  const [status, setStatus] = React.useState<ProviderStatus>(null)
  const [preferredKeyMode, setPreferredKeyMode] = React.useState<ApiKeySource | null>(null)
  const [isCreatingSecret, setIsCreatingSecret] = React.useState(false)
  const [newSecretName, setNewSecretName] = React.useState('')
  const [newSecretValue, setNewSecretValue] = React.useState('')
  const [newSecretError, setNewSecretError] = React.useState<string | null>(null)
  const [savingSecret, setSavingSecret] = React.useState(false)

  const hasSecretsApi = Boolean(getDesktopApi()?.secrets)

  React.useEffect(() => {
    let active = true
    const secretsApi = getDesktopApi()?.secrets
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

  const editCustomProvider = (updates: Partial<Omit<CustomProvider, 'id'>>): boolean => {
    const parsed = validateCustomProviderUpdate(updates)
    if (parsed.ok) {
      updateCustomProvider(providerId, parsed.data)
      return true
    }
    return false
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

  const openInlineNewSecret = (): void => {
    setNewSecretName(suggestSecretName(providerLabel))
    setNewSecretValue('')
    setNewSecretError(null)
    setIsCreatingSecret(true)
  }

  const createInlineSecret = async (): Promise<void> => {
    const secretsApi = getDesktopApi()?.secrets
    if (savingSecret || !secretsApi) return
    const nameResult = validateSecretName(newSecretName)
    if (!nameResult.ok) {
      setNewSecretError(nameResult.error)
      return
    }
    const valueResult = validateSecretValue(newSecretValue)
    if (!valueResult.ok) {
      setNewSecretError(valueResult.error)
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
      const metrics = await desktopApi.providers.testModel({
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

  const updateCustomName = (nextName: string): void => {
    setFieldText((current) => ({ ...current, name: nextName }))
    const parsed = validateCustomProviderUpdate({ name: nextName })
    if (parsed.ok) {
      setFieldErrors((current) => ({ ...current, name: undefined }))
      updateCustomProvider(providerId, parsed.data)
    } else {
      setFieldErrors((current) => ({
        ...current,
        name: nextName.trim() ? parsed.error : 'Provider name is required.'
      }))
    }
  }

  const updateBaseUrl = (nextBaseUrl: string): void => {
    setFieldText((current) => ({ ...current, baseUrl: nextBaseUrl }))
    const parsed = validateProviderBaseUrl(nextBaseUrl)
    if (parsed.ok) {
      setFieldErrors((current) => ({ ...current, baseUrl: undefined }))
      if (customProvider) {
        updateCustomProvider(providerId, { baseUrl: parsed.data })
      } else {
        updateConfiguration(providerId, { ...configuration, baseUrl: parsed.data })
      }
    } else {
      setFieldErrors((current) => ({ ...current, baseUrl: parsed.error }))
    }
  }

  const updateManualApiKey = (nextApiKey: string): void => {
    setFieldText((current) => ({ ...current, apiKey: nextApiKey }))
    editCustomProvider({
      apiKey: nextApiKey.trim() || undefined,
      apiKeySecretId: undefined
    })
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

  const handleHeadersChange = (nextValue: string): void => {
    setHeadersDraft({ providerId, value: nextValue })
    if (!nextValue.trim()) {
      setFieldErrors((current) => ({ ...current, headers: undefined }))
      applyHeaders({}, false)
      return
    }
    const parsed = validateProviderHeadersJson(nextValue)
    if (parsed.ok) {
      setFieldErrors((current) => ({ ...current, headers: undefined }))
      applyHeaders(parsed.data, false)
    }
  }

  const handleHeadersBlur = (): void => {
    if (!headersText.trim()) {
      setFieldErrors((current) => ({ ...current, headers: undefined }))
      applyHeaders({}, true)
      return
    }
    const parsed = validateProviderHeadersJson(headersText)
    if (parsed.ok) {
      setFieldErrors((current) => ({ ...current, headers: undefined }))
      applyHeaders(parsed.data, true)
    } else {
      setFieldErrors((current) => ({
        ...current,
        headers: 'Custom headers must be valid JSON mapping strings to strings.'
      }))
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

  const resetAllHeaders = (): void => {
    setHeadersDraft(null)
    setFieldErrors((current) => ({ ...current, headers: undefined }))
    if (customProvider) {
      saveCustomProvider({ headers: {}, secretHeaders: undefined })
    } else {
      updateConfiguration(providerId, {
        ...configuration,
        headers: {},
        secretHeaders: []
      })
      void flushLibrary().catch(() => undefined)
    }
  }

  const switchKeyMode = (nextMode: ApiKeySource): void => {
    setPreferredKeyMode(nextMode)
    setIsApiKeyVisible(false)
    setFieldText((current) => ({ ...current, apiKey: undefined }))
  }

  const toggleEnabled = (enabled: boolean): void => {
    updateConfiguration(providerId, { ...configuration, enabled })
  }

  const handleBaseUrlBlur = (): void => {
    if (fieldErrors.baseUrl) return
    if (customProvider) saveCustomProvider()
    else void flushLibrary().catch(() => undefined)
  }

  const handleFetchStart = (): void => {
    testRevision.current += 1
    setIsTestingModel(false)
    setStatus(null)
    setTestState('idle')
  }

  return {
    customProvider,
    providerLabel,
    configuration,
    models,
    hasModels,
    saveError,
    status,
    setStatus,
    isApiKeyVisible,
    toggleApiKeyVisible: () => setIsApiKeyVisible((visible) => !visible),
    isDeleteDialogOpen,
    setIsDeleteDialogOpen,
    isTestingModel,
    testState,
    secrets,
    hasSecretsApi,
    secretOptions,
    missingBoundSecret,
    activeSecretHeaders,
    headersText,
    headerCustomizedCount,
    providerConfiguration,
    fieldText,
    fieldErrors,
    displayedBaseUrl,
    endpointPreview,
    apiKeyLink,
    apiKeySecretId,
    keyMode,
    isCreatingSecret,
    setIsCreatingSecret,
    newSecretName,
    setNewSecretName: (value: string) => {
      setNewSecretName(value)
      setNewSecretError(null)
    },
    newSecretValue,
    setNewSecretValue: (value: string) => {
      setNewSecretValue(value)
      setNewSecretError(null)
    },
    newSecretError,
    savingSecret,
    openInlineNewSecret,
    createInlineSecret,
    testModel,
    deleteCustomProvider,
    updateCustomName,
    updateBaseUrl,
    updateManualApiKey,
    saveCustomProvider,
    handleBaseUrlBlur,
    handleHeadersChange,
    handleHeadersBlur,
    applySecretHeaders,
    resetAllHeaders,
    switchKeyMode,
    toggleEnabled,
    handleFetchStart
  }
}

export { type ApiKeySource, type ProviderFieldErrors, type ProviderStatus, useProvidersSection }
