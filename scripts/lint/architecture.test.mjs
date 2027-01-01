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
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/coding-agent/knowledge', 'src/main/ai/session/']
    ],
    ['src/main/ai/memory/repository.ts', "import type { MemoryRecord } from '@mico/coding-agent'"],
    ['src/main/ai/mcp/connection.ts', "export { redactSecrets } from '@mico/coding-agent'"],
    ['src/main/desktop/system-settings.ts', "import('@mico/coding-agent')"],
    ['src/main/ipc/handlers/agents.ts', "require('@mico/coding-agent')"],
    ['src/main/desktop/system-settings.ts', "import '@mico/code-mode'"],
    ['src/main/ai/workspace/example.js', "import '@mico/code-mode'"],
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
      'packages/code-mode/src/sandbox/executor.ts',
      "import 'electron'",
      ['code-mode', 'electron', 'host port interfaces', 'src/main/']
    ],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@shared/data/types'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@main/ai/memory'"],
    [
      'packages/code-mode/src/sandbox/executor.ts',
      "import '@mico/coding-agent'",
      ['code-mode', '@mico/coding-agent', 'pure QuickJS sandbox substrate']
    ],
    [
      'packages/code-mode/src/sandbox/executor.ts',
      "import '@mico/agent-core'",
      ['code-mode', '@mico/agent-core', 'pure QuickJS sandbox substrate']
    ],
    ['packages/code-mode/src/sandbox/executor.ts', "import 'ai'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@ai-sdk/react'"],
    [
      'packages/agent-core/src/example.js',
      "import '@mico/coding-agent'",
      ['agent-core', '@mico/coding-agent', 'ToolExecutionPort', 'agent-core, ai-providers']
    ],
    ['packages/agent-core/src/example.js', "import '@mico/code-mode'"],
    ['packages/ai-providers/src/example.js', "import '@mico/coding-agent'"],
    ['packages/ai-providers/src/example.js', "import '@mico/code-mode'"],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/tools'",
      [
        '@mico/coding-agent/tools',
        '@mico/coding-agent',
        '@mico/coding-agent/knowledge',
        '@mico/coding-agent/sandbox'
      ]
    ],
    [
      'src/main/example.js',
      "import '@mico/coding-agent/src/runtime/coding-agent'",
      ['@mico/coding-agent/src/runtime/coding-agent', '@mico/coding-agent']
    ],
    [
      'src/main/example.js',
      "import '@mico/code-mode/sandbox/executor'",
      ['@mico/code-mode/sandbox/executor', '@mico/code-mode', 'packages/code-mode/src/index.ts']
    ],
    [
      'src/renderer/example.js',
      "import '@mico/coding-agent'",
      ['@mico/coding-agent', '@mico/protocol']
    ],
    ['src/renderer/example.js', "import '@mico/code-mode'", ['@mico/code-mode', '@mico/protocol']],
    [
      'src/renderer/example.js',
      "import '@mico/coding-agent/knowledge'",
      ['@mico/coding-agent/knowledge', '@mico/protocol']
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
      'packages/code-mode/src/sandbox/executor.ts',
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
    ['packages/code-mode/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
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
    // @mico/code-mode pure leaf & barrel guards
    [
      'packages/code-mode/src/ports/store.ts',
      "import '../sandbox/replay-runner'",
      ['code-mode/src/ports', 'independent of its consumers', '../sandbox/replay-runner']
    ],
    ['packages/code-mode/src/schema/schema-to-ts.ts', "import '../sandbox/sdk-generator'"],
    ['packages/code-mode/src/timing/pausable-clock.ts', "import '../sandbox/executor'"],
    [
      'packages/code-mode/src/sandbox/executor.ts',
      "import '../index'",
      ['../index', 'package barrel index']
    ],
    ['packages/code-mode/src/sandbox/executor.ts', "import '..'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@mico/code-mode'"],
    // @mico/coding-agent strict internal directional layer guards
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import 'ai'"],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '@ai-sdk/react'"],
    [
      'packages/coding-agent/src/governance/ports/session-taint.ts',
      "import '../policy/evaluator'",
      ['governance/ports', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'leaf port interfaces']
    ],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../tools/core/contract'"],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../governance/security/secret-redactor'"
    ],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../knowledge/search/hybrid-bm25'"
    ],
    ['packages/coding-agent/src/ports/task-progress-store.ts', "import '../workspace/snapshot'"],
    [
      'packages/coding-agent/src/ports/observation-store.ts',
      "import '../context/budget/estimator'"
    ],
    ['packages/coding-agent/src/ports/thread-store.ts', "import '../create-agent-session'"],
    [
      'packages/coding-agent/src/knowledge/search/hybrid-bm25.ts',
      "import '../../tools/shell/bash-tool'",
      ['search', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/knowledge/search/hybrid-bm25.ts',
      "import '../../workspace/snapshot'"
    ],
    ['packages/coding-agent/src/knowledge/search/hybrid-bm25.ts', "import '../skills/snapshot'"],
    [
      'packages/coding-agent/src/governance/security/secret-redactor.ts',
      "import '../../tools/core/contract'"
    ],
    [
      'packages/coding-agent/src/governance/security/secret-redactor.ts',
      "import '../authorization/evaluator'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/policy.ts',
      "import '../../tools/knowledge/memory-tools'",
      ['packages/coding-agent/src/knowledge/memory', 'low-level knowledge slice']
    ],
    [
      'packages/coding-agent/src/knowledge/memory/evidence/filesystem.ts',
      "import '../../../workspace/fs/path-policy'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../governance/authorization/evaluator'"
    ],
    ['packages/coding-agent/src/knowledge/memory/policy.ts', "import '../skills/snapshot'"],
    ['packages/coding-agent/src/workspace/outline/index.ts', "import '../snapshot'"],
    [
      'packages/coding-agent/src/knowledge/skills/snapshot.ts',
      "import '../../tools/knowledge/skill-tools'"
    ],
    ['packages/coding-agent/src/knowledge/skills/snapshot.ts', "import '../memory/policy'"],
    ['packages/coding-agent/src/workspace/snapshot.ts', "import '../tools/shell/bash-tool'"],
    [
      'packages/coding-agent/src/context/prompt/title-instructions.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/context/prompt/title-instructions.ts',
      "import '../../create-agent-session'"
    ],
    [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      "import '../assembly/context-builder'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    [
      'packages/coding-agent/src/governance/authorization/evaluator.ts',
      "import '../../tools/core/registry'"
    ],
    [
      'packages/coding-agent/src/governance/verification/expected-checks.ts',
      "import '../../context/assembly/context-builder'",
      ['governance', 'verification']
    ],
    [
      'packages/coding-agent/src/governance/verification/receipt.ts',
      "import '../../tools/core/registry'"
    ],
    [
      'packages/coding-agent/src/governance/information-flow/taint-gate.ts',
      "import '../../runtime/coding-agent'"
    ],
    ['packages/coding-agent/src/runtime/session/model-profile.ts', "import '../turn/executor'"],
    [
      'packages/coding-agent/src/runtime/session/model-profile.ts',
      "import '../../create-agent-session'"
    ],
    ['packages/coding-agent/src/session/presentation/display.ts', "import '../../runtime'"],
    [
      'packages/coding-agent/src/session/memory-session-store.ts',
      "import '../context/prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/session/presentation/display.ts',
      "import '../../create-agent-session'"
    ],
    [
      'packages/coding-agent/src/session/presentation/display.ts',
      "import '../memory-session-store'"
    ],
    [
      'packages/coding-agent/src/session/memory-session-store.ts',
      "import './presentation/display'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../tools/core/registry'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../pipeline/prepare-turn-input'",
      ['context/observations', 'pipeline, assembly, replay, diagnostics, and compaction']
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../replay/replay-anchors'"
    ],
    [
      'packages/coding-agent/src/context/observations/handle-codec.ts',
      "import '../compaction/summary-envelope'"
    ],
    [
      'packages/coding-agent/src/context/compaction/summarizer.ts',
      "import '../pipeline/prepare-turn-input'",
      ['context/compaction', 'pipeline, assembly, replay, and diagnostics']
    ],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../assembly/context-builder'"
    ],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../diagnostics/trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/observations/observation-store.ts',
      "import '../diagnostics/part-preview'"
    ],
    [
      'packages/coding-agent/src/session/memory-session-store.ts',
      "import '../runtime/session/model-profile'"
    ],
    [
      'packages/coding-agent/src/session/memory-session-store.ts',
      "import '../runtime/session/runtime'"
    ],
    [
      'packages/coding-agent/src/session/memory-session-store.ts',
      "import '../create-agent-session'"
    ],
    ['packages/coding-agent/src/tools/execution/batch.ts', "import '../../runtime/coding-agent'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '../../extensions/runner'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '../../agents/orchestration'"],
    [
      'packages/coding-agent/src/extensions/builtin/frontier.ts',
      "import '../../agents/orchestration'"
    ],
    [
      'packages/coding-agent/src/extensions/builtin/frontier.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/agents/orchestration/execution/runner.ts',
      "import '../../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/agents/orchestration/execution/runner.ts',
      "import '../../../create-agent-session'"
    ],
    [
      'packages/coding-agent/src/runtime/turn/executor.ts',
      "import '../../create-agent-session'",
      ['../../create-agent-session', '../ports']
    ],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '../testing'"],
    ['packages/coding-agent/src/create-agent-session.ts', "import './testing'"],
    // Narrow leaf sub-export isolation (knowledge.ts & sandbox.ts)
    [
      'packages/coding-agent/src/knowledge.ts',
      "import './runtime/coding-agent'",
      ['knowledge.ts', 'pure leaf export']
    ],
    ['packages/coding-agent/src/knowledge.ts', "import './tools/core/registry'"],
    ['packages/coding-agent/src/knowledge.ts', "import './agents/orchestration'"],
    ['packages/coding-agent/src/knowledge.ts', "import './governance/authorization/evaluator'"],
    [
      'packages/coding-agent/src/sandbox.ts',
      "import './runtime/coding-agent'",
      ['sandbox.ts', 'narrow sandbox/toolchain leaf export']
    ],
    ['packages/coding-agent/src/sandbox.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/sandbox.ts', "import './agents/isolation'"],
    // Barrel self-import prevention
    [
      'packages/coding-agent/src/runtime/coding-agent.ts',
      "import '../index'",
      ['../index', 'package entry barrels']
    ],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '..'"],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '@mico/coding-agent'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '@mico/coding-agent/knowledge'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '@mico/coding-agent/sandbox'"],
    // Other package internal guards
    ['packages/ai-providers/src/provider/contracts.ts', "import '../adapters/ollama'"],
    ['packages/eval/src/scenarios/fault-injection.ts', "import '../fault-probe'"],
    ['packages/eval/src/types/index.ts', "import '../scenarios'"],
    ['src/renderer/components/settings/agents/agents-settings.tsx', "import '../settings-main'"],
    ['packages/ai-providers/src/replay/transform-messages.ts', "import '../adapters/ollama'"],
    ['packages/ai-providers/src/transport/provider-error.ts', "import '../provider-registry'"],
    ['packages/ai-providers/src/adapters/ollama.ts', "import '../create-provider'"],
    ['packages/agent-core/src/loop/assistant-stream.ts', "import '../text-generation'"],
    ['packages/agent-core/src/execution/telemetry.ts', "import '../loop/model-loop'"],
    ['packages/agent-core/src/execution/model-step-retry.ts', "import '../text-generation'"],
    ['packages/agent-core/src/execution/contracts.ts', "export * from '../loop/tool-batch'"],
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
    ['src/main/ai/workspace/example.js', "import '@mico/coding-agent/knowledge'"],
    [
      'src/main/ai/memory/example.test.ts',
      "import { createWorkspaceTools } from '@mico/coding-agent'"
    ],
    ['src/main/ai/models/example.ts', "import { ModelSelectionError } from '@mico/coding-agent'"],
    ['src/main/desktop/system-settings.ts', "import '@mico/coding-agent/sandbox'"],
    ['src/main/ipc/handlers/agents.ts', "import '@mico/coding-agent/sandbox'"],
    ['src/main/ai/session/example.js', "import '../memory'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@mico/ai-providers'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@mico/protocol'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import '@mico/protocol/schemas'"],
    ['packages/code-mode/src/sandbox/executor.ts', "import 'node:worker_threads'"],
    ['packages/code-mode/src/sandbox/executor.test.ts', "import '../index'"],
    ['packages/code-mode/src/ports/store.ts', "import '@mico/protocol'"],
    ['packages/code-mode/src/sandbox/replay-runner.ts', "import '../ports/store'"],
    ['packages/coding-agent/src/tools/example.js', "export * from '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/code-mode'"],
    ['packages/coding-agent/src/tools/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol/schemas'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '@mico/protocol'"],
    [
      'packages/coding-agent/src/ports/session-store.ts',
      "import '../governance/ports/approval-grants'"
    ],
    [
      'packages/coding-agent/src/governance/authorization/evaluator.ts',
      "import '../ports/approval-grants'"
    ],
    [
      'packages/coding-agent/src/governance/verification/expected-checks.ts',
      "import '../shell/analyzed-command'"
    ],
    [
      'packages/coding-agent/src/governance/verification/workspace-hash.ts',
      "import '../../workspace/fs/tracked-path'"
    ],
    ['packages/coding-agent/src/tools/core/contract.ts', "import '../../ports/tool-contract'"],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../observations/handle-codec'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../observations/projection-state'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../replay/replay-anchors'"
    ],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '../ports/session-store'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../session/model-profile'"],
    [
      'packages/coding-agent/src/runtime/turn/executor.ts',
      "import '../../session/presentation/display'"
    ],
    ['packages/coding-agent/src/session/presentation/display.ts', "import './tool-trace'"],
    [
      'packages/coding-agent/src/context/compaction/summarizer.ts',
      "import '../prompt/summary-instructions'"
    ],
    [
      'packages/coding-agent/src/context/prompt/skill-discovery.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    [
      'packages/coding-agent/src/context/prompt/skill-discovery.ts',
      "import '../../knowledge/search/hybrid-bm25'"
    ],
    ['packages/coding-agent/src/workspace/sources.ts', "import '../knowledge/skills/snapshot'"],
    ['packages/coding-agent/src/create-agent-session.ts', "import './runtime/agent-session'"],
    [
      'packages/coding-agent/src/knowledge/memory/evidence/verify.ts',
      "import '../../../workspace/outline'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../governance/security/secret-redactor'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/recall/ranking.ts',
      "import '../../search/text-primitives'"
    ],
    ['packages/coding-agent/src/knowledge/skills/lint.ts', "import '../search/hybrid-bm25'"],
    ['packages/coding-agent/src/knowledge.ts', "import './knowledge/skills/snapshot'"],
    [
      'packages/coding-agent/src/knowledge.ts',
      "export { MemoryVersionSchema } from '@mico/protocol/schemas'"
    ],
    ['packages/coding-agent/src/knowledge.ts', "import './knowledge/memory/evidence'"],
    ['packages/coding-agent/src/knowledge.ts', "import './knowledge/memory/governance'"],
    ['packages/coding-agent/src/knowledge.ts', "import './knowledge/memory/recall'"],
    ['packages/coding-agent/src/knowledge.ts', "import './governance/security/secret-redactor'"],
    ['packages/coding-agent/src/knowledge.ts', "import './ports/mcp'"],
    ['packages/coding-agent/src/sandbox.ts', "import './tools/operations/process/bash'"],
    ['packages/coding-agent/src/sandbox.ts', "import './governance/security/secret-redactor'"],
    ['packages/coding-agent/src/testing.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/index.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/index.ts', "import './ports/session-store'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.test.js', "import '../../index'"],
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
    ['src/main/ai/session/example.js', "import '@mico/code-mode'"],
    ['packages/eval/src/runner.js', "import '@mico/coding-agent'"],
    ['packages/eval/src/runner.js', "import '@mico/code-mode'"],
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
