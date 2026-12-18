import { createRequire, isBuiltin } from 'node:module'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workspace = createRequire(import.meta.url)
const aliases = { '@main': 'src/main', '@renderer': 'src/renderer/src', '@shared': 'src/shared' }
const allowed = {
  main: ['main', 'shared', 'agent-core', 'ai-providers', 'coding-agent', 'contracts'],
  preload: ['preload', 'shared', 'contracts'],
  renderer: ['renderer', 'shared', 'ui', 'contracts'],
  shared: ['shared', 'contracts'],
  ui: ['ui'],
  'agent-core': ['agent-core', 'ai-providers'],
  'coding-agent': ['coding-agent', 'contracts', 'agent-core', 'ai-providers'],
  contracts: ['contracts'],
  'ai-providers': ['ai-providers']
}

function projectPath(filename) {
  return relative(root, filename).replaceAll('\\', '/')
}

function owner(path) {
  if (/^packages\/coding-agent\/src\/contracts(?:\/|$)/.test(path)) return 'contracts'
  return /^(?:src|packages)\/([^/]+)/.exec(path)?.[1]
}

const chat = 'src/renderer/src/hooks/chat'
const conversation = 'src/main/ai/conversation'

const modulePublicAlias = {
  [chat]: '@renderer/hooks/chat',
  [conversation]: '@main/ai/conversation',
  'src/main/ai/models': '@main/ai/models',
  'src/main/ai/workspace': '@main/ai/workspace',
  'src/main/ai/memory': '@main/ai/memory',
  'src/main/ai/mcp': '@main/ai/mcp'
}

function moduleRoot(path) {
  if (path === chat || path.startsWith(`${chat}/`)) return chat
  return /^src\/main\/ai\/(?:conversation|models|workspace|memory|mcp)(?=\/|$)/.exec(path)?.[0]
}

const internalPackageGuards = [
  {
    source: /^packages\/ai-providers\/src\/(?:replay|streaming|transport)\//,
    target: /^packages\/ai-providers\/src\/adapters(?=\/|$)/,
    reason: 'Shared provider logic cannot select a protocol adapter',
    remediation: 'Pass protocol choices through the provider descriptor or adapter.'
  },
  {
    source: /^packages\/ai-providers\/src\/(?:adapters|replay|streaming|transport)\//,
    target:
      /^packages\/ai-providers\/src\/(?:create-provider|provider-registry|discovery|testing)(?:\.[cm]?[jt]s)?$/,
    reason: 'Provider implementations cannot import provider composition',
    remediation: 'Use the provider contracts and inject configuration through createChatProvider.'
  },
  {
    source: /^packages\/agent-core\/src\/(?:loop\/|(?:contracts|telemetry|text-generation)\.)/,
    target: /^packages\/agent-core\/src\/(?:agent-controller|text-generation)(?:\.[cm]?[jt]s)?$/,
    reason: 'The model loop and shared execution logic cannot depend on their callers',
    remediation: 'Keep shared execution facts in contracts and span handling in telemetry.'
  },
  {
    source: /^packages\/agent-core\/src\/(?:contracts|telemetry|text-generation)\./,
    target: /^packages\/agent-core\/src\/loop(?=\/|$)/,
    reason: 'Shared execution logic and bounded generation must stay independent of the model loop',
    remediation: 'Share types through contracts and model timing through telemetry.'
  },
  {
    source:
      /^packages\/coding-agent\/src\/harness\/(?:controller|active-tools|compaction|minimal|workspace)\./,
    target:
      /^packages\/coding-agent\/src\/harness(?:\/(?:minimal|workspace|test|index)(?:\.[cm]?[jt]s)?)?$/,
    reason: 'Headless harness factories must compose independently',
    remediation:
      'Use createHarnessRuntime from ./controller and share harness options through ./types.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/execution\//,
    target: /^packages\/coding-agent\/src\/tools\/(?:registry|workspace-tools)(?:\.[cm]?[jt]s)?$/,
    reason: 'Tool scheduling cannot depend on a concrete registry',
    remediation:
      'Supply the concurrency check, interceptors and execution through the batch dispatcher.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\//,
    target: /^packages\/coding-agent\/src\/harness(?=\/|$)/,
    reason: 'Durable execution must not depend on the headless harness',
    remediation:
      'Share preparation through context, workspace, or extensions and preserve the durable execution journal.'
  },
  {
    source: /^packages\/coding-agent\/src\/extensions\/(?!builtin\/)/,
    target: /^packages\/coding-agent\/src\/extensions\/builtin(?=\/|$)/,
    reason: 'Extension infrastructure must not load built-in policies',
    remediation:
      'Register optional policies at the composition site and pass them to the extension runner.'
  },
  {
    source: /^packages\/coding-agent\/src\/(?:models|presentation)\//,
    target: /^packages\/coding-agent\/src\/(?:runtime|harness)(?=\/|$)/,
    reason: 'Model and presentation modules must not import runtime or harness',
    remediation:
      'Pass model and display inputs through shared contracts and compose them in runtime.'
  },
  {
    source:
      /^packages\/coding-agent\/src\/(?:harness|skills|prompt|session|tools|context|extensions|workspace|memory)\//,
    target: /^packages\/coding-agent\/src\/(?:models|presentation)(?=\/|$)/,
    reason: 'Lower-level coding-agent modules must not import models or presentation',
    remediation:
      'Pass resolved model settings or emit events through contracts. Compose model selection and display in runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/harness\//,
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/harness must not import runtime',
    remediation:
      'Compose L1 AgentController from @mico/agent-core with sibling modules (tools, prompt, session, context, extensions) instead of depending on L4 runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/skills\//,
    target: /^packages\/coding-agent\/src\/workspace(?=\/|$)/,
    reason: 'packages/coding-agent/src/skills must not import workspace',
    remediation:
      'Keep skills self-contained over contracts and filesystem roots; compose skills with workspace guidance in harness or runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/skills\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime)(?=\/|$)/,
    reason: 'packages/coding-agent/src/skills must not import harness or runtime',
    remediation:
      'Keep skill discovery and snapshot loading lower-level than harness and runtime; depend only on ../contracts and compose in harness or runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/prompt\//,
    target: /^packages\/coding-agent\/src\/extensions(?=\/|$)/,
    reason: 'packages/coding-agent/src/prompt must not import extensions',
    remediation:
      'Pass extension-supplied sections into buildSystemPrompt({ customSections }) or attributed context messages instead of importing extensions.'
  },
  {
    source: /^packages\/coding-agent\/src\/prompt\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime)(?=\/|$)/,
    reason: 'packages/coding-agent/src/prompt must not import harness or runtime',
    remediation:
      'Keep prompt assembly pure and reusable across L2-L4; pass runtime options into buildSystemPrompt or buildAttributedContextMessages instead of importing harness or runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime|tools|memory)(?=\/|$)/,
    reason: 'packages/coding-agent/src/session must not import harness, runtime, tools, or memory',
    remediation:
      'Keep stores independent of runtime orchestration. Use ./session-store for persistence and ../contracts for recorded data.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime)(?=\/|$)/,
    reason: 'packages/coding-agent/src/tools must not import harness or runtime',
    remediation:
      'Keep workspace tools decoupled from harness and runtime orchestration; depend on ../contracts, ../tools/contract, or inject capabilities through WorkspaceOperations and tool context.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime|tools|session|memory)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/context must not import harness, runtime, tools, session, memory',
    remediation:
      'Keep context preparation, budgeting, and compaction helpers lower-level than harness and runtime; import shared schemas from ../contracts or prompt templates from ../prompt/.'
  },
  {
    source: /^packages\/coding-agent\/src\/extensions\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime)(?=\/|$)/,
    reason: 'packages/coding-agent/src/extensions must not import harness or runtime',
    remediation:
      'Keep extensions decoupled from harness and runtime coordinators; define hook contracts in ../extensions/types and adapt them via ExtensionRunner.toToolInterceptors().'
  },
  {
    source: /^packages\/coding-agent\/src\/workspace\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime)(?=\/|$)/,
    reason: 'packages/coding-agent/src/workspace must not import harness or runtime',
    remediation:
      'Keep workspace guidance and source loaders lower-level than harness and runtime; import from ../skills or ../contracts and compose in harness or runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/memory\//,
    target: /^packages\/coding-agent\/src\/(?:harness|runtime|tools|context|session)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/memory must not import harness, runtime, tools, context, session',
    remediation:
      'Keep memory schemas and references as leaf domain modules; compose memory tools in ../tools/memory-tools and turn wiring in runtime.'
  },
  {
    source: /^packages\/ai-providers\/src\//,
    target: /^packages\/ai-providers\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/ai-providers/src modules must not import the package barrel index',
    remediation:
      'Import sibling modules directly (e.g., ../contracts, ../transport/provider-error) to keep @mico/ai-providers acyclic.'
  },
  {
    source: /^packages\/agent-core\/src\//,
    target: /^packages\/agent-core\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/agent-core/src modules must not import the package barrel index',
    remediation:
      'Import modules directly (e.g., ../contracts or ../telemetry from loop/) to keep @mico/agent-core acyclic.'
  },
  {
    source: /^packages\/coding-agent\/src\//,
    target: /^packages\/coding-agent\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/coding-agent/src modules must not import the package barrel index',
    remediation:
      'Import the owning sibling submodule directly (e.g., ../contracts, ../tools/contract, ../context/provider-messages) instead of the package root barrel.'
  }
]

function isTypeOnlyImportOrExport(parent) {
  if (!parent) return false
  if (parent.importKind === 'type' || parent.exportKind === 'type') return true
  return (
    Array.isArray(parent.specifiers) &&
    parent.specifiers.length > 0 &&
    parent.specifiers.every(
      (specifier) => specifier.importKind === 'type' || specifier.exportKind === 'type'
    )
  )
}

function forbiddenTargetLabel(target, electron, native, isUiSdk) {
  if (target) return target
  if (electron) return 'electron'
  if (native) return 'node built-in'
  if (isUiSdk) return 'React / UI runtime'
  return 'external package'
}

function forbiddenRemediation(source, target, electron, native, isUiSdk) {
  if (source === 'contracts') {
    return "Keep @mico/coding-agent/contracts environment-neutral; only internal contracts files, 'zod', type-only `import type ... from 'ai'` / `export type ... from 'ai'`, and 'vitest' (in tests) are allowed."
  }
  if (target === 'coding-agent' && ['renderer', 'preload', 'shared'].includes(source)) {
    return "Import environment-neutral schemas and types from '@mico/coding-agent/contracts' instead of Node-only '@mico/coding-agent'."
  }
  if (source === 'renderer' && (target === 'main' || target === 'preload' || electron || native)) {
    return 'Expose a typed IPC channel in src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts, handle it in src/main/ipc/, and call window.api from the renderer.'
  }
  if ((source === 'agent-core' || source === 'ai-providers') && native) {
    return 'Keep core/provider runtime environment-neutral; inject Node/FS capabilities through a port interface from @mico/coding-agent or src/main/.'
  }
  if (electron && ['ai-providers', 'agent-core', 'coding-agent'].includes(source)) {
    return 'Keep workspace packages Electron-free; inject desktop capabilities (approvals, storage, IPC) through host port interfaces implemented in src/main/.'
  }
  if (
    (target === 'ai-providers' || target === 'agent-core') &&
    ['renderer', 'preload', 'shared'].includes(source)
  ) {
    if (source === 'renderer') {
      return "Keep model and provider execution in src/main/ai/; expose a typed IPC channel in src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts and consume shared types from '@mico/coding-agent/contracts' or '@shared/*'."
    }
    if (source === 'preload') {
      return "Keep src/preload/ as a thin IPC bridge; share schemas via '@shared/*' or '@mico/coding-agent/contracts' and invoke main-process AI services over IPC."
    }
    return "Keep src/shared/ environment-neutral; put shared AI schemas in '@mico/coding-agent/contracts' or '@shared/*' and keep provider/agent execution in src/main/ai/."
  }
  if (source === 'shared' && (isUiSdk || native || electron || target)) {
    return 'Keep src/shared/ environment-neutral (no React/DOM, Electron, or Node APIs); move platform-specific code to its owning process (src/main/, src/preload/, or src/renderer/) and share only pure schemas/types here.'
  }
  if (source === 'preload') {
    return "Keep src/preload/ isolated as the IPC security boundary; share channels and schemas via '@shared/*' (src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts) or '@mico/coding-agent/contracts'."
  }
  if (source === 'ui') {
    return "Keep packages/ui/ reusable and product-agnostic (only internal '@mico/ui/*' imports and React primitives); pass app data, callbacks, or IPC actions in via props from src/renderer/."
  }
  if (source === 'ai-providers') {
    return 'Keep @mico/ai-providers (L0) as a self-contained provider substrate with zero upper-layer dependencies; compose providers from @mico/agent-core, @mico/coding-agent, or src/main/ai/.'
  }
  if (source === 'agent-core') {
    return `Keep @mico/agent-core (L1) policy-free (allowed owners: ${allowed[source].join(', ')}); pass host or coding-agent behavior through port interfaces (e.g., AgentHistoryPort, ToolExecutionPort, ExecutionJournal).`
  }
  if (source === 'coding-agent') {
    return `Keep @mico/coding-agent decoupled from Electron app layers (allowed owners: ${allowed[source].join(', ')}); inject desktop storage, approvals, and configuration through host interfaces from src/main/ai/.`
  }
  if (source === 'main') {
    return "Keep src/main/ decoupled from renderer, preload, and UI modules; share schemas via '@shared/*' or '@mico/coding-agent/contracts' and communicate with windows through typed IPC channels."
  }
  return `Import only from allowed owners for ${source} (${allowed[source].join(', ')}) through their public interfaces.`
}

function resolvePublicPackageEntry(specifier, targetPath) {
  if (targetPath) {
    if (/^packages\/coding-agent\/src\/contracts(?:\/|$)/.test(targetPath)) {
      return '@mico/coding-agent/contracts'
    }
    if (/^packages\/coding-agent\/src\/eval(?:\/|$)/.test(targetPath)) {
      return '@mico/coding-agent/eval'
    }
    const pkg = /^packages\/([^/]+)(?:\/|$)/.exec(targetPath)?.[1]
    if (pkg) return `@mico/${pkg}`
  }
  if (specifier.startsWith('@mico/coding-agent/contracts')) return '@mico/coding-agent/contracts'
  if (specifier.startsWith('@mico/coding-agent/eval')) return '@mico/coding-agent/eval'
  const pkg = /^(@mico\/[^/]+)/.exec(specifier)?.[1]
  return pkg ?? null
}

function entryOwner(entry) {
  if (entry === '@mico/coding-agent/contracts') return 'contracts'
  if (entry === '@mico/coding-agent/eval') return 'coding-agent'
  if (entry?.startsWith('@mico/')) return entry.slice('@mico/'.length)
  return undefined
}

function privatePackageRemediation(specifier, targetPath, source) {
  const entry = resolvePublicPackageEntry(specifier, targetPath)
  const targetOwner = entryOwner(entry)
  if (targetOwner && !allowed[source].includes(targetOwner)) {
    return forbiddenRemediation(source, targetOwner, false, false, false)
  }
  if (entry === '@mico/ui') {
    return "Import from '@mico/ui' or a declared package export ('@mico/ui/components/*', '@mico/ui/hooks/*', '@mico/ui/lib/*', '@mico/ui/styles/theme.css'). Re-export new public symbols from packages/ui/src/index.ts."
  }
  if (entry === '@mico/coding-agent/contracts') {
    return "Import from '@mico/coding-agent/contracts' instead of deep internal paths. Re-export new public symbols from packages/coding-agent/src/contracts/index.ts."
  }
  if (entry === '@mico/coding-agent/eval') {
    return "Import from '@mico/coding-agent/eval' (or '@mico/coding-agent') instead of deep internal paths."
  }
  if (entry === '@mico/coding-agent') {
    return "Import from '@mico/coding-agent' (or '@mico/coding-agent/contracts' for shared schemas, '@mico/coding-agent/eval' for evals). Re-export new public symbols from packages/coding-agent/src/index.ts."
  }
  if (entry === '@mico/ai-providers' || entry === '@mico/agent-core') {
    const dir = entry.slice('@mico/'.length)
    return `Import from '${entry}' instead of deep internal paths. Re-export new public symbols from packages/${dir}/src/index.ts.`
  }
  return "Import from a declared workspace package entry ('@mico/ai-providers', '@mico/agent-core', '@mico/coding-agent', '@mico/coding-agent/contracts', or '@mico/ui')."
}

function resolveImport(specifier, filename) {
  if (specifier.startsWith('.')) return projectPath(resolve(dirname(filename), specifier))
  if (specifier.startsWith('@mico/')) {
    // Node resolves the same workspace export map used by the application.
    return projectPath(workspace.resolve(specifier))
  }
  const [alias, ...parts] = specifier.split('/')
  if (Object.hasOwn(aliases, alias))
    return projectPath(resolve(root, aliases[alias], parts.join('/')))
}

const processImports = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      forbidden:
        '{{source}} must not import "{{specifier}}" (belongs to {{target}}). Fix: {{remediation}}',
      privatePackage: 'Cannot import private workspace path "{{specifier}}". Fix: {{remediation}}',
      privateModule:
        'Cannot import internal file "{{specifier}}" from {{target}}. Fix: Import from its public barrel "{{publicEntry}}" (or re-export the symbol from {{target}}/index.ts if it is not yet public).',
      chatSdk:
        'Renderer modules outside src/renderer/src/hooks/chat must not import "{{specifier}}". Fix: Consume chat state via "@renderer/hooks/chat" (e.g., useConversationTranscript, usePendingApprovals) so SDK Chat instances and subscriptions stay encapsulated.',
      aiDirection:
        '{{source}} must not import "{{specifier}}" ({{target}}). src/main/ai/ follows one-way composition (conversation -> models, workspace, memory, mcp). Fix: Hoist shared types/contracts into src/shared/ or @mico/coding-agent/contracts, or compose these modules inside src/main/ai/conversation/.',
      packageDirection: '{{reason}} (imported "{{specifier}}"). Fix: {{remediation}}'
    }
  },
  create(context) {
    const filename = context.filename
    const path = projectPath(filename)
    const source = owner(path)
    if (!Object.hasOwn(allowed, source)) return {}
    const sourceModule = moduleRoot(path)
    const isTest = /(?:\/__tests__\/|\.test\.[cm]?[jt]sx?$)/.test(path)
    const ownsSdk =
      sourceModule === chat ||
      /^src\/renderer\/src\/services\/ai-transport\/[^/]+\.test\.[jt]s$/.test(path)

    function check(node) {
      const specifier = node?.value
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Only string literals identify imports.
      if (typeof specifier !== 'string') return
      const sdk = /^@ai-sdk\/react(?:\/|$)/.test(specifier)
      if (source === 'renderer' && sdk && !ownsSdk) {
        context.report({ node, messageId: 'chatSdk', data: { specifier } })
        return
      }
      let targetPath
      try {
        targetPath = resolveImport(specifier, filename)
      } catch {
        context.report({
          node,
          messageId: 'privatePackage',
          data: {
            specifier,
            remediation: privatePackageRemediation(specifier, undefined, source)
          }
        })
        return
      }
      const target = targetPath && owner(targetPath)
      const native = isBuiltin(specifier)
      const electron = /^(?:electron(?:\/|$)|@electron-toolkit\/)/.test(specifier)
      const isUiSdk = sdk || /^react(?:-dom)?(?:\/|$)/.test(specifier)
      const restrictedExternal =
        source === 'contracts' &&
        !target &&
        specifier !== 'zod' &&
        !(specifier === 'ai' && isTypeOnlyImportOrExport(node.parent)) &&
        !(specifier === 'vitest' && isTest)
      if (
        (target && !allowed[source].includes(target)) ||
        (electron && source !== 'main' && source !== 'preload') ||
        (native &&
          (['renderer', 'shared', 'ui'].includes(source) ||
            (['agent-core', 'ai-providers'].includes(source) && !isTest))) ||
        (source === 'shared' && isUiSdk) ||
        restrictedExternal
      ) {
        context.report({
          node,
          messageId: 'forbidden',
          data: {
            source,
            specifier,
            target: forbiddenTargetLabel(target, electron, native, isUiSdk),
            remediation: forbiddenRemediation(source, target, electron, native, isUiSdk)
          }
        })
        return
      }
      if (!targetPath) return
      if (!isTest) {
        const violated = internalPackageGuards.find(
          (guard) => guard.source.test(path) && guard.target.test(targetPath)
        )
        if (violated) {
          context.report({
            node,
            messageId: 'packageDirection',
            data: {
              reason: violated.reason,
              specifier,
              remediation: violated.remediation
            }
          })
          return
        }
      }
      if (
        targetPath.startsWith('packages/') &&
        !specifier.startsWith('@mico/') &&
        source !== target &&
        !(source === 'coding-agent' && target === 'contracts')
      ) {
        context.report({
          node,
          messageId: 'privatePackage',
          data: {
            specifier,
            remediation: privatePackageRemediation(specifier, targetPath, source)
          }
        })
        return
      }
      const targetModule = moduleRoot(targetPath)
      if (!targetModule || targetModule === sourceModule) return
      if (source === 'main' && sourceModule && sourceModule !== conversation && !isTest) {
        context.report({
          node,
          messageId: 'aiDirection',
          data: { source: sourceModule, specifier, target: targetModule }
        })
      } else if (
        targetPath !== targetModule &&
        !/^\/index(?:\.[cm]?[jt]sx?)?$/.test(targetPath.slice(targetModule.length))
      ) {
        context.report({
          node,
          messageId: 'privateModule',
          data: {
            specifier,
            target: targetModule,
            publicEntry: modulePublicAlias[targetModule] ?? targetModule
          }
        })
      }
    }
    return {
      'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression': (node) =>
        check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      "CallExpression[callee.type='Identifier'][callee.name='require']": (node) =>
        check(node.arguments[0])
    }
  }
}

export default { rules: { 'process-imports': processImports } }
