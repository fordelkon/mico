import type { McpMarketplaceServer } from '../ipc/schemas/mcp'

const BUILTIN_MCP_PRESETS: readonly McpMarketplaceServer[] = [
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Read, search, and edit files inside explicitly permitted local directories.',
    author: 'Model Context Protocol',
    category: 'Files & Git',
    tags: ['files', 'filesystem', 'local', 'official'],
    url: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the official Node.js filesystem server with npx.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '${ALLOWED_PATH}'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'ALLOWED_PATH',
            name: 'Allowed directory',
            description: 'Absolute path to the directory this server is allowed to access.',
            placeholder: '/Users/you/Projects',
            required: true,
            secret: false,
            kind: 'path'
          }
        ]
      }
    ]
  },
  {
    id: 'git',
    name: 'Git',
    description:
      'Inspect repository status, diffs, commit history, and branches via local Git tools.',
    author: 'Model Context Protocol',
    category: 'Files & Git',
    tags: ['git', 'vcs', 'repository', 'official'],
    url: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'uvx',
        name: 'uvx (Local)',
        description: 'Run the official Python Git server via uvx.',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-git', '--repository', '${REPO_PATH}'],
        prerequisites: ['uvx'],
        parameters: [
          {
            key: 'REPO_PATH',
            name: 'Repository path',
            description: 'Optional default Git repository path.',
            placeholder: '/Users/you/Projects/repo',
            required: false,
            secret: false,
            kind: 'path'
          }
        ]
      }
    ]
  },
  {
    id: 'github',
    name: 'GitHub',
    description:
      'Search repositories, manage issues and pull requests, and inspect code on GitHub.',
    author: 'Model Context Protocol',
    category: 'Files & Git',
    tags: ['github', 'issues', 'pull-requests', 'git'],
    url: 'https://github.com/modelcontextprotocol/servers-archived/tree/main/src/github',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the GitHub MCP server locally using a Personal Access Token.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
            name: 'GitHub Personal Access Token',
            description: 'Scoped token stored in Mico Secrets for authenticating GitHub API calls.',
            required: true,
            secret: true,
            kind: 'secret',
            envVar: 'GITHUB_PERSONAL_ACCESS_TOKEN'
          }
        ]
      }
    ]
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Fetch public web pages and convert HTML content into clean Markdown for reading.',
    author: 'Model Context Protocol',
    category: 'Web & Search',
    tags: ['web', 'http', 'markdown', 'official'],
    url: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'uvx',
        name: 'uvx (Local)',
        description: 'Run the official Python fetch server via uvx.',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        prerequisites: ['uvx'],
        parameters: []
      }
    ]
  },
  {
    id: 'memory',
    name: 'Memory',
    description:
      'Maintain a persistent local knowledge graph of entities, relations, and observations.',
    author: 'Model Context Protocol',
    category: 'Knowledge',
    tags: ['memory', 'knowledge-graph', 'notes', 'official'],
    url: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the official knowledge-graph memory server locally.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'MEMORY_FILE_PATH',
            name: 'Memory file path',
            description: 'Optional JSON file path where the knowledge graph is persisted.',
            placeholder: '/Users/you/.mico/memory-graph.json',
            required: false,
            secret: false,
            kind: 'path',
            envVar: 'MEMORY_FILE_PATH'
          }
        ]
      }
    ]
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    description:
      'Structured step-by-step problem decomposition and revision tool for complex reasoning.',
    author: 'Model Context Protocol',
    category: 'Developer Tools',
    tags: ['reasoning', 'planning', 'thinking', 'official'],
    url: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the official sequential thinking server via npx.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
        prerequisites: ['npx'],
        parameters: []
      }
    ]
  },
  {
    id: 'context7',
    name: 'Context7',
    description:
      'Fetch version-accurate library documentation and code examples directly into context.',
    author: 'Upstash',
    category: 'Developer Tools',
    tags: ['docs', 'libraries', 'api-reference', 'developer'],
    url: 'https://github.com/upstash/context7',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'remote',
        name: 'Remote HTTP',
        description: 'Connect directly to the hosted Context7 MCP endpoint without local runtimes.',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        prerequisites: [],
        parameters: [
          {
            key: 'CONTEXT7_API_KEY',
            name: 'Context7 API Key',
            description: 'Optional API key for higher rate limits on the hosted endpoint.',
            required: false,
            secret: true,
            kind: 'secret',
            headerName: 'CONTEXT7_API_KEY',
            headerPrefix: ''
          }
        ]
      },
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the Context7 MCP server locally via npx.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'CONTEXT7_API_KEY',
            name: 'Context7 API Key',
            description: 'Optional API key for higher rate limits.',
            required: false,
            secret: true,
            kind: 'secret',
            envVar: 'CONTEXT7_API_KEY'
          }
        ]
      }
    ]
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description:
      'Automate browsers using accessibility snapshots for testing, navigation, and inspection.',
    author: 'Microsoft',
    category: 'Developer Tools',
    tags: ['browser', 'playwright', 'automation', 'testing'],
    url: 'https://github.com/microsoft/playwright-mcp',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run Microsoft Playwright MCP locally with npx.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
        prerequisites: ['npx'],
        parameters: []
      }
    ]
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Inspect database schemas and execute read-only SQL queries against PostgreSQL.',
    author: 'Model Context Protocol',
    category: 'Databases',
    tags: ['postgres', 'postgresql', 'sql', 'database'],
    url: 'https://github.com/modelcontextprotocol/servers-archived/tree/main/src/postgres',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Connect to PostgreSQL over stdio. Store the password separately in Secrets.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres', '${POSTGRES_URL}'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'POSTGRES_URL',
            name: 'Database URL',
            description:
              'Connection URI without an embedded password (bind PGPASSWORD below if needed).',
            placeholder: 'postgresql://postgres@localhost:5432/mydb',
            required: true,
            secret: false,
            kind: 'url'
          },
          {
            key: 'PGPASSWORD',
            name: 'Database password',
            description: 'Optional PostgreSQL password injected via environment from Secrets.',
            required: false,
            secret: true,
            kind: 'secret',
            envVar: 'PGPASSWORD'
          }
        ]
      }
    ]
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query tables, inspect schemas, and analyze data in a local SQLite database file.',
    author: 'Model Context Protocol',
    category: 'Databases',
    tags: ['sqlite', 'sql', 'database', 'local'],
    url: 'https://github.com/modelcontextprotocol/servers-archived/tree/main/src/sqlite',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'uvx',
        name: 'uvx (Local)',
        description: 'Run the SQLite MCP server locally via uvx.',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-sqlite', '--db-path', '${DB_PATH}'],
        prerequisites: ['uvx'],
        parameters: [
          {
            key: 'DB_PATH',
            name: 'Database file path',
            description: 'Absolute path to the SQLite .db file.',
            placeholder: '/Users/you/data/app.db',
            required: true,
            secret: false,
            kind: 'path'
          }
        ]
      }
    ]
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Search the web and local businesses using the Brave Search API.',
    author: 'Brave',
    category: 'Web & Search',
    tags: ['search', 'web', 'local-search', 'brave'],
    url: 'https://github.com/modelcontextprotocol/servers-archived/tree/main/src/brave-search',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the Brave Search MCP server locally with your Brave Search API key.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-brave-search'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'BRAVE_API_KEY',
            name: 'Brave API Key',
            description: 'API key from Brave Search API stored in Mico Secrets.',
            required: true,
            secret: true,
            kind: 'secret',
            envVar: 'BRAVE_API_KEY'
          }
        ]
      }
    ]
  },
  {
    id: 'exa-search',
    name: 'Exa Search',
    description:
      'Perform semantic web search, research queries, and content retrieval powered by Exa.',
    author: 'Exa',
    category: 'Web & Search',
    tags: ['search', 'web', 'research', 'semantic'],
    url: 'https://github.com/exa-labs/exa-mcp-server',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description: 'Run the Exa MCP server locally via npx.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'exa-mcp-server'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'EXA_API_KEY',
            name: 'Exa API Key',
            description: 'API key from Exa stored in Mico Secrets.',
            required: true,
            secret: true,
            kind: 'secret',
            envVar: 'EXA_API_KEY'
          }
        ]
      }
    ]
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search pages, query databases, and update notes across your Notion workspace.',
    author: 'Notion',
    category: 'Productivity',
    tags: ['notion', 'docs', 'wiki', 'workspace'],
    url: 'https://github.com/makenotion/notion-mcp-server',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'npx',
        name: 'npx (Local)',
        description:
          'Run the official Notion MCP server locally with an internal integration token.',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@notionhq/notion-mcp-server'],
        prerequisites: ['npx'],
        parameters: [
          {
            key: 'NOTION_TOKEN',
            name: 'Notion Integration Token',
            description: 'Internal integration secret stored in Mico Secrets.',
            required: true,
            secret: true,
            kind: 'secret',
            envVar: 'NOTION_TOKEN'
          }
        ]
      }
    ]
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Search, create, and update Linear issues, projects, and cycles remotely.',
    author: 'Linear',
    category: 'Productivity',
    tags: ['linear', 'issues', 'project-management', 'remote'],
    url: 'https://linear.app/docs/mcp',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'remote',
        name: 'Remote HTTP',
        description: 'Connect to Linear hosted MCP endpoint over HTTPS.',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        prerequisites: [],
        parameters: [
          {
            key: 'LINEAR_API_KEY',
            name: 'Linear API Token',
            description: 'Optional Bearer token sent via the Authorization header from Secrets.',
            required: false,
            secret: true,
            kind: 'secret',
            headerName: 'Authorization',
            headerPrefix: 'Bearer '
          }
        ]
      }
    ]
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Inspect production errors, stack traces, and release health in Sentry.',
    author: 'Sentry',
    category: 'Developer Tools',
    tags: ['sentry', 'errors', 'monitoring', 'remote'],
    url: 'https://docs.sentry.io/product/sentry-mcp/',
    verified: true,
    featured: false,
    installations: [
      {
        id: 'remote',
        name: 'Remote HTTP',
        description: 'Connect to Sentry hosted MCP endpoint over HTTPS.',
        transport: 'http',
        url: 'https://mcp.sentry.dev/mcp',
        prerequisites: [],
        parameters: [
          {
            key: 'SENTRY_AUTH_TOKEN',
            name: 'Sentry Auth Token',
            description: 'Optional Bearer token sent via the Authorization header from Secrets.',
            required: false,
            secret: true,
            kind: 'secret',
            headerName: 'Authorization',
            headerPrefix: 'Bearer '
          }
        ]
      }
    ]
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    description:
      'Search official Cloudflare Workers, Pages, R2, and D1 documentation with zero setup.',
    author: 'Cloudflare',
    category: 'Knowledge',
    tags: ['cloudflare', 'docs', 'workers', 'remote'],
    url: 'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/',
    verified: true,
    featured: true,
    installations: [
      {
        id: 'remote',
        name: 'Remote HTTP',
        description: 'Public Cloudflare documentation MCP endpoint (no credentials required).',
        transport: 'http',
        url: 'https://docs.mcp.cloudflare.com/mcp',
        prerequisites: [],
        parameters: []
      }
    ]
  }
]

export { BUILTIN_MCP_PRESETS }
