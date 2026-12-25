import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Field,
  FieldLabel,
  Input,
  RadioSelect,
  Textarea
} from '@mico/ui'
import lmStudioIcon from '@renderer/assets/providers/lmstudio.svg'
import {
  getCachedProviderLogoSources,
  isMonochromeProviderLogoSource,
  loadProviderLogoSources,
  type ProviderLogoSource
} from '@renderer/components/providers/provider-icon'
import { useProviderLibraryActions } from '@renderer/components/providers/provider-library'
import {
  CustomProviderInputSchema,
  ProviderBaseUrlSchema,
  ProviderHeadersSchema
} from '@shared/data/schemas/provider'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { BoxesIcon, ChevronDownIcon, CloudIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAdvancedDisclosure, SettingsAlert } from '../settings-shell'
import { resolveProviderEndpointPreview } from './provider-endpoint'

type ApiKeySource = 'manual' | 'secret'

const CUSTOM_KEY_SOURCE_OPTIONS: readonly SegmentedOption<ApiKeySource>[] = [
  { value: 'manual', label: 'Manual key' },
  { value: 'secret', label: 'Saved secret' }
]

type CustomProviderIcon = {
  id: string
  label: string
  preview: React.ReactNode
}

const customProviderApiFormats = [
  { label: 'OpenAI Chat Completions', value: 'openai-compatible' },
  { label: 'OpenAI Responses', value: 'openai-responses' },
  { label: 'Anthropic Messages', value: 'anthropic-compatible' }
] as const

type CustomProviderApiFormatValue = (typeof customProviderApiFormats)[number]['value']

const apiFormatHints = {
  'openai-compatible':
    'Standard /chat/completions API used by OpenAI, OpenRouter, DeepSeek, Gemini, and local servers.',
  'openai-responses':
    "OpenAI's /responses API with native reasoning summaries and structured tool output.",
  'anthropic-compatible':
    'Anthropic /messages API for Claude models and Anthropic-compatible gateways.'
} as const satisfies Record<CustomProviderApiFormatValue, string>

type ProviderQuickPreset = {
  id: string
  label: string
  name: string
  baseUrl: string
  apiFormat: CustomProviderApiFormatValue
  icon: string
}

const quickProviderPresets: readonly ProviderQuickPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiFormat: 'anthropic-compatible',
    icon: 'anthropic'
  },
  {
    id: 'openai',
    label: 'OpenAI',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiFormat: 'openai-responses',
    icon: 'openai'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiFormat: 'openai-compatible',
    icon: 'openrouter'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiFormat: 'openai-compatible',
    icon: 'deepseek'
  },
  {
    id: 'gemini',
    label: 'Gemini',
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiFormat: 'openai-compatible',
    icon: 'gemini'
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    name: 'LM Studio',
    baseUrl: 'http://localhost:1234/v1',
    apiFormat: 'openai-compatible',
    icon: 'lmstudio'
  },
  {
    id: 'custom',
    label: 'Custom',
    name: '',
    baseUrl: '',
    apiFormat: 'openai-compatible',
    icon: 'default'
  }
]

const customProviderIcons = [
  {
    id: 'default',
    label: 'Default icon',
    preview: <BoxesIcon aria-hidden="true" className="size-5" />
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    preview: <img alt="" aria-hidden="true" className="size-5" src={lmStudioIcon} />
  },
  { id: 'cloud', label: 'Cloud', preview: <CloudIcon aria-hidden="true" className="size-5" /> },
  { id: 'server', label: 'Server', preview: <ServerIcon aria-hidden="true" className="size-5" /> },
  {
    id: 'terminal',
    label: 'Terminal',
    preview: <TerminalIcon aria-hidden="true" className="size-5" />
  }
] satisfies CustomProviderIcon[]

const knownLogoLabels = {
  ai21: 'AI21',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  qwen: 'Qwen'
} satisfies Record<string, string>

function formatLogoLabel(id: string): string {
  return (
    knownLogoLabels[id] ??
    id
      .split('-')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')
  )
}

let cachedLogoIcons: readonly CustomProviderIcon[] | null = null

function buildCustomProviderLogoIcons(
  logoSources: readonly ProviderLogoSource[]
): readonly CustomProviderIcon[] {
  if (cachedLogoIcons) return cachedLogoIcons

  cachedLogoIcons = logoSources
    .map(({ id, source }) => ({
      id,
      label: formatLogoLabel(id),
      preview: (
        <img
          alt=""
          aria-hidden="true"
          className={isMonochromeProviderLogoSource(source) ? 'size-5 dark:invert' : 'size-5'}
          loading="lazy"
          src={source}
        />
      )
    }))
    .sort((left, right) => left.label.localeCompare(right.label))

  return cachedLogoIcons
}

function ProviderIconPicker({
  active = true,
  value,
  onValueChange
}: {
  active?: boolean
  value: string
  onValueChange: (iconId: string) => void
}): React.JSX.Element {
  const [iconSearch, setIconSearch] = React.useState('')
  const [isMenuOpen, setIsMenuOpen] = React.useState(false)
  const [previewedIcon, setPreviewedIcon] = React.useState<{ id: string; label: string } | null>(
    null
  )
  const [vendorProviderIcons, setVendorProviderIcons] = React.useState<
    readonly CustomProviderIcon[]
  >(() => {
    const cachedSources = getCachedProviderLogoSources()
    return cachedSources ? buildCustomProviderLogoIcons(cachedSources) : []
  })
  const iconPreviewId = React.useId()
  const searchRef = React.useRef<HTMLInputElement>(null)
  const allIcons = React.useMemo<readonly CustomProviderIcon[]>(
    () => [...customProviderIcons, ...vendorProviderIcons],
    [vendorProviderIcons]
  )
  const selectedIcon = allIcons.find((icon) => icon.id === value) ?? customProviderIcons[0]
  const normalizedSearch = iconSearch.trim().toLocaleLowerCase()
  const visibleIcons = React.useMemo(
    () =>
      allIcons.filter(
        ({ id, label }) =>
          !normalizedSearch ||
          label.toLocaleLowerCase().includes(normalizedSearch) ||
          id.includes(normalizedSearch)
      ),
    [allIcons, normalizedSearch]
  )

  React.useEffect(() => {
    if ((!active && !isMenuOpen) || vendorProviderIcons.length > 0) return

    let alive = true
    void loadProviderLogoSources()
      .then((sources) => {
        if (alive) {
          setVendorProviderIcons(buildCustomProviderLogoIcons(sources))
        }
      })
      .catch(() => undefined)

    return () => {
      alive = false
    }
  }, [active, isMenuOpen, vendorProviderIcons.length])

  React.useEffect(() => {
    const animationFrame = isMenuOpen
      ? requestAnimationFrame(() => searchRef.current?.focus())
      : null

    return () => {
      if (animationFrame !== null) {
        cancelAnimationFrame(animationFrame)
      }
    }
  }, [isMenuOpen])

  const handleMenuOpenChange = (menuOpen: boolean): void => {
    setIsMenuOpen(menuOpen)
    if (!menuOpen) {
      setIconSearch('')
      setPreviewedIcon(null)
    }
  }

  return (
    <DropdownMenu onOpenChange={handleMenuOpenChange} open={isMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={selectedIcon.label}
          className="group/icon-picker w-full justify-between rounded-lg border-border-subtle bg-surface-primary hover:bg-surface-hover"
          ink={false}
          type="button"
          variant="outline"
        >
          <span className="flex items-center gap-2">
            {selectedIcon.preview}
            {selectedIcon.label}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 text-text-tertiary transition-transform duration-150 ease-out group-data-[state=open]/icon-picker:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="max-w-[calc(100vw-4rem)]" ink={false}>
        <div className="p-1">
          <Input
            aria-label="Search provider icons"
            className="border-border-subtle bg-surface-well"
            ink={false}
            onChange={(event) => setIconSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
                event.stopPropagation()
              }
            }}
            placeholder="Search icons"
            ref={searchRef}
            type="search"
            value={iconSearch}
          />
        </div>
        <div
          className="max-h-96 overflow-y-auto p-1"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setPreviewedIcon(null)
            }
          }}
          onMouseLeave={() => setPreviewedIcon(null)}
        >
          <DropdownMenuRadioGroup
            className="grid grid-cols-7 gap-1"
            onValueChange={onValueChange}
            value={value}
          >
            {visibleIcons.map(({ id, label, preview }) => (
              <DropdownMenuRadioItem
                aria-describedby={previewedIcon?.id === id ? iconPreviewId : undefined}
                aria-label={label}
                className="size-12 justify-center rounded-lg p-0 data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground *:data-[slot=dropdown-menu-radio-item-indicator]:hidden"
                key={id}
                onFocus={() => setPreviewedIcon({ id, label })}
                onMouseEnter={() => setPreviewedIcon({ id, label })}
                value={id}
              >
                {preview}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
        <div className="flex min-h-7 items-center border-t border-border-hairline px-2 py-1 text-xs">
          {previewedIcon ? (
            <span
              className="truncate font-medium text-text-primary"
              id={iconPreviewId}
              role="tooltip"
            >
              {previewedIcon.label}
            </span>
          ) : (
            <span className="truncate text-text-tertiary">{selectedIcon.label}</span>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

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
    const secretsApi = window.api?.secrets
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

  const setApiFormat = (apiFormat: CustomProviderApiFormatValue): void => {
    setCustomProviderApiFormat(apiFormat)
  }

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
      try {
        const parsedHeaders = ProviderHeadersSchema.safeParse(JSON.parse(customProviderHeaders))
        if (!parsedHeaders.success) {
          setCustomProviderError(
            parsedHeaders.error.issues[0]?.message ?? 'Custom headers must be valid JSON.'
          )
          return
        }
        headers = parsedHeaders.data
      } catch {
        setCustomProviderError('Custom headers must be valid JSON.')
        return
      }
    }

    const baseUrlResult = ProviderBaseUrlSchema.safeParse(customProviderBaseUrl)
    if (!baseUrlResult.success) {
      setCustomProviderError(
        baseUrlResult.error.issues[0]?.message ?? 'Enter a valid HTTP or HTTPS base URL.'
      )
      return
    }

    const result = CustomProviderInputSchema.safeParse({
      apiFormat: customProviderApiFormat,
      apiKey: keySource === 'manual' ? customProviderApiKey.trim() || undefined : undefined,
      apiKeySecretId: keySource === 'secret' ? selectedSecretId || undefined : undefined,
      baseUrl: baseUrlResult.data,
      headers,
      icon: customProviderIcon,
      name: customProviderName.trim()
    })
    if (!result.success) {
      setCustomProviderError(
        result.error.issues[0]?.message ?? 'Custom provider settings are invalid.'
      )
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
                onValueChange={setApiFormat}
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
