import { isMacPlatform, isWindowsPlatform } from '@renderer/api'
import {
  Bell,
  Bot,
  Brain,
  CalendarClock,
  Cpu,
  Database,
  FolderOpen,
  Gauge,
  GitBranch,
  Info,
  Keyboard,
  KeyRound,
  MessageCircle,
  Network,
  Palette,
  Plug,
  ScrollText,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  Webhook
} from 'lucide-react'

import { type SettingsDeepHit, settingsDeepHits } from './settings-catalog-hits'

const primarySettings = [
  {
    group: 'General',
    page: 'general',
    label: 'General',
    Icon: Settings2,
    keywords: 'desktop tray quit confirm awake title model thinking instructions titles behavior'
  },
  {
    group: 'General',
    page: 'chat',
    label: 'Chat',
    Icon: MessageCircle,
    keywords:
      'new chats default model thinking depth last used reasoning permission default mode request auto turbo voice read aloud speech markdown tools read-only no tools skill selection manual tokens context edit limits auto-compaction threshold summary prompt cache retention 5m 1h ttl budget cap runtime meter follow up queue steer enter'
  },
  {
    group: 'General',
    page: 'appearance',
    label: 'Appearance',
    Icon: Palette,
    keywords:
      'theme light dark system preset colors typography density calm compact comfortable width code font code theme syntax reply font serif line spacing wrap line numbers preview'
  },
  {
    group: 'General',
    page: 'notifications',
    label: 'Notifications',
    Icon: Bell,
    keywords: 'alerts sound approval finish errors background desktop inactive delivery'
  },
  {
    group: 'Workspace',
    page: 'providers',
    label: 'Providers',
    Icon: Bot,
    keywords:
      'models api keys secret vault endpoints headers format ollama context window parameters temperature max output tokens top-p top-k penalty reasoning budget pricing extra body icon manual test latency ttft speed'
  },
  {
    group: 'Workspace',
    page: 'agents',
    label: 'Agents',
    Icon: Cpu,
    keywords:
      'research delegation limits budget steps subagents harness code mode hybrid code-only runcode typescript quickjs wasm sandboxed code checks workers profiles turn budgets reviewer edit feedback retry breaker snapshot verification gate anti-cheat adaptive reasoning sandwich effort citations spec audit critic system prompt preset frontier minimal addendum exclude tools'
  },
  {
    group: 'Workspace',
    page: 'memory',
    label: 'Memory',
    Icon: Brain,
    keywords:
      'memories retrieval recall test recall scope category forget pinned guardrail verification drift history rollback version knowledge class enforcement conditions exceptions task phase file reminders'
  },
  {
    group: 'Workspace',
    page: 'workspaces',
    label: 'Workspaces',
    Icon: FolderOpen,
    keywords:
      'projects folders references pinned context unavailable guidance agents.md claude.md design.md default archive rename'
  },
  {
    group: 'Workspace',
    page: 'skills',
    label: 'Skills',
    Icon: ScrollText,
    keywords:
      'instructions sources folders favorites diagnostics trust grade safe caution unsafe lint warnings collisions domain tags extraction workspace create edit import manual'
  },
  {
    group: 'Workspace',
    page: 'mcp',
    label: 'MCP servers',
    Icon: Plug,
    keywords:
      'tools servers discovery import marketplace presets install connection transport duration annotations read-only destructive open-world verification ttl catalog auth secret'
  },
  {
    group: 'Workspace',
    page: 'permissions',
    label: 'Permissions',
    Icon: ShieldCheck,
    keywords:
      'approvals files shell protect sensitive reads dangerous commands safe allowlist test sandbox mode seatbelt bwrap bubblewrap Windows Microsoft MXC network allowed domains proxy fail closed denied paths bash limit tools request auto turbo mode stage 1 model classifier rules approval grants revoke'
  }
] as const

const moreSettings = [
  {
    group: 'AI',
    page: 'prompts',
    label: 'Prompts',
    Icon: SquareTerminal,
    keywords: 'templates variables slash commands placeholders modal dialog'
  },
  {
    group: 'AI',
    page: 'hooks',
    label: 'Hooks',
    Icon: Webhook,
    keywords: 'rules before tool approval block bash edit write read grep glob path test'
  },
  {
    group: 'AI',
    page: 'tasks',
    label: 'Scheduled tasks',
    Icon: CalendarClock,
    keywords:
      'schedule reminders repeat time daily weekdays weekly notes background session readonly notification run now cron'
  },
  {
    group: 'System',
    page: 'git',
    label: 'Git',
    Icon: GitBranch,
    keywords: 'commit language format conventional worktree branch template'
  },
  {
    group: 'System',
    page: 'secrets',
    label: 'Secrets',
    Icon: KeyRound,
    keywords: 'credentials vault tokens encryption keychain used by providers mcp rotate'
  },
  {
    group: 'System',
    page: 'network',
    label: 'Network',
    Icon: Network,
    keywords: 'connection timeout requests streaming discovery idle retry attempts backoff'
  },
  {
    group: 'System',
    page: 'usage',
    label: 'Usage',
    Icon: Gauge,
    keywords:
      'statistics tokens runs context cache hit rate inspector compaction checkpoint session diagnostics export'
  },
  {
    group: 'System',
    page: 'data',
    label: 'Data',
    Icon: Database,
    keywords:
      'storage export backups diagnostics cache memory.db catalog.db search index sqlite folder'
  },
  {
    group: 'System',
    page: 'keybindings',
    label: 'Keybindings',
    Icon: Keyboard,
    keywords: 'keyboard shortcuts commands reference hotkeys composer dock'
  },
  {
    group: 'System',
    page: 'about',
    label: 'About',
    Icon: Info,
    keywords:
      'version system license electron node chrome sandbox seatbelt bubblewrap Windows Microsoft MXC'
  }
] as const

const settingsItems = [...primarySettings, ...moreSettings] as const

type SettingsPage = (typeof settingsItems)[number]['page']
type SettingsCatalogItem = (typeof settingsItems)[number]

const pageById = new Map<SettingsPage, SettingsCatalogItem>(
  settingsItems.map((item) => [item.page, item])
)

interface IndexedSettingsPage {
  readonly item: SettingsCatalogItem
  readonly index: number
  readonly labelLower: string
  readonly haystack: string
}

interface IndexedSettingsDeepHit {
  readonly hit: SettingsDeepHit
  readonly index: number
  readonly titleLower: string
  readonly haystack: string
}

const indexedPages: readonly IndexedSettingsPage[] = settingsItems.map((item, index) => ({
  item,
  index,
  labelLower: item.label.toLowerCase(),
  haystack: `${item.group} ${item.label} ${item.keywords}`.toLowerCase()
}))

const indexedDeepHits: readonly IndexedSettingsDeepHit[] = settingsDeepHits.map((hit, index) => {
  const parent = pageById.get(hit.page)
  return {
    hit,
    index,
    titleLower: hit.title.toLowerCase(),
    haystack:
      `${hit.title} ${parent?.label ?? ''} ${parent?.group ?? ''} ${hit.keywords}`.toLowerCase()
  }
})

const deepHitsForWindows: readonly IndexedSettingsDeepHit[] = indexedDeepHits
const deepHitsForMac: readonly IndexedSettingsDeepHit[] = indexedDeepHits.filter(
  ({ hit }) => hit.id !== 'permissions-git'
)
const deepHitsForOther: readonly IndexedSettingsDeepHit[] = indexedDeepHits.filter(
  ({ hit }) => hit.id !== 'permissions-git' && hit.id !== 'permissions-environment'
)

interface SettingsSearchResult {
  pages: SettingsCatalogItem[]
  deepHits: SettingsDeepHit[]
}

function rankLowerText(normalizedText: string, fullQuery: string): number {
  if (normalizedText.startsWith(fullQuery)) return 0
  if (normalizedText.includes(fullQuery)) return 1
  return 2
}

function matchesAllTerms(haystack: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (!haystack.includes(term)) return false
  }
  return true
}

function searchSettings(query: string): SettingsSearchResult {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return { pages: [], deepHits: [] }
  const terms = normalized.split(/\s+/).filter(Boolean)

  const matchedPages: Array<{ item: SettingsCatalogItem; rank: number; index: number }> = []
  for (const entry of indexedPages) {
    if (!matchesAllTerms(entry.haystack, terms)) continue
    matchedPages.push({
      item: entry.item,
      rank: rankLowerText(entry.labelLower, normalized),
      index: entry.index
    })
  }
  matchedPages.sort((a, b) => a.rank - b.rank || a.index - b.index)

  const candidateDeepHits = isWindowsPlatform()
    ? deepHitsForWindows
    : isMacPlatform()
      ? deepHitsForMac
      : deepHitsForOther
  const matchedHits: Array<{ hit: SettingsDeepHit; rank: number; index: number }> = []
  for (const entry of candidateDeepHits) {
    if (!matchesAllTerms(entry.haystack, terms)) continue
    matchedHits.push({
      hit: entry.hit,
      rank: rankLowerText(entry.titleLower, normalized),
      index: entry.index
    })
  }
  matchedHits.sort((a, b) => a.rank - b.rank || a.index - b.index)

  return {
    pages: matchedPages.map((entry) => entry.item),
    deepHits: matchedHits.map((entry) => entry.hit)
  }
}

export {
  moreSettings,
  primarySettings,
  type SettingsCatalogItem,
  type SettingsDeepHit,
  type SettingsPage,
  type SettingsSearchResult,
  searchSettings,
  settingsDeepHits,
  settingsItems
}
