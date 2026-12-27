import type { SettingsPage } from './settings-catalog'

interface SettingsHitDefinition {
  id: string
  title: string
  page: SettingsPage
  anchor: string
  keywords: string
}

const settingsDeepHits = [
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
    title: 'Theme mode (Light, Dark, System)',
    page: 'appearance',
    anchor: 'settings-appearance-theme',
    keywords: 'theme light dark system appearance mode'
  },
  {
    id: 'appearance-presets',
    title: 'Color presets',
    page: 'appearance',
    anchor: 'settings-appearance-presets',
    keywords:
      'color scheme preset tokyo night nord catppuccin mocha latte gruvbox material palenight rose pine solarized vitesse dracula monokai one dark'
  },
  {
    id: 'appearance-typography',
    title: 'Typography, density & chat width',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'typography layout reading appearance text'
  },
  {
    id: 'appearance-interface-font',
    title: 'Interface font',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'interface font ui font system default noto sans sc'
  },
  {
    id: 'appearance-density',
    title: 'Interface density',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'interface density spacing compact calm comfortable'
  },
  {
    id: 'appearance-chat-width',
    title: 'Chat width',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'chat width column measure narrow standard wide full'
  },
  {
    id: 'appearance-reply-font',
    title: 'Reply font',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'reply font prose font serif sans'
  },
  {
    id: 'appearance-reply-size',
    title: 'Reply size',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'reply size font size text size px'
  },
  {
    id: 'appearance-line-spacing',
    title: 'Line spacing',
    page: 'appearance',
    anchor: 'settings-appearance-typography',
    keywords: 'line spacing line height tight normal relaxed'
  },
  {
    id: 'appearance-code',
    title: 'Code block theme & formatting',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'code blocks formatting syntax'
  },
  {
    id: 'appearance-code-theme',
    title: 'Code theme',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'code theme syntax palette shiki follow preset github dracula'
  },
  {
    id: 'appearance-code-font',
    title: 'Code font',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'code font monospace jetbrains mono menlo consolas'
  },
  {
    id: 'appearance-line-numbers',
    title: 'Line numbers',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'line numbers code gutter'
  },
  {
    id: 'appearance-wrap-lines',
    title: 'Wrap long lines',
    page: 'appearance',
    anchor: 'settings-appearance-code',
    keywords: 'wrap long lines word wrap code blocks'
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
    keywords:
      'automatic delegation parallel workers shared context fork worker limits starts resumes per turn concurrency coder steps tool calls active time timeout'
  },
  {
    id: 'agents-profiles',
    title: 'Research profiles',
    page: 'agents',
    anchor: 'settings-agents-profiles',
    keywords: 'researcher custom profile role worker instructions coder worktree Windows MXC'
  },
  {
    id: 'agents-code-mode',
    title: 'Code Mode (Hybrid & Code-only)',
    page: 'agents',
    anchor: 'settings-agents-code-checks',
    keywords:
      'code mode off hybrid code-only runcode quickjs wasm typescript sandboxed programs tool loadout'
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
    anchor: 'settings-mcp-marketplace',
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
    id: 'permissions-defaults',
    title: 'Default sandbox & approval modes',
    page: 'permissions',
    anchor: 'settings-permissions-defaults',
    keywords:
      'sandbox mode approval mode workspace read-only full access ask request file edits auto mode turbo plan'
  },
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
    title: 'Model review for Auto and Turbo',
    page: 'permissions',
    anchor: 'settings-permissions-classifier',
    keywords:
      'auto mode automatic permission classifier approval model stage 1 model fast model environment allow soft deny hard deny rules denial limits timeout'
  },
  {
    id: 'permissions-grants',
    title: 'Saved approvals',
    page: 'permissions',
    anchor: 'settings-permissions-grants',
    keywords: 'approval grants saved permissions revoke revoke all session workspace global'
  },
  {
    id: 'permissions-sandbox',
    title: 'OS sandbox & network allowlist',
    page: 'permissions',
    anchor: 'settings-permissions-sandbox',
    keywords:
      'execution sandbox mode seatbelt bubblewrap bwrap Windows Microsoft MXC macOS fail closed network access allowlist allowed domains proxy unrestricted blocked read paths default shell timeout'
  },
  {
    id: 'permissions-git',
    title: 'Read Git metadata',
    page: 'permissions',
    anchor: 'settings-permissions-sandbox',
    keywords: 'Windows MXC repository access git status diff history config'
  },
  {
    id: 'permissions-environment',
    title: 'Local environment & tool installations',
    page: 'permissions',
    anchor: 'settings-permissions-environment',
    keywords:
      'Windows MXC macOS detected tools versions PATH Homebrew NVM uv pyenv tool folders Rust rustup cargo Git Go Node Python .NET CMake PowerShell JDK'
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
    keywords:
      'version electron chromium node platform sandbox seatbelt bubblewrap Windows Microsoft MXC license'
  }
] as const satisfies readonly SettingsHitDefinition[]

type SettingsDeepHit = (typeof settingsDeepHits)[number]

export { type SettingsDeepHit, settingsDeepHits }
