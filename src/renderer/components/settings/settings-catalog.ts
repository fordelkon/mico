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

const settingsItems = [
  {
    group: 'General',
    page: 'general',
    label: 'General',
    Icon: Settings2,
    keywords: 'desktop tray quit awake default model titles'
  },
  {
    group: 'General',
    page: 'appearance',
    label: 'Appearance',
    Icon: Palette,
    keywords: 'theme preset colors typography density width code font wrap line numbers'
  },
  {
    group: 'General',
    page: 'chat',
    label: 'Chat',
    Icon: MessageCircle,
    keywords: 'reasoning markdown tools tokens follow up queue steer enter speech'
  },
  {
    group: 'General',
    page: 'keybindings',
    label: 'Keybindings',
    Icon: Keyboard,
    keywords: 'keyboard shortcuts commands'
  },
  {
    group: 'General',
    page: 'notifications',
    label: 'Notifications',
    Icon: Bell,
    keywords: 'alerts sound approval finish errors'
  },
  {
    group: 'AI',
    page: 'providers',
    label: 'Providers',
    Icon: Bot,
    keywords: 'models api keys endpoints'
  },
  {
    group: 'AI',
    page: 'agents',
    label: 'Agents',
    Icon: Sparkles,
    keywords: 'research delegation limits budget steps subagents'
  },
  {
    group: 'AI',
    page: 'memory',
    label: 'Memory',
    Icon: Brain,
    keywords: 'memories retrieval recall forget'
  },
  {
    group: 'AI',
    page: 'prompts',
    label: 'Prompts',
    Icon: SquareTerminal,
    keywords: 'templates variables slash commands'
  },
  {
    group: 'AI',
    page: 'skills',
    label: 'Skills',
    Icon: ScrollText,
    keywords: 'instructions sources folders'
  },
  {
    group: 'AI',
    page: 'mcp',
    label: 'MCP servers',
    Icon: Plug,
    keywords: 'tools servers discovery import marketplace'
  },
  {
    group: 'AI',
    page: 'hooks',
    label: 'Hooks',
    Icon: Webhook,
    keywords: 'rules before tool approval block'
  },
  {
    group: 'AI',
    page: 'tasks',
    label: 'Scheduled tasks',
    Icon: CalendarClock,
    keywords: 'schedule reminders repeat time'
  },
  {
    group: 'Workspace',
    page: 'workspaces',
    label: 'Workspaces',
    Icon: FolderOpen,
    keywords: 'projects folders references pinned context'
  },
  {
    group: 'Workspace',
    page: 'git',
    label: 'Git',
    Icon: GitBranch,
    keywords: 'commit language format worktree'
  },
  {
    group: 'Workspace',
    page: 'permissions',
    label: 'Permissions',
    Icon: ShieldCheck,
    keywords: 'approvals files shell protect tools'
  },
  {
    group: 'System',
    page: 'secrets',
    label: 'Secrets',
    Icon: KeyRound,
    keywords: 'credentials vault tokens encryption'
  },
  {
    group: 'System',
    page: 'network',
    label: 'Network',
    Icon: Network,
    keywords: 'connection timeout requests streaming retry'
  },
  {
    group: 'System',
    page: 'usage',
    label: 'Usage',
    Icon: Gauge,
    keywords: 'statistics tokens runs context cache inspector'
  },
  {
    group: 'System',
    page: 'data',
    label: 'Data',
    Icon: Database,
    keywords: 'storage export backups diagnostics cache'
  },
  {
    group: 'System',
    page: 'about',
    label: 'About',
    Icon: Info,
    keywords: 'version system license'
  }
] as const

type SettingsPage = (typeof settingsItems)[number]['page']

export { settingsItems, type SettingsPage }
