import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Field,
  FieldLabel,
  Input,
  RadioSelect,
  Textarea
} from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import { useProviderLibraryActions } from '@renderer/components/providers/provider-library'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAdvancedDisclosure, SettingsAlert } from '../settings-shell'
import { resolveProviderEndpointPreview } from './provider-endpoint'
import {
  apiFormatHints,
  type CustomProviderApiFormatValue,
  customProviderApiFormats,
  ProviderIconPicker,
  type ProviderQuickPreset,
  quickProviderPresets
} from './provider-icon-picker'
import {
  validateCustomProviderInput,
  validateProviderBaseUrl,
  validateProviderHeadersJson
} from './provider-validation'

type ApiKeySource = 'manual' | 'secret'

const CUSTOM_KEY_SOURCE_OPTIONS: readonly SegmentedOption<ApiKeySource>[] = [
  { value: 'manual', label: 'Manual key' },
  { value: 'secret', label: 'Saved secret' }
]

function CustomProviderDialog({
  children,
  onAdded,
  onOpenChange,
  open
}: {
  children: React.ReactElement
  onAdded: (providerId: string) => void
  onOpenChange: (open: boolean) => void
  open: boolean
}): React.JSX.Element {
  const { addCustomProvider } = useProviderLibraryActions()
  const [customProviderIcon, setCustomProviderIcon] = React.useState('default')
  const [customProviderName, setCustomProviderName] = React.useState('')
  const [customProviderBaseUrl, setCustomProviderBaseUrl] = React.useState('')
  const [customProviderApiKey, setCustomProviderApiKey] = React.useState('')
  const [keySource, setKeySource] = React.useState<ApiKeySource>('manual')
  const [selectedSecretId, setSelectedSecretId] = React.useState('')
  const [secrets, setSecrets] = React.useState<SecretEntry[]>([])
  const [customProviderApiFormat, setCustomProviderApiFormat] =
    React.useState<CustomProviderApiFormatValue>('openai-compatible')
  const [customProviderHeaders, setCustomProviderHeaders] = React.useState('')
  const [customProviderError, setCustomProviderError] = React.useState<string | null>(null)
  const [selectedPresetId, setSelectedPresetId] = React.useState<string>('custom')

  React.useEffect(() => {
    const secretsApi = getDesktopApi()?.secrets
    if (!open || !secretsApi) return
    let active = true
    void secretsApi
      .manage({ action: 'list' })
      .then((result) => {
        if (active) setSecrets(result.entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [open])

  const endpointPreview = resolveProviderEndpointPreview(
    customProviderApiFormat,
    customProviderBaseUrl
  )
  const secretOptions = React.useMemo(
    () => [
      { value: '', label: secrets.length ? 'Choose a saved secret…' : 'No saved secrets yet' },
      ...secrets.map((entry) => ({ value: entry.id, label: entry.name }))
    ],
    [secrets]
  )

  const applyQuickPreset = (preset: ProviderQuickPreset): void => {
    setSelectedPresetId(preset.id)
    setCustomProviderName(preset.name)
    setCustomProviderBaseUrl(preset.baseUrl)
    setCustomProviderApiFormat(preset.apiFormat)
    setCustomProviderIcon(preset.icon)
    setCustomProviderError(null)
  }

  const resetCustomProviderForm = (): void => {
    setSelectedPresetId('custom')
    setCustomProviderIcon('default')
    setCustomProviderName('')
    setCustomProviderBaseUrl('')
    setCustomProviderApiKey('')
    setKeySource('manual')
    setSelectedSecretId('')
    setCustomProviderApiFormat('openai-compatible')
    setCustomProviderHeaders('')
    setCustomProviderError(null)
  }

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen) resetCustomProviderForm()
    onOpenChange(nextOpen)
  }

  const submitCustomProvider = async (): Promise<void> => {
    let headers: Record<string, string> = {}

    if (customProviderHeaders.trim()) {
      const parsedHeaders = validateProviderHeadersJson(customProviderHeaders)
      if (!parsedHeaders.ok) {
        setCustomProviderError(parsedHeaders.error)
        return
      }
      headers = parsedHeaders.data
    }

    const baseUrlResult = validateProviderBaseUrl(customProviderBaseUrl)
    if (!baseUrlResult.ok) {
      setCustomProviderError(baseUrlResult.error)
      return
    }

    const result = validateCustomProviderInput({
      apiFormat: customProviderApiFormat,
      apiKey: keySource === 'manual' ? customProviderApiKey.trim() || undefined : undefined,
      apiKeySecretId: keySource === 'secret' ? selectedSecretId || undefined : undefined,
      baseUrl: baseUrlResult.data,
      headers,
      icon: customProviderIcon,
      name: customProviderName.trim()
    })
    if (!result.ok) {
      setCustomProviderError(result.error)
      return
    }

    try {
      const provider = await addCustomProvider(result.data)
      handleOpenChange(false)
      onAdded(provider.id)
    } catch (error) {
      setCustomProviderError(cleanIpcMessage(error, 'Unable to add the custom provider.'))
    }
  }

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] font-sans sm:max-w-136">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            Add custom provider
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) overflow-x-hidden px-(--dialog-p) py-1">
          <div className="space-y-4">
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-text-secondary">Quick templates</span>
              <div
                aria-label="Provider quick templates"
                className="flex flex-wrap gap-1.5"
                role="group"
              >
                {quickProviderPresets.map((preset) => {
                  const active = selectedPresetId === preset.id
                  return (
                    <Button
                      aria-label={`Use ${preset.label} template`}
                      aria-pressed={active}
                      className="h-7 rounded-md px-2.5 text-xs"
                      ink={false}
                      key={preset.id}
                      onClick={() => applyQuickPreset(preset)}
                      size="xs"
                      type="button"
                      variant={active ? 'secondary' : 'outline'}
                    >
                      {preset.label}
                    </Button>
                  )
                })}
              </div>
            </div>
            <Field>
              <FieldLabel htmlFor="custom-provider-name">Provider name</FieldLabel>
              <Input
                id="custom-provider-name"
                ink={false}
                onChange={(event) => setCustomProviderName(event.target.value)}
                placeholder="My Custom Provider"
                value={customProviderName}
              />
            </Field>
            <fieldset aria-label="Provider icon" className="space-y-1.5">
              <legend className="text-sm font-medium text-foreground">Icon</legend>
              <ProviderIconPicker
                active={open}
                onValueChange={setCustomProviderIcon}
                value={customProviderIcon}
              />
            </fieldset>
            <Field>
              <FieldLabel htmlFor="custom-provider-base-url">Base URL</FieldLabel>
              <Input
                className="font-mono"
                id="custom-provider-base-url"
                ink={false}
                onChange={(event) => setCustomProviderBaseUrl(event.target.value)}
                placeholder="https://api.example.com/v1"
                type="url"
                value={customProviderBaseUrl}
              />
              {endpointPreview ? (
                <p
                  className="truncate font-mono text-[11px] text-text-tertiary"
                  title={endpointPreview}
                >
                  Resolved endpoint: {endpointPreview}
                </p>
              ) : null}
            </Field>
            <Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel htmlFor="custom-provider-api-key">API key (optional)</FieldLabel>
                <SettingsSegmentedControl
                  aria-label="API key source"
                  onValueChange={(next) => {
                    setKeySource(next)
                    if (next === 'secret') setCustomProviderApiKey('')
                    else setSelectedSecretId('')
                  }}
                  options={CUSTOM_KEY_SOURCE_OPTIONS}
                  value={keySource}
                />
              </div>
              {keySource === 'manual' ? (
                <Input
                  autoComplete="off"
                  className="font-mono"
                  id="custom-provider-api-key"
                  ink={false}
                  onChange={(event) => setCustomProviderApiKey(event.target.value)}
                  placeholder="your-api-key"
                  type="password"
                  value={customProviderApiKey}
                />
              ) : (
                <RadioSelect
                  aria-label="Saved API key secret"
                  className="w-full justify-between [&_span]:truncate"
                  disabled={secrets.length === 0}
                  ink={false}
                  onValueChange={setSelectedSecretId}
                  options={secretOptions}
                  value={selectedSecretId}
                />
              )}
            </Field>
            <fieldset aria-label="API format" className="space-y-1.5">
              <legend className="text-sm font-medium text-foreground">API format</legend>
              <RadioSelect
                align="start"
                aria-label="API format"
                className="w-full justify-between"
                ink={false}
                onValueChange={setCustomProviderApiFormat}
                options={customProviderApiFormats}
                value={customProviderApiFormat}
              />
              <p className="text-[12px] leading-[1.45] text-text-tertiary">
                {apiFormatHints[customProviderApiFormat]}
              </p>
            </fieldset>
            <SettingsAdvancedDisclosure
              customizedCount={customProviderHeaders.trim() ? 1 : 0}
              defaultOpen={false}
              placement="dialog"
              title="Custom headers"
            >
              <Textarea
                aria-label="Custom headers"
                className="min-h-24 font-mono text-xs"
                id="custom-provider-headers"
                ink={false}
                onChange={(event) => setCustomProviderHeaders(event.target.value)}
                placeholder={'{\n  "User-Agent": "Mico"\n}'}
                spellCheck={false}
                value={customProviderHeaders}
              />
            </SettingsAdvancedDisclosure>
          </div>
        </DialogBody>
        {customProviderError ? (
          <SettingsAlert className="mt-3 shrink-0" variant="destructive">
            {customProviderError}
          </SettingsAlert>
        ) : null}
        <DialogFooter className="mt-4">
          <Button
            ink={false}
            onClick={() => handleOpenChange(false)}
            size="sm"
            type="button"
            variant="ghost"
          >
            Cancel
          </Button>
          <Button
            disabled={!customProviderName.trim() || !customProviderBaseUrl.trim()}
            ink={true}
            onClick={() => void submitCustomProvider()}
            size="sm"
            type="button"
          >
            Add provider
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { apiFormatHints, CustomProviderDialog, customProviderApiFormats, ProviderIconPicker }
