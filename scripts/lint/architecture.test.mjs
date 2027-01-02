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
      "import './ai/session/store/sqlite-session-store'",
      [
        './ai/session/store/sqlite-session-store',
        '@main/ai/session',
        'src/main/ai/session/index.ts'
      ]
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
    [
      'src/main/ai/memory/store/repository.ts',
      "import type { MemoryRecord } from '@mico/coding-agent'"
    ],
    ['src/main/ai/mcp/connection.ts', "export { redactSecrets } from '@mico/coding-agent'"],
    ['src/main/desktop/settings/system-settings.ts', "import('@mico/coding-agent')"],
    ['src/main/ipc/handlers/agents.ts', "require('@mico/coding-agent')"],
    ['src/main/ipc/register.ts', "import '@mico/coding-agent'"],
    ['src/main/ipc/register.ts', "import '@mico/code-mode'"],
    ['src/main/ipc/transport/define-channel.ts', "import '@mico/coding-agent'"],
    ['src/main/ipc/transport/event-emitter.ts', "import '@mico/code-mode'"],
    ['src/main/desktop/settings/system-settings.ts', "import '@mico/code-mode'"],
    ['src/main/ai/workspace/example.js', "import '@mico/code-mode'"],
    [
      'src/main/ai/session/example.js',
      "import '../models/index/../resolver'",
      ['../models/index/../resolver', '@main/ai/models', 'src/main/ai/models/index.ts']
    ],
    ['src/main/example.js', "import '@renderer/../main/ai/session/store/sqlite-session-store'"],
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
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import 'electron'",
      ['code-mode', 'electron', 'host port interfaces', 'src/main/']
    ],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@shared/data/types'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@main/ai/memory'"],
    [
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import '@mico/coding-agent'",
      ['code-mode', '@mico/coding-agent', 'pure QuickJS sandbox substrate']
    ],
    [
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import '@mico/agent-core'",
      ['code-mode', '@mico/agent-core', 'pure QuickJS sandbox substrate']
    ],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import 'ai'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@ai-sdk/react'"],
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
      "import '@mico/code-mode/runtime/realm-runner'",
      ['@mico/code-mode/runtime/realm-runner', '@mico/code-mode', 'packages/code-mode/src/index.ts']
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
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import '@mico/eval'",
      ['@mico/eval', 'Production packages']
    ],
    [
      'src/main/example.js',
      "import '@mico/ui/lib/utils'",
      ['main', '@mico/ui/lib/utils', '@shared/*', 'IPC']
    ],
    ['src/renderer/example.js', "import '@mico/ui/styles/missing.css'"],
    ['src/shared/example.js', "import '@mico/protocol/src/knowledge/skills'"],
    [
      'src/preload/example.js',
      "import '../../packages/protocol/src/index'",
      ['../../packages/protocol/src/index', '@mico/protocol']
    ],
    ['packages/protocol/src/example.js', "import 'zod'"],
    ['packages/protocol/src/example.js', "import './tools/mcp.schema'"],
    ['packages/protocol/src/example.js', "import './schemas'"],
    ['packages/protocol/src/example.js', "import 'node:fs'"],
    ['packages/protocol/src/schemas.ts', "import 'node:fs'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import '@vscode/ripgrep'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import 'ai'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import {} from 'ai'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "export {} from 'ai'"],
    [
      'packages/protocol/src/tools/mcp.schema.ts',
      "import { generateText } from 'ai'",
      ['protocol-schemas', 'ai', 'zod', 'vitest']
    ],
    ['packages/protocol/src/conversation/chat.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/ai-providers/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/agent-core/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/code-mode/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    ['packages/coding-agent/src/example.ts', "import type { UIMessageChunk } from 'ai'"],
    [
      'packages/protocol/src/tools/mcp.schema.ts',
      "import { type UIMessageChunk, generateText } from 'ai'"
    ],
    [
      'packages/protocol/src/tools/mcp.schema.ts',
      "export { type UIMessageChunk, generateText } from 'ai'"
    ],
    ['packages/protocol/src/tools/mcp.schema.ts', "export * from 'ai'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import('ai')"],
    ['packages/protocol/src/tools/mcp.schema.ts', "require('ai')"],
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
    // @mico/code-mode pure leaf, domain directional & barrel guards
    [
      'packages/code-mode/src/ports/store.ts',
      "import '../replay/runner'",
      ['code-mode/src/ports', 'independent of its consumers', '../replay/runner']
    ],
    ['packages/code-mode/src/schema/schema-to-ts.ts', "import '../sdk/render'"],
    [
      'packages/code-mode/src/schema/schema-to-ts.ts',
      "import 'zod'",
      ['code-mode/src/schema', 'Zod-free']
    ],
    ['packages/code-mode/src/timing/pausable-clock.ts', "import '../runtime/realm-runner'"],
    [
      'packages/code-mode/src/contracts/limits.ts',
      "import '../ports/store'",
      ['code-mode/src/contracts', 'independent of its consumers']
    ],
    [
      'packages/code-mode/src/contracts/preludes.ts',
      "import 'quickjs-emscripten'",
      ['Only packages/code-mode/src/runtime/', 'quickjs-emscripten']
    ],
    [
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import '../worker/host'",
      ['code-mode/src/runtime', 'isolated from ports, schema, sdk, replay, and worker']
    ],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '../sdk/render'"],
    [
      'packages/code-mode/src/sdk/catalog-cache.ts',
      "import '../worker/protocol'",
      ['code-mode/src/sdk', 'independent of timing, runtime, worker, and replay']
    ],
    ['packages/code-mode/src/sdk/render.ts', "import '../replay/log'"],
    [
      'packages/code-mode/src/replay/runner.ts',
      "import '../runtime/realm-runner'",
      ['code-mode/src/replay', 'independent of schema, timing, runtime, worker, and sdk']
    ],
    ['packages/code-mode/src/replay/log.ts', "import 'quickjs-emscripten'"],
    [
      'packages/code-mode/src/worker/protocol.ts',
      "import './entry'",
      ['worker/protocol', 'pure wire contract leaf']
    ],
    [
      'packages/code-mode/src/worker/entry.ts',
      "import './host'",
      ['worker/entry', 'strip-only worker entrypoint']
    ],
    [
      'packages/code-mode/src/worker/host.ts',
      "import '../sdk/catalog-cache'",
      ['Main-thread worker host and pool', 'never loads quickjs-emscripten or SDK codegen']
    ],
    ['packages/code-mode/src/worker/host.ts', "import '../runtime/realm-runner'"],
    ['packages/code-mode/src/worker/host.ts', "import './entry'"],
    ['packages/code-mode/src/worker/host.ts', "import 'quickjs-emscripten'"],
    ['packages/code-mode/src/worker/pool.ts', "import '../replay/runner'"],
    [
      'packages/code-mode/src/runtime/realm-runner.ts',
      "import '../index'",
      ['../index', 'package barrel index']
    ],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '..'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@mico/code-mode'"],
    // @mico/coding-agent strict internal directional layer guards
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import 'ai'"],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '@ai-sdk/react'"],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../runtime/coding-agent'",
      ['../runtime/coding-agent', 'ports', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/ports/session-store.ts',
      "import '../governance/sandbox-posture'",
      ['ports', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/ports/session-store.ts',
      "import '../governance/authorization/evaluator'"
    ],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '../tools/contract/contract'"],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../governance/security/secret-redactor'"
    ],
    [
      'packages/coding-agent/src/ports/tool-contract.ts',
      "import '../knowledge/search/hybrid-bm25'"
    ],
    ['packages/coding-agent/src/ports/subagent-store.ts', "import '../workspace/snapshot'"],
    ['packages/coding-agent/src/ports/session-store.ts', "import '../context/budget/estimator'"],
    ['packages/coding-agent/src/ports/session-store.ts', "import '../create-agent-session'"],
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
      "import '../../tools/contract/contract'"
    ],
    [
      'packages/coding-agent/src/governance/security/secret-redactor.ts',
      "import '../authorization/evaluator'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../tools/knowledge/memory-tools'",
      ['packages/coding-agent/src/knowledge/memory', 'low-level knowledge slice']
    ],
    [
      'packages/coding-agent/src/knowledge/memory/evidence/filesystem.ts',
      "import '../../../governance/path-policy'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/knowledge/memory/governance.ts',
      "import '../../governance/authorization/evaluator'"
    ],
    ['packages/coding-agent/src/knowledge/memory/governance.ts', "import '../skills/snapshot'"],
    ['packages/coding-agent/src/workspace/outline/index.ts', "import '../snapshot'"],
    [
      'packages/coding-agent/src/knowledge/skills/snapshot.ts',
      "import '../../tools/knowledge/skill-tools'"
    ],
    ['packages/coding-agent/src/knowledge/skills/snapshot.ts', "import '../memory/governance'"],
    ['packages/coding-agent/src/knowledge/skills/files.ts', "import '../../workspace/snapshot'"],
    ['packages/coding-agent/src/workspace/snapshot.ts', "import '../tools/shell/bash-tool'"],
    [
      'packages/coding-agent/src/workspace/project-guidance.ts',
      "import '../knowledge/skills/snapshot'",
      ['workspace', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/workspace/paths.ts',
      "import '../governance/path-policy'",
      ['workspace', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/governance/path-policy.ts',
      "import './authorization/evaluator'",
      ['governance/path-policy', 'low-level governance leaf']
    ],
    ['packages/coding-agent/src/governance/path-policy.ts', "import './shell'"],
    [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      "import '../../runtime/coding-agent'",
      ['context/prompt', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      "import '../../create-agent-session'"
    ],
    [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      "import '../assembly/context-builder'"
    ],
    [
      'packages/coding-agent/src/context/prompt/system-prompt.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    [
      'packages/coding-agent/src/context/prompt/policy-sections.ts',
      "import '../../knowledge/search/hybrid-bm25'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../knowledge/search/hybrid-bm25'"
    ],
    [
      'packages/coding-agent/src/governance/authorization/evaluator.ts',
      "import '../../tools/registry/registry'"
    ],
    [
      'packages/coding-agent/src/governance/verification/anti-cheat.ts',
      "import '../../context/assembly/context-builder'",
      ['governance', 'verification']
    ],
    [
      'packages/coding-agent/src/governance/verification/receipt.ts',
      "import '../../tools/registry/registry'"
    ],
    [
      'packages/coding-agent/src/governance/information-flow/taint-policy.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/governance/sandbox-posture.ts',
      "import './security/secret-redactor'",
      ['sandbox-posture', 'pure leaf']
    ],
    ['packages/coding-agent/src/governance/sandbox-posture.ts', "import '../ports/tool-contract'"],
    [
      'packages/coding-agent/src/governance/shell/analyzed-command.ts',
      "import '../authorization/evaluator'",
      ['governance/shell', 'authorization, information-flow, and verification']
    ],
    [
      'packages/coding-agent/src/governance/shell/analyzed-command.ts',
      "import '../information-flow/taint-policy'"
    ],
    [
      'packages/coding-agent/src/governance/shell/analyzed-command.ts',
      "import '../verification/receipt'"
    ],
    [
      'packages/coding-agent/src/governance/verification/anti-cheat-scanners.ts',
      "import '../authorization/evaluator'",
      ['governance/verification', 'authorization and information-flow']
    ],
    [
      'packages/coding-agent/src/governance/verification/anti-cheat-scanners.ts',
      "import '../information-flow/taint-policy'"
    ],
    ['packages/coding-agent/src/runtime/session/model-profile.ts', "import '../turn/executor'"],
    [
      'packages/coding-agent/src/runtime/session/model-profile.ts',
      "import '../../create-agent-session'"
    ],
    ['packages/coding-agent/src/session/presentation/display.ts', "import '../../runtime'"],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../../context/prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/session/presentation/display.ts',
      "import '../../create-agent-session'"
    ],
    [
      'packages/coding-agent/src/session/presentation/display.ts',
      "import '../store/memory-session-store'"
    ],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../presentation/display'"
    ],
    [
      'packages/coding-agent/src/session/tree/session-tree.ts',
      "import '../store/memory-session-store'",
      ['session/tree', 'session/store']
    ],
    ['packages/coding-agent/src/session/tree/session-tree.ts', "import '../tool-replay'"],
    ['packages/coding-agent/src/session/tree/session-tree.ts', "import '../presentation/display'"],
    [
      'packages/coding-agent/src/session/tool-replay.ts',
      "import './tree/session-tree'",
      ['tool-replay', 'pure leaf']
    ],
    ['packages/coding-agent/src/session/tool-replay.ts', "import './store/memory-session-store'"],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../tools/registry/registry'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../../runtime/coding-agent'"
    ],
    [
      'packages/coding-agent/src/context/budget/estimator.ts',
      "import '../observations/handle-codec'",
      ['context/budget', 'independent of its consumers']
    ],
    [
      'packages/coding-agent/src/context/budget/calibration.ts',
      "import '../../ports/session-store'"
    ],
    [
      'packages/coding-agent/src/context/trace-collector.ts',
      "import './diagnostics/part-preview'",
      ['trace-collector', 'pure leaf']
    ],
    ['packages/coding-agent/src/context/trace-collector.ts', "import './budget/estimator'"],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../pipeline/prepare-turn-input'",
      [
        'context/observations',
        'budget, prompt, trace-collector, replay-anchors, pipeline, assembly, diagnostics, and compaction'
      ]
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../budget/estimator'"
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../../knowledge/search/hybrid-bm25'"
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../replay-anchors'"
    ],
    [
      'packages/coding-agent/src/context/observations/projection-state.ts',
      "import '../trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/observations/handle-codec.ts',
      "import '../compaction/summary-envelope'"
    ],
    [
      'packages/coding-agent/src/context/replay-anchors.ts',
      "import './observations/handle-codec'",
      [
        'context/replay-anchors',
        'observations, prompt, trace-collector, compaction, pipeline, assembly, and diagnostics'
      ]
    ],
    ['packages/coding-agent/src/context/replay-anchors.ts', "import './prompt/system-prompt'"],
    ['packages/coding-agent/src/context/replay-anchors.ts', "import './compaction/cut-point'"],
    [
      'packages/coding-agent/src/context/replay-anchors.ts',
      "import './pipeline/prepare-turn-input'"
    ],
    ['packages/coding-agent/src/context/replay-anchors.ts', "import './assembly/context-builder'"],
    ['packages/coding-agent/src/context/replay-anchors.ts', "import './trace-collector'"],
    [
      'packages/coding-agent/src/context/replay-anchors.ts',
      "import './diagnostics/projection-snapshot'"
    ],
    [
      'packages/coding-agent/src/context/compaction/summarizer.ts',
      "import '../pipeline/prepare-turn-input'",
      [
        'context/compaction',
        'pipeline, assembly, prompt, replay-anchors, trace-collector, and diagnostics'
      ]
    ],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../assembly/context-builder'"
    ],
    [
      'packages/coding-agent/src/context/compaction/summarizer.ts',
      "import '../prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/compaction/history-extractors.ts',
      "import '../replay-anchors'"
    ],
    [
      'packages/coding-agent/src/context/observations/observation-store.ts',
      "import '../diagnostics/part-preview'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../assembly/context-builder'",
      ['context/pipeline', 'assembly, compaction, prompt, and diagnostics']
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../compaction/summarizer'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../diagnostics/projection-snapshot'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../diagnostics/part-preview'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../diagnostics/trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../diagnostics/projection-snapshot'",
      ['context/assembly', 'pipeline, prompt, observations, and diagnostics']
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../diagnostics/part-preview'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../diagnostics/trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../pipeline/prepare-turn-input'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../observations/projection-state'"
    ],
    [
      'packages/coding-agent/src/context/diagnostics/projection-snapshot.ts',
      "import '../pipeline/prepare-turn-input'",
      ['context/diagnostics', 'pipeline and prompt']
    ],
    [
      'packages/coding-agent/src/context/diagnostics/part-preview.ts',
      "import '../prompt/system-prompt'"
    ],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../../runtime/session/model-profile'"
    ],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../../runtime/session/runtime'"
    ],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../../create-agent-session'"
    ],
    ['packages/coding-agent/src/tools/registry/batch.ts', "import '../../runtime/coding-agent'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '../../extensions/runner'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '../../agents/orchestration'"],
    // Strict 4-tier acyclic tools/ DAG (T3 -> T2 -> T1 -> T0) & operations/ DAG (O3 -> O2 -> O1 -> O0)
    [
      'packages/coding-agent/src/tools/contract/contract.ts',
      "import '../output/structured-json'",
      ['tools/contract (T0)', 'pure leaf inside tools/']
    ],
    ['packages/coding-agent/src/tools/contract/limits.ts', "import '../operations/filesystem'"],
    [
      'packages/coding-agent/src/tools/output/structured-json.ts',
      "import '../contract/contract'",
      ['tools/output (T0)', 'pure leaf inside tools/']
    ],
    ['packages/coding-agent/src/tools/output/truncate.ts', "import '../registry/registry'"],
    [
      'packages/coding-agent/src/tools/operations/filesystem.ts',
      "import '../filesystem/edit-tool'",
      ['tools/operations (T1)', 'tools/registry, domain tools, and tools/code-mode']
    ],
    ['packages/coding-agent/src/tools/operations/bash.ts', "import '../registry/registry'"],
    ['packages/coding-agent/src/tools/operations/bash.ts', "import '../code-mode/run-code-tool'"],
    [
      'packages/coding-agent/src/tools/registry/registry.ts',
      "import '../operations/bash'",
      ['tools/registry (T1)', 'tools/operations, domain tools, and tools/code-mode']
    ],
    ['packages/coding-agent/src/tools/registry/preparation.ts', "import '../filesystem/read-tool'"],
    ['packages/coding-agent/src/tools/registry/batch.ts', "import '../code-mode/nested-runner'"],
    [
      'packages/coding-agent/src/tools/operations/paths.ts',
      "import './toolchains/macos'",
      ['O0 leaves', 'toolchains, sandbox, bash, and filesystem']
    ],
    ['packages/coding-agent/src/tools/operations/cmd.ts', "import './sandbox/mxc'"],
    ['packages/coding-agent/src/tools/operations/child.ts', "import './bash'"],
    ['packages/coding-agent/src/tools/operations/types.ts', "import './filesystem'"],
    [
      'packages/coding-agent/src/tools/operations/file-mutation-queue.ts',
      "import './sandbox/seatbelt'"
    ],
    [
      'packages/coding-agent/src/tools/operations/toolchains/discovery.ts',
      "import '../sandbox/seatbelt'",
      ['toolchains (O1)', 'sandbox, bash, and filesystem']
    ],
    ['packages/coding-agent/src/tools/operations/toolchains/macos.ts', "import '../bash'"],
    ['packages/coding-agent/src/tools/operations/toolchains/windows.ts', "import '../filesystem'"],
    [
      'packages/coding-agent/src/tools/operations/sandbox/seatbelt.ts',
      "import '../bash'",
      ['sandbox (O2)', 'bash and filesystem facades']
    ],
    ['packages/coding-agent/src/tools/operations/sandbox/bwrap.ts', "import '../filesystem'"],
    [
      'packages/coding-agent/src/tools/filesystem/edit-tool.ts',
      "import '../shell/bash-tool'",
      ['tools/filesystem (T2)', 'sibling domain tools and tools/code-mode']
    ],
    ['packages/coding-agent/src/tools/filesystem/read-tool.ts', "import '../code-mode/binding'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.ts', "import '../filesystem/read-tool'"],
    ['packages/coding-agent/src/tools/mcp/catalog.ts', "import '../tasks/dependencies'"],
    [
      'packages/coding-agent/src/tools/knowledge/save-skill.ts',
      "import '../filesystem/file-content-tracker'"
    ],
    ['packages/coding-agent/src/tools/tasks/task-progress-tool.ts', "import '../mcp/catalog'"],
    ['packages/coding-agent/src/tools/context/read-tool-result.ts', "import '../code-mode/result'"],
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
    // Strict 5-tier acyclic runtime/ guards (R4 -> R3 -> R2 -> R1 -> R0)
    [
      'packages/coding-agent/src/runtime/errors.ts',
      "import './session/model-profile'",
      ['runtime/errors', 'pure leaf inside runtime/']
    ],
    ['packages/coding-agent/src/runtime/errors.ts', "import './turn/executor'"],
    [
      'packages/coding-agent/src/runtime/session/runtime.ts',
      "import '../guards/plan-fence-gate'",
      ['runtime/session (R0)', 'upper runtime layers']
    ],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../tools/workspace-tools'"],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../compaction/compactor'"],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../step/preparer'"],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../turn/executor'"],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../coding-agent'"],
    ['packages/coding-agent/src/runtime/session/runtime.ts', "import '../agent-session'"],
    [
      'packages/coding-agent/src/runtime/guards/plan-fence-gate.ts',
      "import '../tools/workspace-tools'",
      ['runtime/guards (R1)', 'tools, compaction, step, turn']
    ],
    [
      'packages/coding-agent/src/runtime/guards/taint-trifecta.ts',
      "import '../compaction/compactor'"
    ],
    ['packages/coding-agent/src/runtime/guards/taint-trifecta.ts', "import '../step/preparer'"],
    ['packages/coding-agent/src/runtime/guards/taint-trifecta.ts', "import '../turn/executor'"],
    ['packages/coding-agent/src/runtime/guards/taint-trifecta.ts', "import '../coding-agent'"],
    [
      'packages/coding-agent/src/runtime/tools/tool-wiring.ts',
      "import '../compaction/compactor'",
      ['runtime/tools (R1)', 'compaction, step, turn']
    ],
    ['packages/coding-agent/src/runtime/tools/tool-wiring.ts', "import '../step/ring-assembly'"],
    ['packages/coding-agent/src/runtime/tools/tool-wiring.ts', "import '../turn/capture'"],
    ['packages/coding-agent/src/runtime/tools/workspace-tools.ts', "import '../coding-agent'"],
    [
      'packages/coding-agent/src/runtime/compaction/mid-turn.ts',
      "import '../step/types'",
      ['runtime/compaction (R1)', 'step, turn']
    ],
    ['packages/coding-agent/src/runtime/compaction/automatic.ts', "import '../turn/policy'"],
    ['packages/coding-agent/src/runtime/compaction/compactor.ts', "import '../coding-agent'"],
    ['packages/coding-agent/src/runtime/compaction/compactor.ts', "import '../agent-session'"],
    [
      'packages/coding-agent/src/runtime/step/preparer.ts',
      "import '../turn/capture'",
      ['runtime/step (R2)', 'runtime/turn']
    ],
    ['packages/coding-agent/src/runtime/step/metering.ts', "import '../turn/policy'"],
    ['packages/coding-agent/src/runtime/step/preparer.ts', "import '../coding-agent'"],
    ['packages/coding-agent/src/runtime/step/preparer.ts', "import '../agent-session'"],
    [
      'packages/coding-agent/src/runtime/turn/executor.ts',
      "import '../coding-agent'",
      ['runtime/turn (R3)', 'top runtime facades']
    ],
    ['packages/coding-agent/src/runtime/turn/admission.ts', "import '../agent-session'"],
    ['packages/coding-agent/src/create-agent-session.ts', "import './testing'"],
    // Narrow leaf sub-export isolation (knowledge.ts & sandbox.ts)
    [
      'packages/coding-agent/src/knowledge.ts',
      "import './runtime/coding-agent'",
      ['knowledge.ts', 'pure leaf export']
    ],
    ['packages/coding-agent/src/knowledge.ts', "import './tools/registry/registry'"],
    ['packages/coding-agent/src/knowledge.ts', "import './agents/orchestration'"],
    ['packages/coding-agent/src/knowledge.ts', "import './governance/authorization/evaluator'"],
    [
      'packages/coding-agent/src/sandbox.ts',
      "import './runtime/coding-agent'",
      ['sandbox.ts', 'narrow sandbox/toolchain leaf export']
    ],
    ['packages/coding-agent/src/sandbox.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/sandbox.ts', "import './agents/isolation/worktree-pool'"],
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
    // @mico/ai-providers strict internal directional layer guards (T5 -> T4 -> T3 -> T2 -> T1 -> T0)
    [
      'packages/ai-providers/src/contracts/provider.ts',
      "import '../protocols/ollama/adapter'",
      ['ai-providers/src/contracts', 'independent of its consumers']
    ],
    [
      'packages/ai-providers/src/contracts/errors.ts',
      "import './provider'",
      ['contracts/{errors,json,stream}', 'pure leaves']
    ],
    [
      'packages/ai-providers/src/contracts/json.ts',
      "import 'zod'",
      ['{contracts,faux,negotiation,replay}', 'Zod-free']
    ],
    [
      'packages/ai-providers/src/replay/transform-messages.ts',
      "import 'zod'",
      ['{contracts,faux,negotiation,replay}', 'Zod-free']
    ],
    [
      'packages/ai-providers/src/faux/provider.ts',
      "import '../transport/http-errors'",
      ['ai-providers/src/faux (L1)', 'sibling substrates']
    ],
    ['packages/ai-providers/src/faux/provider.ts', "import '../replay/transform-messages'"],
    [
      'packages/ai-providers/src/streaming/wire-codec.ts',
      "import '../transport/http-errors'",
      ['ai-providers/src/streaming (L1)', 'sibling substrates']
    ],
    [
      'packages/ai-providers/src/replay/transform-messages.ts',
      "import '../protocols/ollama/adapter'",
      ['ai-providers/src/replay (L1)', 'sibling substrates']
    ],
    [
      'packages/ai-providers/src/transport/http-errors.ts',
      "import '../negotiation/request-negotiator'",
      ['ai-providers/src/transport (L1)', 'sibling substrates']
    ],
    ['packages/ai-providers/src/transport/http-errors.ts', "import '../registry'"],
    [
      'packages/ai-providers/src/transport/retry-timing.ts',
      "import './http-errors'",
      ['transport/{url,retry-timing}', 'pure leaves']
    ],
    [
      'packages/ai-providers/src/negotiation/candidate-planner.ts',
      "import '../transport/http-errors'",
      ['negotiation/candidate-planner', 'pure over contracts/ and ./rejection-hints']
    ],
    [
      'packages/ai-providers/src/negotiation/request-negotiator.ts',
      "import '../streaming/wire-codec'",
      ['ai-providers/src/negotiation (L2)', 'streaming, replay, protocols, and composition']
    ],
    [
      'packages/ai-providers/src/protocols/shared.ts',
      "import './anthropic/headers'",
      ['protocols/shared', 'low-level protocol helper']
    ],
    [
      'packages/ai-providers/src/protocols/anthropic/headers.ts',
      "import './wire-framing'",
      ['protocols/anthropic/headers', 'pure header leaf']
    ],
    [
      'packages/ai-providers/src/protocols/anthropic/adapter.ts',
      "import '../openai-responses/continuation'",
      ['protocols/anthropic (L3)', 'isolated from sibling protocols']
    ],
    [
      'packages/ai-providers/src/protocols/ollama/adapter.ts',
      "import '../../negotiation/request-negotiator'",
      ['protocols/ollama (L3)', 'isolated from sibling protocols']
    ],
    [
      'packages/ai-providers/src/protocols/ollama/request.ts',
      "import '../../replay/tool-call-ids'"
    ],
    ['packages/ai-providers/src/protocols/ollama/adapter.ts', "import '../../create-provider'"],
    [
      'packages/ai-providers/src/discovery/discover-models.ts',
      "import '../protocols/openai-compatible/adapter'",
      ['ai-providers/src/discovery', 'decoupled from chat protocol adapters']
    ],
    ['packages/ai-providers/src/discovery/discover-models.ts', "import '../registry'"],
    [
      'packages/ai-providers/src/registry.ts',
      "import './discovery/discover-models'",
      ['ai-providers/src/registry', 'slim chat-only protocol dispatch']
    ],
    [
      'packages/ai-providers/src/create-provider.ts',
      "import './probe'",
      ['ai-providers/src/create-provider', 'discovery, connectivity probe, and faux']
    ],
    [
      'packages/ai-providers/src/faux-provider.ts',
      "import './create-provider'",
      ['ai-providers/src/faux-provider', 'thin subpath barrel over faux/']
    ],
    [
      'packages/ai-providers/src/create-provider.ts',
      "import './__tests__/test-helpers'",
      ['production modules must not import test fixtures']
    ],
    // @mico/eval strict internal directional layer guards (T4 -> T3 -> T2 -> T1 -> T0)
    [
      'packages/eval/src/contracts/scenario.ts',
      "import '../scenarios'",
      ['eval/src/contracts', 'independent of its consumers']
    ],
    [
      'packages/eval/src/contracts/primitives.ts',
      "import './scenario'",
      ['contracts/primitives', 'pure leaf']
    ],
    [
      'packages/eval/src/contracts/trial.ts',
      "import './index'",
      ['contracts modules must not import the contracts barrel index']
    ],
    [
      'packages/eval/src/shared/fs.ts',
      "import '../grading/workspace'",
      ['eval/src/shared (T1)', 'pure over contracts/']
    ],
    [
      'packages/eval/src/scenarios/fault-injection.ts',
      "import '../replay/fault-probe'",
      ['Scenario definitions (T2)', 'independent of evaluation execution and grading']
    ],
    [
      'packages/eval/src/runner/trial-scoring.ts',
      "import '../scenarios/stamina-curve'",
      ['independent of scenario fixtures']
    ],
    [
      'packages/eval/src/replay/fault-probe.ts',
      "import '../manifest/disclosure'",
      ['eval/src/replay (T2)', 'isolated from sibling domains']
    ],
    [
      'packages/eval/src/grading/patch-analysis.ts',
      "import './grader'",
      ['grading leaf modules', 'independent of grader and patch-minimality']
    ],
    [
      'packages/eval/src/evidence/checkpoint-store.ts',
      "import '../reporting/attribution'",
      ['eval/src/evidence (T2b)', 'independent of reporting']
    ],
    [
      'packages/eval/src/telemetry/dossier.ts',
      "import '../reporting/report-diff'",
      ['eval/src/telemetry (T2b)', 'non-attribution reporting']
    ],
    [
      'packages/eval/src/execution/trial-execution.ts',
      "import '../runner/trial-scoring'",
      ['eval/src/execution (T3a)', 'independent of runner']
    ],
    [
      'packages/eval/src/runner/paired-suite.ts',
      "import '../lint'",
      ['eval/src/runner (T3b)', 'independent of scenarios, lint, and replay']
    ],
    [
      'packages/eval/src/runner/paired-suite.ts',
      "import '../__tests__/test-helpers'",
      ['production modules must not import test fixtures']
    ],
    ['src/renderer/components/settings/agents/agents-settings.tsx', "import '../settings-main'"],
    // @mico/agent-core strict internal directional layer guards
    [
      'packages/agent-core/src/usage/provider-usage.ts',
      "import '../contracts/events'",
      ['agent-core/src/usage', 'independent of its consumers']
    ],
    [
      'packages/agent-core/src/timing/turn-clock.ts',
      "import '../telemetry/spans'",
      ['agent-core/src/timing', 'independent of its consumers']
    ],
    [
      'packages/agent-core/src/contracts/errors.ts',
      "import '../usage/provider-usage'",
      ['contracts/{errors,tools}', 'pure leaves']
    ],
    [
      'packages/agent-core/src/contracts/tools.ts',
      "import './events'",
      ['contracts/{errors,tools}', 'pure leaves']
    ],
    [
      'packages/agent-core/src/contracts/events.ts',
      "import '../loop/tool-batch'",
      ['agent-core/src/contracts', 'pure leaf over usage/']
    ],
    [
      'packages/agent-core/src/telemetry/spans.ts',
      "import '../loop/model-loop'",
      ['agent-core/src/telemetry', 'timing, retry, guards, loop, and text-generation']
    ],
    ['packages/agent-core/src/telemetry/collector.ts', "import '../retry/model-step-retry'"],
    [
      'packages/agent-core/src/retry/model-step-retry.ts',
      "import '../text-generation/text-generation'",
      ['agent-core/src/retry', 'usage, telemetry, guards, loop, and text-generation']
    ],
    ['packages/agent-core/src/retry/stall-watchdog.ts', "import '../telemetry/spans'"],
    [
      'packages/agent-core/src/guards/tool-request-key.ts',
      "import '../contracts/tools'",
      ['guards/tool-request-key', 'pure leaf']
    ],
    [
      'packages/agent-core/src/guards/repeated-tool-failures.ts',
      "import '../loop/model-loop'",
      ['agent-core/src/guards', 'usage, timing, telemetry, retry, loop, and text-generation']
    ],
    [
      'packages/agent-core/src/text-generation/text-generation.ts',
      "import '../loop/model-loop'",
      ['agent-core/src/text-generation', 'loop, guards, and usage']
    ],
    [
      'packages/agent-core/src/text-generation/text-generation.ts',
      "import '../guards/tool-request-key'"
    ],
    [
      'packages/agent-core/src/loop/assistant-stream.ts',
      "import '../text-generation/text-generation'",
      ['agent-core/src/loop', 'independent of text-generation']
    ],
    [
      'packages/agent-core/src/loop/tool-call-ids.ts',
      "import './types'",
      ['loop/tool-call-ids', 'pure leaf']
    ],
    [
      'packages/agent-core/src/loop/types.ts',
      "import './assistant-stream'",
      ['loop/types', 'leaf inside loop/']
    ],
    [
      'packages/agent-core/src/loop/assistant-stream.ts',
      "import './tool-batch'",
      ['loop/assistant-stream', 'tool-batch and model-loop']
    ],
    [
      'packages/agent-core/src/loop/tool-batch.ts',
      "import './assistant-stream'",
      ['loop/tool-batch', 'assistant-stream, tool-call-ids, and model-loop']
    ],
    [
      'packages/agent-core/src/loop/model-loop.ts',
      "import '../__tests__/test-helpers'",
      ['production modules must not import test fixtures']
    ],
    [
      'packages/ai-providers/src/protocols/openai-compatible/adapter.ts',
      "import '../../index'",
      ['../../index', '../contracts/provider', '../contracts/errors']
    ],
    ['packages/ai-providers/src/protocols/openai-compatible/adapter.ts', "import '../..'"],
    [
      'packages/ai-providers/src/protocols/openai-compatible/adapter.ts',
      "import '@mico/ai-providers'"
    ],
    [
      'packages/ai-providers/src/create-provider.ts',
      "import './faux-provider'",
      ['./faux-provider', 'package entry barrels']
    ],
    [
      'packages/agent-core/src/loop/model-loop.js',
      "import '../index'",
      ['../index', '../contracts/events', '@mico/agent-core']
    ],
    ['packages/agent-core/src/loop/model-loop.js', "import '..'"],
    ['packages/agent-core/src/loop/model-loop.js', "import '@mico/agent-core'"],
    ['packages/eval/src/runner/paired-suite.ts', "import '../index'"],
    // @mico/protocol strict 5-tier Domain-First DAG (P4 -> P3 -> P2 -> P1 -> P0)
    ['packages/protocol/src/conversation/chat.ts', "import '../index'", ['package entry barrels']],
    [
      'packages/protocol/src/conversation/chat.schema.ts',
      "import '../schemas'",
      ['package entry barrels']
    ],
    [
      'packages/protocol/src/conversation/chat.ts',
      "import '../__tests__/test-helpers'",
      ['production modules must not import test fixtures']
    ],
    [
      'packages/protocol/src/primitives/json.ts',
      "import '../reasoning/reasoning'",
      ['protocol/src/primitives', 'independent of its consumers']
    ],
    [
      'packages/protocol/src/reasoning/reasoning.ts',
      "import '../conversation/chat'",
      ['protocol/src/reasoning', 'independent of its consumers']
    ],
    [
      'packages/protocol/src/permissions/permissions.ts',
      "import '../tools/mcp'",
      ['protocol/src/permissions (P1)', 'primitives/']
    ],
    [
      'packages/protocol/src/knowledge/memory.ts',
      "import '../planning/task-progress'",
      ['protocol/src/knowledge (P1)', 'primitives/']
    ],
    [
      'packages/protocol/src/tools/mcp.ts',
      "import '../conversation/chat'",
      ['protocol/src/tools (P1)', 'primitives/']
    ],
    [
      'packages/protocol/src/tools/mcp.ts',
      "import './trace'",
      ['protocol/src/tools T0 leaves', 'tools/trace']
    ],
    [
      'packages/protocol/src/subagents/records.ts',
      "import '../config/agent-defaults'",
      ['protocol/src/subagents (P2)', 'permissions/, primitives/, and reasoning/']
    ],
    [
      'packages/protocol/src/subagents/subagent.schema.ts',
      "import '../planning/task-graph.schema'",
      ['protocol/src/subagents (P2)', 'permissions/, primitives/, and reasoning/']
    ],
    [
      'packages/protocol/src/subagents/records.ts',
      "import './profiles'",
      ['subagents/records (S0)', 'profiles, tools, and subagent.schema']
    ],
    [
      'packages/protocol/src/context/projection.ts',
      "import '../config/agent-defaults'",
      ['protocol/src/context (P2)', 'knowledge/, primitives/, and reasoning/']
    ],
    [
      'packages/protocol/src/context/measurement.ts',
      "import './projection'",
      ['context/{budget,measurement} (C0)', 'projection and attributed-context']
    ],
    [
      'packages/protocol/src/context/projection.ts',
      "import './attributed-context'",
      ['context/projection (C1)', 'attributed-context']
    ],
    [
      'packages/protocol/src/planning/task-graph.ts',
      "import '../conversation/turn'",
      ['protocol/src/planning (P3)', 'knowledge/, primitives/, and subagents/']
    ],
    [
      'packages/protocol/src/planning/task-graph.ts',
      "import './task-graph-engine'",
      ['planning/task-graph', 'pure data contract leaf']
    ],
    [
      'packages/protocol/src/planning/task-progress.ts',
      "import './task-graph'",
      ['planning/task-progress', 'independent of task-graph']
    ],
    [
      'packages/protocol/src/conversation/turn.ts',
      "import '../planning/task-graph'",
      ['protocol/src/conversation (P3)', 'planning/ and config/']
    ],
    [
      'packages/protocol/src/conversation/provider-stream.ts',
      "import '../tools/output'",
      ['conversation/provider-stream', 'pure leaf over primitives/json']
    ],
    [
      'packages/protocol/src/conversation/chat.ts',
      "import './turn'",
      ['conversation/chat', 'below turn and session']
    ],
    [
      'packages/protocol/src/conversation/turn.ts',
      "import './session'",
      ['conversation/turn', 'below session']
    ],
    [
      'packages/protocol/src/config/agent-defaults.ts',
      "import '../conversation/chat'",
      ['protocol/src/config (P3)', 'planning/ and conversation/']
    ],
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
    [
      'src/main/ai/workspace/workspaces.ts',
      "import { app } from 'electron'",
      ['src/main/ai', 'pure Node', 'getUserDataPath']
    ],
    [
      'src/main/ai/session/host/session-host.ts',
      "import '../index'",
      ['src/main/ai/session', 'domain barrel index']
    ],
    [
      'src/main/ai/models/models.ts',
      "import './index'",
      ['src/main/ai/models', 'domain barrel index']
    ],
    [
      'src/main/ai/workspace/workspaces.ts',
      "import './index'",
      ['src/main/ai/workspace', 'domain barrel index']
    ],
    [
      'src/main/ai/memory/memories.ts',
      "import './index'",
      ['src/main/ai/memory', 'domain barrel index']
    ],
    ['src/main/ai/mcp/servers.ts', "import './index'", ['src/main/ai/mcp', 'domain barrel index']],
    [
      'src/main/ai/session/host/session-host.ts',
      "import '../__tests__/test-helpers'",
      ['production modules must not import test fixtures']
    ],
    [
      'src/main/ai/session/persistence/event-log.ts',
      "import '../journal/checkpoints'",
      ['session/persistence (S0)', 'pure leaf']
    ],
    [
      'src/main/ai/session/persistence/primitives.ts',
      "import './event-log'",
      ['persistence/primitives', 'pure leaf']
    ],
    [
      'src/main/ai/session/persistence/event-log-types.ts',
      "import './event-log'",
      ['persistence/event-log-types', 'independent of event-log']
    ],
    [
      'src/main/ai/session/journal/tool-recovery.ts',
      "import '../store/sqlite-session-store'",
      ['session/journal (S1)', 'sibling domains']
    ],
    [
      'src/main/ai/session/governance/approvals.ts',
      "import '../subagents/store'",
      ['session/governance (S1)', 'sibling domains']
    ],
    [
      'src/main/ai/session/planning/task-graph.ts',
      "import '../lifecycle/branches'",
      ['session/planning (S1)', 'sibling domains']
    ],
    [
      'src/main/ai/session/subagents/store.ts',
      "import '../governance/approvals'",
      ['session/subagents (S1)', 'sibling domains']
    ],
    [
      'src/main/ai/session/code-mode/store.ts',
      "import '../lifecycle/session-crud'",
      ['session/code-mode (S1)', 'sibling domains']
    ],
    [
      'src/main/ai/session/observability/diagnostics.ts',
      "import './projections/queries'",
      ['observability/diagnostics', 'independent of projections/']
    ],
    [
      'src/main/ai/session/observability/auxiliary-usage.ts',
      "import './diagnostics'",
      ['observability/{auxiliary-usage,usage}', 'below diagnostics']
    ],
    [
      'src/main/ai/session/observability/projections/manifest.ts',
      "import './writer'",
      ['projections/manifest', 'pure leaf']
    ],
    [
      'src/main/ai/session/observability/projections/writer.ts',
      "import '../diagnostics'",
      ['projections/writer', 'independent of queries and diagnostics']
    ],
    [
      'src/main/ai/session/goals/research-goal.ts',
      "import '../store/sqlite-session-store'",
      ['session/goals (S2)', 'ResearchGoalRuntime']
    ],
    [
      'src/main/ai/session/lifecycle/runs.ts',
      "import '../goals/types'",
      ['session/lifecycle (S2)', 'goals, store, host']
    ],
    [
      'src/main/ai/session/lifecycle/turn-coordinator.ts',
      "import '../observability/projections/queries'",
      ['session/lifecycle (S2)', 'projection queries']
    ],
    [
      'src/main/ai/session/store/sqlite-session-store.ts',
      "import '../host/session-host'",
      ['session/store (S3)', 'independent of host/']
    ],
    [
      'src/main/ai/models/network.ts',
      "import './models'",
      ['models/{network,provider-cache,provider-library-codec,configuration}', 'pure leaves']
    ],
    [
      'src/main/ai/models/configuration.ts',
      "import '@mico/coding-agent'",
      ['Non-facade src/main/ai/models/', '@mico/coding-agent/knowledge']
    ],
    [
      'src/main/ai/models/provider-library.ts',
      "import './configuration'",
      ['models/provider-library (M1)', 'provider-library-codec']
    ],
    [
      'src/main/ai/models/models.ts',
      "import './provider-library-codec'",
      ['models/models', './provider-library']
    ],
    [
      'src/main/ai/workspace/paths/index.ts',
      "import '../inspector/file-tree'",
      ['workspace/paths (W0)', 'pure containment leaf']
    ],
    [
      'src/main/ai/workspace/skills/fs.ts',
      "import '../inspector/file-tree'",
      ['workspace/skills (W1)', 'independent of inspector/']
    ],
    [
      'src/main/ai/workspace/skills/fs.ts',
      "import './manager'",
      ['workspace/skills/fs', 'below importer and manager']
    ],
    [
      'src/main/ai/workspace/inspector/file-tree.ts',
      "import '../skills/fs'",
      ['workspace/inspector (W1)', 'independent of skills/']
    ],
    [
      'src/main/ai/workspace/inspector/git-diff.ts',
      "import './index'",
      ['workspace/inspector modules must not import inspector/index']
    ],
    [
      'src/main/ai/workspace/inspector/git-runner.ts',
      "import './file-tree'",
      ['inspector/git-runner', './git-errors']
    ],
    [
      'src/main/ai/memory/contracts/schema.ts',
      "import '../store/rows'",
      ['memory/contracts (M0)', 'pure leaf']
    ],
    [
      'src/main/ai/memory/store/repository.ts',
      "import '../ipc/mappers'",
      ['memory/store (M1)', 'synchronous SQLite']
    ],
    [
      'src/main/ai/memory/store/repository.ts',
      "import './mutations'",
      ['store/repository', 'below store/mutations']
    ],
    [
      'src/main/ai/memory/recall/context-snapshot.ts',
      "import '../ipc/mappers'",
      ['memory/recall', 'independent of ipc/']
    ],
    [
      'src/main/ai/memory/recall/pack.ts',
      "import './context-snapshot'",
      ['recall/pack', 'below recall/context-snapshot']
    ],
    [
      'src/main/ai/memory/ipc/manage-dispatcher.ts',
      "import '../recall/context-snapshot'",
      ['memory/ipc (M2)', 'independent of context-snapshot']
    ],
    [
      'src/main/ai/memory/ipc/mappers.ts',
      "import '../store/repository'",
      ['memory/ipc/mappers', 'pure view-mapper leaf']
    ],
    [
      'src/main/ai/mcp/errors.ts',
      "import './connection'",
      ['mcp/{errors,tool-input,parameter-headers} (T0)', 'pure leaves']
    ],
    [
      'src/main/ai/mcp/marketplace/service.ts',
      "import '../connection'",
      ['mcp/marketplace', 'isolated from core MCP']
    ],
    [
      'src/main/ai/mcp/marketplace/sanitize.ts',
      "import './service'",
      ['marketplace/{runtimes,sanitize}', 'pure leaves']
    ],
    [
      'src/main/ai/mcp/catalog.ts',
      "import './connection'",
      ['mcp/catalog (T1)', './errors and ./tool-input']
    ],
    [
      'src/main/ai/mcp/connection.ts',
      "import './catalog'",
      ['mcp/connection (T1)', './errors and ./parameter-headers']
    ],
    [
      'src/main/ai/mcp/pool.ts',
      "import './revalidation'",
      ['mcp/pool (T2a)', 'independent of revalidation']
    ],
    [
      'src/main/ai/mcp/revalidation.ts',
      "import './servers'",
      ['mcp/revalidation (T2b)', 'independent of servers']
    ],
    // Cross-domain src/main/ boundaries
    [
      'src/main/ai/models/models.ts',
      "import '@main/security/secret-vault'",
      ['src/main/ai', '@main/security/contracts']
    ],
    ['src/main/ai/mcp/servers.ts', "import '../../security/secret-vault'"],
    [
      'src/main/desktop/window/main-window.ts',
      "import '../../ipc/register'",
      ['src/main/desktop must not import src/main/ipc']
    ],
    [
      'src/main/desktop/window/main-window.ts',
      "import '@main/ipc/transport/event-emitter'",
      ['src/main/desktop must not import src/main/ipc']
    ],
    ['src/main/desktop/settings/preferences.ts', "import '@main/ipc/handlers/desktop'"],
    [
      'src/main/desktop/settings/system-settings.ts',
      "import '@main/ai/models'",
      ['src/main/desktop must stay independent of src/main/ai and src/main/security']
    ],
    [
      'src/main/desktop/tasks/scheduler.ts',
      "import '@main/security/contracts'",
      ['src/main/desktop must stay independent of src/main/ai and src/main/security']
    ],
    // src/main/ipc/ 3-tier acyclic DAG (I2 register -> I1 handlers -> I0 transport)
    [
      'src/main/ipc/transport/define-channel.ts',
      "import '../handlers/types'",
      ['src/main/ipc/transport (I0)', 'pure IPC transport leaf']
    ],
    ['src/main/ipc/transport/event-emitter.ts', "import '../register'"],
    ['src/main/ipc/transport/renderer-sender-gate.ts', "import '@main/desktop/window/main-window'"],
    ['src/main/ipc/transport/stream-coalescer.ts', "import '@main/data/sessions/database'"],
    [
      'src/main/ipc/transport/define-channel.ts',
      "import './stream-coalescer'",
      ['transport/{define-channel,event-emitter}', 'stream-coalescer and renderer-sender-gate']
    ],
    ['src/main/ipc/transport/define-channel.ts', "import './renderer-sender-gate'"],
    ['src/main/ipc/transport/event-emitter.ts', "import './renderer-sender-gate'"],
    ['src/main/ipc/transport/event-emitter.ts', "import './stream-coalescer'"],
    [
      'src/main/ipc/handlers/chat.ts',
      "import '../register'",
      ['src/main/ipc/handlers (I1)', 'ipc/register or src/main/data']
    ],
    [
      'src/main/ipc/handlers/sessions.ts',
      "import '@main/data/sessions/database'",
      ['src/main/ipc/handlers (I1)', 'ipc/register or src/main/data']
    ],
    [
      'src/main/ipc/handlers/types.ts',
      "import './chat'",
      ['handlers/{types,subagent-stream}', 'leaf helpers']
    ],
    ['src/main/ipc/handlers/subagent-stream.ts', "import './agents'"],
    ['src/main/ipc/handlers/subagent-stream.ts', "import './types'"],
    [
      'src/main/ipc/handlers/agents.ts',
      "import './chat'",
      ['handlers/agents', 'sibling domain handlers']
    ],
    [
      'src/main/ipc/handlers/chat.ts',
      "import './sessions'",
      ['handlers domain modules', 'sibling handlers']
    ],
    ['src/main/ipc/handlers/chat.ts', "import './subagent-stream'"],
    // src/main/desktop/ Electron isolation, D0/D1 tiers, and internal sub-DAGs
    [
      'src/main/desktop/settings/system-settings.ts',
      "import { app } from 'electron'",
      ['src/main/desktop modules outside window/', 'pure Node']
    ],
    [
      'src/main/desktop/terminal/manager.ts',
      "import '@electron-toolkit/utils'",
      ['src/main/desktop modules outside window/', 'pure Node']
    ],
    ['src/main/desktop/paths.ts', "import { app } from 'electron'"],
    [
      'src/main/desktop/env.ts',
      "import './paths'",
      ['src/main/desktop root leaves (D0)', 'independent of desktop/ modules']
    ],
    ['src/main/desktop/paths.ts', "import './settings/system-settings'"],
    ['src/main/desktop/lifecycle.ts', "import './window/closing'"],
    [
      'src/main/desktop/settings/system-settings.ts',
      "import '../terminal'",
      ['src/main/desktop/settings (D1)', 'sibling desktop domains']
    ],
    ['src/main/desktop/settings/preferences.ts', "import '../tasks/scheduler'"],
    ['src/main/desktop/tasks/scheduler.ts', "import '../window/activity'"],
    [
      'src/main/desktop/attachments/code-document-picker.ts',
      "import '../settings/system-settings'"
    ],
    ['src/main/desktop/external-apps/probes.ts', "import '../terminal/shell-env'"],
    ['src/main/desktop/window/main-window.ts', "import '../external-apps'"],
    [
      'src/main/desktop/external-apps/opener.ts',
      "import './index'",
      ['external-apps modules must not import external-apps/index']
    ],
    ['src/main/desktop/external-apps/opener.ts', "import '.'"],
    [
      'src/main/desktop/external-apps/types.ts',
      "import './probes'",
      ['external-apps/types', 'pure leaf']
    ],
    [
      'src/main/desktop/external-apps/probes.ts',
      "import './detect-macos'",
      ['external-apps/probes', './types']
    ],
    [
      'src/main/desktop/external-apps/detect-macos.ts',
      "import './detect-linux'",
      ['detect-{macos,win32,linux}', 'sibling detectors, opener, and index']
    ],
    ['src/main/desktop/external-apps/detect-win32.ts', "import './opener'"],
    ['src/main/desktop/external-apps/detect-linux.ts', "import './index'"],
    [
      'src/main/desktop/terminal/manager.ts',
      "import './index'",
      ['terminal modules must not import terminal/index']
    ],
    [
      'src/main/desktop/terminal/types.ts',
      "import './shell-env'",
      ['terminal/{types,posix-pty-bridge}', 'pure leaves']
    ],
    ['src/main/desktop/terminal/posix-pty-bridge.ts', "import './types'"],
    [
      'src/main/desktop/terminal/shell-env.ts',
      "import './pty-session'",
      ['terminal/shell-env', './types']
    ],
    ['src/main/desktop/terminal/shell-env.ts', "import './posix-pty-bridge'"],
    [
      'src/main/desktop/terminal/pty-session.ts',
      "import './manager'",
      ['terminal/pty-session', 'below manager and index']
    ],
    ['src/main/desktop/terminal/pty-session.ts', "import './index'"],
    [
      'src/main/desktop/window/closing.ts',
      "import './main-window'",
      ['window/closing', 'leaf below main-window']
    ],
    [
      'src/main/desktop/window/tray.ts',
      "import './main-window'",
      ['window/{tray,activity}', 'independent of main-window, closing']
    ],
    ['src/main/desktop/window/tray.ts', "import './closing'"],
    ['src/main/desktop/window/activity.ts', "import './main-window'"],
    ['src/main/desktop/window/activity.ts', "import './closing'"],
    // src/main/security/ Electron isolation, leaf contracts, and outbound bound
    [
      'src/main/security/secret-vault.ts',
      "import { safeStorage } from 'electron'",
      ['src/main/security', 'pure Node']
    ],
    [
      'src/main/security/secret-vault.test.ts',
      "import { safeStorage } from 'electron'",
      ['src/main/security', 'pure Node']
    ],
    ['src/main/security/contracts.ts', "import '@electron-toolkit/utils'"],
    [
      'src/main/security/contracts.ts',
      "import * as z from 'zod'",
      ['src/main/security/contracts', 'Zod-free']
    ],
    [
      'src/main/security/contracts.ts',
      "import './secret-vault'",
      ['src/main/security/contracts', 'pure leaf inside src/main/']
    ],
    ['src/main/security/contracts.ts', "import '@main/data/atomic-json'"],
    [
      'src/main/security/secret-vault.ts',
      "import '@main/data/sqlite-database'",
      ['src/main/security', 'src/main/data/atomic-json']
    ],
    ['src/main/security/secret-vault.ts', "import '@main/ai/models'"],
    ['src/main/security/secret-vault.ts', "import '@main/desktop/paths'"],
    ['src/main/security/secret-vault.ts', "import '@main/ipc/register'"],
    // src/main/data/ outer isolation, protocol-only isolation, D0/D1 tiers, and internal sub-DAGs
    [
      'src/main/data/sessions/database.ts',
      "import '@main/ai/session'",
      ['src/main/data must stay isolated from other src/main/ layers']
    ],
    ['src/main/data/catalog/catalog-store.ts', "import '@main/desktop/paths'"],
    ['src/main/data/atomic-json.ts', "import '@main/security/contracts'"],
    [
      'src/main/data/catalog/mcp-index.ts',
      "import '@mico/coding-agent'",
      ['src/main/data may only import @mico/protocol workspace packages']
    ],
    ['src/main/data/catalog/skills-index.ts', "import '@mico/coding-agent/knowledge'"],
    ['src/main/data/sessions/database.ts', "import '@mico/ai-providers'"],
    ['src/main/data/memory/database.ts', "import '@mico/agent-core'"],
    ['src/main/data/providers/database.ts', "import '@mico/code-mode'"],
    [
      'src/main/data/sqlite-database.ts',
      "import './atomic-json'",
      ['src/main/data root leaves (D0)', 'independent of data/ modules']
    ],
    ['src/main/data/atomic-json.ts', "import './canonical-json'"],
    ['src/main/data/canonical-json.ts', "import './sessions/database'"],
    [
      'src/main/data/sessions/database.ts',
      "import '../catalog'",
      ['src/main/data/sessions (D1)', 'sibling data domains']
    ],
    ['src/main/data/sessions/database.ts', "import '../memory/database'"],
    ['src/main/data/catalog/database.ts', "import '../providers/database'"],
    ['src/main/data/memory/database.ts', "import '../sessions/mvcc'"],
    ['src/main/data/providers/database.ts', "import '../catalog/catalog-store'"],
    [
      'src/main/data/sessions/branch-history.ts',
      "import '../sqlite-database'",
      ['sessions/{branch-history,artifact-chunker} (S0)', 'pure leaves']
    ],
    ['src/main/data/sessions/artifact-chunker.ts', "import './mvcc'"],
    [
      'src/main/data/sessions/mvcc.ts',
      "import './cas-blobs'",
      ['sessions/mvcc (S1)', 'sibling sessions/ modules']
    ],
    ['src/main/data/sessions/mvcc.ts', "import './branch-history'"],
    [
      'src/main/data/sessions/cas-blobs.ts',
      "import './migrations'",
      ['sessions/cas-blobs (S2)', './mvcc']
    ],
    ['src/main/data/sessions/cas-blobs.ts', "import './artifact-handle-store'"],
    [
      'src/main/data/sessions/artifact-handle-store.ts',
      "import './migrations'",
      ['sessions/artifact-handle-store (S3)', 'migrations and database']
    ],
    ['src/main/data/sessions/artifact-handle-store.ts', "import './database'"],
    [
      'src/main/data/sessions/migrations.ts',
      "import './database'",
      ['sessions/migrations (S3)', './cas-blobs']
    ],
    ['src/main/data/sessions/migrations.ts', "import './mvcc'"],
    [
      'src/main/data/catalog/catalog-store.ts',
      "import './index'",
      ['data/catalog modules must not import data/catalog/index']
    ],
    ['src/main/data/catalog/database.ts', "import '.'"],
    [
      'src/main/data/catalog/migrations.ts',
      "import './database'",
      ['catalog/{migrations,catalog-fts} (C0)', 'pure leaves']
    ],
    ['src/main/data/catalog/catalog-fts.ts', "import './mcp-index'"],
    [
      'src/main/data/catalog/database.ts',
      "import './catalog-fts'",
      ['catalog/database (C1)', './migrations']
    ],
    [
      'src/main/data/catalog/mcp-index.ts',
      "import './skills-index'",
      ['catalog/{mcp-index,skills-index} (C2)', './catalog-fts and ./database']
    ],
    ['src/main/data/catalog/skills-index.ts', "import './catalog-store'"],
    ['src/main/data/catalog/skills-index.ts', "import './migrations'"],
    [
      'src/main/data/memory/migrations.ts',
      "import './database'",
      ['data/{memory,providers}/migrations', 'sibling database']
    ],
    ['src/main/data/providers/migrations.ts', "import './database'"],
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
    ['src/main/ai/session/example.ts', 'app.quit()', ['closing.ts', 'app.quit()']],
    ['src/main/ipc/handlers/desktop.ts', 'app.exit(1)', ['closing.ts', 'app.exit()']]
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
    ['src/main/ai/workspace/example.js', "import '@mico/coding-agent/knowledge'"],
    [
      'src/main/ai/memory/example.test.ts',
      "import { createWorkspaceTools } from '@mico/coding-agent'"
    ],
    ['src/main/ai/session/host/session-host.ts', "import '../store/sqlite-session-store'"],
    ['src/main/ai/session/store/sqlite-session-store.ts', "import '../lifecycle/runs'"],
    [
      'src/main/ai/session/lifecycle/turn-coordinator.ts',
      "import '../observability/projections/writer'"
    ],
    ['src/main/ai/session/observability/projections/queries.ts', "import '../diagnostics'"],
    ['src/main/ai/session/goals/recovery.ts', "import '../persistence/integrity'"],
    ['src/main/ai/models/models.ts', "import { ModelSelectionError } from '@mico/coding-agent'"],
    [
      'src/main/ai/models/configuration.ts',
      "import { redactSecrets } from '@mico/coding-agent/knowledge'"
    ],
    ['src/main/ai/models/provider-library.ts', "import './provider-library-codec'"],
    ['src/main/ai/workspace/skills/manager.ts', "import '../paths'"],
    ['src/main/ai/workspace/inspector/git-diff.ts', "import '../paths'"],
    ['src/main/ai/memory/store/mutations.ts', "import './repository'"],
    ['src/main/ai/memory/ipc/manage-dispatcher.ts', "import '../recall/pack'"],
    ['src/main/ai/memory/recall/context-snapshot.ts', "import './pack'"],
    ['src/main/ai/mcp/catalog.ts', "import './errors'"],
    ['src/main/ai/mcp/connection.ts', "import './errors'"],
    ['src/main/ai/mcp/revalidation.ts', "import './pool'"],
    ['src/main/ai/mcp/marketplace/service.ts', "import './runtimes'"],
    ['src/main/desktop/settings/system-settings.ts', "import '@mico/coding-agent/sandbox'"],
    ['src/main/ipc/handlers/agents.ts', "import '@mico/coding-agent/sandbox'"],
    ['src/main/ipc/handlers/subagent-stream.ts', "import '@mico/coding-agent/sandbox'"],
    ['src/main/ai/session/example.js', "import '../memory'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@mico/ai-providers'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import '@mico/protocol'"],
    ['packages/code-mode/src/runtime/realm-runner.ts', "import 'quickjs-emscripten'"],
    ['packages/code-mode/src/worker/host.ts', "import 'node:worker_threads'"],
    ['packages/code-mode/src/worker/host.ts', "import '../contracts/manifest'"],
    ['packages/code-mode/src/worker/host.ts', "import '../timing/pausable-clock'"],
    ['packages/code-mode/src/worker/entry.ts', "import '../runtime/realm-runner'"],
    ['packages/code-mode/src/runtime/realm-runner.test.ts', "import '../index'"],
    ['packages/code-mode/src/ports/store.ts', "import '@mico/protocol'"],
    ['packages/code-mode/src/replay/runner.ts', "import '../ports/store'"],
    ['packages/code-mode/src/sdk/builtins.ts', "import '@mico/protocol/schemas'"],
    ['packages/coding-agent/src/tools/example.js', "export * from '@mico/agent-core'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/ai-providers'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/code-mode'"],
    ['packages/coding-agent/src/tools/example.js', "import 'node:fs'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol'"],
    ['packages/coding-agent/src/tools/example.js', "import '@mico/protocol/schemas'"],
    ['packages/coding-agent/src/ports/tool-contract.ts', "import '@mico/protocol'"],
    ['packages/coding-agent/src/ports/session-store.ts', "import './subagent-store'"],
    [
      'packages/coding-agent/src/governance/authorization/evaluator.ts',
      "import '../../ports/session-store'"
    ],
    ['packages/coding-agent/src/governance/path-policy.ts', "import '../workspace/paths'"],
    ['packages/coding-agent/src/governance/sandbox-posture.ts', "import '@mico/protocol'"],
    [
      'packages/coding-agent/src/governance/information-flow/taint-policy.ts',
      "import '../sandbox-posture'"
    ],
    ['packages/coding-agent/src/governance/information-flow/taint-policy.ts', "import '../shell'"],
    [
      'packages/coding-agent/src/governance/verification/anti-cheat-scanners.ts',
      "import '../security/secret-redactor'"
    ],
    [
      'packages/coding-agent/src/governance/verification/workspace-hash.ts',
      "import '../../workspace/paths'"
    ],
    ['packages/coding-agent/src/tools/contract/contract.ts', "import '../../ports/tool-contract'"],
    ['packages/coding-agent/src/tools/contract/contract.ts', "import './input-snapshot'"],
    ['packages/coding-agent/src/tools/operations/filesystem.ts', "import '../contract/limits'"],
    ['packages/coding-agent/src/tools/operations/filesystem.ts', "import './child'"],
    ['packages/coding-agent/src/tools/operations/toolchains/discovery.ts', "import '../paths'"],
    ['packages/coding-agent/src/tools/operations/sandbox/mxc.ts', "import '../toolchains/windows'"],
    ['packages/coding-agent/src/tools/operations/sandbox/mxc.ts', "import '../cmd'"],
    ['packages/coding-agent/src/tools/operations/bash.ts', "import './sandbox/seatbelt'"],
    ['packages/coding-agent/src/tools/operations/bash.ts', "import './toolchains/macos'"],
    ['packages/coding-agent/src/tools/registry/registry.ts', "import '../contract/contract'"],
    [
      'packages/coding-agent/src/tools/knowledge/save-skill.ts',
      "import '../operations/file-mutation-queue'"
    ],
    ['packages/coding-agent/src/tools/code-mode/binding.ts', "import '../registry/registry'"],
    ['packages/coding-agent/src/tools/code-mode/nested-runner.ts', "import '../contract/contract'"],
    ['packages/coding-agent/src/context/prompt/system-prompt.ts', "import './policy-sections'"],
    ['packages/coding-agent/src/context/budget/estimator.ts', "import './calibration'"],
    [
      'packages/coding-agent/src/context/observations/observation-store.ts',
      "import '../../ports/session-store'"
    ],
    [
      'packages/coding-agent/src/context/observations/tool-call-args.ts',
      "import '../../workspace/paths'"
    ],
    ['packages/coding-agent/src/context/trace-collector.ts', "import '@mico/protocol'"],
    ['packages/coding-agent/src/context/replay-anchors.ts', "import './budget/tool-array-cache'"],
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
      "import '../replay-anchors'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/prepare-turn-input.ts',
      "import '../trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/pipeline/rendering/smart-crusher.ts',
      "import '../../../governance/security/secret-patterns'"
    ],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../budget/calibration'"
    ],
    ['packages/coding-agent/src/context/assembly/context-builder.ts', "import '../replay-anchors'"],
    [
      'packages/coding-agent/src/context/assembly/context-builder.ts',
      "import '../trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/assembly/provider-messages.ts',
      "import '../compaction/section-parsers'"
    ],
    [
      'packages/coding-agent/src/context/diagnostics/projection-snapshot.ts',
      "import '../assembly/ring-taggers'"
    ],
    [
      'packages/coding-agent/src/context/diagnostics/projection-snapshot.ts',
      "import '../trace-collector'"
    ],
    [
      'packages/coding-agent/src/context/diagnostics/projection-snapshot.ts',
      "import '../replay-anchors'"
    ],
    [
      'packages/coding-agent/src/context/diagnostics/part-preview.ts',
      "import '../compaction/section-parsers'"
    ],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import '../ports/session-store'"],
    ['packages/coding-agent/src/runtime/coding-agent.ts', "import './turn/executor'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../errors'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../session/model-profile'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../compaction/mid-turn'"],
    ['packages/coding-agent/src/runtime/turn/executor.ts', "import '../step/budget-gate'"],
    ['packages/coding-agent/src/runtime/step/preparer.ts', "import '../session/runtime'"],
    ['packages/coding-agent/src/runtime/step/preparer.ts', "import '../guards/plan-fence-gate'"],
    ['packages/coding-agent/src/runtime/step/types.ts', "import '../tools/workspace-tools'"],
    ['packages/coding-agent/src/runtime/compaction/automatic.ts', "import '../errors'"],
    [
      'packages/coding-agent/src/runtime/tools/tool-wiring.ts',
      "import '../guards/plan-fence-gate'"
    ],
    ['packages/coding-agent/src/runtime/guards/plan-fence-gate.ts', "import '../session/runtime'"],
    [
      'packages/coding-agent/src/runtime/turn/executor.ts',
      "import '../../session/presentation/display'"
    ],
    ['packages/coding-agent/src/session/presentation/display.ts', "import './tool-trace'"],
    ['packages/coding-agent/src/session/tool-replay.ts', "import '@mico/ai-providers'"],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../tree/session-tree'"
    ],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../tree/jsonl-session-store'"
    ],
    ['packages/coding-agent/src/session/store/memory-session-store.ts', "import '../tool-replay'"],
    [
      'packages/coding-agent/src/session/store/memory-session-store.ts',
      "import '../../context/observations/observation-store'"
    ],
    [
      'packages/coding-agent/src/session/tree/session-tree.ts',
      "import '../../context/assembly/provider-messages'"
    ],
    [
      'packages/coding-agent/src/runtime/step/skill-discovery.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    [
      'packages/coding-agent/src/runtime/step/skill-discovery.ts',
      "import '../../knowledge/search/hybrid-bm25'"
    ],
    [
      'packages/coding-agent/src/runtime/step/workspace-sources.ts',
      "import '../../knowledge/skills/snapshot'"
    ],
    ['packages/coding-agent/src/create-agent-session.ts', "import './runtime/agent-session'"],
    [
      'packages/coding-agent/src/knowledge/memory/evidence/filesystem.ts',
      "import '../../../workspace/paths'"
    ],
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
    ['packages/coding-agent/src/knowledge/skills/files.ts', "import '../../workspace/paths'"],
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
    ['packages/coding-agent/src/sandbox.ts', "import './tools/operations/bash'"],
    ['packages/coding-agent/src/sandbox.ts', "import './governance/security/secret-redactor'"],
    ['packages/coding-agent/src/testing.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/index.ts', "import './create-agent-session'"],
    ['packages/coding-agent/src/index.ts', "import './ports/session-store'"],
    ['packages/coding-agent/src/tools/shell/bash-tool.test.js', "import '../../index'"],
    ['packages/protocol/src/conversation/chat.ts', "import '../knowledge/skills'"],
    ['packages/protocol/src/conversation/chat.ts', "import '../tools/trace'"],
    [
      'packages/protocol/src/planning/task-graph.schema.ts',
      "import '../subagents/subagent.schema'"
    ],
    ['packages/protocol/src/subagents/subagent.schema.ts', "import '../primitives/ids.schema'"],
    ['packages/protocol/src/config/agent-defaults.ts', "import '../subagents/records'"],
    ['packages/protocol/src/config/agent-defaults.ts', "import '../context/budget'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import 'zod'"],
    ['packages/protocol/src/tools/mcp.schema.ts', "import './mcp'"],
    ['packages/protocol/src/schemas.ts', "import './tools/mcp.schema'"],
    [
      'packages/protocol/src/__tests__/protocol-boundary.schema.test.ts',
      "import { describe } from 'vitest'"
    ],
    [
      'packages/protocol/src/__tests__/protocol-boundary.schema.test.ts',
      "import * as z from 'zod'"
    ],
    ['packages/protocol/src/primitives/ipc-result.test.ts', "import { describe } from 'vitest'"],
    ['src/renderer/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol'"],
    ['src/shared/example.js', "import '@mico/protocol/schemas'"],
    ['src/preload/example.js', "import '@mico/protocol'"],
    ['src/main/example.js', "import '@mico/protocol/schemas'"],
    ['src/main/ai/session/example.js', "import '@mico/coding-agent'"],
    ['src/main/ai/session/example.js', "import '@mico/code-mode'"],
    ['packages/eval/src/runner/paired-suite.ts', "import '@mico/coding-agent'"],
    ['packages/eval/src/runner/paired-suite.ts', "import '@mico/code-mode'"],
    ['packages/eval/src/runner/paired-suite.ts', "import '@mico/ai-providers/testing'"],
    ['packages/eval/src/runner/paired-suite.ts', "import '@mico/protocol/schemas'"],
    ['packages/agent-core/src/contracts/events.ts', "import '../usage/provider-usage'"],
    ['packages/agent-core/src/telemetry/spans.ts', "import '../contracts/errors'"],
    ['packages/agent-core/src/telemetry/collector.ts', "import '../usage/provider-usage'"],
    ['packages/agent-core/src/retry/model-step-retry.ts', "import '../timing/abort'"],
    ['packages/agent-core/src/guards/repeated-tool-failures.ts', "import '../contracts/tools'"],
    [
      'packages/agent-core/src/text-generation/text-generation.ts',
      "import '../retry/model-step-retry'"
    ],
    ['packages/agent-core/src/loop/tool-batch.ts', "import './types'"],
    ['packages/agent-core/src/loop/model-loop.ts', "import '../telemetry/spans'"],
    ['packages/agent-core/src/example.js', "import '@mico/ai-providers'"],
    ['packages/agent-core/src/loop/model-loop.test.js', "import '../index'"],
    ['packages/agent-core/src/loop/model-loop.test.js', "import '../__tests__/test-helpers'"],
    ['src/main/ai/models/example.test.js', "import '../session'"],
    ['packages/agent-core/src/example.test.js', "import 'node:fs/promises'"],
    ['src/renderer/App.js', "import './hooks/chat'"],
    ['src/renderer/api/desktop-client.ts', 'export const x = window.api.chat'],
    ['src/renderer/components/chat/example.test.ts', 'export const x = window.api.chat'],
    ['src/renderer/stores/workspace-store.ts', "import '../api/desktop-client'"],
    ['src/renderer/stores/workspace-store.ts', "import '../lib/dom'"],
    ['src/main/ipc/transport/renderer-sender-gate.ts', "import './event-emitter'"],
    ['src/main/ipc/transport/stream-coalescer.ts', "import './event-emitter'"],
    ['src/main/ipc/handlers/types.ts', "import '../transport/define-channel'"],
    ['src/main/ipc/handlers/agents.ts', "import './types'"],
    ['src/main/ipc/handlers/agents.ts', "import './subagent-stream'"],
    ['src/main/ipc/handlers/agents.ts', "import '../transport/stream-coalescer'"],
    ['src/main/ipc/handlers/chat.ts', "import './types'"],
    ['src/main/ipc/register.ts', "import './handlers/chat'"],
    ['src/main/ipc/register.ts', "import './transport/define-channel'"],
    ['src/main/ipc/register.ts', "import '@mico/protocol'"],
    ['src/main/desktop/window/main-window.ts', "import { BrowserWindow } from 'electron'"],
    ['src/main/desktop/window/main-window.ts', "import './closing'"],
    ['src/main/desktop/window/tray.ts', "import { Tray } from 'electron'"],
    ['src/main/desktop/window/activity.ts', "import { Notification } from 'electron'"],
    ['src/main/desktop/settings/system-settings.test.ts', "import { app } from 'electron'"],
    ['src/main/desktop/settings/system-settings.ts', "import '../paths'"],
    ['src/main/desktop/settings/system-settings.ts', "import '@main/data/atomic-json'"],
    ['src/main/desktop/external-apps/probes.ts', "import '../env'"],
    ['src/main/desktop/external-apps/probes.ts', "import './types'"],
    ['src/main/desktop/external-apps/detect-macos.ts', "import './probes'"],
    ['src/main/desktop/external-apps/opener.ts', "import './detect-macos'"],
    ['src/main/desktop/external-apps/index.ts', "import './opener'"],
    ['src/main/desktop/terminal/shell-env.ts', "import '../env'"],
    ['src/main/desktop/terminal/shell-env.ts', "import './types'"],
    ['src/main/desktop/terminal/pty-session.ts', "import './posix-pty-bridge'"],
    ['src/main/desktop/terminal/manager.ts', "import './pty-session'"],
    ['src/main/desktop/terminal/index.ts', "import './manager'"],
    ['src/main/security/secret-vault.ts', "import './contracts'"],
    ['src/main/security/secret-vault.ts', "import '@main/data/atomic-json'"],
    ['src/main/ai/models/models.ts', "import '@main/security/contracts'"],
    ['src/main/ai/mcp/catalog.ts', "import '@main/security/contracts'"],
    ['src/main/data/catalog/mcp-index.ts', "import '@mico/protocol'"],
    ['src/main/data/catalog/skills-index.ts', "import '@mico/protocol/schemas'"],
    ['src/main/data/sessions/mvcc.ts', "import '../sqlite-database'"],
    ['src/main/data/sessions/cas-blobs.ts', "import '../canonical-json'"],
    ['src/main/data/sessions/cas-blobs.ts', "import './mvcc'"],
    ['src/main/data/sessions/artifact-handle-store.ts', "import './cas-blobs'"],
    ['src/main/data/sessions/artifact-handle-store.ts', "import './branch-history'"],
    ['src/main/data/sessions/artifact-handle-store.ts', "import './artifact-chunker'"],
    ['src/main/data/sessions/migrations.ts', "import './cas-blobs'"],
    ['src/main/data/sessions/database.ts', "import './migrations'"],
    ['src/main/data/catalog/database.ts', "import './migrations'"],
    ['src/main/data/catalog/mcp-index.ts', "import './catalog-fts'"],
    ['src/main/data/catalog/mcp-index.ts', "import './database'"],
    ['src/main/data/catalog/catalog-store.ts', "import './mcp-index'"],
    ['src/main/data/catalog/index.ts', "import './catalog-store'"],
    ['src/main/data/memory/database.ts', "import './migrations'"],
    ['src/main/data/providers/database.ts', "import './migrations'"],
    ['src/main/desktop/window/closing.ts', 'app.quit()'],
    ['src/main/main.ts', 'app.exit(1)'],
    ['src/main/desktop/window/tray.ts', 'app.quit()'],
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
    ['packages/ai-providers/src/protocols/ollama/request.ts', "import '../../transport/url'"],
    [
      'packages/ai-providers/src/protocols/anthropic/headers.ts',
      "import '../../transport/request-context'"
    ],
    [
      'packages/ai-providers/src/discovery/discover-models.ts',
      "import '../protocols/anthropic/headers'"
    ],
    [
      'packages/ai-providers/src/negotiation/candidate-planner.ts',
      "import '../contracts/provider'"
    ],
    ['packages/ai-providers/src/negotiation/candidate-planner.ts', "import './rejection-hints'"],
    ['packages/ai-providers/src/streaming/wire-codec.ts', "import '../contracts/errors'"],
    ['packages/ai-providers/src/faux/provider.ts', "import '../contracts/errors'"],
    ['packages/ai-providers/src/contracts/provider.ts', "import './messages'"],
    ['packages/eval/src/scenarios/fault-injection.ts', "import '../contracts'"],
    ['packages/eval/src/scenarios/security.ts', "import '../shared/security-markers'"],
    ['packages/eval/src/contracts/index.ts', "import './analytics'"],
    ['packages/eval/src/evidence/episode-bundle.ts', "import '../grading/grader'"],
    ['packages/eval/src/telemetry/dossier.ts', "import '../reporting/attribution'"],
    ['packages/eval/src/execution/trial-execution.ts', "import '../replay/fault-probe'"],
    ['packages/eval/src/runner/runner.test.ts', "import '../scenarios'"],
    ['packages/eval/src/__tests__/test-harness.test.ts', "import '../index'"],
    ['src/renderer/components/settings/more/about-settings.tsx', "import '../settings-navigation'"],
    ['packages/ai-providers/src/protocols/openai-compatible/adapter.ts', "import '../shared'"],
    [
      'packages/ai-providers/src/protocols/openai-compatible/adapter.test.ts',
      "import '../../index'"
    ],
    ['packages/ai-providers/src/__tests__/test-helpers.ts', "import '../index'"]
  ])('user checks %s when importing %s, then lint accepts it', (file, code) => {
    expect(check(file, code)).toEqual([])
  })
})
