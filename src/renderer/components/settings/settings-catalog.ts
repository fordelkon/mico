import {
  Bell,
  Bot,
  Brain,
  CalendarClock,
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
  Sparkles,
  SquareTerminal,
  Webhook
} from 'lucide-react'

const primarySettings = [
  {
    group: 'General',
    page: 'general',
    label: 'General',
    Icon: Settings2,
    keywords:
      'desktop tray quit confirm awake title model thinking instructions titles behavior permission default mode auto approve accept edits'
  },
  {
    group: 'General',
    page: 'chat',
    label: 'Chat',
    Icon: MessageCircle,
    keywords:
      'new chats default model thinking depth last used reasoning voice read aloud speech markdown tools read-only no tools skill selection manual tokens context edit limits auto-compaction threshold summary prompt cache retention 5m 1h ttl budget cap runtime meter follow up queue steer enter'
  },
  {
    group: 'General',
    page: 'appearance',
    label: 'Appearance',
    Icon: Palette,
    keywords:
      'theme light dark system preset colors typography density calm compact comfortable width code font wrap line numbers preview'
  },
  {
    group: 'General',
    page: 'notifications',
    label: 'Notifications',
    Icon: Bell,
    keywords: 'alerts sound approval finish errors background'
  },
  {
    group: 'Workspace',
    page: 'providers',
    label: 'Providers',
    Icon: Bot,
    keywords:
      'models api keys secret vault endpoints headers format ollama context window parameters temperature max output tokens icon manual test latency ttft speed'
  },
  {
    group: 'Workspace',
    page: 'agents',
    label: 'Agents',
    Icon: Sparkles,
    keywords:
      'research delegation limits budget steps subagents harness edit feedback retry breaker snapshot verification gate anti-cheat adaptive reasoning sandwich effort citations spec audit critic system prompt preset frontier minimal addendum exclude tools'
  },
  {
    group: 'Workspace',
    page: 'memory',
    label: 'Memory',
    Icon: Brain,
    keywords:
      'memories retrieval recall forget pinned guardrail verification drift history rollback version knowledge class enforcement conditions exceptions task phase file reminders'
  },
  {
    group: 'Workspace',
    page: 'workspaces',
    label: 'Workspaces',
    Icon: FolderOpen,
    keywords:
      'projects folders references pinned context unavailable guidance agents.md claude.md design.md'
  },
  {
    group: 'Workspace',
    page: 'skills',
    label: 'Skills',
    Icon: ScrollText,
    keywords:
      'instructions sources folders favorites diagnostics trust grade safe caution unsafe lint warnings collisions domain tags extraction workspace'
  },
  {
    group: 'Workspace',
    page: 'mcp',
    label: 'MCP servers',
    Icon: Plug,
    keywords:
      'tools servers discovery import connection transport duration annotations read-only destructive open-world verification ttl catalog auth secret'
  },
  {
    group: 'Workspace',
    page: 'permissions',
    label: 'Permissions',
    Icon: ShieldCheck,
    keywords:
      'approvals files shell protect sensitive reads dangerous commands safe allowlist test sandbox seatbelt bwrap network fail closed denied paths bash limit tools'
  }
] as const

const moreSettings = [
  {
    group: 'AI',
    page: 'prompts',
    label: 'Prompts',
    Icon: SquareTerminal,
    keywords: 'templates variables slash commands placeholders modal'
  },
  {
    group: 'AI',
    page: 'hooks',
    label: 'Hooks',
    Icon: Webhook,
    keywords: 'rules before tool approval block bash edit write read grep glob path'
  },
  {
    group: 'AI',
    page: 'tasks',
    label: 'Scheduled tasks',
    Icon: CalendarClock,
    keywords: 'schedule reminders repeat time background session readonly notification run now cron'
  },
  {
    group: 'System',
    page: 'git',
    label: 'Git',
    Icon: GitBranch,
    keywords: 'commit language format conventional worktree'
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
    keywords: 'storage export backups diagnostics cache memory.db catalog.db search index sqlite'
  },
  {
    group: 'System',
    page: 'keybindings',
    label: 'Keybindings',
    Icon: Keyboard,
    keywords: 'keyboard shortcuts commands reference hotkeys'
  },
  {
    group: 'System',
    page: 'about',
    label: 'About',
    Icon: Info,
    keywords: 'version system license electron node chrome sandbox'
  }
] as const

const settingsItems = [...primarySettings, ...moreSettings] as const

type SettingsPage = (typeof settingsItems)[number]['page']

export { primarySettings, moreSettings, settingsItems, type SettingsPage }
