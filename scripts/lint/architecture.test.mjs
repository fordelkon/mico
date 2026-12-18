import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tseslint from '@electron-toolkit/eslint-config-ts'
import { Linter } from 'eslint'
import { describe, expect, it } from 'vitest'
import architecture from './architecture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const linter = new Linter({ cwd: root })
function check(file, code) {
  return linter.verify(
    code,
    [
      {
        files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,cts,mts}'],
        languageOptions: { parser: tseslint.parser },
        plugins: { architecture },
        rules: { 'architecture/process-imports': 'error' }
      }
    ],
    { filename: resolve(root, file) }
  )
}

describe('Process imports', () => {
  it.each([
    ['src/renderer/src/example.js', "import 'node:fs'"],
    ['src/shared/example.js', "import 'path'"],
    ['src/shared/example.js', "import 'react'"],
    ['src/renderer/src/example.js', "import '@electron-toolkit/utils'"],
    ['packages/ai-providers/src/example.js', "import 'electron'"],
    ['packages/ai-providers/src/example.js', "import 'node:fs'"],
    ['packages/ai-providers/src/adapters/openai.js', "import 'node:path'"],
    ['packages/ai-providers/src/example.js', "import 'crypto'"],
    ['src/renderer/src/example.js', "import('@main/main')"],
    ['src/renderer/src/example.js', "import '@shared/../main/main'"],
    ['src/renderer/src/example.js', "export * from '../../main/main'"],
    ['src/shared/example.js', "export { value } from '../renderer/src/App'"],
    ['src/preload/example.js', "require('../main/main')"],
    ['packages/ui/src/example.js', "import '@shared/data/types'"],
    ['packages/ai-providers/src/example.js', "import '../../../src/main/main'"],
    ['src/main/example.js', "import '../../packages/ai-providers/src/index'"],
    ['src/main/example.js', "import '@mico/ai-providers/streaming/sse'"],
    ['src/renderer/src/example.js', "import '@mico/ui/src/index'"],
    ['src/renderer/src/example.js', "import 'electron'"],
    ['src/renderer/src/example.js', "import '@mico/ai-providers'"],
    ['src/main/example.js', "import './ai/conversation/runtime'"],
    ['src/main/ai/models/example.js', "import '../conversation'"],
    ['src/main/ai/workspace/example.js', "require('../models')"],
    ['src/main/ai/conversation/example.js', "import '../models/index/../resolver'"],
    ['src/main/example.js', "import '@renderer/../../main/ai/conversation/runtime'"],
    ['packages/agent-core/src/example.js', "import '@main/ai/conversation'"],
    ['packages/agent-core/src/example.js', "import '../../../src/main/data/session-database'"],
    ['packages/agent-core/src/example.js', "import '@shared/data/types'"],
    ['packages/agent-core/src/example.js', "import 'node:fs/promises'"],
    ['packages/agent-core/src/example.js', "import 'electron'"],
    ['packages/ai-providers/src/example.js', "import '@mico/agent-core'"],
    ['src/renderer/src/example.js', "import '@mico/agent-core'"],
    ['src/main/example.js', "import '../../packages/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import 'electron'"],
    ['packages/coding-agent/src/tools/example.js', "import '@shared/data/types'"],
    ['packages/coding-agent/src/tools/example.js', "import '@main/ai/memory'"],
    ['packages/agent-core/src/example.js', "import '@mico/coding-agent'"],
    ['src/main/example.js', "import '@mico/coding-agent/tools'"],
    ['src/renderer/src/example.js', "import '@mico/coding-agent'"],
    ['src/main/example.js', "import '@mico/ui/lib/utils'"],
    ['src/renderer/src/example.js', "import '@mico/ui/styles/missing.css'"],
    ['src/shared/example.js', "import '@mico/coding-agent/contracts/skills'"],
    ['src/preload/example.js', "import '../../packages/coding-agent/src/contracts'"],
    ['packages/coding-agent/src/contracts/example.js', "export * from '../tools'"],
    ['packages/coding-agent/src/contracts/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/contracts/example.js', "import '@vscode/ripgrep'"],
    ['packages/coding-agent/src/contracts/example.ts', "import 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "import {} from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "export {} from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "import { generateText } from 'ai'"],
    [
      'packages/coding-agent/src/contracts/example.ts',
      "import { type UIMessageChunk, generateText } from 'ai'"
    ],
    [
      'packages/coding-agent/src/contracts/example.ts',
      "export { type UIMessageChunk, generateText } from 'ai'"
    ],
    ['packages/coding-agent/src/contracts/example.ts', "export * from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "import('ai')"],
    ['packages/coding-agent/src/contracts/example.ts', "require('ai')"],
    ['src/main/ai/memory/example.js', "import('../conversation')"],
    ['src/main/ai/conversation/example.js', "import '@mico/agent-core/src/loop/model-loop'"],
    ['src/renderer/src/App.js', "import './hooks/chat/chat-session-instances'"],
    [
      'src/renderer/src/components/example.js',
      "import('../hooks/chat/index/../chat-session-instances')"
    ],
    ['src/renderer/src/components/chat/example.js', "import '@ai-sdk/react'"],
    ['src/renderer/src/components/chat/example.test.js', "import '@ai-sdk/react'"],
    ['src/renderer/src/components/chat/example.js', "export * from '@ai-sdk/react/subscription'"],
    ['src/main/example.js', "import './ai/mcp/servers'"],
    ['src/main/ai/mcp/example.js', "import '../conversation'"],
    ['src/main/ai/models/example.js', "import '../mcp'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../../harness/workspace'"],
    ['packages/coding-agent/src/extensions/runner.ts', "import './builtin/frontier'"],
    ['packages/coding-agent/src/models/model-profile.ts', "import '../runtime/turn/executor'"],
    ['packages/coding-agent/src/models/model-profile.ts', "import '../harness'"],
    ['packages/coding-agent/src/presentation/display.ts', "import '../runtime'"],
    ['packages/coding-agent/src/presentation/display.ts', "import '../harness/minimal'"],
    ['packages/coding-agent/src/session/session-tree.ts', "import '../models/model-profile'"],
    ['packages/coding-agent/src/tools/bash-tool.ts', "import '../presentation/display'"],
    ['packages/coding-agent/src/harness/minimal.ts', "import '../models'"],
    ['packages/coding-agent/src/harness/minimal.js', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../workspace/project-guidance'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../harness/minimal'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../runtime/turn/context'"],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../extensions/runner'"],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../harness/workspace'"],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../runtime/coding-agent'"],
    [
      'packages/coding-agent/src/session/memory-session-store.js',
      "import '../runtime/session-store'"
    ],
    [
      'packages/coding-agent/src/session/memory-session-store.js',
      "import '../tools/task-progress-tool'"
    ],
    ['packages/coding-agent/src/session/memory-session-store.js', "import '../memory/reference'"],
    ['packages/coding-agent/src/context/provider-input.js', "import '../tools/registry'"],
    ['packages/coding-agent/src/context/provider-input.js', "import '../session/session-store'"],
    ['packages/coding-agent/src/context/provider-input.js', "import '../memory/reference'"],
    ['packages/coding-agent/src/memory/reference.js', "import '../context/provider-input'"],
    ['packages/coding-agent/src/memory/reference.js', "import '../session/session-store'"],
    ['packages/coding-agent/src/session/session-tree.js', "import '../runtime/session-store'"],
    ['packages/coding-agent/src/session/jsonl-session-store.js', "import '../runtime'"],
    ['packages/coding-agent/src/session/memory-session-store.js', "import '../harness/minimal'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '../harness/minimal'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/context/provider-input.js', "import '../harness'"],
    ['packages/coding-agent/src/context/provider-input.js', "import '../runtime/turn/executor'"],
    ['packages/coding-agent/src/extensions/runner.js', "import '../harness/workspace'"],
    ['packages/coding-agent/src/extensions/runner.js', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/workspace/sources.js', "import '../harness'"],
    ['packages/coding-agent/src/workspace/sources.js', "import '../runtime/turn/context'"],
    ['packages/coding-agent/src/memory/schema.js', "import '../harness'"],
    ['packages/coding-agent/src/memory/schema.js', "import '../runtime/turn/context'"],
    ['packages/coding-agent/src/memory/schema.js', "import '../tools/memory-tools'"],
    ['packages/ai-providers/src/replay/transform-messages.ts', "import '../adapters/ollama'"],
    ['packages/ai-providers/src/transport/provider-error.ts', "import '../provider-registry'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../create-provider'"],
    ['packages/agent-core/src/loop/assistant-stream.ts', "import '../agent-controller'"],
    ['packages/agent-core/src/telemetry.ts', "import './loop/model-step-retry'"],
    ['packages/coding-agent/src/harness/controller.ts', "import './workspace'"],
    ['packages/coding-agent/src/harness/workspace.ts', "import './minimal'"],
    ['packages/coding-agent/src/harness/workspace.js', "import './index'"],
    ['packages/coding-agent/src/tools/execution/batch.ts', "import '../registry'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '../index'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '..'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '@mico/ai-providers'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '../index'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '..'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '../index'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '..'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '@mico/coding-agent'"]
  ])('user checks %s when importing %s, then lint rejects it', (file, code) => {
    const messages = check(file, code)
    expect(messages).toHaveLength(1)
    expect(messages[0].ruleId).toBe('architecture/process-imports')
    expect(messages[0].message).toContain('Fix:')
  })
  it.each([
    ['src/main/example.js', "import '@mico/ai-providers'"],
    ['src/main/example.js', "import 'node:fs/promises'"],
    ['src/preload/example.js', "import 'electron'"],
    ['src/renderer/src/example.js', "import '@mico/ui'"],
    ['src/renderer/src/example.js', "import('@shared/theme/theme-registry')"],
    ['src/shared/example.js', "import './data/types'"],
    ['packages/ui/src/example.js', "import '@mico/ui/lib/utils'"],
    ['packages/ai-providers/src/example.js', "import './streaming/sse'"],
    ['packages/ai-providers/src/example.test.js', "import 'node:fs/promises'"],
    ['packages/ai-providers/src/__tests__/helper.js', "import 'node:path'"],
    ['src/main/example.js', "import './ai/conversation'"],
    ['src/main/example.js', "import '@main/ai/models/index'"],
    ['src/main/ai/conversation/example.js', "import '../workspace'"],
    ['src/main/ai/conversation/example.js', "export * from '../models/index.js'"],
    ['src/main/ai/conversation/example.js', "import './runtime'"],
    ['src/main/ai/workspace/example.js', "import '@mico/coding-agent'"],
    ['src/main/ai/conversation/example.js', "import '../memory'"],
    ['packages/coding-agent/src/tools/example.js', "export * from '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/tools/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/tools/example.js', "import '../contracts'"],
    ['packages/coding-agent/src/contracts/example.js', "export * from './skills'"],
    ['packages/coding-agent/src/contracts/example.js', "import 'zod'"],
    ['packages/coding-agent/src/contracts/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "export type { UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "import { type UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "export { type UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/contracts/example.ts', "export type * from 'ai'"],
    ['packages/coding-agent/src/contracts/example.test.ts', "import { describe } from 'vitest'"],
    ['src/renderer/src/example.js', "import '@mico/coding-agent/contracts'"],
    ['src/shared/example.js', "import '@mico/coding-agent/contracts'"],
    ['src/preload/example.js', "import '@mico/coding-agent/contracts'"],
    ['packages/agent-core/src/example.js', "import './contracts'"],
    ['packages/agent-core/src/example.js', "import '@mico/ai-providers'"],
    ['packages/agent-core/src/loop/model-loop.test.js', "import '../index'"],
    ['src/main/ai/models/example.test.js', "import '../conversation'"],
    ['packages/agent-core/src/example.test.js', "import 'node:fs/promises'"],
    ['src/renderer/src/App.js', "import './hooks/chat'"],
    ['src/renderer/src/components/chat/example.js', "import '@renderer/hooks/chat/index'"],
    ['src/renderer/src/hooks/chat/example.js', "import './chat-session-instances'"],
    ['src/renderer/src/hooks/chat/example.test.js', "import '@ai-sdk/react'"],
    [
      'src/renderer/src/services/ai-transport/electron-chat-transport.test.js',
      "import '@ai-sdk/react'"
    ],
    ['src/main/example.js', "import './ai/mcp'"],
    ['src/main/ai/conversation/example.js', "import '../mcp'"],
    ['src/main/ai/mcp/example.js', "import './servers'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../../models/model-profile'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../../presentation/display'"],
    ['packages/coding-agent/src/harness/minimal.js', "import '../extensions/runner'"],
    ['packages/coding-agent/src/harness/minimal.test.js', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/tools/bash-tool.test.js', "import '../index'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import './files'"],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../skills/snapshot'"],
    ['packages/coding-agent/src/session/memory-session-store.js', "import './session-store'"],
    ['packages/coding-agent/src/session/session-tree.js', "import '../contracts'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../transport/url'"],
    ['packages/agent-core/src/agent-controller.ts', "import './loop/model-loop'"],
    ['packages/agent-core/src/loop/model-loop.ts', "import '../telemetry'"],
    ['packages/coding-agent/src/harness/workspace.ts', "import './controller'"],
    ['packages/coding-agent/src/tools/registry.ts', "import './execution/batch'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '../types'"],
    ['packages/ai-providers/src/adapters/openai.test.js', "import '../index'"],
    ['packages/ai-providers/src/__tests__/test-helpers.js', "import '../index'"]
  ])('user checks %s when importing %s, then lint accepts it', (file, code) => {
    expect(check(file, code)).toEqual([])
  })

  it.each([
    [
      'src/renderer/src/example.js',
      "import 'node:fs'",
      [
        'node:fs',
        'node built-in',
        'src/shared/IpcChannel.ts',
        'src/shared/ipc/contracts.ts',
        'window.api'
      ]
    ],
    [
      'src/renderer/src/example.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/coding-agent/contracts']
    ],
    [
      'packages/ai-providers/src/adapters/openai.js',
      "import 'node:fs'",
      ['ai-providers', 'node:fs', 'port interface', '@mico/coding-agent']
    ],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import 'node:fs/promises'",
      ['agent-core', 'node:fs/promises', 'port interface', '@mico/coding-agent']
    ],
    [
      'packages/coding-agent/src/contracts/example.ts',
      "import { generateText } from 'ai'",
      ['contracts', 'ai', 'zod', 'import type', 'vitest']
    ],
    [
      'src/main/example.js',
      "import '@mico/ai-providers/streaming/sse'",
      [
        '@mico/ai-providers/streaming/sse',
        '@mico/ai-providers',
        'packages/ai-providers/src/index.ts'
      ]
    ],
    [
      'src/renderer/src/example.js',
      "import '@mico/ai-providers/streaming/sse'",
      [
        '@mico/ai-providers/streaming/sse',
        'src/shared/IpcChannel.ts',
        '@mico/coding-agent/contracts'
      ]
    ],
    [
      'src/preload/example.js',
      "import '../../packages/coding-agent/src/contracts'",
      ['../../packages/coding-agent/src/contracts', '@mico/coding-agent/contracts']
    ],
    [
      'src/renderer/src/App.js',
      "import './hooks/chat/chat-session-instances'",
      ['./hooks/chat/chat-session-instances', '@renderer/hooks/chat', 'index.ts']
    ],
    [
      'src/main/example.js',
      "import './ai/mcp/servers'",
      ['./ai/mcp/servers', '@main/ai/mcp', 'src/main/ai/mcp/index.ts']
    ],
    [
      'src/renderer/src/components/chat/example.js',
      "import '@ai-sdk/react'",
      ['@ai-sdk/react', '@renderer/hooks/chat', 'useConversationTranscript', 'usePendingApprovals']
    ],
    [
      'src/main/ai/models/example.js',
      "import '../conversation'",
      [
        '../conversation',
        'conversation -> models, workspace, memory, mcp',
        'src/shared/',
        'src/main/ai/conversation/'
      ]
    ],
    [
      'packages/coding-agent/src/prompt/system-prompt.js',
      "import '../extensions/runner'",
      ['../extensions/runner', 'customSections']
    ],
    [
      'packages/coding-agent/src/harness/minimal.js',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'AgentController']
    ],
    [
      'packages/coding-agent/src/tools/bash-tool.js',
      "import '../harness/minimal'",
      ['../harness/minimal', 'WorkspaceOperations']
    ],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import '../index'",
      ['../index', '../contracts', '@mico/agent-core']
    ],
    [
      'packages/coding-agent/src/tools/bash-tool.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '../contracts']
    ],
    [
      'src/shared/example.js',
      "import 'react'",
      ['shared', 'react', 'React / UI runtime', 'src/shared/']
    ],
    [
      'src/preload/example.js',
      "require('../main/main')",
      ['preload', '../main/main', '@shared/*', '@mico/coding-agent/contracts']
    ],
    [
      'packages/ui/src/example.js',
      "import '@shared/data/types'",
      ['ui', '@shared/data/types', 'props', 'src/renderer/']
    ],
    [
      'packages/coding-agent/src/tools/example.js',
      "import 'electron'",
      ['coding-agent', 'electron', 'host port interfaces', 'src/main/']
    ],
    [
      'src/main/example.js',
      "import '@mico/ui/lib/utils'",
      ['main', '@mico/ui/lib/utils', '@shared/*', 'IPC']
    ],
    [
      'packages/ai-providers/src/example.js',
      "import '@mico/agent-core'",
      ['ai-providers', '@mico/agent-core', 'L0']
    ],
    [
      'packages/agent-core/src/example.js',
      "import '@mico/coding-agent'",
      ['agent-core', '@mico/coding-agent', 'AgentHistoryPort', 'agent-core, ai-providers']
    ],
    [
      'src/renderer/src/example.js',
      "import '@mico/ui/src/index'",
      ['@mico/ui/src/index', '@mico/ui', 'packages/ui/src/index.ts']
    ],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/tools'",
      ['@mico/coding-agent/tools', '@mico/coding-agent', 'packages/coding-agent/src/index.ts']
    ],
    [
      'src/main/ai/conversation/example.js',
      "import '@mico/agent-core/src/loop/model-loop'",
      [
        '@mico/agent-core/src/loop/model-loop',
        '@mico/agent-core',
        'packages/agent-core/src/index.ts'
      ]
    ],
    [
      'src/main/example.js',
      "import './ai/conversation/runtime'",
      ['./ai/conversation/runtime', '@main/ai/conversation', 'src/main/ai/conversation/index.ts']
    ],
    [
      'src/main/ai/conversation/example.js',
      "import '../models/index/../resolver'",
      ['../models/index/../resolver', '@main/ai/models', 'src/main/ai/models/index.ts']
    ],
    [
      'packages/coding-agent/src/context/provider-input.js',
      "import '../harness'",
      ['../harness', '../contracts', '../prompt/']
    ],
    [
      'packages/coding-agent/src/extensions/runner.js',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'ExtensionRunner.toToolInterceptors()']
    ],
    [
      'packages/coding-agent/src/workspace/sources.js',
      "import '../harness'",
      ['../harness', '../skills', '../contracts']
    ],
    [
      'packages/coding-agent/src/memory/schema.js',
      "import '../tools/memory-tools'",
      ['../tools/memory-tools', 'leaf domain modules']
    ],
    [
      'packages/ai-providers/src/adapters/openai.js',
      "import '../index'",
      ['../index', '../transport/provider-error', '../contracts']
    ]
  ])(
    'user inspects %s when violating %s, then lint reports actionable remediation',
    (file, code, expectedSnippets) => {
      const messages = check(file, code)
      expect(messages).toHaveLength(1)
      for (const snippet of expectedSnippets) {
        expect(messages[0].message).toContain(snippet)
      }
    }
  )
})
