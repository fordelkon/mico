import { createRequire, isBuiltin } from 'node:module'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workspace = createRequire(import.meta.url)
const aliases = { '@main': 'src/main', '@renderer': 'src/renderer', '@shared': 'src/shared' }
const allowed = {
  main: [
    'main',
    'shared',
    'agent-core',
    'ai-providers',
    'coding-agent',
    'protocol',
    'protocol-schemas'
  ],
  preload: ['preload', 'shared', 'protocol'],
  renderer: ['renderer', 'shared', 'ui', 'protocol'],
  shared: ['shared', 'protocol', 'protocol-schemas'],
  ui: ['ui'],
  'agent-core': ['agent-core', 'ai-providers', 'protocol'],
  'coding-agent': ['coding-agent', 'protocol', 'protocol-schemas', 'agent-core', 'ai-providers'],
  eval: ['eval', 'coding-agent', 'agent-core', 'ai-providers', 'protocol', 'protocol-schemas'],
  protocol: ['protocol'],
  'protocol-schemas': ['protocol', 'protocol-schemas'],
  'ai-providers': ['ai-providers', 'protocol']
}

function projectPath(filename) {
  return relative(root, filename).replaceAll('\\', '/')
}

function owner(path) {
  if (/^packages\/protocol\/src\/schemas(?:\/|$)/.test(path)) return 'protocol-schemas'
  return /^(?:src|packages)\/([^/]+)/.exec(path)?.[1]
}

const chat = 'src/renderer/hooks/chat'
const session = 'src/main/ai/session'

const modulePublicAlias = {
  [chat]: '@renderer/hooks/chat',
  [session]: '@main/ai/session',
  'src/main/ai/models': '@main/ai/models',
  'src/main/ai/workspace': '@main/ai/workspace',
  'src/main/ai/memory': '@main/ai/memory',
  'src/main/ai/mcp': '@main/ai/mcp'
}

function moduleRoot(path) {
  if (path === chat || path.startsWith(`${chat}/`)) return chat
  return /^src\/main\/ai\/(?:session|models|workspace|memory|mcp)(?=\/|$)/.exec(path)?.[0]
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
    source: /^packages\/agent-core\/src\/(?:loop\/|(?:contracts|telemetry)\.)/,
    target: /^packages\/agent-core\/src\/text-generation(?:\.[cm]?[jt]s)?$/,
    reason: 'The model loop and shared execution primitives cannot depend on text-generation',
    remediation: 'Keep shared execution facts in contracts and span handling in telemetry.'
  },
  {
    source: /^packages\/agent-core\/src\/(?:contracts|telemetry|text-generation)\./,
    target: /^packages\/agent-core\/src\/loop(?=\/|$)/,
    reason: 'Shared execution logic and bounded generation must stay independent of the model loop',
    remediation: 'Share types through contracts and model timing through telemetry.'
  },
  {
    source: /^packages\/coding-agent\/src\/ports\//,
    target:
      /^packages\/coding-agent\/src\/(?:runtime|presets|tools|extensions|workspace|skills|memory|prompt|presentation|models|session|governance|agents|verification|search)(?=\/|$)/,
    reason: 'packages/coding-agent/src/ports must remain leaf port interfaces',
    remediation:
      'Keep host persistence and execution policy ports decoupled from concrete modules; depend only on @mico/protocol, @mico/agent-core, @mico/ai-providers, or sibling port types.'
  },
  {
    source: /^packages\/coding-agent\/src\/(?!presets\/)[^/]+\//,
    target: /^packages\/coding-agent\/src\/presets(?=\/|$)/,
    reason: 'Lower-level coding-agent modules must not import top-level presets',
    remediation:
      'Presets are the top-level composition layer over runtime and sibling modules; share contracts through ../ports or @mico/protocol instead.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/execution\//,
    target: /^packages\/coding-agent\/src\/tools\/(?:registry|workspace-tools)(?:\.[cm]?[jt]s)?$/,
    reason: 'Tool scheduling cannot depend on a concrete registry',
    remediation:
      'Supply the concurrency check, interceptors and execution through the batch dispatcher.'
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
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'Model and presentation modules must not import runtime',
    remediation: 'Pass model and display inputs through @mico/protocol and compose them in runtime.'
  },
  {
    source:
      /^packages\/coding-agent\/src\/(?:skills|prompt|session|tools|context|extensions|workspace|memory|governance|verification|search|agents)\//,
    target: /^packages\/coding-agent\/src\/(?:models|presentation)(?=\/|$)/,
    reason: 'Lower-level coding-agent modules must not import models or presentation',
    remediation:
      'Pass resolved model settings or emit events through @mico/protocol. Compose model selection and display in runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/skills\//,
    target: /^packages\/coding-agent\/src\/workspace(?=\/|$)/,
    reason: 'packages/coding-agent/src/skills must not import workspace',
    remediation:
      'Keep skills self-contained over @mico/protocol and filesystem roots; compose skills with workspace guidance in runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/skills\//,
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/skills must not import runtime',
    remediation:
      'Keep skill discovery and snapshot loading lower-level than runtime; depend only on @mico/protocol and compose in runtime.'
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
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/prompt must not import runtime',
    remediation:
      'Keep prompt assembly pure and reusable; pass runtime options into buildSystemPrompt or buildAttributedContextMessages instead of importing runtime.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\//,
    target: /^packages\/coding-agent\/src\/(?:runtime|tools|memory)(?=\/|$)/,
    reason: 'packages/coding-agent/src/session must not import runtime, tools, or memory',
    remediation:
      'Keep stores independent of runtime orchestration. Use ../ports for contracts, ./session-store for persistence, and @mico/protocol for recorded data.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\//,
    target: /^packages\/coding-agent\/src\/(?:runtime|agents)(?=\/|$)/,
    reason: 'packages/coding-agent/src/tools must not import runtime or agents',
    remediation:
      'Keep workspace tools decoupled from runtime orchestration and subagent coordinators; depend on @mico/protocol, ../ports/tool-contract, ../tools/contract, or inject capabilities through WorkspaceOperations and compose in ../runtime/workspace-tools.'
  },
  {
    source: /^packages\/coding-agent\/src\/agents\//,
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/agents must not import runtime',
    remediation:
      'Keep subagent coordinators and isolation primitives decoupled from runtime orchestration; inject providers, registries, and hooks through options and compose in ../runtime/.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\//,
    target: /^packages\/coding-agent\/src\/(?:tools|agents|extensions|runtime)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/governance must not import tools, agents, extensions, or runtime',
    remediation:
      'Keep shell classification, sandboxing, and permission policy lower-level than tools and agents; share pure tool operation types through ../ports/tool-contract and path checks through ../workspace/fs/path-policy.'
  },
  {
    source: /^packages\/coding-agent\/src\/verification\//,
    target: /^packages\/coding-agent\/src\/(?:extensions|tools|agents|governance|runtime)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/verification must not import extensions, tools, agents, governance, or runtime',
    remediation:
      'Keep verification receipts, anti-cheat scanners, and citation checks as pure leaf domain modules; compose them from ../extensions/builtin or ../agents/isolation.'
  },
  {
    source: /^packages\/coding-agent\/src\/search\//,
    target:
      /^packages\/coding-agent\/src\/(?:tools|workspace|governance|extensions|agents|runtime)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/search must not import tools, workspace, governance, extensions, agents, or runtime',
    remediation:
      'Keep hybrid search and ranking algorithms as pure leaf utilities independent of higher-level workspace, governance, and tool layers.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\//,
    target: /^packages\/coding-agent\/src\/(?:runtime|tools|session|memory)(?=\/|$)/,
    reason: 'packages/coding-agent/src/context must not import runtime, tools, session, or memory',
    remediation:
      'Keep context preparation, budgeting, and compaction helpers lower-level than runtime; import shared schemas from @mico/protocol or prompt templates from ../prompt/.'
  },
  {
    source: /^packages\/coding-agent\/src\/extensions\//,
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/extensions must not import runtime',
    remediation:
      'Keep extensions decoupled from runtime coordinators; define hook contracts in ../extensions/types and adapt them via ExtensionRunner.toToolInterceptors().'
  },
  {
    source: /^packages\/coding-agent\/src\/workspace\//,
    target: /^packages\/coding-agent\/src\/(?:tools|extensions|agents|governance|runtime)(?=\/|$)/,
    reason:
      'packages/coding-agent/src/workspace must not import tools, extensions, agents, governance, or runtime',
    remediation:
      'Keep workspace path policy, outlines, guidance, and source loaders lower-level than governance, tools, extensions, agents, and runtime; import from ../skills or @mico/protocol and compose in higher layers.'
  },
  {
    source: /^packages\/coding-agent\/src\/memory\//,
    target: /^packages\/coding-agent\/src\/(?:runtime|tools|context|session)(?=\/|$)/,
    reason: 'packages/coding-agent/src/memory must not import runtime, tools, context, or session',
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
      'Import the owning sibling submodule directly (e.g., @mico/protocol, ../tools/contract, ../context/provider-messages) instead of the package root barrel.'
  },
  {
    source: /^packages\/eval\/src\//,
    target: /^packages\/eval\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/eval/src modules must not import the package barrel index',
    remediation: 'Import sibling eval modules directly (e.g., ./types) to keep @mico/eval acyclic.'
  },
  {
    source: /^packages\/protocol\/src\//,
    target: /^packages\/protocol\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/protocol/src modules must not import the package barrel index',
    remediation: 'Import sibling protocol modules directly to keep @mico/protocol acyclic.'
  },
  {
    source: /^src\/main\/desktop\//,
    target: /^src\/main\/ipc\/(?!event-emitter(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/desktop must not import IPC registration or channel handlers',
    remediation:
      'Import sendIpcEvent from @main/ipc/event-emitter or inject callbacks from src/main/main.ts to keep desktop independent of IPC wiring.'
  },
  {
    source: /^src\/renderer\/(?:api|stores|lib)\//,
    target: /^src\/renderer\/(?:components(?=\/|$)|App(?:\.[cm]?[jt]sx?)?$)/,
    reason: 'Renderer api/, stores/, and lib/ layers must not import UI components or App',
    remediation:
      'Keep renderer layers unidirectional (components -> stores -> api -> lib); pass callbacks or state through stores instead.'
  },
  {
    source: /^src\/renderer\/lib\//,
    target: /^src\/renderer\/(?:api|stores|hooks|services)(?=\/|$)/,
    reason: 'src/renderer/lib must remain pure stateless utilities',
    remediation:
      'Keep src/renderer/lib/ free of IPC, stores, hooks, and transport services; place stateful logic in src/renderer/stores/ or src/renderer/api/.'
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
  if (source === 'protocol') {
    return "Keep @mico/protocol root environment-neutral and Zod-free; only internal non-schema protocol files, type-only `import type ... from 'ai'` / `export type ... from 'ai'`, and 'vitest' (in tests) are allowed. Place Zod schemas under packages/protocol/src/schemas/."
  }
  if (source === 'protocol-schemas') {
    return "Keep @mico/protocol/schemas environment-neutral; only internal protocol files, 'zod', type-only `import type ... from 'ai'` / `export type ... from 'ai'`, and 'vitest' (in tests) are allowed."
  }
  if (target === 'protocol-schemas' && ['renderer', 'preload'].includes(source)) {
    return "Import pure types, constants, and helpers from '@mico/protocol' instead of Zod-backed '@mico/protocol/schemas' to keep preload and renderer bundles Zod-free."
  }
  if (target === 'eval') {
    return 'Production packages and Electron processes must not depend on @mico/eval; move shared production verification primitives into @mico/coding-agent or @mico/protocol.'
  }
  if (target === 'coding-agent' && ['renderer', 'preload', 'shared'].includes(source)) {
    return "Import environment-neutral types and helpers from '@mico/protocol' (or '@mico/protocol/schemas' in shared) instead of Node-only '@mico/coding-agent'."
  }
  if (source === 'renderer' && (target === 'main' || target === 'preload' || electron || native)) {
    return 'Expose a typed IPC channel in src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts, handle it in src/main/ipc/, and call window.api from the renderer.'
  }
  if ((source === 'agent-core' || source === 'ai-providers') && native) {
    return 'Keep core/provider runtime environment-neutral; inject Node/FS capabilities through a port interface from @mico/coding-agent or src/main/.'
  }
  if (
    electron &&
    ['ai-providers', 'agent-core', 'coding-agent', 'eval', 'protocol', 'protocol-schemas'].includes(
      source
    )
  ) {
    return 'Keep workspace packages Electron-free; inject desktop capabilities (approvals, storage, IPC) through host port interfaces implemented in src/main/.'
  }
  if (
    (target === 'ai-providers' || target === 'agent-core') &&
    ['renderer', 'preload', 'shared'].includes(source)
  ) {
    if (source === 'renderer') {
      return "Keep model and provider execution in src/main/ai/; expose a typed IPC channel in src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts and consume shared types from '@mico/protocol' or '@shared/*'."
    }
    if (source === 'preload') {
      return "Keep src/preload/ as a thin IPC bridge; share types via '@shared/*' or '@mico/protocol' and invoke main-process AI services over IPC."
    }
    return "Keep src/shared/ environment-neutral; put shared AI schemas in '@mico/protocol/schemas' or '@shared/*' and keep provider/agent execution in src/main/ai/."
  }
  if (source === 'shared' && (isUiSdk || native || electron || target)) {
    return 'Keep src/shared/ environment-neutral (no React/DOM, Electron, or Node APIs); move platform-specific code to its owning process (src/main/, src/preload/, or src/renderer/) and share only pure schemas/types here.'
  }
  if (source === 'preload') {
    return "Keep src/preload/ isolated as the IPC security boundary; share channels and types via '@shared/*' (src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts) or '@mico/protocol'."
  }
  if (source === 'ui') {
    return "Keep packages/ui/ reusable and product-agnostic (only internal '@mico/ui/*' imports and React primitives); pass app data, callbacks, or IPC actions in via props from src/renderer/."
  }
  if (source === 'ai-providers') {
    return 'Keep @mico/ai-providers (L0) as a self-contained provider substrate with zero upper-layer dependencies; compose providers from @mico/agent-core, @mico/coding-agent, or src/main/ai/.'
  }
  if (source === 'agent-core') {
    return `Keep @mico/agent-core (L1) policy-free (allowed owners: ${allowed[source].join(', ')}); pass host or coding-agent behavior through port interfaces (e.g., ToolExecutionPort, ExecutionJournal).`
  }
  if (source === 'coding-agent') {
    return `Keep @mico/coding-agent decoupled from Electron app layers (allowed owners: ${allowed[source].join(', ')}); inject desktop storage, approvals, and configuration through host interfaces from src/main/ai/.`
  }
  if (source === 'main') {
    return "Keep src/main/ decoupled from renderer, preload, and UI modules; share schemas via '@shared/*' or '@mico/protocol/schemas' and communicate with windows through typed IPC channels."
  }
  return `Import only from allowed owners for ${source} (${allowed[source].join(', ')}) through their public interfaces.`
}

function resolvePublicPackageEntry(specifier, targetPath) {
  if (targetPath) {
    if (/^packages\/protocol\/src\/schemas(?:\/|$)/.test(targetPath)) {
      return '@mico/protocol/schemas'
    }
    const pkg = /^packages\/([^/]+)(?:\/|$)/.exec(targetPath)?.[1]
    if (pkg) return `@mico/${pkg}`
  }
  if (specifier.startsWith('@mico/protocol/schemas')) return '@mico/protocol/schemas'
  if (specifier.startsWith('@mico/ai-providers/testing')) return '@mico/ai-providers/testing'
  const pkg = /^(@mico\/[^/]+)/.exec(specifier)?.[1]
  return pkg ?? null
}

function entryOwner(entry) {
  if (entry === '@mico/protocol/schemas') return 'protocol-schemas'
  if (entry === '@mico/ai-providers/testing') return 'ai-providers'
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
  if (entry === '@mico/protocol' || entry === '@mico/protocol/schemas') {
    return "Import from '@mico/protocol' (zero-Zod types/defaults) or '@mico/protocol/schemas' (Zod runtime schemas) instead of deep internal paths."
  }
  if (entry === '@mico/eval') {
    return "Import from '@mico/eval' instead of deep internal paths. Re-export new public symbols from packages/eval/src/index.ts."
  }
  if (entry === '@mico/coding-agent') {
    return "Import from '@mico/coding-agent' (or '@mico/protocol' for shared types/schemas). Re-export new public symbols from packages/coding-agent/src/index.ts."
  }
  if (entry === '@mico/ai-providers' || entry === '@mico/agent-core') {
    const dir = entry.slice('@mico/'.length)
    return `Import from '${entry}' instead of deep internal paths. Re-export new public symbols from packages/${dir}/src/index.ts.`
  }
  return "Import from a declared workspace package entry ('@mico/protocol', '@mico/ai-providers', '@mico/agent-core', '@mico/coding-agent', '@mico/eval', or '@mico/ui')."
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
        'Renderer modules outside src/renderer/hooks/chat must not import "{{specifier}}". Fix: Consume chat state via "@renderer/hooks/chat" (e.g., useConversationTranscript, usePendingApprovals) so SDK Chat instances and subscriptions stay encapsulated.',
      aiDirection:
        '{{source}} must not import "{{specifier}}" ({{target}}). src/main/ai/ follows one-way composition (session -> models, workspace, memory, mcp). Fix: Hoist shared types/contracts into src/shared/ or @mico/protocol, or compose these modules inside src/main/ai/session/.',
      packageDirection: '{{reason}} (imported "{{specifier}}"). Fix: {{remediation}}',
      rendererZod:
        '{{source}} must not import "zod". Fix: Keep preload and renderer bundles Zod-free; use pure types/defaults from @mico/protocol and validate at the main-process IPC boundary.',
      mainDataElectron:
        'src/main/data must not import "{{specifier}}". Fix: Keep src/main/data/ pure Node by injecting paths/callbacks (e.g., getUserDataPath) from src/main/main.ts.',
      directWindowApi:
        'Renderer modules outside src/renderer/api/ must not access window.api directly. Fix: Route desktop IPC calls through @renderer/api (desktopApi, getDesktopApi, isMacPlatform, useIpcEvent) or @renderer/stores.',
      directAppQuit:
        'Main modules outside lifecycle entrypoints must not call app.{{method}}() directly. Fix: Coordinate termination through src/main/desktop/lifecycle.ts and src/main/main.ts.'
    }
  },
  create(context) {
    const filename = context.filename
    const path = projectPath(filename)
    const source = owner(path)
    if (!Object.hasOwn(allowed, source)) return {}
    const sourceModule = moduleRoot(path)
    const isTest = /(?:\/__tests__\/|\.test\.[cm]?[jt]sx?$|^src\/renderer\/test\/)/.test(path)
    const ownsSdk =
      sourceModule === chat ||
      /^src\/renderer\/services\/ai-transport\/[^/]+\.test\.[jt]s$/.test(path)
    const isMainData = path.startsWith('src/main/data/')
    const allowsDirectWindowApi =
      source !== 'renderer' || isTest || path.startsWith('src/renderer/api/')
    const allowsDirectAppQuit =
      source !== 'main' ||
      isTest ||
      /^src\/main\/(?:main\.ts|desktop\/(?:lifecycle|tray)\.ts)$/.test(path)

    function check(node) {
      const specifier = node?.value
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Only string literals identify imports.
      if (typeof specifier !== 'string') return
      if (
        (source === 'renderer' || source === 'preload') &&
        !isTest &&
        /^zod(?:\/|$)/.test(specifier)
      ) {
        context.report({ node, messageId: 'rendererZod', data: { source } })
        return
      }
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
      if (isMainData && electron) {
        context.report({ node, messageId: 'mainDataElectron', data: { specifier } })
        return
      }
      const isUiSdk = sdk || /^react(?:-dom)?(?:\/|$)/.test(specifier)
      const restrictedProtocolRoot =
        source === 'protocol' &&
        !target &&
        !(specifier === 'ai' && isTypeOnlyImportOrExport(node.parent)) &&
        !(specifier === 'vitest' && isTest)
      const restrictedProtocolSchemas =
        source === 'protocol-schemas' &&
        !target &&
        specifier !== 'zod' &&
        !(specifier === 'ai' && isTypeOnlyImportOrExport(node.parent)) &&
        !(specifier === 'vitest' && isTest)
      if (
        (target && !allowed[source].includes(target)) ||
        (electron && source !== 'main' && source !== 'preload') ||
        (native &&
          (['renderer', 'shared', 'ui', 'protocol', 'protocol-schemas'].includes(source) ||
            (['agent-core', 'ai-providers'].includes(source) && !isTest))) ||
        (source === 'shared' && isUiSdk) ||
        restrictedProtocolRoot ||
        restrictedProtocolSchemas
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
        !(source === 'protocol-schemas' && target === 'protocol')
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
      if (source === 'main' && sourceModule && sourceModule !== session && !isTest) {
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
        check(node.arguments[0]),
      MemberExpression(node) {
        if (allowsDirectWindowApi || node.computed) return
        if (
          node.object.type === 'Identifier' &&
          node.object.name === 'window' &&
          node.property.type === 'Identifier' &&
          node.property.name === 'api'
        ) {
          context.report({ node, messageId: 'directWindowApi' })
        }
      },
      CallExpression(node) {
        if (allowsDirectAppQuit) return
        const { callee } = node
        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object.type === 'Identifier' &&
          callee.object.name === 'app' &&
          callee.property.type === 'Identifier' &&
          (callee.property.name === 'quit' || callee.property.name === 'exit')
        ) {
          context.report({
            node,
            messageId: 'directAppQuit',
            data: { method: callee.property.name }
          })
        }
      }
    }
  }
}

export default { rules: { 'process-imports': processImports } }
