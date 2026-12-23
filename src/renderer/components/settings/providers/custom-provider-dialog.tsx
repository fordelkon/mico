import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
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
  CustomProviderSchema,
  ProviderBaseUrlSchema,
  ProviderHeadersSchema
} from '@shared/data/schemas/provider'
import { BoxesIcon, ChevronDownIcon, CloudIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsDetails } from '../settings-shell'
import { GlidingRadioSelect } from './gliding-radio-select'

type CustomProviderIcon = {
  id: string
  label: string
  preview: React.ReactNode
}

const customProviderApiFormats = [
  { label: 'Chat Completions (/chat/completions)', value: 'openai-compatible' },
  { label: 'Responses (/responses)', value: 'openai-responses' },
  { label: 'Anthropic Messages (v1/messages)', value: 'anthropic-compatible' }
] as const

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
  const [customProviderApiFormat, setCustomProviderApiFormat] = React.useState('openai-compatible')
  const [customProviderHeaders, setCustomProviderHeaders] = React.useState('')
  const [customProviderError, setCustomProviderError] = React.useState<string | null>(null)
  const [customProviderIconSearch, setCustomProviderIconSearch] = React.useState('')
  const [isCustomProviderIconMenuOpen, setIsCustomProviderIconMenuOpen] = React.useState(false)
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
  const customProviderIconSearchRef = React.useRef<HTMLInputElement>(null)
  const allCustomProviderIcons = React.useMemo<readonly CustomProviderIcon[]>(
    () => [...customProviderIcons, ...vendorProviderIcons],
    [vendorProviderIcons]
  )
  const selectedCustomProviderIcon =
    allCustomProviderIcons.find((icon) => icon.id === customProviderIcon) ?? customProviderIcons[0]
  const selectedCustomProviderApiFormat =
    customProviderApiFormats.find(({ value }) => value === customProviderApiFormat) ??
    customProviderApiFormats[0]
  const normalizedIconSearch = customProviderIconSearch.trim().toLocaleLowerCase()
  const visibleCustomProviderIcons = React.useMemo(
    () =>
      allCustomProviderIcons.filter(
        ({ id, label }) =>
          !normalizedIconSearch ||
          label.toLocaleLowerCase().includes(normalizedIconSearch) ||
          id.includes(normalizedIconSearch)
      ),
    [allCustomProviderIcons, normalizedIconSearch]
  )

  React.useEffect(() => {
    if (!open || vendorProviderIcons.length > 0) return

    let active = true
    void loadProviderLogoSources()
      .then((sources) => {
        if (active) {
          setVendorProviderIcons(buildCustomProviderLogoIcons(sources))
        }
      })
      .catch(() => undefined)

    return () => {
      active = false
    }
  }, [open, vendorProviderIcons.length])

  React.useEffect(() => {
    const animationFrame = isCustomProviderIconMenuOpen
      ? requestAnimationFrame(() => customProviderIconSearchRef.current?.focus())
      : null

    return () => {
      if (animationFrame !== null) {
        cancelAnimationFrame(animationFrame)
      }
    }
  }, [isCustomProviderIconMenuOpen])

  const setApiFormat = (apiFormat: string): void => {
    setCustomProviderApiFormat(apiFormat)
  }

  const resetCustomProviderForm = (): void => {
    setCustomProviderIcon('default')
    setCustomProviderName('')
    setCustomProviderBaseUrl('')
    setCustomProviderApiKey('')
    setCustomProviderApiFormat('openai-compatible')
    setCustomProviderHeaders('')
    setCustomProviderError(null)
    setCustomProviderIconSearch('')
    setIsCustomProviderIconMenuOpen(false)
    setPreviewedIcon(null)
  }

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen) resetCustomProviderForm()
    onOpenChange(nextOpen)
  }

  const handleIconMenuOpenChange = (menuOpen: boolean): void => {
    setIsCustomProviderIconMenuOpen(menuOpen)
    if (!menuOpen) {
      setCustomProviderIconSearch('')
      setPreviewedIcon(null)
    }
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

    const result = CustomProviderSchema.omit({ id: true }).safeParse({
      apiFormat: customProviderApiFormat,
      apiKey: customProviderApiKey.trim() || undefined,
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
      setCustomProviderError(
        error instanceof Error ? error.message : 'Unable to add the custom provider.'
      )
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
          <DialogDescription className="text-[13px] text-text-tertiary">
            Configure an OpenAI-compatible or Anthropic-compatible provider.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="-mx-(--dialog-p) overflow-x-hidden px-(--dialog-p) py-1">
          <div className="space-y-4">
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
              <DropdownMenu
                onOpenChange={handleIconMenuOpenChange}
                open={isCustomProviderIconMenuOpen}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label={selectedCustomProviderIcon.label}
                    className="group/icon-picker w-full justify-between rounded-lg border-border-subtle bg-surface-primary hover:bg-surface-hover"
                    ink={false}
                    type="button"
                    variant="outline"
                  >
                    <span className="flex items-center gap-2">
                      {selectedCustomProviderIcon.preview}
                      {selectedCustomProviderIcon.label}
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
                      onChange={(event) => setCustomProviderIconSearch(event.target.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key.length === 1 &&
                          !event.ctrlKey &&
                          !event.altKey &&
                          !event.metaKey
                        ) {
                          event.stopPropagation()
                        }
                      }}
                      placeholder="Search icons"
                      ref={customProviderIconSearchRef}
                      type="search"
                      value={customProviderIconSearch}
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
                      onValueChange={setCustomProviderIcon}
                      value={customProviderIcon}
                    >
                      {visibleCustomProviderIcons.map(({ id, label, preview }) => (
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
                      <span className="truncate text-text-tertiary">
                        {selectedCustomProviderIcon.label}
                      </span>
                    )}
                  </div>
                </DropdownMenuContent>
              </DropdownMenu>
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
            </Field>
            <Field>
              <FieldLabel htmlFor="custom-provider-api-key">API key (optional)</FieldLabel>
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
            </Field>
            <fieldset aria-label="API format" className="space-y-1.5">
              <legend className="text-sm font-medium text-foreground">API format</legend>
              <GlidingRadioSelect
                aria-label={selectedCustomProviderApiFormat.label}
                onValueChange={setApiFormat}
                options={customProviderApiFormats}
                value={customProviderApiFormat}
              />
            </fieldset>
            <SettingsDetails
              title="Custom headers"
              summary={customProviderHeaders.trim() ? 'Configured' : 'Optional'}
            >
              <Field>
                <FieldLabel htmlFor="custom-provider-headers">Custom headers (JSON)</FieldLabel>
                <Textarea
                  className="min-h-24 font-mono"
                  id="custom-provider-headers"
                  ink={false}
                  onChange={(event) => setCustomProviderHeaders(event.target.value)}
                  placeholder={'{\n  "User-Agent": "Mico"\n}'}
                  spellCheck={false}
                  value={customProviderHeaders}
                />
              </Field>
            </SettingsDetails>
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
            Add Provider
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { CustomProviderDialog, customProviderApiFormats }
