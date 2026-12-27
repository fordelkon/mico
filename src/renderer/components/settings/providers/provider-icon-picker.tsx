import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Input
} from '@mico/ui'
import lmStudioIcon from '@renderer/assets/providers/lmstudio.svg'
import {
  getCachedProviderLogoSources,
  isMonochromeProviderLogoSource,
  loadProviderLogoSources,
  type ProviderLogoSource
} from '@renderer/components/providers/provider-icon'
import { BoxesIcon, ChevronDownIcon, CloudIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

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

type PreviewedIcon = { id: string; label: string }

const ProviderIconGrid = React.memo(function ProviderIconGrid({
  icons,
  iconPreviewId,
  value,
  onValueChange,
  onPreviewChange
}: {
  icons: readonly CustomProviderIcon[]
  iconPreviewId: string
  value: string
  onValueChange: (iconId: string) => void
  onPreviewChange: (icon: PreviewedIcon | null) => void
}): React.JSX.Element {
  const clearPreviewAttr = (element: HTMLElement): void => {
    element.removeAttribute('aria-describedby')
  }

  return (
    <div
      className="max-h-96 overflow-y-auto p-1"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onPreviewChange(null)
        }
      }}
      onMouseLeave={() => onPreviewChange(null)}
    >
      <DropdownMenuRadioGroup
        className="grid grid-cols-7 gap-1"
        onValueChange={onValueChange}
        value={value}
      >
        {icons.map(({ id, label, preview }) => (
          <DropdownMenuRadioItem
            aria-label={label}
            className="size-12 justify-center rounded-lg p-0 data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground *:data-[slot=dropdown-menu-radio-item-indicator]:hidden"
            key={id}
            onBlur={(event) => clearPreviewAttr(event.currentTarget)}
            onFocus={(event) => {
              event.currentTarget.setAttribute('aria-describedby', iconPreviewId)
              onPreviewChange({ id, label })
            }}
            onMouseEnter={(event) => {
              event.currentTarget.setAttribute('aria-describedby', iconPreviewId)
              onPreviewChange({ id, label })
            }}
            onMouseLeave={(event) => clearPreviewAttr(event.currentTarget)}
            value={id}
          >
            {preview}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </div>
  )
})

function ProviderIconMenuContent({
  allIcons,
  selectedIcon,
  value,
  onValueChange
}: {
  allIcons: readonly CustomProviderIcon[]
  selectedIcon: CustomProviderIcon
  value: string
  onValueChange: (iconId: string) => void
}): React.JSX.Element {
  const [iconSearch, setIconSearch] = React.useState('')
  const [previewedIcon, setPreviewedIcon] = React.useState<PreviewedIcon | null>(null)
  const iconPreviewId = React.useId()
  const searchRef = React.useRef<HTMLInputElement>(null)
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
    const animationFrame = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(animationFrame)
  }, [])

  return (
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
      <ProviderIconGrid
        iconPreviewId={iconPreviewId}
        icons={visibleIcons}
        onPreviewChange={setPreviewedIcon}
        onValueChange={onValueChange}
        value={value}
      />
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
  )
}

const ProviderIconPicker = React.memo(function ProviderIconPicker({
  active = true,
  value,
  onValueChange
}: {
  active?: boolean
  value: string
  onValueChange: (iconId: string) => void
}): React.JSX.Element {
  const [isMenuOpen, setIsMenuOpen] = React.useState(false)
  const [vendorProviderIcons, setVendorProviderIcons] = React.useState<
    readonly CustomProviderIcon[]
  >(() => {
    const cachedSources = getCachedProviderLogoSources()
    return cachedSources ? buildCustomProviderLogoIcons(cachedSources) : []
  })
  const allIcons = React.useMemo<readonly CustomProviderIcon[]>(
    () => [...customProviderIcons, ...vendorProviderIcons],
    [vendorProviderIcons]
  )
  const selectedIcon = allIcons.find((icon) => icon.id === value) ?? customProviderIcons[0]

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

  return (
    <DropdownMenu onOpenChange={setIsMenuOpen} open={isMenuOpen}>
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
      {isMenuOpen ? (
        <ProviderIconMenuContent
          allIcons={allIcons}
          onValueChange={onValueChange}
          selectedIcon={selectedIcon}
          value={value}
        />
      ) : null}
    </DropdownMenu>
  )
})

export {
  apiFormatHints,
  customProviderApiFormats,
  ProviderIconPicker,
  quickProviderPresets,
  type CustomProviderApiFormatValue,
  type ProviderQuickPreset
}
