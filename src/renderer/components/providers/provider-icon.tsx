import anthropicLogo from '@lobehub/icons-static-svg/icons/anthropic.svg?no-inline'
import azureLogo from '@lobehub/icons-static-svg/icons/azure-color.svg?no-inline'
import claudeLogo from '@lobehub/icons-static-svg/icons/claude-color.svg?no-inline'
import cohereLogo from '@lobehub/icons-static-svg/icons/cohere-color.svg?no-inline'
import deepseekLogo from '@lobehub/icons-static-svg/icons/deepseek.svg?no-inline'
import geminiLogo from '@lobehub/icons-static-svg/icons/gemini-color.svg?no-inline'
import googleLogo from '@lobehub/icons-static-svg/icons/google-brand-color.svg?no-inline'
import groqLogo from '@lobehub/icons-static-svg/icons/groq.svg?no-inline'
import mistralLogo from '@lobehub/icons-static-svg/icons/mistral-color.svg?no-inline'
import openaiLogo from '@lobehub/icons-static-svg/icons/openai.svg?no-inline'
import openrouterLogo from '@lobehub/icons-static-svg/icons/openrouter-color.svg?no-inline'
import xaiLogo from '@lobehub/icons-static-svg/icons/xai.svg?no-inline'
import lmStudioIcon from '@renderer/assets/providers/lmstudio.svg'
import ollamaIcon from '@renderer/assets/providers/ollama-light.svg'
import type { CustomProvider } from '@shared/data/schemas/provider'
import { BoxesIcon, CloudIcon, ServerIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

type ProviderLogoSource = {
  readonly id: string
  readonly source: string
}

// Fast-path common vendor icons without dynamically importing the 320-entry logo catalog.
const COMMON_PROVIDER_LOGO_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  ['anthropic', anthropicLogo],
  ['azure', azureLogo],
  ['claude', claudeLogo],
  ['cohere', cohereLogo],
  ['deepseek', deepseekLogo],
  ['gemini', geminiLogo],
  ['google', googleLogo],
  ['groq', groqLogo],
  ['mistral', mistralLogo],
  ['openai', openaiLogo],
  ['openrouter', openrouterLogo],
  ['xai', xaiLogo]
])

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

// Vendor SVGs without a `-color` suffix are monochrome marks tinted via CSS
// mask-image so they inherit Looseleaf ink tokens across light, dark, and presets.
const COLOR_LOGO_SOURCE_PATTERN = /-color(?:-[^/]+)?\.svg(?:[?#]|$)/i

function isMonochromeProviderLogoSource(source: string): boolean {
  return !COLOR_LOGO_SOURCE_PATTERN.test(source)
}

function resolveProviderLogoCandidates(providerId: string): string[] {
  const normalized = providerId.trim().toLowerCase()
  if (!normalized) return []
  const candidates = new Set<string>()
  candidates.add(normalized)
  const compact = normalized.replace(/[^a-z0-9]/g, '')
  if (compact) candidates.add(compact)
  const withoutSuffix = normalized.replace(/-(?:compatible|responses|chat|api)$/, '')
  if (withoutSuffix) {
    candidates.add(withoutSuffix)
    const compactBase = withoutSuffix.replace(/[^a-z0-9]/g, '')
    if (compactBase) candidates.add(compactBase)
  }
  const firstSegment = normalized.split(/[-_\s:]/)[0]
  if (firstSegment) candidates.add(firstSegment)
  return [...candidates]
}

function findLogoSource(
  map: ReadonlyMap<string, string> | null,
  candidateIds: readonly string[]
): string | undefined {
  if (!map) return undefined
  for (const id of candidateIds) {
    const source = map.get(id)
    if (source) return source
  }
  return undefined
}

function MaskedProviderLogo({
  className,
  source
}: {
  className: string
  source: string
}): React.JSX.Element {
  const escaped = source.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  const maskValue = `url("${escaped}")`
  return (
    <span
      aria-hidden="true"
      className={`inline-block shrink-0 ${className}`}
      data-provider-logo="monochrome"
      style={{
        backgroundColor: 'currentColor',
        maskImage: maskValue,
        maskPosition: 'center',
        maskRepeat: 'no-repeat',
        maskSize: 'contain',
        WebkitMaskImage: maskValue,
        WebkitMaskPosition: 'center',
        WebkitMaskRepeat: 'no-repeat',
        WebkitMaskSize: 'contain'
      }}
    />
  )
}

function VendorProviderIcon({
  className,
  candidateIds
}: {
  className: string
  candidateIds: readonly string[]
}): React.JSX.Element {
  const fastSource = findLogoSource(COMMON_PROVIDER_LOGO_MAP, candidateIds)
  const candidateKey = fastSource ? '' : candidateIds.join('\u0000')
  const [logoMap, setLogoMap] = React.useState<ReadonlyMap<string, string> | null>(() =>
    fastSource ? null : getCachedProviderLogoSourceMap()
  )
  const activeMap = fastSource ? null : (getCachedProviderLogoSourceMap() ?? logoMap)

  React.useEffect(() => {
    if (fastSource || getCachedProviderLogoSourceMap() || !candidateKey) return
    const ids = candidateKey.split('\u0000')

    let active = true
    void loadProviderLogoSources()
      .then(() => {
        const loadedMap = getCachedProviderLogoSourceMap()
        if (active && loadedMap && findLogoSource(loadedMap, ids)) {
          setLogoMap(loadedMap)
        }
      })
      .catch(() => undefined)

    return () => {
      active = false
    }
  }, [candidateKey, fastSource])

  const source = fastSource ?? findLogoSource(activeMap, candidateIds)

  if (!source) {
    return <BoxesIcon aria-hidden="true" className={className} />
  }

  return isMonochromeProviderLogoSource(source) ? (
    <MaskedProviderLogo className={className} source={source} />
  ) : (
    <img alt="" aria-hidden="true" className={className} data-provider-logo="color" src={source} />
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
  const normalizedProviderId = providerId.trim().toLowerCase()
  if (normalizedProviderId === 'ollama') {
    return <MaskedProviderLogo className={className} source={ollamaIcon} />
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
    case undefined: {
      if (normalizedProviderId === 'lmstudio' || normalizedProviderId === 'lm-studio') {
        return <img alt="" aria-hidden="true" className={className} src={lmStudioIcon} />
      }
      const candidates = resolveProviderLogoCandidates(providerId)
      return candidates.length ? (
        <VendorProviderIcon candidateIds={candidates} className={className} />
      ) : (
        <BoxesIcon aria-hidden="true" className={className} />
      )
    }
    default:
      return <VendorProviderIcon candidateIds={[customIcon]} className={className} />
  }
}

export {
  getCachedProviderLogoSources,
  isMonochromeProviderLogoSource,
  loadProviderLogoSources,
  ProviderIcon,
  type ProviderLogoSource
}
