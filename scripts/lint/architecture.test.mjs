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
      'src/main/ai/workspace/example.js',
      "import '@mico/agent-runtime'",
      ['@mico/agent-runtime', '@mico/plugin-knowledge', 'src/main/ai/session/']
    ],
    [
      'src/main/ai/memory/recall/scorer.ts',
      "import type { MemoryRecord } from '@mico/agent-runtime'"
    ],
    ['src/main/ai/mcp/connection.ts', "export { redactSecrets } from '@mico/agent-runtime'"],
    ['src/main/desktop/system-settings.ts', "import('@mico/agent-runtime')"],
    ['src/main/ipc/handlers/agents.ts', "require('@mico/agent-runtime')"],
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
      'packages/agent-runtime/src/runtime/example.js',
      "import 'electron'",
      ['agent-runtime', 'electron', 'host port interfaces', 'src/main/']
    ],
    ['packages/agent-runtime/src/runtime/example.js', "import '@shared/data/types'"],
    ['packages/agent-runtime/src/runtime/example.js', "import '@main/ai/memory'"],
    [
      'packages/agent-core/src/example.js',
      "import '@mico/coding-agent'",
      ['agent-core', '@mico/coding-agent', 'ToolExecutionPort', 'agent-core, ai-providers']
    ],
    ['packages/agent-core/src/example.js', "import '@mico/agent-runtime'"],
    ['packages/ai-providers/src/example.js', "import '@mico/coding-agent'"],
    ['packages/ai-providers/src/example.js', "import '@mico/agent-runtime'"],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/tools'",
      ['@mico/coding-agent/tools', '@mico/coding-agent', '@mico/coding-agent/primitives']
    ],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/src/kernel/session'",
      ['@mico/coding-agent/src/kernel/session', '@mico/coding-agent']
    ],
    [
      'src/main/example.js',
      "import '@mico/agent-runtime/runtime'",
      ['@mico/agent-runtime/runtime', '@mico/agent-runtime', 'packages/agent-runtime/src/index.ts']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/protocol']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/agent-runtime'",
      ['@mico/agent-runtime', '@mico/protocol']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/plugin-governance'",
      ['@mico/plugin-governance', '@mico/protocol']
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
      'packages/agent-runtime/src/runtime/example.js',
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
      ['protocol-schemas', 'ai', 'zod', 'vitest']
    ],
    ['packages/protocol/src/types/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/ai-providers/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/agent-core/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/agent-runtime/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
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
    // Tier 1 slim kernel (@mico/coding-agent) DAG & internal guards
    [
      'packages/coding-agent/src/kernel/session.ts',
      "import '@mico/agent-runtime'",
      ['coding-agent', '@mico/agent-runtime', 'AgentPlugin']
    ],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/plugin-governance'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/plugin-subagents'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/plugin-code-mode'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/plugin-knowledge'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/plugin-context'"],
    ['packages/coding-agent/src/kernel/session.ts', "import 'ai'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@ai-sdk/react'"],
    [
      'packages/coding-agent/src/kernel/session.ts',
      "import '../testing'",
      ['../testing', 'test harnesses']
    ],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../kernel/session'",
      ['../kernel/session', 'leaf port interfaces']
    ],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../tools/contract'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../security/secret-redactor'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../search/hybrid-bm25'"],
    ['packages/coding-agent/src/ports/task-progress-store.ts', "import '../workspace/snapshot'"],
    [
      'packages/coding-agent/src/ports/observation-store.ts',
      "import '../context/context-estimator'"
    ],
    [
      'packages/coding-agent/src/search/hybrid-bm25.ts',
      "import '../tools/bash-tool'",
      ['../tools/bash-tool', 'pure leaf utilities']
    ],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../workspace/snapshot'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../security/secret-redactor'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../extensions/types'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../kernel/session'"],
    ['packages/coding-agent/src/search/hybrid-bm25.ts', "import '../context/context-estimator'"],
    ['packages/coding-agent/src/tools/execution/batch.ts', "import '../../kernel/session'"],
    [
      'packages/coding-agent/src/kernel/session.ts',
      "import '../index'",
      ['../index', 'package root barrel']
    ],
    ['packages/coding-agent/src/kernel/session.ts', "import '..'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/coding-agent'"],
    ['packages/coding-agent/src/tools/bash-tool.ts', "import '@mico/coding-agent/primitives'"],
    // Tier 2 plugins (@mico/plugin-*) strict DAG guards (zero cross-plugin, zero agent-runtime)
    [
      'packages/plugin-governance/src/index.ts',
      "import '@mico/agent-runtime'",
      ['plugin-governance', '@mico/agent-runtime', '@mico/coding-agent/primitives']
    ],
    ['packages/plugin-code-mode/src/plugin.ts', "import '@mico/agent-runtime'"],
    ['packages/plugin-context/src/plugin.ts', "import '@mico/agent-runtime'"],
    ['packages/plugin-knowledge/src/plugin.ts', "import '@mico/agent-runtime'"],
    ['packages/plugin-subagents/src/plugin.ts', "import '@mico/agent-runtime'"],
    [
      'packages/plugin-code-mode/src/tools/run-code-tool.ts',
      "import '@mico/plugin-knowledge'",
      ['plugin-code-mode', '@mico/plugin-knowledge', 'sibling @mico/plugin-*']
    ],
    ['packages/plugin-governance/src/index.ts', "import '@mico/plugin-subagents'"],
    ['packages/plugin-context/src/plugin.ts', "import '@mico/plugin-governance'"],
    ['packages/plugin-knowledge/src/plugin.ts', "import '@mico/plugin-context'"],
    ['packages/plugin-subagents/src/plugin.ts', "import '@mico/plugin-code-mode'"],
    ['packages/plugin-subagents/src/index.ts', "import 'electron'"],
    ['packages/plugin-context/src/index.ts', "import 'ai'"],
    [
      'packages/plugin-governance/src/shell/parser.ts',
      "import '../index'",
      ['../index', 'package root barrel']
    ],
    ['packages/plugin-governance/src/shell/parser.ts', "import '..'"],
    ['packages/plugin-governance/src/shell/parser.ts', "import '@mico/plugin-governance'"],
    ['packages/plugin-code-mode/src/sandbox/executor.ts', "import '../index'"],
    ['packages/plugin-code-mode/src/sandbox/executor.ts', "import '@mico/plugin-code-mode'"],
    [
      'packages/plugin-code-mode/src/ports/store.ts',
      "import '../sandbox/replay-runner'",
      ['plugin-code-mode/src/ports', 'independent of its consumers', '../sandbox/replay-runner']
    ],
    ['packages/plugin-code-mode/src/ports/dispatch.ts', "import '../nested-runner'"],
    ['packages/plugin-code-mode/src/ports/dispatch.ts', "import '../tools/run-code-tool'"],
    ['packages/plugin-context/src/extensions/frontier.ts', "import '../index'"],
    ['packages/plugin-knowledge/src/skills/snapshot.ts', "import '../index'"],
    ['packages/plugin-subagents/src/isolation/index.ts', "import '../index'"],
    // Tier 3 assembled runtime (@mico/agent-runtime) internal guards
    [
      'packages/agent-runtime/src/ports/thread-store.ts',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'leaf port interfaces']
    ],
    [
      'packages/agent-runtime/src/ports/thread-store.ts',
      "import '../presets/create-agent-session'"
    ],
    ['packages/agent-runtime/src/ports/thread-store.ts', "import '../prompt/title-instructions'"],
    ['packages/agent-runtime/src/ports/thread-store.ts', "import '../presentation/display'"],
    ['packages/agent-runtime/src/ports/thread-store.ts', "import '../models/model-profile'"],
    ['packages/agent-runtime/src/ports/thread-store.ts', "import '../bridges'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '../presets'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '../runtime/workspace-tools'"],
    [
      'packages/agent-runtime/src/ports/thread-store.ts',
      "import '../session/memory-session-store'"
    ],
    [
      'packages/agent-runtime/src/runtime/turn/executor.ts',
      "import '../../presets/create-agent-session'",
      ['../../presets/create-agent-session', '../ports']
    ],
    ['packages/agent-runtime/src/models/model-profile.ts', "import '../runtime/turn/executor'"],
    ['packages/agent-runtime/src/models/model-profile.ts', "import '../presets'"],
    ['packages/agent-runtime/src/presentation/display.ts', "import '../runtime'"],
    ['packages/agent-runtime/src/presentation/display.ts', "import '../presets'"],
    [
      'packages/agent-runtime/src/session/memory-session-store.ts',
      "import '../models/model-profile'"
    ],
    [
      'packages/agent-runtime/src/session/memory-session-store.ts',
      "import '../runtime/session-runtime'"
    ],
    ['packages/agent-runtime/src/session/memory-session-store.ts', "import '../presets'"],
    ['packages/agent-runtime/src/prompt/title-instructions.ts', "import '../runtime/coding-agent'"],
    ['packages/agent-runtime/src/prompt/title-instructions.ts', "import '../presets'"],
    [
      'packages/agent-runtime/src/runtime/coding-agent.ts',
      "import '../index'",
      ['../index', 'package root barrel']
    ],
    ['packages/agent-runtime/src/runtime/coding-agent.ts', "import '..'"],
    [
      'packages/agent-runtime/src/runtime/coding-agent.ts',
      "import '@mico/agent-runtime'",
      ['@mico/agent-runtime', '@mico/protocol']
    ],
    // Other package internal guards
    ['packages/ai-providers/src/provider/contracts.ts', "import '../adapters/ollama'"],
    ['packages/plugin-governance/src/ports/session-taint.ts', "import '../policy/evaluator'"],
    ['packages/eval/src/scenarios/fault-injection.ts', "import '../fault-probe'"],
    ['packages/eval/src/types/index.ts', "import '../scenarios'"],
    ['src/renderer/components/settings/agents/agents-settings.tsx', "import '../settings-main'"],
    ['packages/ai-providers/src/replay/transform-messages.ts', "import '../adapters/ollama'"],
    ['packages/ai-providers/src/transport/provider-error.ts', "import '../provider-registry'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../create-provider'"],
    ['packages/agent-core/src/loop/assistant-stream.ts', "import '../text-generation'"],
    ['packages/agent-core/src/execution/telemetry.ts', "import '../loop/model-loop'"],
    ['packages/agent-core/src/execution/model-step-retry.ts', "import '../text-generation'"],
    ['packages/agent-core/src/execution/contracts.ts', "export * from '../loop/tool-executor'"],
    ['packages/agent-core/src/text-generation.ts', "import './loop/model-loop'"],
    [
      'packages/ai-providers/src/adapters/openai.js',
      "import '../index'",
      ['../index', '../transport/provider-error', '../provider/contracts']
    ],
    ['packages/ai-providers/src/adapters/openai.js', "import '..'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '@mico/ai-providers'"],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import '../index'",
      ['../index', '../execution/contracts', '@mico/agent-core']
    ],
    ['packages/agent-core/src/loop/model-loop.js', "import '..'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '@mico/agent-core'"],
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
    ['src/main/ai/workspace/example.js', "import '@mico/plugin-knowledge'"],
    [
      'src/main/ai/memory/example.test.ts',
      "import { createWorkspaceTools } from '@mico/agent-runtime'"
    ],
    ['src/main/ai/models/example.ts', "import { ModelSelectionError } from '@mico/agent-runtime'"],
    ['src/main/desktop/system-settings.ts', "import '@mico/plugin-governance'"],
    ['src/main/ipc/handlers/agents.ts', "import '@mico/coding-agent/primitives'"],
    ['src/main/ai/session/example.js', "import '../memory'"],
    ['packages/coding-agent/src/tools/example.js', "export * from '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/tools/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol/schemas'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/agent-core'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/protocol'"],
    ['packages/coding-agent/src/kernel/session.ts', "import '@mico/protocol/schemas'"],
    ['packages/coding-agent/src/kernel/session.ts', "import 'node:fs'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '@mico/protocol'"],
    ['packages/coding-agent/src/tools/contract.ts', "import '../ports/tool-contract'"],
    ['packages/coding-agent/src/testing.ts', "import './kernel'"],
    ['packages/coding-agent/src/index.ts', "import './kernel/index'"],
    ['packages/coding-agent/src/tools/bash-tool.test.js', "import '../index'"],
    ['packages/plugin-governance/src/index.ts', "import '@mico/coding-agent'"],
    ['packages/plugin-governance/src/index.ts', "import '@mico/coding-agent/primitives'"],
    ['packages/plugin-code-mode/src/plugin.ts', "import '@mico/coding-agent'"],
    ['packages/plugin-context/src/plugin.ts', "import '@mico/coding-agent/primitives'"],
    ['packages/plugin-knowledge/src/plugin.ts', "import '@mico/coding-agent'"],
    ['packages/plugin-subagents/src/plugin.ts', "import '@mico/coding-agent/primitives'"],
    ['packages/plugin-code-mode/src/sandbox/executor.test.ts', "import '../index'"],
    ['packages/plugin-code-mode/src/ports/dispatch.ts', "import '@mico/coding-agent/primitives'"],
    ['packages/plugin-code-mode/src/ports/store.ts', "import '@mico/protocol'"],
    ['packages/plugin-code-mode/src/sandbox/replay-runner.ts', "import '../ports/store'"],
    ['packages/plugin-code-mode/src/nested-runner.ts', "import './ports/dispatch'"],
    ['packages/agent-runtime/src/runtime/coding-agent.ts', "import '@mico/coding-agent'"],
    [
      'packages/agent-runtime/src/runtime/coding-agent.ts',
      "import '@mico/coding-agent/primitives'"
    ],
    ['packages/agent-runtime/src/runtime/coding-agent.ts', "import '../ports'"],
    ['packages/agent-runtime/src/runtime/turn/executor.ts', "import '../../models/model-profile'"],
    ['packages/agent-runtime/src/runtime/turn/executor.ts', "import '../../presentation/display'"],
    ['packages/agent-runtime/src/runtime/workspace-tools.ts', "import '../bridges'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '@mico/plugin-code-mode'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '@mico/plugin-context'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '@mico/plugin-governance'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '@mico/plugin-knowledge'"],
    ['packages/agent-runtime/src/bridges/index.ts', "import '@mico/plugin-subagents'"],
    [
      'packages/agent-runtime/src/presets/create-agent-session.ts',
      "import '@mico/plugin-governance'"
    ],
    [
      'packages/agent-runtime/src/presets/create-agent-session.ts',
      "import '../runtime/agent-session'"
    ],
    ['packages/agent-runtime/src/ports/thread-store.ts', "import '@mico/protocol'"],
    ['packages/agent-runtime/src/index.ts', "import './presets'"],
    ['packages/agent-runtime/src/index.ts', "import './ports'"],
    [
      'packages/agent-runtime/tests/tools/protocol.test.ts',
      "import '../../src/runtime/workspace-tools'"
    ],
    ['packages/protocol/src/types/example.js', "export * from './skills'"],
    ['packages/protocol/src/schemas/example.js', "import 'zod'"],
    ['packages/protocol/src/schemas/example.js', "import '../types/skills'"],
    ['packages/protocol/src/schemas/example.test.ts', "import { describe } from 'vitest'"],
    ['src/renderer/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol/schemas'"],
    ['src/preload/example.js', "import '@mico/protocol'"],
    ['src/main/example.js', "import '@mico/protocol/schemas'"],
    ['src/main/ai/session/example.js', "import '@mico/coding-agent'"],
    ['src/main/ai/session/example.js', "import '@mico/agent-runtime'"],
    ['packages/eval/src/runner.js', "import '@mico/coding-agent'"],
    ['packages/eval/src/runner.js', "import '@mico/agent-runtime'"],
    ['packages/eval/src/runner.js', "import '@mico/ai-providers/testing'"],
    ['packages/eval/src/runner.js', "import '@mico/protocol/schemas'"],
    ['packages/agent-core/src/execution/telemetry.ts', "import './contracts'"],
    ['packages/agent-core/src/text-generation.ts', "import './execution/model-step-retry'"],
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
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../transport/url'"],
    ['packages/ai-providers/src/provider/thinking-preferences.ts', "import './contracts'"],
    ['packages/plugin-governance/src/policy/evaluator.ts', "import '../ports/approval-grants'"],
    ['packages/eval/src/scenarios/fault-injection.ts', "import '../types/core'"],
    ['packages/eval/src/types/index.ts', "import './telemetry'"],
    ['src/renderer/components/settings/more/about-settings.tsx', "import '../settings-navigation'"],
    ['packages/agent-core/src/loop/model-loop.ts', "import '../execution/telemetry'"],
    ['packages/ai-providers/src/adapters/openai.js', "import '../types'"],
    ['packages/ai-providers/src/adapters/openai.test.js', "import '../index'"],
    ['packages/ai-providers/src/__tests__/test-helpers.js', "import '../index'"]
  ])('user checks %s when importing %s, then lint accepts it', (file, code) => {
    expect(check(file, code)).toEqual([])
  })
})
