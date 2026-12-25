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
      'new chats default model thinking depth last used reasoning permission default mode auto approve accept edits voice read aloud speech markdown tools read-only no tools skill selection manual tokens context edit limits auto-compaction threshold summary prompt cache retention 5m 1h ttl budget cap runtime meter follow up queue steer enter'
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
      'research delegation limits budget steps subagents harness code checks workers profiles turn budgets reviewer edit feedback retry breaker snapshot verification gate anti-cheat adaptive reasoning sandwich effort citations spec audit critic system prompt preset frontier minimal addendum exclude tools'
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
      'approvals files shell protect sensitive reads dangerous commands safe allowlist test sandbox seatbelt bwrap bubblewrap network fail closed denied paths bash limit tools'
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
    keywords: 'version system license electron node chrome sandbox seatbelt bubblewrap'
  }
] as const

const settingsItems = [...primarySettings, ...moreSettings] as const

type SettingsPage = (typeof settingsItems)[number]['page']
type SettingsCatalogItem = (typeof settingsItems)[number]

interface SettingsDeepHit {
  id: string
  title: string
  page: SettingsPage
  anchor?: string
  keywords: string
}

const settingsDeepHits: readonly SettingsDeepHit[] = [
  // General
  {
    id: 'general-titles',
    title: 'Auto-generate chat titles',
    page: 'general',
    anchor: 'settings-general-titles',
    keywords: 'title model thinking depth auto generate chat names'
  },
  {
    id: 'general-title-instructions',
    title: 'Title instructions',
    page: 'general',
    anchor: 'settings-general-titles',
    keywords: 'title naming prompt custom instructions'
  },
  {
    id: 'general-behavior',
    title: 'Tray, keep awake & quit confirmation',
    page: 'general',
    anchor: 'settings-general-behavior',
    keywords: 'close to tray menu bar keep awake sleep confirm quit desktop'
  },

  // Chat
  {
    id: 'chat-default-model',
    title: 'Default chat model & thinking depth',
    page: 'chat',
    anchor: 'settings-chat-new',
    keywords: 'new chats default model thinking depth reasoning last used'
  },
  {
    id: 'chat-file-edits',
    title: 'File edits in new chats',
    page: 'chat',
    anchor: 'settings-chat-new',
    keywords: 'permission default mode auto approve accept edits ask'
  },
  {
    id: 'chat-compaction',
    title: 'Auto-compaction threshold',
    page: 'chat',
    anchor: 'settings-chat-context',
    keywords: 'auto compaction summarize context budget 70 80 90 compaction model'
  },
  {
    id: 'chat-cache-retention',
    title: 'Prompt cache retention',
    page: 'chat',
    anchor: 'settings-chat-context',
    keywords: 'prompt cache ttl retention 5m 1h 24h short long off'
  },
  {
    id: 'chat-input-budget',
    title: 'Input token limit',
    page: 'chat',
    anchor: 'settings-chat-context',
    keywords: 'input token budget cap ceiling runtime meter limit reminders'
  },
  {
    id: 'chat-tools',
    title: 'Available tools & skill selection',
    page: 'chat',
    anchor: 'settings-chat-tools',
    keywords: 'tool access default read-only no tools skill selection auto manual'
  },
  {
    id: 'chat-composer',
    title: 'Send shortcut & follow-up behavior',
    page: 'chat',
    anchor: 'settings-chat-composer',
    keywords: 'send message enter cmd ctrl follow up queue steer'
  },
  {
    id: 'chat-responses',
    title: 'Markdown, reasoning & tool display',
    page: 'chat',
    anchor: 'settings-chat-responses',
    keywords: 'render markdown show reasoning collapse expand tool details fold completed activity'
  },
  {
    id: 'chat-read-aloud',
    title: 'Read aloud & voice speed',
    page: 'chat',
    anchor: 'settings-chat-speech',
    keywords: 'read replies aloud speech tts voice reading speed rate'
  },

  // Appearance
  {
    id: 'appearance-theme',
    title: 'Theme & color presets',
    page: 'appearance',
    anchor: 'settings-appearance-theme',
    keywords:
      'theme light dark system color scheme preset tokyo night nord catppuccin gruvbox solarized dracula'
  },
  {
    id: 'appearance-typography',
    title: 'Typography, density & chat width',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords:
      'interface font noto sans reply font serif sans reply size line spacing density calm compact comfortable chat width'
  },
  {
    id: 'appearance-code',
    title: 'Code block theme & formatting',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'code theme syntax shiki code font jetbrains mono menlo consolas line numbers wrap'
  },

  // Notifications
  {
    id: 'notifications-events',
    title: 'Notification events',
    page: 'notifications',
    anchor: 'settings-notifications-events',
    keywords: 'response completed approval required reply failed alerts errors'
  },
  {
    id: 'notifications-delivery',
    title: 'Background delivery & notification sound',
    page: 'notifications',
    anchor: 'settings-notifications-delivery',
    keywords: 'only notify when inactive background play sound chime'
  },

  // Providers
  {
    id: 'providers-api-keys',
    title: 'Provider API keys & endpoints',
    page: 'providers',
    anchor: 'settings-providers-connection',
    keywords: 'api key base url endpoint ollama openai anthropic gemini custom provider'
  },
  {
    id: 'providers-model-params',
    title: 'Model parameters & temperature',
    page: 'providers',
    anchor: 'settings-providers-models',
    keywords:
      'context window max output tokens temperature top-p top-k penalty reasoning budget pricing extra body'
  },
  {
    id: 'providers-headers',
    title: 'Custom headers & secrets',
    page: 'providers',
    anchor: 'settings-providers-connection',
    keywords: 'headers secret vault bearer auth custom provider'
  },
  {
    id: 'providers-test',
    title: 'Fetch models & latency test',
    page: 'providers',
    anchor: 'settings-providers-models',
    keywords: 'discover fetch models test connection latency ttft tokens per second'
  },

  // Agents
  {
    id: 'agents-research',
    title: 'Research workers & delegation',
    page: 'agents',
    anchor: 'settings-agents-research',
    keywords: 'delegation parallel workers shared context fork worker limits steps timeout'
  },
  {
    id: 'agents-profiles',
    title: 'Research profiles',
    page: 'agents',
    anchor: 'settings-agents-profiles',
    keywords: 'researcher custom profile role worker instructions'
  },
  {
    id: 'agents-code-checks',
    title: 'Code checks & verification gate',
    page: 'agents',
    anchor: 'settings-agents-code-checks',
    keywords:
      'retry failed edits workspace summary verify before finishing block test shortcuts citations spec audit'
  },
  {
    id: 'agents-phase-thinking',
    title: 'Phase thinking & second-pass reviewer',
    page: 'agents',
    anchor: 'settings-agents-code-checks',
    keywords:
      'reasoning sandwich planning implementation verification effort reviewer spec critic git diff'
  },
  {
    id: 'agents-system-prompt',
    title: 'System prompt style & extra instructions',
    page: 'agents',
    anchor: 'settings-agents-code-checks',
    keywords:
      'prompt preset standard frontier minimal extra system instructions exclude built-in tools'
  },
  {
    id: 'agents-budgets',
    title: 'Turn budgets',
    page: 'agents',
    anchor: 'settings-agents-budgets',
    keywords: 'model steps per turn tool calls minutes per turn limit budget'
  },

  // Memory
  {
    id: 'memory-catalog',
    title: 'Saved user & project memories',
    page: 'memory',
    anchor: 'settings-memory-catalog',
    keywords:
      'memories scope category pinned forget version history rollback check linked files drift'
  },
  {
    id: 'memory-recall',
    title: 'Automatic recall & test recall',
    page: 'memory',
    anchor: 'settings-memory-catalog',
    keywords: 'include memories project memories file reminders topics test recall task phase'
  },

  // Workspaces
  {
    id: 'workspaces-list',
    title: 'Local workspaces & pinned references',
    page: 'workspaces',
    anchor: 'settings-workspaces-list',
    keywords: 'projects folders default archive rename reveal pinned references'
  },
  {
    id: 'workspaces-guidance',
    title: 'Repository guidance (AGENTS.md)',
    page: 'workspaces',
    anchor: 'settings-workspaces-guidance',
    keywords: 'auto-load repository guidance agents.md claude.md design.md per-workspace overrides'
  },

  // Skills
  {
    id: 'skills-trust',
    title: 'Skill trust policy',
    page: 'skills',
    anchor: 'settings-skills-policy',
    keywords: 'trust grade safe caution unsafe lint warnings verification extraction'
  },
  {
    id: 'skills-discovery',
    title: 'Automatic skill discovery & folders',
    page: 'skills',
    anchor: 'settings-skills-sources',
    keywords: 'sources workspace user folders create edit import manual favorites'
  },

  // MCP
  {
    id: 'mcp-marketplace',
    title: 'MCP Marketplace & presets',
    page: 'mcp',
    anchor: 'settings-mcp-servers',
    keywords: 'marketplace presets install server templates catalog'
  },
  {
    id: 'mcp-defaults',
    title: 'MCP defaults & tool verification',
    page: 'mcp',
    anchor: 'settings-mcp-defaults',
    keywords: 'global mcp defaults request timeout re-verify tool list ttl transport stdio http'
  },

  // Permissions
  {
    id: 'permissions-tools',
    title: 'Tool access approval policy',
    page: 'permissions',
    anchor: 'settings-permissions-tools',
    keywords: 'read search edit write shell commands mcp calls memory ask block follow chat'
  },
  {
    id: 'permissions-guards',
    title: 'Safety guards & safe allowlist',
    page: 'permissions',
    anchor: 'settings-permissions-guards',
    keywords: 'auto-allow safe commands credentials .env block dangerous commands'
  },
  {
    id: 'permissions-classifier',
    title: 'Model approvals',
    page: 'permissions',
    anchor: 'settings-permissions-classifier',
    keywords: 'automatic permission classifier approval model denial limits timeout'
  },
  {
    id: 'permissions-sandbox',
    title: 'OS sandbox & shell rules',
    page: 'permissions',
    anchor: 'settings-permissions-sandbox',
    keywords:
      'execution sandbox seatbelt bubblewrap bwrap fail closed block network blocked read paths default shell timeout'
  },

  // More — AI
  {
    id: 'prompts-templates',
    title: 'Slash prompt templates',
    page: 'prompts',
    anchor: 'settings-prompts-catalog',
    keywords: 'slash commands templates variables placeholders dialog'
  },
  {
    id: 'hooks-rules',
    title: 'Pre-tool hook rules & tester',
    page: 'hooks',
    anchor: 'settings-hooks-rules',
    keywords: 'hooks ask block bash edit write read grep glob file path command test tool call'
  },
  {
    id: 'tasks-scheduled',
    title: 'Scheduled tasks & reminders',
    page: 'tasks',
    anchor: 'settings-tasks-list',
    keywords: 'cron schedule daily weekdays weekly manual notes read-only background run now'
  },

  // More — System
  {
    id: 'git-commits',
    title: 'Commit message conventions',
    page: 'git',
    anchor: 'settings-git-commits',
    keywords: 'commit format conventional plain language template instructions'
  },
  {
    id: 'git-worktree',
    title: 'Worktree command generator',
    page: 'git',
    anchor: 'settings-git-worktree',
    keywords: 'git worktree add branch sibling folder'
  },
  {
    id: 'secrets-vault',
    title: 'Secrets vault & OS keychain',
    page: 'secrets',
    anchor: 'settings-secrets-list',
    keywords: 'credentials api keys tokens encryption keychain rotate used by'
  },
  {
    id: 'network-timeouts',
    title: 'LLM network timeouts & retries',
    page: 'network',
    anchor: 'settings-network-timeouts',
    keywords: 'model discovery first response stream idle timeout retry max attempts delay backoff'
  },
  {
    id: 'usage-diagnostics',
    title: 'Token usage & cache diagnostics',
    page: 'usage',
    anchor: 'settings-usage-overview',
    keywords: 'reported tokens cache hit rate export json context inspector session cache coverage'
  },
  {
    id: 'data-storage',
    title: 'Local storage, backups & web cache',
    page: 'data',
    anchor: 'settings-data-storage',
    keywords: 'conversations backup export clear cache open data folder sqlite'
  },
  {
    id: 'keybindings-reference',
    title: 'Keyboard shortcuts reference',
    page: 'keybindings',
    anchor: 'settings-keybindings-list',
    keywords: 'hotkeys shortcuts navigation composer workspace dock'
  },
  {
    id: 'about-version',
    title: 'Version & sandbox diagnostics',
    page: 'about',
    anchor: 'settings-about-version',
    keywords: 'version electron chromium node platform sandbox seatbelt bubblewrap license'
  }
]

const pageById = new Map<SettingsPage, SettingsCatalogItem>(
  settingsItems.map((item) => [item.page, item])
)

interface SettingsSearchResult {
  pages: SettingsCatalogItem[]
  deepHits: SettingsDeepHit[]
}

function rankText(text: string, fullQuery: string): number {
  const normalized = text.toLowerCase()
  if (normalized.startsWith(fullQuery)) return 0
  if (normalized.includes(fullQuery)) return 1
  return 2
}

function searchSettings(query: string): SettingsSearchResult {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return { pages: [], deepHits: [] }
  const terms = normalized.split(/\s+/).filter(Boolean)

  const pages = settingsItems
    .map((item, index) => {
      const haystack = `${item.group} ${item.label} ${item.keywords}`.toLowerCase()
      if (!terms.every((term) => haystack.includes(term))) return null
      return { item, rank: rankText(item.label, normalized), index }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item)

  const deepHits = settingsDeepHits
    .map((hit, index) => {
      const parent = pageById.get(hit.page)
      const haystack =
        `${hit.title} ${parent?.label ?? ''} ${parent?.group ?? ''} ${hit.keywords}`.toLowerCase()
      if (!terms.every((term) => haystack.includes(term))) return null
      return { hit, rank: rankText(hit.title, normalized), index }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.hit)

  return { pages, deepHits }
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
