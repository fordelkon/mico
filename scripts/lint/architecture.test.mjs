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
    [
      'src/renderer/example.js',
      "import 'node:fs'",
      [
        'node:fs',
        'node built-in',
        'src/shared/IpcChannel.ts',
        'src/shared/ipc/contracts.ts',
        'window.api'
      ]
    ],
    ['src/shared/example.js', "import 'path'"],
    [
      'src/shared/example.js',
      "import 'react'",
      ['shared', 'react', 'React / UI runtime', 'src/shared/']
    ],
    ['src/renderer/example.js', "import '@electron-toolkit/utils'"],
    ['packages/ai-providers/src/example.js', "import 'electron'"],
    ['packages/ai-providers/src/example.js', "import 'node:fs'"],
    [
      'packages/ai-providers/src/adapters/openai.js',
      "import 'node:fs'",
      ['ai-providers', 'node:fs', 'port interface', '@mico/coding-agent']
    ],
    ['packages/ai-providers/src/adapters/openai.js', "import 'node:path'"],
    ['packages/ai-providers/src/example.js', "import 'crypto'"],
    ['src/renderer/example.js', "import('@main/main')"],
    ['src/renderer/example.js', "import '@shared/../main/main'"],
    ['src/renderer/example.js', "export * from '../main/main'"],
    ['src/shared/example.js', "export { value } from '../renderer/App'"],
    [
      'src/preload/example.js',
      "require('../main/main')",
      ['preload', '../main/main', '@shared/*', '@mico/protocol']
    ],
    [
      'packages/ui/src/example.js',
      "import '@shared/data/types'",
      ['ui', '@shared/data/types', 'props', 'src/renderer/']
    ],
    ['packages/ai-providers/src/example.js', "import '../../../src/main/main'"],
    ['src/main/example.js', "import '../../packages/ai-providers/src/index'"],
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
      'src/renderer/example.js',
      "import '@mico/ai-providers/streaming/sse'",
      ['@mico/ai-providers/streaming/sse', 'src/shared/IpcChannel.ts', '@mico/protocol']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/ui/src/index'",
      ['@mico/ui/src/index', '@mico/ui', 'packages/ui/src/index.ts']
    ],
    ['src/renderer/example.js', "import 'electron'"],
    ['src/renderer/example.js', "import '@mico/ai-providers'"],
    [
      'src/main/example.js',
      "import './ai/session/sqlite-session-store'",
      ['./ai/session/sqlite-session-store', '@main/ai/session', 'src/main/ai/session/index.ts']
    ],
    [
      'src/main/ai/models/example.js',
      "import '../session'",
      [
        '../session',
        'session -> models, workspace, memory, mcp',
        'src/shared/',
        'src/main/ai/session/'
      ]
    ],
    ['src/main/ai/workspace/example.js', "require('../models')"],
    [
      'src/main/ai/session/example.js',
      "import '../models/index/../resolver'",
      ['../models/index/../resolver', '@main/ai/models', 'src/main/ai/models/index.ts']
    ],
    ['src/main/example.js', "import '@renderer/../main/ai/session/sqlite-session-store'"],
    ['packages/agent-core/src/example.js', "import '@main/ai/session'"],
    ['packages/agent-core/src/example.js', "import '../../../src/main/data/sessions/database'"],
    ['packages/agent-core/src/example.js', "import '@shared/data/types'"],
    ['packages/agent-core/src/example.js', "import 'node:fs/promises'"],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import 'node:fs/promises'",
      ['agent-core', 'node:fs/promises', 'port interface', '@mico/coding-agent']
    ],
    ['packages/agent-core/src/example.js', "import 'electron'"],
    [
      'packages/ai-providers/src/example.js',
      "import '@mico/agent-core'",
      ['ai-providers', '@mico/agent-core', 'L0']
    ],
    ['src/renderer/example.js', "import '@mico/agent-core'"],
    ['src/main/example.js', "import '../../packages/agent-core'"],
    [
      'packages/coding-agent/src/tools/example.js',
      "import 'electron'",
      ['coding-agent', 'electron', 'host port interfaces', 'src/main/']
    ],
    ['packages/coding-agent/src/tools/example.js', "import '@shared/data/types'"],
    ['packages/coding-agent/src/tools/example.js', "import '@main/ai/memory'"],
    [
      'packages/agent-core/src/example.js',
      "import '@mico/coding-agent'",
      ['agent-core', '@mico/coding-agent', 'ToolExecutionPort', 'agent-core, ai-providers']
    ],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/tools'",
      ['@mico/coding-agent/tools', '@mico/coding-agent', 'packages/coding-agent/src/index.ts']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/protocol']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/protocol/schemas'",
      ['@mico/protocol/schemas', '@mico/protocol', 'Zod-free']
    ],
    [
      'src/preload/example.js',
      "import '@mico/protocol/schemas'",
      ['@mico/protocol/schemas', '@mico/protocol', 'Zod-free']
    ],
    ['src/main/example.js', "import '@mico/eval'", ['@mico/eval', 'Production packages']],
    [
      'packages/coding-agent/src/tools/example.js',
      "import '@mico/eval'",
      ['@mico/eval', 'Production packages']
    ],
    [
      'src/main/example.js',
      "import '@mico/ui/lib/utils'",
      ['main', '@mico/ui/lib/utils', '@shared/*', 'IPC']
    ],
    ['src/renderer/example.js', "import '@mico/ui/styles/missing.css'"],
    ['src/shared/example.js', "import '@mico/protocol/src/types/skills'"],
    [
      'src/preload/example.js',
      "import '../../packages/protocol/src/index'",
      ['../../packages/protocol/src/index', '@mico/protocol']
    ],
    ['packages/protocol/src/example.js', "import 'zod'"],
    ['packages/protocol/src/example.js', "import './schemas/mcp'"],
    ['packages/protocol/src/example.js', "import 'node:fs'"],
    ['packages/protocol/src/schemas/example.js', "import 'node:fs'"],
    ['packages/protocol/src/schemas/example.js', "import '@vscode/ripgrep'"],
    ['packages/protocol/src/schemas/example.ts', "import 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "import {} from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "export {} from 'ai'"],
    [
      'packages/protocol/src/schemas/example.ts',
      "import { generateText } from 'ai'",
      ['protocol-schemas', 'ai', 'zod', 'import type', 'vitest']
    ],
    [
      'packages/protocol/src/schemas/example.ts',
      "import { type UIMessageChunk, generateText } from 'ai'"
    ],
    [
      'packages/protocol/src/schemas/example.ts',
      "export { type UIMessageChunk, generateText } from 'ai'"
    ],
    ['packages/protocol/src/schemas/example.ts', "export * from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "import('ai')"],
    ['packages/protocol/src/schemas/example.ts', "require('ai')"],
    ['src/main/ai/memory/example.js', "import('../session')"],
    [
      'src/main/ai/session/example.js',
      "import '@mico/agent-core/src/loop/model-loop'",
      [
        '@mico/agent-core/src/loop/model-loop',
        '@mico/agent-core',
        'packages/agent-core/src/index.ts'
      ]
    ],
    [
      'src/renderer/App.js',
      "import './hooks/chat/use-chat-sessions'",
      ['./hooks/chat/use-chat-sessions', '@renderer/hooks/chat', 'index.ts']
    ],
    ['src/renderer/components/example.js', "import('../hooks/chat/index/../use-chat-sessions')"],
    [
      'src/renderer/components/chat/example.js',
      "import '@ai-sdk/react'",
      ['@ai-sdk/react', '@renderer/hooks/chat', 'useConversationTranscript', 'usePendingApprovals']
    ],
    ['src/renderer/components/chat/example.test.js', "import '@ai-sdk/react'"],
    ['src/renderer/components/chat/example.js', "export * from '@ai-sdk/react/subscription'"],
    [
      'src/main/example.js',
      "import './ai/mcp/servers'",
      ['./ai/mcp/servers', '@main/ai/mcp', 'src/main/ai/mcp/index.ts']
    ],
    ['src/main/ai/mcp/example.js', "import '../session'"],
    ['src/main/ai/models/example.js', "import '../mcp'"],
    [
      'packages/coding-agent/src/ports/thread-store.ts',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'leaf port interfaces']
    ],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../presets/create-agent-session'"],
    ['packages/coding-agent/src/ports/execution-policy.ts', "import '../tools/registry'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../governance/policy'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../agents/task'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../verification/receipt'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../search/hybrid-bm25'"],
    ['packages/coding-agent/src/ports/governance-store.ts', "import '../extensions/runner'"],
    ['packages/coding-agent/src/ports/task-progress-store.ts', "import '../workspace/sources'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../skills/snapshot'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../memory/schema'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../prompt/system-prompt'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../presentation/display'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../models/model-profile'"],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../session/session-tree'"],
    [
      'packages/coding-agent/src/runtime/turn/executor.ts',
      "import '../../presets/create-agent-session'",
      ['../../presets/create-agent-session', '../ports']
    ],
    ['packages/coding-agent/src/tools/bash-tool.ts', "import '../presets'"],
    ['packages/coding-agent/src/context/provider-input.ts', "import '../presets/presets'"],
    ['packages/coding-agent/src/extensions/runner.ts', "import '../presets/create-agent-session'"],
    ['packages/coding-agent/src/extensions/runner.ts', "import './builtin/frontier'"],
    ['packages/coding-agent/src/models/model-profile.ts', "import '../runtime/turn/executor'"],
    ['packages/coding-agent/src/models/model-profile.ts', "import '../presets'"],
    ['packages/coding-agent/src/presentation/display.ts', "import '../runtime'"],
    ['packages/coding-agent/src/presentation/display.ts', "import '../presets/presets'"],
    ['packages/coding-agent/src/session/session-tree.ts', "import '../models/model-profile'"],
    ['packages/coding-agent/src/tools/bash-tool.ts', "import '../presentation/display'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../workspace/project-guidance'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../presets'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import '../runtime/turn/context'"],
    [
      'packages/coding-agent/src/prompt/system-prompt.js',
      "import '../extensions/runner'",
      ['../extensions/runner', 'customSections']
    ],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../presets/presets'"],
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
    [
      'packages/coding-agent/src/context/provider-input.js',
      "import '../session/memory-session-store'"
    ],
    ['packages/coding-agent/src/context/provider-input.js', "import '../memory/reference'"],
    ['packages/coding-agent/src/memory/reference.js', "import '../context/provider-input'"],
    ['packages/coding-agent/src/memory/reference.js', "import '../session/memory-session-store'"],
    ['packages/coding-agent/src/session/session-tree.js', "import '../runtime/session-store'"],
    ['packages/coding-agent/src/session/jsonl-session-store.js', "import '../runtime'"],
    ['packages/coding-agent/src/session/memory-session-store.js', "import '../presets'"],
    [
      'packages/coding-agent/src/tools/bash-tool.js',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'WorkspaceOperations']
    ],
    [
      'packages/coding-agent/src/tools/bash-tool.ts',
      "import '../agents/task'",
      ['../agents/task', '../runtime/workspace-tools']
    ],
    ['packages/coding-agent/src/tools/registry.ts', "import '../agents/research'"],
    [
      'packages/coding-agent/src/agents/task/tool.ts',
      "import '../../runtime/coding-agent'",
      ['../../runtime/coding-agent', '../runtime/']
    ],
    ['packages/coding-agent/src/agents/research/tool.ts', "import '../../presets'"],
    [
      'packages/coding-agent/src/agents/isolation/worktree-pool/pool.ts',
      "import '../../../models/model-profile'"
    ],
    [
      'packages/coding-agent/src/governance/policy/evaluator.ts',
      "import '../../tools/contract'",
      ['../../tools/contract', '../ports/tool-contract']
    ],
    ['packages/coding-agent/src/governance/shell/parser.ts', "import '../../agents/task'"],
    [
      'packages/coding-agent/src/governance/sandbox/secret-redactor.ts',
      "import '../../extensions/runner'"
    ],
    [
      'packages/coding-agent/src/governance/policy/evaluator.ts',
      "import '../../runtime/coding-agent'"
    ],
    ['packages/coding-agent/src/governance/policy/evaluator.ts', "import '../../presets'"],
    [
      'packages/coding-agent/src/verification/receipt.ts',
      "import '../extensions/builtin/verification-gate'",
      ['../extensions/builtin/verification-gate', 'pure leaf domain modules']
    ],
    ['packages/coding-agent/src/verification/anti-cheat.ts', "import '../tools/bash-tool'"],
    ['packages/coding-agent/src/verification/locked-tests.ts', "import '../agents/isolation'"],
    ['packages/coding-agent/src/verification/receipt.ts', "import '../governance/policy'"],
    ['packages/coding-agent/src/verification/receipt.ts', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/verification/receipt.ts', "import '../presets'"],
    [
      'packages/coding-agent/src/search/hybrid-bm25.ts',
      "import '../tools/mcp-tools'",
      ['../tools/mcp-tools', 'pure leaf utilities']
    ],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../workspace/sources'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../governance/shell'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../extensions/runner'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../agents/research'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../runtime/coding-agent'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../presets'"],
    [
      'packages/coding-agent/src/context/provider-input.js',
      "import '../runtime/turn/executor'",
      ['../runtime/turn/executor', '@mico/protocol', '../prompt/']
    ],
    [
      'packages/coding-agent/src/extensions/runner.js',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'ExtensionRunner.toToolInterceptors()']
    ],
    [
      'packages/coding-agent/src/workspace/sources.js',
      "import '../runtime/turn/context'",
      ['../runtime/turn/context', '../skills', '@mico/protocol']
    ],
    ['packages/coding-agent/src/workspace/fs/path-policy.ts', "import '../../tools/bash-tool'"],
    ['packages/coding-agent/src/workspace/outline/index.ts', "import '../../extensions/runner'"],
    [
      'packages/coding-agent/src/workspace/snapshot.ts',
      "import '../agents/isolation/worktree-pool'"
    ],
    ['packages/coding-agent/src/workspace/fs/path-policy.ts', "import '../../governance/policy'"],
    ['packages/coding-agent/src/workspace/sources.ts', "import '../presets'"],
    ['packages/coding-agent/src/memory/schema.js', "import '../presets'"],
    ['packages/coding-agent/src/memory/schema.js', "import '../runtime/turn/context'"],
    [
      'packages/coding-agent/src/memory/schema.js',
      "import '../tools/memory-tools'",
      ['../tools/memory-tools', 'leaf domain modules']
    ],
    ['packages/ai-providers/src/replay/transform-messages.ts', "import '../adapters/ollama'"],
    ['packages/ai-providers/src/transport/provider-error.ts', "import '../provider-registry'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../create-provider'"],
    ['packages/agent-core/src/loop/assistant-stream.ts', "import '../text-generation'"],
    ['packages/agent-core/src/telemetry.ts', "import './loop/model-step-retry'"],
    ['packages/coding-agent/src/tools/execution/batch.ts', "import '../registry'"],
    [
      'packages/ai-providers/src/adapters/openai.js',
      "import '../index'",
      ['../index', '../transport/provider-error', '../contracts']
    ],
    ['packages/ai-providers/src/adapters/openai.js', "import '..'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '@mico/ai-providers'"],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import '../index'",
      ['../index', '../contracts', '@mico/agent-core']
    ],
    ['packages/agent-core/src/loop/model-loop.js', "import '..'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '../index'"],
    ['packages/coding-agent/src/tools/bash-tool.js', "import '..'"],
    [
      'packages/coding-agent/src/tools/bash-tool.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/protocol']
    ],
    ['packages/eval/src/runner.js', "import './index'"],
    ['packages/protocol/src/types/chat.js', "import '../index'"],
    [
      'src/renderer/example.ts',
      "import * as z from 'zod'",
      ['renderer', 'Zod-free', '@mico/protocol']
    ],
    [
      'src/preload/example.ts',
      "import * as z from 'zod'",
      ['preload', 'Zod-free', '@mico/protocol']
    ],
    [
      'src/main/data/sessions/database.ts',
      "import { app } from 'electron'",
      ['src/main/data', 'pure Node']
    ],
    ['src/main/desktop/main-window.ts', "import '../ipc/register'", ['event-emitter']],
    [
      'src/renderer/stores/workspace-store.ts',
      "import '../components/sidebar/app-sidebar'",
      ['unidirectional']
    ],
    ['src/renderer/api/desktop-client.ts', "import '../App'", ['unidirectional']],
    ['src/renderer/lib/dom.ts', "import '../stores/workspace-store'", ['stateless utilities']],
    [
      'src/renderer/components/chat/example.ts',
      'export const x = window.api.chat',
      ['@renderer/api', 'window.api']
    ],
    ['src/main/ai/session/example.ts', 'app.quit()', ['lifecycle.ts', 'app.quit()']],
    ['src/main/ipc/handlers/desktop.ts', 'app.exit(1)', ['lifecycle.ts', 'app.exit()']]
  ])(
    'user checks %s when importing %s, then lint rejects it',
    (file, code, expectedSnippets = []) => {
      const messages = check(file, code)
      expect(messages).toHaveLength(1)
      expect(messages[0].ruleId).toBe('architecture/process-imports')
      expect(messages[0].message).toContain('Fix:')
      for (const snippet of expectedSnippets) {
        expect(messages[0].message).toContain(snippet)
      }
    }
  )
  it.each([
    ['src/main/example.js', "import '@mico/ai-providers'"],
    ['src/main/example.js', "import '@mico/ai-providers/testing'"],
    ['src/main/example.js', "import 'node:fs/promises'"],
    ['src/preload/example.js', "import 'electron'"],
    ['src/renderer/example.js', "import '@mico/ui'"],
    ['src/renderer/example.js', "import('@shared/theme/theme-registry')"],
    ['src/shared/example.js', "import './data/types'"],
    ['packages/ui/src/example.js', "import '@mico/ui/lib/utils'"],
    ['packages/ai-providers/src/example.js', "import './streaming/sse'"],
    ['packages/ai-providers/src/example.test.js', "import 'node:fs/promises'"],
    ['packages/ai-providers/src/__tests__/helper.js', "import 'node:path'"],
    ['src/main/example.js', "import './ai/session'"],
    ['src/main/example.js', "import '@main/ai/models/index'"],
    ['src/main/ai/session/example.js', "import '../workspace'"],
    ['src/main/ai/session/example.js', "export * from '../models/index.js'"],
    ['src/main/ai/session/example.js', "import './sqlite-session-store'"],
    ['src/main/ai/workspace/example.js', "import '@mico/coding-agent'"],
    ['src/main/ai/session/example.js', "import '../memory'"],
    ['packages/coding-agent/src/tools/example.js', "export * from '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/tools/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol/schemas'"],
    ['packages/protocol/src/types/example.js', "export * from './skills'"],
    ['packages/protocol/src/schemas/example.js', "import 'zod'"],
    ['packages/protocol/src/schemas/example.js', "import '../types/skills'"],
    ['packages/protocol/src/types/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "export type { UIMessageChunk } from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "import { type UIMessageChunk } from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "export { type UIMessageChunk } from 'ai'"],
    ['packages/protocol/src/schemas/example.ts', "export type * from 'ai'"],
    ['packages/protocol/src/schemas/example.test.ts', "import { describe } from 'vitest'"],
    ['src/renderer/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol/schemas'"],
    ['src/preload/example.js', "import '@mico/protocol'"],
    ['src/main/example.js', "import '@mico/protocol/schemas'"],
    ['packages/eval/src/runner.js', "import '@mico/coding-agent'"],
    ['packages/eval/src/runner.js', "import '@mico/ai-providers/testing'"],
    ['packages/eval/src/runner.js', "import '@mico/protocol/schemas'"],
    ['packages/agent-core/src/example.js', "import './contracts'"],
    ['packages/agent-core/src/example.js', "import '@mico/ai-providers'"],
    ['packages/agent-core/src/loop/model-loop.test.js', "import '../index'"],
    ['src/main/ai/models/example.test.js', "import '../session'"],
    ['packages/agent-core/src/example.test.js', "import 'node:fs/promises'"],
    ['src/renderer/App.js', "import './hooks/chat'"],
    ['src/renderer/api/desktop-client.ts', 'export const x = window.api.chat'],
    ['src/renderer/components/chat/example.test.ts', 'export const x = window.api.chat'],
    ['src/renderer/stores/workspace-store.ts', "import '../api/desktop-client'"],
    ['src/renderer/stores/workspace-store.ts', "import '../lib/dom'"],
    ['src/main/desktop/main-window.ts', "import '@main/ipc/event-emitter'"],
    ['src/main/desktop/lifecycle.ts', 'app.quit()'],
    ['src/main/main.ts', 'app.exit(1)'],
    ['src/main/desktop/tray.ts', 'app.quit()'],
    ['src/renderer/components/chat/example.js', "import '@renderer/hooks/chat/index'"],
    ['src/renderer/hooks/chat/example.js', "import './use-chat-sessions'"],
    ['src/renderer/hooks/chat/example.test.js', "import '@ai-sdk/react'"],
    [
      'src/renderer/services/ai-transport/electron-chat-transport.test.js',
      "import '@ai-sdk/react'"
    ],
    ['src/main/example.js', "import './ai/mcp'"],
    ['src/main/ai/session/example.js', "import '../mcp'"],
    ['src/main/ai/mcp/example.js', "import './servers'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../../models/model-profile'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../../presentation/display'"],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '../ports'"],
    ['packages/coding-agent/src/tools/contract.ts', "import '../ports/tool-contract'"],
    ['packages/coding-agent/src/runtime/workspace-tools.ts', "import '../agents/task'"],
    ['packages/coding-agent/src/runtime/workspace-tools.ts', "import '../tools/registry'"],
    [
      'packages/coding-agent/src/governance/policy/evaluator.ts',
      "import '../../ports/tool-contract'"
    ],
    [
      'packages/coding-agent/src/governance/policy/evaluator.ts',
      "import '../../workspace/fs/path-policy'"
    ],
    ['packages/coding-agent/src/governance/policy/evaluator.ts', "import '../shell'"],
    ['packages/coding-agent/src/agents/task/dispatcher.ts', "import '../../tools/registry'"],
    ['packages/coding-agent/src/agents/task/dispatcher.ts', "import '../../governance/policy'"],
    [
      'packages/coding-agent/src/agents/isolation/patch-transaction/transaction.ts',
      "import '../../../verification/receipt'"
    ],
    ['packages/coding-agent/src/workspace/fs/path-policy.ts', "import '../../skills/roots'"],
    ['packages/coding-agent/src/tools/bash-tool.ts', "import '../governance/shell'"],
    [
      'packages/coding-agent/src/tools/bash-tool.ts',
      "import '../governance/sandbox/secret-redactor'"
    ],
    [
      'packages/coding-agent/src/extensions/builtin/verification-gate.ts',
      "import '../../verification/receipt'"
    ],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '@mico/protocol'"],
    ['packages/coding-agent/src/ports/observation-store.ts', "import '../context/observations'"],
    [
      'packages/coding-agent/src/presets/create-agent-session.ts',
      "import '../runtime/agent-session'"
    ],
    ['packages/coding-agent/src/presets/create-agent-session.ts', "import '../extensions/runner'"],
    ['packages/coding-agent/src/presets/create-agent-session.ts', "import './presets'"],
    ['packages/coding-agent/src/index.ts', "import './presets'"],
    ['packages/coding-agent/src/index.ts', "import './ports'"],
    [
      'packages/coding-agent/src/tools/active-tools.test.ts',
      "import '../presets/create-agent-session'"
    ],
    ['packages/coding-agent/src/tools/bash-tool.test.js', "import '../index'"],
    ['packages/coding-agent/src/skills/snapshot.js', "import './files'"],
    ['packages/coding-agent/src/prompt/system-prompt.js', "import '../skills/snapshot'"],
    ['packages/coding-agent/src/session/memory-session-store.js', "import './session-tree'"],
    ['packages/coding-agent/src/session/session-tree.js', "import '@mico/protocol'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../transport/url'"],
    ['packages/agent-core/src/loop/model-loop.ts', "import '../telemetry'"],
    ['packages/coding-agent/src/tools/registry.ts', "import './execution/batch'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '../types'"],
    ['packages/ai-providers/src/adapters/openai.test.js', "import '../index'"],
    ['packages/ai-providers/src/__tests__/test-helpers.js', "import '../index'"]
  ])('user checks %s when importing %s, then lint accepts it', (file, code) => {
    expect(check(file, code)).toEqual([])
  })
})
