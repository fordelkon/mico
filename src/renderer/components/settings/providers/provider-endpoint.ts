import type { ProviderConfiguration } from '@shared/data/schemas/provider'

const chatEndpoints = {
  'openai-responses': 'responses',
  'openai-compatible': 'chat/completions',
  'anthropic-compatible': 'messages',
  ollama: 'api/chat'
} satisfies Record<ProviderConfiguration['provider'], string>

function appendPath(root: string, endpoint: string): string {
  return `${root}/${endpoint}`.replace(/^\/+/, '/')
}

function trimTrailingSlashes(pathname: string): string {
  return pathname.replace(/\/+$/, '')
}

/**
 * Mirrors `@mico/ai-providers` URL resolution so users see the exact chat
 * endpoint Mico will call for their configured Base URL and API format.
 */
function resolveProviderEndpointPreview(
  protocol: ProviderConfiguration['provider'],
  rawBaseUrl: string
): string | null {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed || !URL.canParse(trimmed)) return null
  const url = new URL(trimmed)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const endpoint = chatEndpoints[protocol]
  const root = trimTrailingSlashes(url.pathname)
  if (protocol === 'ollama') {
    url.pathname = root.endsWith(`/${endpoint}`) ? root : appendPath(root, endpoint)
    return url.toString()
  }
  url.pathname = root.endsWith(`/${endpoint}`)
    ? root
    : appendPath(/\/v\d+$/.test(root) ? root : appendPath(root, 'v1'), endpoint)
  return url.toString()
}

type ProviderApiKeyLink = {
  label: string
  url: string
}

const apiKeyLinksByHost: ReadonlyArray<{
  matchHost: (hostname: string) => boolean
  icon?: string
  link: ProviderApiKeyLink
}> = [
  {
    matchHost: (host) => host === 'api.openai.com' || host.endsWith('.openai.com'),
    icon: 'openai',
    link: { label: 'OpenAI Platform', url: 'https://platform.openai.com/api-keys' }
  },
  {
    matchHost: (host) => host === 'api.anthropic.com' || host.endsWith('.anthropic.com'),
    icon: 'anthropic',
    link: { label: 'Anthropic Console', url: 'https://console.anthropic.com/settings/keys' }
  },
  {
    matchHost: (host) => host === 'generativelanguage.googleapis.com',
    icon: 'gemini',
    link: { label: 'Google AI Studio', url: 'https://aistudio.google.com/apikey' }
  },
  {
    matchHost: (host) => host === 'api.deepseek.com' || host.endsWith('.deepseek.com'),
    icon: 'deepseek',
    link: { label: 'DeepSeek Platform', url: 'https://platform.deepseek.com/api_keys' }
  },
  {
    matchHost: (host) => host === 'openrouter.ai' || host.endsWith('.openrouter.ai'),
    icon: 'openrouter',
    link: { label: 'OpenRouter Keys', url: 'https://openrouter.ai/keys' }
  },
  {
    matchHost: (host) =>
      host === 'api.moonshot.cn' ||
      host === 'api.moonshot.ai' ||
      host.endsWith('.moonshot.cn') ||
      host.endsWith('.moonshot.ai'),
    icon: 'moonshot',
    link: { label: 'Moonshot Platform', url: 'https://platform.moonshot.cn/console/api-keys' }
  },
  {
    matchHost: (host) => host === 'api.x.ai' || host.endsWith('.x.ai'),
    icon: 'xai',
    link: { label: 'xAI Console', url: 'https://console.x.ai/' }
  },
  {
    matchHost: (host) => host === 'api.groq.com' || host.endsWith('.groq.com'),
    icon: 'groq',
    link: { label: 'Groq Console', url: 'https://console.groq.com/keys' }
  },
  {
    matchHost: (host) => host === 'api.mistral.ai' || host.endsWith('.mistral.ai'),
    icon: 'mistral',
    link: { label: 'Mistral Console', url: 'https://console.mistral.ai/api-keys' }
  }
]

function findProviderApiKeyLink(rawBaseUrl: string, icon?: string): ProviderApiKeyLink | null {
  const trimmed = rawBaseUrl.trim()
  if (trimmed && URL.canParse(trimmed)) {
    const hostname = new URL(trimmed).hostname.toLowerCase()
    const byHost = apiKeyLinksByHost.find((entry) => entry.matchHost(hostname))
    if (byHost) return byHost.link
  }
  if (icon) {
    const normalized = icon.toLowerCase()
    const byIcon = apiKeyLinksByHost.find((entry) => entry.icon === normalized)
    if (byIcon) return byIcon.link
  }
  return null
}

function suggestSecretName(providerName: string): string {
  const cleaned = providerName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!cleaned) return 'PROVIDER_API_KEY'
  const candidate = cleaned.endsWith('_API_KEY') ? cleaned : `${cleaned}_API_KEY`
  const prefixed = /^[A-Z_]/.test(candidate) ? candidate : `KEY_${candidate}`
  return prefixed.slice(0, 64)
}

export {
  findProviderApiKeyLink,
  resolveProviderEndpointPreview,
  suggestSecretName,
  type ProviderApiKeyLink
}
