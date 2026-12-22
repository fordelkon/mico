import lmStudioIcon from '@renderer/assets/providers/lmstudio.svg'
import ollamaDarkIcon from '@renderer/assets/providers/ollama-dark.svg'
import ollamaLightIcon from '@renderer/assets/providers/ollama-light.svg'
import type { CustomProvider } from '@shared/data/schemas/provider'
import { BoxesIcon, CloudIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

type ProviderLogoSource = {
  readonly id: string
  readonly source: string
}

let logoSourcesCache: readonly ProviderLogoSource[] | null = null
let logoSourceMapCache: ReadonlyMap<string, string> | null = null
let logoSourcesPromise: Promise<readonly ProviderLogoSource[]> | null = null

function getCachedProviderLogoSources(): readonly ProviderLogoSource[] | null {
  return logoSourcesCache
}

function getCachedProviderLogoSourceMap(): ReadonlyMap<string, string> | null {
  return logoSourceMapCache
}

function loadProviderLogoSources(): Promise<readonly ProviderLogoSource[]> {
  if (logoSourcesCache) return Promise.resolve(logoSourcesCache)
  if (!logoSourcesPromise) {
    logoSourcesPromise = import('@renderer/assets/provider-logo-catalog')
      .then(({ customProviderLogoSources }) => {
        logoSourcesCache = customProviderLogoSources
        logoSourceMapCache = new Map<string, string>(
          customProviderLogoSources.map(({ id, source }) => [id, source])
        )
        return customProviderLogoSources
      })
      .catch((error) => {
        logoSourcesPromise = null
        throw error
      })
  }
  return logoSourcesPromise
}

// Vendor SVGs without a `-color` suffix use `currentColor` (black inside `<img>`),
// so inverting them in dark mode keeps monochrome brand marks legible.
const COLOR_LOGO_SOURCE_PATTERN = /-color(?:-[^/]+)?\.svg(?:[?#]|$)/i

function isMonochromeProviderLogoSource(source: string): boolean {
  return !COLOR_LOGO_SOURCE_PATTERN.test(source)
}

function VendorProviderIcon({
  className,
  iconId
}: {
  className: string
  iconId: string
}): React.JSX.Element {
  const [logoMap, setLogoMap] = React.useState<ReadonlyMap<string, string> | null>(() =>
    getCachedProviderLogoSourceMap()
  )
  const activeMap = getCachedProviderLogoSourceMap() ?? logoMap

  React.useEffect(() => {
    if (getCachedProviderLogoSourceMap()) return

    let active = true
    void loadProviderLogoSources()
      .then(() => {
        const loadedMap = getCachedProviderLogoSourceMap()
        if (active && loadedMap) {
          setLogoMap(loadedMap)
        }
      })
      .catch(() => undefined)

    return () => {
      active = false
    }
  }, [])

  const source = activeMap?.get(iconId)

  return source ? (
    <img
      alt=""
      aria-hidden="true"
      className={isMonochromeProviderLogoSource(source) ? `${className} dark:invert` : className}
      src={source}
    />
  ) : (
    <BoxesIcon aria-hidden="true" className={className} />
  )
}

function ProviderIcon({
  className = 'size-6 rounded-sm',
  customIcon,
  providerId
}: {
  className?: string
  customIcon?: CustomProvider['icon']
  providerId: string
}): React.JSX.Element {
  if (providerId === 'ollama') {
    return (
      <>
        <img
          alt=""
          aria-hidden="true"
          className={`${className} dark:hidden`}
          src={ollamaLightIcon}
        />
        <img
          alt=""
          aria-hidden="true"
          className={`hidden ${className} dark:block`}
          src={ollamaDarkIcon}
        />
      </>
    )
  }

  switch (customIcon) {
    case 'lmstudio':
      return <img alt="" aria-hidden="true" className={className} src={lmStudioIcon} />
    case 'cloud':
      return <CloudIcon aria-hidden="true" className={className} />
    case 'server':
      return <ServerIcon aria-hidden="true" className={className} />
    case 'terminal':
      return <TerminalIcon aria-hidden="true" className={className} />
    case 'default':
    case undefined:
      return <BoxesIcon aria-hidden="true" className={className} />
    default:
      return <VendorProviderIcon className={className} iconId={customIcon} />
  }
}

export {
  getCachedProviderLogoSources,
  isMonochromeProviderLogoSource,
  loadProviderLogoSources,
  ProviderIcon,
  type ProviderLogoSource
}
