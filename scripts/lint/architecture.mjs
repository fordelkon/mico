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
    'code-mode',
    'coding-agent',
    'protocol',
    'protocol-schemas'
  ],
  preload: ['preload', 'shared', 'protocol'],
  renderer: ['renderer', 'shared', 'ui', 'protocol'],
  shared: ['shared', 'protocol', 'protocol-schemas'],
  ui: ['ui'],
  'agent-core': ['agent-core', 'ai-providers', 'protocol'],
  'code-mode': ['code-mode', 'ai-providers', 'protocol', 'protocol-schemas'],
  'coding-agent': [
    'coding-agent',
    'code-mode',
    'agent-core',
    'ai-providers',
    'protocol',
    'protocol-schemas'
  ],
  eval: [
    'eval',
    'coding-agent',
    'code-mode',
    'agent-core',
    'ai-providers',
    'protocol',
    'protocol-schemas'
  ],
  protocol: ['protocol'],
  'protocol-schemas': ['protocol', 'protocol-schemas'],
  'ai-providers': ['ai-providers', 'protocol']
}

function projectPath(filename) {
  return relative(root, filename).replaceAll('\\', '/')
}

const PROTOCOL_SCHEMA_PATH =
  /^packages\/protocol\/src\/(?:schemas(?:\.[cm]?[jt]s)?$|.*\.schema(?:\.test)?(?:\.[cm]?[jt]s)?$)/

function owner(path) {
  if (PROTOCOL_SCHEMA_PATH.test(path)) return 'protocol-schemas'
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

function leafGuard(pkg, directory) {
  const root = `packages/${pkg}/src`
  return {
    source: new RegExp(`^${root}/${directory}/`),
    target: new RegExp(`^${root}/(?!${directory}(?:/|$))`),
    reason: `${root}/${directory} must stay independent of its consumers`,
    remediation: `Keep shared contracts in ${directory}/ and inject implementations from the caller.`
  }
}

const toolDomainFolders = ['filesystem', 'shell', 'mcp', 'knowledge', 'tasks', 'context']

function toolDomainGuard(folder) {
  const forbidden = [...toolDomainFolders.filter((other) => other !== folder), 'code-mode'].join(
    '|'
  )
  return {
    source: new RegExp(`^packages/coding-agent/src/tools/${folder}/`),
    target: new RegExp(`^packages/coding-agent/src/tools/(?:${forbidden})(?:/|$)`),
    reason: `packages/coding-agent/src/tools/${folder} (T2) must stay independent of sibling domain tools and tools/code-mode`,
    remediation:
      'Share primitives via tools/contract/, tools/output/, tools/operations/, tools/registry/, or lower package layers.'
  }
}

const aiDomains = ['session', 'models', 'workspace', 'memory', 'mcp']

function aiBarrelGuard(domain) {
  return {
    source: new RegExp(`^src/main/ai/${domain}/`),
    target: new RegExp(`^src/main/ai/${domain}(?:/index(?:\\.[cm]?[jt]sx?)?)?$`),
    reason: `src/main/ai/${domain} modules must not import their domain barrel index`,
    remediation: `Import sibling modules directly inside src/main/ai/${domain}/ to keep the domain acyclic.`
  }
}

const sessionDomainFolders = [
  'journal',
  'governance',
  'planning',
  'subagents',
  'code-mode',
  'observability'
]

function sessionDomainGuard(folder) {
  return {
    source: new RegExp(`^src/main/ai/session/${folder}/`),
    target: new RegExp(`^src/main/ai/session/(?!(?:${folder}|persistence)(?:/|$))`),
    reason: `src/main/ai/session/${folder} (S1) must stay independent of sibling domains, lifecycle, goals, store, and host`,
    remediation: `Depend only on sibling ${folder}/ modules or ../persistence/ inside src/main/ai/session/${folder}/.`
  }
}

const desktopRootLeaves = ['env', 'paths', 'lifecycle']
const desktopDomains = ['window', 'settings', 'tasks', 'attachments', 'external-apps', 'terminal']

function desktopDomainGuard(domain) {
  return {
    source: new RegExp(`^src/main/desktop/${domain}/`),
    target: new RegExp(
      `^src/main/desktop/(?!(?:${domain}(?:/|$)|(?:${desktopRootLeaves.join('|')})(?:\\.[cm]?[jt]s)?$))`
    ),
    reason: `src/main/desktop/${domain} (D1) must stay independent of sibling desktop domains`,
    remediation: `Depend only on sibling ${domain}/ modules or D0 root leaves (../env, ../paths, ../lifecycle) inside src/main/desktop/${domain}/.`
  }
}

const dataRootLeaves = ['sqlite-database', 'atomic-json', 'canonical-json']
const dataDomains = ['catalog', 'memory', 'providers', 'sessions']

function dataDomainGuard(domain) {
  return {
    source: new RegExp(`^src/main/data/${domain}/`),
    target: new RegExp(
      `^src/main/data/(?!(?:${domain}(?:/|$)|(?:${dataRootLeaves.join('|')})(?:\\.[cm]?[jt]s)?$))`
    ),
    reason: `src/main/data/${domain} (D1) must stay independent of sibling data domains`,
    remediation: `Depend only on sibling ${domain}/ modules or D0 root leaves (../sqlite-database, ../atomic-json, ../canonical-json) inside src/main/data/${domain}/.`
  }
}

const aiProviderSubstrateFolders = ['faux', 'replay', 'streaming', 'transport']

function aiProviderSubstrateGuard(folder) {
  return {
    source: new RegExp(`^packages/ai-providers/src/${folder}/`),
    target: new RegExp(`^packages/ai-providers/src/(?!(?:${folder}|contracts)(?:/|$))`),
    reason: `packages/ai-providers/src/${folder} (L1) must stay independent of sibling substrates, negotiation, protocols, and composition`,
    remediation: `Depend only on sibling ${folder}/ modules or ../contracts/ inside packages/ai-providers/src/${folder}/.`
  }
}

const aiProviderProtocolFolders = ['anthropic', 'ollama', 'openai-compatible', 'openai-responses']

function aiProviderProtocolGuard(protocol) {
  const allowedSubDirs = ['contracts', 'streaming', 'transport']
  if (protocol !== 'ollama') allowedSubDirs.push('negotiation')
  if (protocol === 'openai-responses') allowedSubDirs.push('replay')
  return {
    source: new RegExp(`^packages/ai-providers/src/protocols/${protocol}/`),
    target: new RegExp(
      `^packages/ai-providers/src/(?!(?:protocols/(?:${protocol}(?:/|$)|shared(?:\\.[cm]?[jt]s)?$)|(?:${allowedSubDirs.join('|')})(?:/|$)))`
    ),
    reason: `packages/ai-providers/src/protocols/${protocol} (L3) must stay isolated from sibling protocols and upper composition layers`,
    remediation: `Depend only on sibling protocols/${protocol}/ modules, ../shared, contracts/, ${allowedSubDirs.filter((d) => d !== 'contracts').join('/, ')}/ inside protocols/${protocol}/.`
  }
}

const internalPackageGuards = [
  // Strict internal directional layers inside packages/ai-providers/src/ (T5 -> T4 -> T3 -> T2 -> T1 -> T0)
  {
    source: /^packages\/ai-providers\/src\//,
    target: /^packages\/ai-providers\/src(?:\/(?:index|faux-provider)(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/ai-providers/src modules must not import package entry barrels',
    remediation:
      'Import sibling modules directly (e.g., ../contracts/provider, ../contracts/errors) to keep @mico/ai-providers acyclic.'
  },
  leafGuard('ai-providers', 'contracts'),
  {
    source: /^packages\/ai-providers\/src\/contracts\/(?:errors|json|stream)(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/ai-providers\/src\//,
    reason: 'packages/ai-providers/src/contracts/{errors,json,stream} must stay pure leaves',
    remediation:
      'Keep ProviderError, JSON/hash primitives, and stream finish contracts independent of sibling ai-providers modules.'
  },
  ...aiProviderSubstrateFolders.map(aiProviderSubstrateGuard),
  {
    source: /^packages\/ai-providers\/src\/transport\/(?:url|retry-timing)(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/ai-providers\/src\//,
    reason: 'packages/ai-providers/src/transport/{url,retry-timing} must stay pure leaves',
    remediation:
      'Keep URL resolution and Retry-After timing parsers independent of sibling ai-providers modules.'
  },
  {
    source: /^packages\/ai-providers\/src\/negotiation\/candidate-planner(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/ai-providers\/src\/(?!(?:contracts(?:\/|$)|negotiation\/rejection-hints(?:\.[cm]?[jt]s)?$))/,
    reason:
      'packages/ai-providers/src/negotiation/candidate-planner must stay pure over contracts/ and ./rejection-hints',
    remediation:
      'Keep candidate planning free of HTTP transport and stateful request-negotiator wiring so it maps 1:1 to ProviderNegotiation.tla.'
  },
  {
    source: /^packages\/ai-providers\/src\/negotiation\//,
    target: /^packages\/ai-providers\/src\/(?!(?:negotiation|contracts|transport)(?:\/|$))/,
    reason:
      'packages/ai-providers/src/negotiation (L2) must stay independent of streaming, replay, protocols, and composition',
    remediation:
      'Depend only on sibling negotiation/ modules, ../contracts/, or ../transport/ inside packages/ai-providers/src/negotiation/.'
  },
  {
    source: /^packages\/ai-providers\/src\/protocols\/shared(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/ai-providers\/src\/(?!(?:contracts|transport)(?:\/|$))/,
    reason:
      'packages/ai-providers/src/protocols/shared must stay a low-level protocol helper over contracts/ and transport/',
    remediation:
      'Keep shared OpenAI tool/header helpers independent of specific protocols, negotiation, streaming, replay, and composition.'
  },
  {
    source: /^packages\/ai-providers\/src\/protocols\/anthropic\/headers(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/ai-providers\/src\/(?!transport(?:\/|$))/,
    reason:
      'packages/ai-providers/src/protocols/anthropic/headers must stay a pure header leaf over transport/',
    remediation:
      'Keep Anthropic auth header construction decoupled from chat streaming/framing so discovery/ can share it acyclically.'
  },
  ...aiProviderProtocolFolders.map(aiProviderProtocolGuard),
  {
    source: /^packages\/ai-providers\/src\/discovery\//,
    target:
      /^packages\/ai-providers\/src\/(?!(?:discovery|contracts|transport)(?:\/|$)|protocols\/anthropic\/headers(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/ai-providers/src/discovery must stay decoupled from chat protocol adapters, streaming, replay, negotiation, and faux providers',
    remediation:
      'Depend only on sibling discovery/ modules, ../contracts/, ../transport/, or ../protocols/anthropic/headers.'
  },
  {
    source: /^packages\/ai-providers\/src\/registry(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/ai-providers\/src\/(?:create-provider|probe|discovery|faux|faux-provider)(?:\/|\.[cm]?[jt]s|$)/,
    reason: 'packages/ai-providers/src/registry must stay a slim chat-only protocol dispatch table',
    remediation:
      'Keep discovery, connectivity probing, and faux providers outside registry.ts; compose in create-provider.ts or index.ts.'
  },
  {
    source: /^packages\/ai-providers\/src\/create-provider(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/ai-providers\/src\/(?:probe|discovery|faux|faux-provider)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/ai-providers/src/create-provider must stay independent of discovery, connectivity probe, and faux providers',
    remediation:
      'Compose discovery, probe, and faux entrypoints separately from createChatProvider.'
  },
  {
    source: /^packages\/ai-providers\/src\/faux-provider(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/ai-providers\/src\/(?!faux(?:\/|$))/,
    reason: 'packages/ai-providers/src/faux-provider must stay a thin subpath barrel over faux/',
    remediation: 'Re-export deterministic faux-provider builders and runtime strictly from ./faux/.'
  },
  {
    source: /^packages\/ai-providers\/src\//,
    target: /^packages\/ai-providers\/src\/__tests__(?:\/|$)/,
    reason:
      'packages/ai-providers/src production modules must not import test fixtures from __tests__/',
    remediation: 'Keep test helpers scoped to *.test.ts files.'
  },
  {
    source: /^packages\/code-mode\/src\//,
    target: /^packages\/code-mode\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/code-mode/src modules must not import the package barrel index',
    remediation:
      'Import sibling modules directly inside packages/code-mode/src/ (e.g., ../ports/store, ../contracts/limits) to keep @mico/code-mode acyclic.'
  },
  leafGuard('code-mode', 'ports'),
  leafGuard('code-mode', 'schema'),
  leafGuard('code-mode', 'timing'),
  leafGuard('code-mode', 'contracts'),
  // Strict internal directional layers inside packages/code-mode/src/
  {
    source: /^packages\/code-mode\/src\/runtime\//,
    target: /^packages\/code-mode\/src\/(?!(?:runtime|contracts|timing)(?:\/|$))/,
    reason:
      'packages/code-mode/src/runtime must stay isolated from ports, schema, sdk, replay, and worker',
    remediation:
      'Depend only on sibling runtime/ modules, ../contracts/, or ../timing/ so QuickJS execution stays decoupled from host workers, SDK generation, and replay.'
  },
  {
    source: /^packages\/code-mode\/src\/sdk\//,
    target: /^packages\/code-mode\/src\/(?!(?:sdk|ports|schema|contracts)(?:\/|$))/,
    reason:
      'packages/code-mode/src/sdk must stay independent of timing, runtime, worker, and replay',
    remediation:
      'Depend only on sibling sdk/ modules, ../ports/, ../schema/, or ../contracts/ so SDK generation never pulls in QuickJS or worker threads.'
  },
  {
    source: /^packages\/code-mode\/src\/replay\//,
    target: /^packages\/code-mode\/src\/(?!(?:replay|ports|contracts)(?:\/|$))/,
    reason:
      'packages/code-mode/src/replay must stay independent of schema, timing, runtime, worker, and sdk',
    remediation:
      'Depend only on sibling replay/ modules, ../ports/store, or ../contracts/ so approval replay stays executor-agnostic and QuickJS-free.'
  },
  {
    source: /^packages\/code-mode\/src\/worker\/protocol(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/code-mode\/src\/(?!contracts(?:\/|$))/,
    reason: 'packages/code-mode/src/worker/protocol must stay a pure wire contract leaf',
    remediation:
      'Import only from ../contracts/ inside worker/protocol.ts so both worker/entry.ts and main-thread host modules share it acyclically.'
  },
  {
    source: /^packages\/code-mode\/src\/worker\/entry(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/code-mode\/src\/(?!(?:worker\/protocol(?:\.[cm]?[jt]s)?$|runtime(?:\/|$)|contracts(?:\/|$)))/,
    reason:
      'packages/code-mode/src/worker/entry must stay a strip-only worker entrypoint independent of host orchestration, sdk, and replay',
    remediation: 'Depend only on ./protocol, ../runtime/, and ../contracts/ inside worker/entry.ts.'
  },
  {
    source:
      /^packages\/code-mode\/src\/worker\/(?!protocol(?:\.[cm]?[jt]s)?$|entry(?:\.[cm]?[jt]s)?$)/,
    target:
      /^packages\/code-mode\/src\/(?!(?:worker\/(?:protocol|host)(?:\.[cm]?[jt]s)?$|contracts(?:\/|$)|timing(?:\/|$)))/,
    reason:
      'Main-thread worker host and pool must stay independent of QuickJS runtime, worker/entry, sdk, replay, ports, and schema',
    remediation:
      'Depend only on ./protocol, ./host, ../contracts/, and ../timing/ so the main thread never loads quickjs-emscripten or SDK codegen.'
  },
  leafGuard('coding-agent', 'context/budget'),
  leafGuard('coding-agent', 'context/prompt'),
  leafGuard('coding-agent', 'governance/security'),
  leafGuard('coding-agent', 'knowledge/search'),
  leafGuard('coding-agent', 'ports'),
  leafGuard('coding-agent', 'session/presentation'),
  leafGuard('coding-agent', 'workspace'),
  leafGuard('coding-agent', 'workspace/outline'),
  // Strict internal directional layers inside packages/eval/src/ (T4 -> T3 -> T2 -> T1 -> T0)
  leafGuard('eval', 'contracts'),
  {
    source: /^packages\/eval\/src\/contracts\/primitives(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/eval\/src\//,
    reason: 'packages/eval/src/contracts/primitives must stay a pure leaf',
    remediation:
      'Keep core eval primitive types independent of sibling contract modules and runtime domains.'
  },
  {
    source: /^packages\/eval\/src\/contracts\/(?!index(?:\.[cm]?[jt]s)?$)/,
    target: /^packages\/eval\/src\/contracts(?:\/index(?:\.[cm]?[jt]s)?)?$/,
    reason: 'packages/eval/src/contracts modules must not import the contracts barrel index',
    remediation: 'Import sibling contract slices directly (e.g., ./primitives, ./scenario).'
  },
  {
    source: /^packages\/eval\/src\/shared\//,
    target: /^packages\/eval\/src\/(?!(?:shared|contracts)(?:\/|$))/,
    reason: 'packages/eval/src/shared (T1) must stay pure over contracts/',
    remediation:
      'Keep shared eval utilities (fs, hash, redact, math, tools, markdown, pricing, invariants, security) independent of domain modules.'
  },
  {
    source: /^packages\/eval\/src\/scenarios\//,
    target: /^packages\/eval\/src\/(?!(?:scenarios|contracts|shared)(?:\/|$))/,
    reason: 'Scenario definitions (T2) must stay independent of evaluation execution and grading',
    remediation: 'Use scenario contracts from ../contracts and pure helpers from ../shared/.'
  },
  {
    source: /^packages\/eval\/src\/(?!scenarios(?:\/|$)|index(?:\.[cm]?[jt]s)?$)/,
    target: /^packages\/eval\/src\/scenarios(?:\/|$)/,
    reason:
      'Evaluation engine, grading, and analytics modules must stay independent of scenario fixtures',
    remediation:
      'Move reusable metrics or policies out of scenarios/ into grading/, shared/, or execution/.'
  },
  ...['statistics', 'manifest', 'grading', 'lint', 'replay', 'reliability', 'reporting'].map(
    (folder) => ({
      source: new RegExp(`^packages/eval/src/${folder}/`),
      target: new RegExp(`^packages/eval/src/(?!(?:${folder}|contracts|shared)(?:/|$))`),
      reason: `packages/eval/src/${folder} (T2) must stay isolated from sibling domains, execution, and runner`,
      remediation: `Depend only on sibling ${folder}/ modules, ../contracts, or ../shared/ inside packages/eval/src/${folder}/.`
    })
  ),
  {
    source:
      /^packages\/eval\/src\/grading\/(?:workspace|tap-parser|patch-analysis|mutation-sanity|transcript-audit|stamina)(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/eval\/src\/grading\/(?:grader|patch-minimality)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/eval/src/grading leaf modules must stay independent of grader and patch-minimality',
    remediation:
      'Keep workspace, TAP, patch analysis, mutation, transcript audit, and stamina primitives below grading/grader and grading/patch-minimality.'
  },
  {
    source: /^packages\/eval\/src\/evidence\//,
    target: /^packages\/eval\/src\/(?!(?:evidence|grading|contracts|shared)(?:\/|$))/,
    reason:
      'packages/eval/src/evidence (T2b) must stay independent of reporting, telemetry, execution, and runner',
    remediation:
      'Share trial invariants via ../shared/trial-invariants and depend only on ../grading/, ../contracts, or ../shared/.'
  },
  {
    source: /^packages\/eval\/src\/telemetry\//,
    target:
      /^packages\/eval\/src\/(?!(?:telemetry|reporting\/attribution(?:\.[cm]?[jt]s)?$|contracts|shared)(?:\/|$))/,
    reason:
      'packages/eval/src/telemetry (T2b) must stay independent of evidence, execution, runner, and non-attribution reporting',
    remediation:
      'Depend only on sibling telemetry/ modules, ../reporting/attribution, ../contracts, or ../shared/.'
  },
  {
    source: /^packages\/eval\/src\/execution\//,
    target:
      /^packages\/eval\/src\/(?!(?:execution|grading|manifest|replay|reporting\/attribution(?:\.[cm]?[jt]s)?$|telemetry\/context-waterfall(?:\.[cm]?[jt]s)?$|contracts|shared)(?:\/|$))/,
    reason:
      'packages/eval/src/execution (T3a) must stay independent of runner, scenarios, evidence, reliability, statistics, and lint',
    remediation:
      'Compose trial scoring and paired orchestration in runner/ rather than importing upper layers from execution/.'
  },
  {
    source: /^packages\/eval\/src\/runner\//,
    target: /^packages\/eval\/src\/(?:scenarios|lint|replay)(?:\/|$)/,
    reason: 'packages/eval/src/runner (T3b) must stay independent of scenarios, lint, and replay',
    remediation:
      'Accept scenarios as data inputs via EvalScenario contracts and delegate fault/replay instrumentation to execution/.'
  },
  {
    source: /^packages\/eval\/src\//,
    target: /^packages\/eval\/src\/__tests__(?:\/|$)/,
    reason: 'packages/eval/src production modules must not import test fixtures from __tests__/',
    remediation: 'Keep test helpers scoped to *.test.ts files.'
  },
  // Strict internal directional layers inside packages/agent-core/src/
  leafGuard('agent-core', 'usage'),
  leafGuard('agent-core', 'timing'),
  {
    source: /^packages\/agent-core\/src\/contracts\/(?:errors|tools)(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/agent-core\/src\//,
    reason: 'packages/agent-core/src/contracts/{errors,tools} must stay pure leaves',
    remediation:
      'Keep domain error classes and tool dispatch contracts independent of sibling agent-core modules.'
  },
  {
    source: /^packages\/agent-core\/src\/contracts\//,
    target: /^packages\/agent-core\/src\/(?!(?:contracts|usage)(?:\/|$))/,
    reason: 'packages/agent-core/src/contracts must stay a pure leaf over usage/',
    remediation:
      'Depend only on sibling contracts/ modules or ../usage/ inside packages/agent-core/src/contracts/.'
  },
  {
    source: /^packages\/agent-core\/src\/telemetry\//,
    target: /^packages\/agent-core\/src\/(?!(?:telemetry|contracts|usage)(?:\/|$))/,
    reason:
      'packages/agent-core/src/telemetry must stay independent of timing, retry, guards, loop, and text-generation',
    remediation:
      'Depend only on sibling telemetry/ modules, ../contracts/, or ../usage/ inside packages/agent-core/src/telemetry/.'
  },
  {
    source: /^packages\/agent-core\/src\/retry\//,
    target: /^packages\/agent-core\/src\/(?!(?:retry|contracts|timing)(?:\/|$))/,
    reason:
      'packages/agent-core/src/retry must stay independent of usage, telemetry, guards, loop, and text-generation',
    remediation:
      'Depend only on sibling retry/ modules, ../contracts/, or ../timing/ inside packages/agent-core/src/retry/.'
  },
  {
    source: /^packages\/agent-core\/src\/guards\/tool-request-key(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/agent-core\/src\//,
    reason: 'packages/agent-core/src/guards/tool-request-key must stay a pure leaf',
    remediation: 'Keep canonical tool request keying independent of sibling agent-core modules.'
  },
  {
    source: /^packages\/agent-core\/src\/guards\//,
    target: /^packages\/agent-core\/src\/(?!(?:guards|contracts)(?:\/|$))/,
    reason:
      'packages/agent-core/src/guards must stay independent of usage, timing, telemetry, retry, loop, and text-generation',
    remediation:
      'Depend only on sibling guards/ modules or ../contracts/ inside packages/agent-core/src/guards/.'
  },
  {
    source: /^packages\/agent-core\/src\/text-generation\//,
    target:
      /^packages\/agent-core\/src\/(?!(?:text-generation|contracts|timing|telemetry|retry)(?:\/|$))/,
    reason:
      'packages/agent-core/src/text-generation must stay independent of loop, guards, and usage',
    remediation:
      'Share contracts, timing, telemetry, and retries through ../contracts/, ../timing/, ../telemetry/, and ../retry/.'
  },
  {
    source: /^packages\/agent-core\/src\/loop\//,
    target: /^packages\/agent-core\/src\/text-generation(?:\/|$)/,
    reason: 'packages/agent-core/src/loop must stay independent of text-generation',
    remediation:
      'Share contracts, timing, telemetry, and retries through ../contracts/, ../timing/, ../telemetry/, and ../retry/.'
  },
  {
    source: /^packages\/agent-core\/src\/loop\/tool-call-ids(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/agent-core\/src\//,
    reason: 'packages/agent-core/src/loop/tool-call-ids must stay a pure leaf',
    remediation: 'Keep StepToolCallIds independent of sibling agent-core modules.'
  },
  {
    source: /^packages\/agent-core\/src\/loop\/types(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/agent-core\/src\/loop\//,
    reason: 'packages/agent-core/src/loop/types must stay a leaf inside loop/',
    remediation:
      'Keep loop input and step-boundary contracts independent of assistant-stream, tool-batch, tool-call-ids, and model-loop.'
  },
  {
    source: /^packages\/agent-core\/src\/loop\/assistant-stream(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/agent-core\/src\/loop\/(?:tool-batch|model-loop)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/agent-core/src/loop/assistant-stream must stay independent of tool-batch and model-loop',
    remediation:
      'Share step-boundary types through ./types and call-ID normalization via ./tool-call-ids.'
  },
  {
    source: /^packages\/agent-core\/src\/loop\/tool-batch(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/agent-core\/src\/loop\/(?:assistant-stream|tool-call-ids|model-loop)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/agent-core/src/loop/tool-batch must stay independent of assistant-stream, tool-call-ids, and model-loop',
    remediation: 'Consume AssistantResponse and step entry contracts from ./types.'
  },
  {
    source: /^packages\/agent-core\/src\//,
    target: /^packages\/agent-core\/src\/__tests__(?:\/|$)/,
    reason:
      'packages/agent-core/src production modules must not import test fixtures from __tests__/',
    remediation: 'Keep test helpers scoped to *.test.ts files.'
  },
  // Strict internal directional layers inside packages/coding-agent/src/
  {
    source: /^packages\/coding-agent\/src\/knowledge\/skills\//,
    target:
      /^packages\/coding-agent\/src\/(?!knowledge\/(?:skills|search)(?:\/|$)|workspace\/paths(?:\.[cm]?[jt]s)?$)/,
    reason: 'packages/coding-agent/src/knowledge/skills must stay a low-level knowledge slice',
    remediation:
      'Depend only on sibling skills/ modules, ../search, ../../workspace/paths, or @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/knowledge\/memory\//,
    target:
      /^packages\/coding-agent\/src\/(?!(?:knowledge\/(?:memory|search)|governance\/security|workspace\/outline)(?:\/|$)|workspace\/paths(?:\.[cm]?[jt]s)?$)/,
    reason: 'packages/coding-agent/src/knowledge/memory must stay a low-level knowledge slice',
    remediation:
      'Depend only on knowledge/memory, knowledge/search, governance/security, workspace/outline, workspace/paths, or @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\//,
    target: /^packages\/coding-agent\/src\/(?!(?:governance|ports|workspace)(?:\/|$))/,
    reason:
      'packages/coding-agent/src/governance must stay independent of tools, context, and runtime',
    remediation:
      'Keep shell parsing, sandbox posture, policy evaluation, and verification beneath tools/, context/, agents/, and runtime/.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\/path-policy(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/(?!workspace\/paths(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/coding-agent/src/governance/path-policy must stay a low-level governance leaf',
    remediation:
      'Keep protection tiers and read-denial matchers layered strictly over ../workspace/paths and @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\/sandbox-posture(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\//,
    reason: 'packages/coding-agent/src/governance/sandbox-posture must stay a pure leaf',
    remediation:
      'Keep SandboxPosture and containment predicates pure over @mico/protocol so governance/, tools/, and runtime/ can share them acyclically.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\/shell\//,
    target:
      /^packages\/coding-agent\/src\/governance\/(?:authorization|information-flow|verification)(?:\/|$)/,
    reason:
      'packages/coding-agent/src/governance/shell must stay independent of authorization, information-flow, and verification',
    remediation:
      'Keep shell syntax and analysis underneath governance/{authorization,information-flow,verification}.'
  },
  {
    source: /^packages\/coding-agent\/src\/governance\/verification\//,
    target: /^packages\/coding-agent\/src\/governance\/(?:authorization|information-flow)(?:\/|$)/,
    reason:
      'packages/coding-agent/src/governance/verification must stay independent of authorization and information-flow',
    remediation:
      'Keep verification evidence and anti-cheat scanners layered over governance/security, governance/shell, and workspace/.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/session\/model-profile(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/(?!ports(?:\/|$))/,
    reason: 'Session model selection must stay independent of its runtime consumers',
    remediation: 'Inject model access and store profiles through ports/session-store.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/trace-collector(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\//,
    reason: 'packages/coding-agent/src/context/trace-collector must stay a pure leaf',
    remediation:
      'Keep ProjectionTraceCollector pure and depend only on @mico/protocol so pipeline/, assembly/, and diagnostics/ can share it acyclically.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\//,
    target:
      /^packages\/coding-agent\/src\/(?!(?:context|ports|workspace|governance\/security)(?:\/|$))/,
    reason:
      'packages/coding-agent/src/context must stay independent of knowledge, tools, extensions, agents, and runtime',
    remediation:
      'Keep context assembly, compaction, and observations beneath knowledge/, tools/, extensions/, agents/, and runtime/.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/observations\//,
    target: /^packages\/coding-agent\/src\/(?!(?:context\/observations|ports|workspace)(?:\/|$))/,
    reason:
      'packages/coding-agent/src/context/observations must stay independent of budget, prompt, trace-collector, replay-anchors, pipeline, assembly, diagnostics, and compaction',
    remediation:
      'Keep observation storage, latches, and handle encoding independent of consumers; depend only on sibling observations/, ports/, workspace/, or @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/replay-anchors(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/(?!context\/budget(?:\/|$))/,
    reason:
      'packages/coding-agent/src/context/replay-anchors must stay independent of observations, prompt, trace-collector, compaction, pipeline, assembly, and diagnostics',
    remediation:
      'Keep ReplayAnchors layered over ./budget/ and @mico/ai-providers / @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/compaction\//,
    target:
      /^packages\/coding-agent\/src\/context\/(?:(?:pipeline|assembly|prompt|diagnostics)(?:\/|$)|(?:replay-anchors|trace-collector)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/coding-agent/src/context/compaction must stay independent of pipeline, assembly, prompt, replay-anchors, trace-collector, and diagnostics',
    remediation:
      'Share primitives through ../observations/handle-codec, ../budget/estimator, or @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/pipeline\//,
    target:
      /^packages\/coding-agent\/src\/context\/(?:assembly|compaction|prompt|diagnostics)(?:\/|$)/,
    reason:
      'packages/coding-agent/src/context/pipeline must stay independent of assembly, compaction, prompt, and diagnostics',
    remediation:
      'Depend only on ../budget/, ../observations/, ../replay-anchors, and ../trace-collector inside context/.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/assembly\//,
    target:
      /^packages\/coding-agent\/src\/context\/(?:pipeline|prompt|observations|diagnostics)(?:\/|$)/,
    reason:
      'packages/coding-agent/src/context/assembly must stay independent of pipeline, prompt, observations, and diagnostics',
    remediation:
      'Depend only on ../budget/, ../compaction/, ../replay-anchors, and ../trace-collector inside context/; materialize snapshots in runtime/step/ using ../../context/diagnostics/projection-snapshot.'
  },
  {
    source: /^packages\/coding-agent\/src\/context\/diagnostics\//,
    target: /^packages\/coding-agent\/src\/context\/(?:pipeline|prompt)(?:\/|$)/,
    reason:
      'packages/coding-agent/src/context/diagnostics must stay independent of pipeline and prompt',
    remediation:
      'Consume trace data from ../trace-collector, draft entries from ../assembly/, and budget/compaction/observations/replay-anchors primitives directly.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\/tool-replay(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\//,
    reason: 'packages/coding-agent/src/session/tool-replay must stay a pure leaf',
    remediation: 'Keep tool-replay pure and depend only on @mico/ai-providers or @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\/tree\//,
    target: /^packages\/coding-agent\/src\/session\/(?!tree(?:\/|$))/,
    reason:
      'packages/coding-agent/src/session/tree must stay independent of session/store, session/tool-replay, and session/presentation',
    remediation:
      'Keep session tree and JSONL persistence decoupled from store orchestration, tool replay, and reply presentation.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\/(?!presentation\/)/,
    target: /^packages\/coding-agent\/src\/(?!(?:session|context|ports)(?:\/|$))/,
    reason:
      'packages/coding-agent/src/session must not import runtime, the session factory, or agents',
    remediation:
      'Keep session stores independent of runtime orchestration. Use ../ports, ../context, and @mico/protocol.'
  },
  {
    source: /^packages\/coding-agent\/src\/session\/(?!presentation\/)/,
    target: /^packages\/coding-agent\/src\/(?:session\/presentation|context\/prompt)(?:\/|$)/,
    reason: 'Session storage must stay independent of reply presentation and prompt construction',
    remediation: 'Assemble replies and select prompts in runtime/ outside the session store.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\//,
    target:
      /^packages\/coding-agent\/src\/(?:extensions|agents|session|runtime|create-agent-session|testing)(?=\/|$|\.)/,
    reason:
      'packages/coding-agent/src/tools must not import extensions, agents, session, runtime, or the session factory',
    remediation:
      'Keep tool definitions, registry, and execution decoupled from upper orchestration layers; inject host callbacks instead.'
  },
  // Strict 4-tier acyclic DAG inside packages/coding-agent/src/tools/ (T3 -> T2 -> T1 -> T0)
  {
    source: /^packages\/coding-agent\/src\/tools\/contract\//,
    target: /^packages\/coding-agent\/src\/tools\/(?!contract(?:\/|$))/,
    reason: 'packages/coding-agent/src/tools/contract (T0) must remain a pure leaf inside tools/',
    remediation:
      'Keep tool contracts, input snapshotting, and size limits independent of sibling tools/ modules.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/output\//,
    target: /^packages\/coding-agent\/src\/tools\/(?!output(?:\/|$))/,
    reason: 'packages/coding-agent/src/tools/output (T0) must remain a pure leaf inside tools/',
    remediation: 'Keep JSON parsing and truncation helpers independent of sibling tools/ modules.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/operations\//,
    target:
      /^packages\/coding-agent\/src\/tools\/(?!operations(?:\/|$)|contract(?:\/|$)|output(?:\/|$))/,
    reason:
      'packages/coding-agent/src/tools/operations (T1) must stay independent of tools/registry, domain tools, and tools/code-mode',
    remediation:
      'Depend only on sibling tools/operations/, tools/contract/, tools/output/, or lower package layers.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/registry\//,
    target:
      /^packages\/coding-agent\/src\/tools\/(?!registry(?:\/|$)|contract(?:\/|$)|output(?:\/|$))/,
    reason:
      'packages/coding-agent/src/tools/registry (T1) must stay independent of tools/operations, domain tools, and tools/code-mode',
    remediation:
      'Depend only on sibling tools/registry/, tools/contract/, tools/output/, or lower package layers.'
  },
  // Strict 4-tier acyclic DAG inside packages/coding-agent/src/tools/operations/ (O3 -> O2 -> O1 -> O0)
  {
    source:
      /^packages\/coding-agent\/src\/tools\/operations\/(?:paths|cmd|child|types|file-mutation-queue)(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/coding-agent\/src\/tools\/operations\/(?:toolchains(?:\/|$)|sandbox(?:\/|$)|(?:bash|filesystem)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/coding-agent/src/tools/operations O0 leaves (paths, cmd, child, types, file-mutation-queue) must stay independent of toolchains, sandbox, bash, and filesystem',
    remediation:
      'Keep low-level path, cmd, child-process, type, and mutation-queue primitives at O0 without importing upper operations/ layers.'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/operations\/toolchains\//,
    target:
      /^packages\/coding-agent\/src\/tools\/operations\/(?:sandbox(?:\/|$)|(?:bash|filesystem)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/coding-agent/src/tools/operations/toolchains (O1) must stay independent of sandbox, bash, and filesystem',
    remediation: 'Depend only on sibling toolchains/ modules and O0 leaves (../paths, ../types).'
  },
  {
    source: /^packages\/coding-agent\/src\/tools\/operations\/sandbox\//,
    target:
      /^packages\/coding-agent\/src\/tools\/operations\/(?:bash|filesystem)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/coding-agent/src/tools/operations/sandbox (O2) must stay independent of bash and filesystem facades',
    remediation:
      'Depend only on sibling sandbox/ modules, O1 ../toolchains/, and O0 leaves (../paths, ../cmd, ../child, ../types).'
  },
  ...toolDomainFolders.map(toolDomainGuard),
  {
    source: /^packages\/coding-agent\/src\/extensions\//,
    target:
      /^packages\/coding-agent\/src\/(?:context|agents|session|runtime|create-agent-session|testing)(?=\/|$|\.)/,
    reason:
      'packages/coding-agent/src/extensions must not import context, agents, session, runtime, or the session factory',
    remediation: 'Compose extensions in runtime/ or create-agent-session.ts.'
  },
  {
    source: /^packages\/coding-agent\/src\/agents\//,
    target:
      /^packages\/coding-agent\/src\/(?:session|runtime|create-agent-session|testing)(?=\/|$|\.)/,
    reason:
      'packages/coding-agent/src/agents must not import session, presentation, runtime, or the session factory',
    remediation:
      'Compose subagent isolation and orchestration in runtime/ or create-agent-session.ts.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\//,
    target: /^packages\/coding-agent\/src\/(?:create-agent-session|testing)(?=\/|$|\.)/,
    reason:
      'packages/coding-agent/src/runtime must not import the session factory or test harnesses',
    remediation:
      'Share contracts through ../ports or @mico/protocol. The session factory composes runtime.'
  },
  // Strict 5-tier acyclic DAG inside packages/coding-agent/src/runtime/ (R4 -> R3 -> R2 -> R1 -> R0)
  {
    source: /^packages\/coding-agent\/src\/runtime\/errors(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/runtime(?=\/|$)/,
    reason: 'packages/coding-agent/src/runtime/errors must stay a pure leaf inside runtime/',
    remediation:
      'Keep turn/context error classes, waitForSetup, and budget validation decoupled from runtime/ siblings.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/session\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:guards|tools|compaction|step|turn|coding-agent|agent-session)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/coding-agent/src/runtime/session (R0) must stay independent of upper runtime layers',
    remediation:
      'Depend only on lower package layers, sibling runtime/session/ modules, or runtime/errors.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/guards\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:tools|compaction|step|turn|coding-agent|agent-session)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/coding-agent/src/runtime/guards (R1) must stay independent of tools, compaction, step, turn, and top runtime facades',
    remediation: 'Depend only on lower package layers, runtime/session/, and runtime/errors.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/tools\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:compaction|step|turn|coding-agent|agent-session)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/coding-agent/src/runtime/tools (R1) must stay independent of compaction, step, turn, and top runtime facades',
    remediation:
      'Depend only on lower package layers, runtime/guards/, runtime/session/, and runtime/errors.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/compaction\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:step|turn|coding-agent|agent-session)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/coding-agent/src/runtime/compaction (R1) must stay independent of step, turn, and top runtime facades',
    remediation:
      'Depend only on lower package layers, runtime/session/, and runtime/errors; pass step callbacks through a minimal structural interface.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/step\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:turn|coding-agent|agent-session)(?:\/|\.[cm]?[jt]s|$)/,
    reason:
      'packages/coding-agent/src/runtime/step (R2) must stay independent of runtime/turn and top runtime facades',
    remediation:
      'Keep step preparation contracts in runtime/step/types.ts and depend only on R0/R1 and lower package layers.'
  },
  {
    source: /^packages\/coding-agent\/src\/runtime\/turn\//,
    target:
      /^packages\/coding-agent\/src\/runtime\/(?:coding-agent|agent-session)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/coding-agent/src/runtime/turn (R3) must stay independent of top runtime facades',
    remediation:
      'Compose TurnExecutor and SessionCompactor from runtime/coding-agent.ts or runtime/agent-session.ts.'
  },
  {
    source: /^packages\/coding-agent\/src\/create-agent-session(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/testing(?:\.[cm]?[jt]s)?$/,
    reason: 'The session factory must not import test harnesses',
    remediation: 'Keep test harnesses in packages/coding-agent/src/testing.ts.'
  },
  {
    source: /^packages\/coding-agent\/src\/knowledge(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/coding-agent\/src\/(?!(?:knowledge\/(?:memory|search|skills)|governance\/security|workspace\/outline)(?:\/|$)|ports\/mcp(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/coding-agent/src/knowledge.ts must stay a pure leaf export independent of execution and orchestration',
    remediation:
      'Re-export only leaf symbols from knowledge/memory, knowledge/search, knowledge/skills, ports/mcp, governance/security, or workspace/outline.'
  },
  {
    source: /^packages\/coding-agent\/src\/sandbox(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/coding-agent\/src\/(?!(?:governance|tools\/operations)(?:\/|$))/,
    reason:
      'packages/coding-agent/src/sandbox.ts must stay a narrow sandbox/toolchain leaf export independent of context, extensions, agents, session, runtime, and the session factory',
    remediation:
      'Re-export only sandbox/toolchain/redaction helpers from governance/ or tools/operations/.'
  },
  // Barrel self-import prevention
  {
    source: /^packages\/agent-core\/src\//,
    target: /^packages\/agent-core\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/agent-core/src modules must not import the package barrel index',
    remediation:
      'Import sibling modules directly (e.g., ../contracts/events, ../telemetry/spans, ../usage/provider-usage) to keep @mico/agent-core acyclic.'
  },
  {
    source: /^packages\/coding-agent\/src\//,
    target: /^packages\/coding-agent\/src(?:\/(?:index|knowledge|sandbox)(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/coding-agent/src modules must not import package entry barrels',
    remediation:
      'Import sibling modules directly (e.g., ../ports/tool-contract, ../tools/contract/contract, ../context/assembly/provider-messages) instead of package entry barrels.'
  },
  {
    source: /^packages\/eval\/src\//,
    target: /^packages\/eval\/src(?:\/index(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/eval/src modules must not import the package barrel index',
    remediation:
      'Import sibling eval modules directly (e.g., ../contracts, ../shared/fs) to keep @mico/eval acyclic.'
  },
  // Strict 5-tier Domain-First acyclic DAG inside packages/protocol/src/ (P4 -> P3 -> P2 -> P1 -> P0)
  {
    source: /^packages\/protocol\/src\//,
    target: /^packages\/protocol\/src(?:\/(?:index|schemas)(?:\.[cm]?[jt]sx?)?)?$/,
    reason: 'packages/protocol/src modules must not import package entry barrels',
    remediation:
      'Import sibling protocol modules directly (e.g., ../primitives/json, ../reasoning/reasoning) to keep @mico/protocol acyclic.'
  },
  {
    source: /^packages\/protocol\/src\//,
    target: /^packages\/protocol\/src\/__tests__(?:\/|$)/,
    reason:
      'packages/protocol/src production modules must not import test fixtures from __tests__/',
    remediation: 'Keep test helpers scoped to *.test.ts files.'
  },
  leafGuard('protocol', 'primitives'),
  leafGuard('protocol', 'reasoning'),
  {
    source: /^packages\/protocol\/src\/permissions\//,
    target: /^packages\/protocol\/src\/(?!(?:permissions|primitives)(?:\/|$))/,
    reason: 'packages/protocol/src/permissions (P1) must depend only on primitives/',
    remediation:
      'Keep permission modes, grants, and approval contracts independent of sibling and upper protocol domains.'
  },
  {
    source: /^packages\/protocol\/src\/knowledge\//,
    target: /^packages\/protocol\/src\/(?!(?:knowledge|primitives)(?:\/|$))/,
    reason: 'packages/protocol/src/knowledge (P1) must depend only on primitives/',
    remediation:
      'Keep safety, skills, and memory contracts independent of sibling and upper protocol domains.'
  },
  {
    source: /^packages\/protocol\/src\/tools\//,
    target: /^packages\/protocol\/src\/(?!(?:tools|primitives)(?:\/|$))/,
    reason: 'packages/protocol/src/tools (P1) must depend only on primitives/',
    remediation:
      'Keep tool contracts, outputs, MCP, code-mode, and traces independent of sibling and upper protocol domains.'
  },
  {
    source: /^packages\/protocol\/src\/tools\/(?!trace(?:\.schema)?(?:\.[cm]?[jt]s)?$)/,
    target: /^packages\/protocol\/src\/tools\/trace(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    reason: 'packages/protocol/src/tools T0 leaves must stay independent of tools/trace',
    remediation:
      'Keep error-kind, presentation, output, edit-arguments, mcp, and code-mode below tools/trace.'
  },
  {
    source: /^packages\/protocol\/src\/subagents\//,
    target: /^packages\/protocol\/src\/(?!(?:subagents|permissions|primitives|reasoning)(?:\/|$))/,
    reason:
      'packages/protocol/src/subagents (P2) must depend only on permissions/, primitives/, and reasoning/',
    remediation:
      'Keep subagent records, profiles, and tool schemas independent of context/, planning/, conversation/, and config/.'
  },
  {
    source: /^packages\/protocol\/src\/subagents\/records(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/protocol\/src\/subagents\/(?:profiles|tools|subagent\.schema)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/protocol/src/subagents/records (S0) must stay below profiles, tools, and subagent.schema',
    remediation:
      'Keep core subagent state/record contracts independent of profiles, tool inputs, and Zod schemas.'
  },
  {
    source: /^packages\/protocol\/src\/context\//,
    target: /^packages\/protocol\/src\/(?!(?:context|knowledge|primitives|reasoning)(?:\/|$))/,
    reason:
      'packages/protocol/src/context (P2) must depend only on knowledge/, primitives/, and reasoning/',
    remediation:
      'Keep context budgets, measurements, projections, and attribution independent of subagents/, planning/, conversation/, and config/.'
  },
  {
    source:
      /^packages\/protocol\/src\/context\/(?:budget|measurement(?:\.schema)?)(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/protocol\/src\/context\/(?:projection(?:\.schema)?|attributed-context)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/protocol/src/context/{budget,measurement} (C0) must stay below projection and attributed-context',
    remediation:
      'Keep context budget and measurement leaves independent of inspector projections and attribution rules.'
  },
  {
    source: /^packages\/protocol\/src\/context\/projection(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/protocol\/src\/context\/attributed-context(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/protocol/src/context/projection (C1) must stay independent of attributed-context',
    remediation:
      'Keep projection contracts independent of attributed-context classification helpers.'
  },
  {
    source: /^packages\/protocol\/src\/planning\//,
    target: /^packages\/protocol\/src\/(?!(?:planning|knowledge|primitives|subagents)(?:\/|$))/,
    reason:
      'packages/protocol/src/planning (P3) must depend only on knowledge/, primitives/, and subagents/',
    remediation:
      'Keep task-progress and task-graph contracts independent of conversation/, context/, and config/.'
  },
  {
    source: /^packages\/protocol\/src\/planning\/task-graph(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/protocol\/src\/planning\/(?:task-graph-engine|task-graph\.schema|task-progress(?:\.schema)?)(?:\.[cm]?[jt]s)?$/,
    reason:
      'packages/protocol/src/planning/task-graph must stay a pure data contract leaf inside planning/',
    remediation:
      'Keep task-graph data contracts independent of task-graph-engine, task-graph.schema, and task-progress.'
  },
  {
    source: /^packages\/protocol\/src\/planning\/task-progress(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/protocol\/src\/planning\/task-graph/,
    reason: 'packages/protocol/src/planning/task-progress must stay independent of task-graph',
    remediation: 'Keep milestone progress contracts decoupled from execution DAG contracts.'
  },
  {
    source: /^packages\/protocol\/src\/conversation\//,
    target:
      /^packages\/protocol\/src\/(?!(?:conversation|context|knowledge|permissions|primitives|reasoning|subagents|tools)(?:\/|$))/,
    reason:
      'packages/protocol/src/conversation (P3) must stay independent of planning/ and config/',
    remediation:
      'Compose provider-stream, chat, turn, and session strictly over P0-P2 protocol domains.'
  },
  {
    source: /^packages\/protocol\/src\/conversation\/provider-stream(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/protocol\/src\/(?!primitives\/json(?:\.[cm]?[jt]s)?$)/,
    reason:
      'packages/protocol/src/conversation/provider-stream must stay a pure leaf over primitives/json',
    remediation:
      'Keep Layer 0 ProviderStreamChunk independent of chat, turn, session, and upper protocol domains.'
  },
  {
    source: /^packages\/protocol\/src\/conversation\/chat(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    target:
      /^packages\/protocol\/src\/conversation\/(?:turn|session)(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    reason: 'packages/protocol/src/conversation/chat must stay below turn and session',
    remediation:
      'Keep chat message shapes independent of turn orchestration and session persistence contracts.'
  },
  {
    source: /^packages\/protocol\/src\/conversation\/turn(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    target: /^packages\/protocol\/src\/conversation\/session(?:\.schema)?(?:\.[cm]?[jt]s)?$/,
    reason: 'packages/protocol/src/conversation/turn must stay below session',
    remediation:
      'Keep turn requests, stream events, steering, and failures independent of session summaries and recovery.'
  },
  {
    source: /^packages\/protocol\/src\/config\//,
    target:
      /^packages\/protocol\/src\/(?!(?:config|context|permissions|reasoning|subagents|tools)(?:\/|$))/,
    reason:
      'packages/protocol/src/config (P3) must stay independent of planning/ and conversation/',
    remediation: 'Compose agent defaults strictly over P0-P2 protocol domains.'
  },
  // Desktop non-session adapter isolation
  {
    source: /^src\/main\/(?:ai\/(?:workspace|memory|mcp)|desktop|ipc)\//,
    target:
      /^(?:packages\/coding-agent\/src\/(?!knowledge(?:\.[cm]?[jt]s)?$|sandbox(?:\.[cm]?[jt]s)?$)|packages\/code-mode\/)/,
    reason: 'Desktop adapters must stay independent of the assembled coding-agent runtime',
    remediation:
      'Use @mico/coding-agent/knowledge, @mico/coding-agent/sandbox, or @mico/protocol directly. Compose the runtime in src/main/ai/session/.'
  },
  // Strict internal directional layers across src/main/ai/{session,models,workspace,memory,mcp}
  ...aiDomains.map(aiBarrelGuard),
  {
    source: /^src\/main\/ai\/session\//,
    target: /^src\/main\/ai\/session\/__tests__(?:\/|$)/,
    reason: 'src/main/ai/session production modules must not import test fixtures from __tests__/',
    remediation: 'Keep test helpers scoped to *.test.ts files.'
  },
  // src/main/ai/session/ (S5 index -> S4 host -> S3 store -> S2 lifecycle/goals -> S1 domains -> S0 persistence)
  {
    source: /^src\/main\/ai\/session\/persistence\//,
    target: /^src\/main\/ai\/session\/(?!persistence(?:\/|$))/,
    reason: 'src/main/ai/session/persistence (S0) must stay a pure leaf inside session/',
    remediation:
      'Keep MVCC event-log, integrity, transcript codecs, and primitives independent of upper session domains.'
  },
  {
    source: /^src\/main\/ai\/session\/persistence\/primitives(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/session\//,
    reason: 'src/main/ai/session/persistence/primitives must stay a pure leaf',
    remediation: 'Keep shared SQLite/SHA-256/Zod primitives independent of sibling session modules.'
  },
  {
    source: /^src\/main\/ai\/session\/persistence\/event-log-types(?:\.[cm]?[jt]s)?$/,
    target:
      /^src\/main\/ai\/session\/persistence\/(?:event-log|event-log-writers|event-log-transcript)(?:\.[cm]?[jt]s)?$/,
    reason:
      'src/main/ai/session/persistence/event-log-types must stay independent of event-log writers, transcript readers, and EventLog',
    remediation: 'Keep shared event-log and checkpoint row/event schemas below event-log.ts.'
  },
  ...sessionDomainFolders.map(sessionDomainGuard),
  {
    source: /^src\/main\/ai\/session\/observability\/(?:auxiliary-usage|usage)(?:\.[cm]?[jt]s)?$/,
    target:
      /^src\/main\/ai\/session\/observability\/(?:diagnostics(?:\.[cm]?[jt]s)?$|projections(?:\/|$))/,
    reason:
      'src/main/ai/session/observability/{auxiliary-usage,usage} must stay below diagnostics and projections',
    remediation:
      'Keep auxiliary-usage queries and cross-session usage reports independent of diagnostics and projections.'
  },
  {
    source: /^src\/main\/ai\/session\/observability\/diagnostics(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/session\/observability\/projections(?:\/|$)/,
    reason: 'src/main/ai/session/observability/diagnostics must stay independent of projections/',
    remediation: 'Consume diagnostics from projections/queries.ts without reverse edges.'
  },
  {
    source: /^src\/main\/ai\/session\/observability\/projections\/manifest(?:\.[cm]?[jt]s)?$/,
    target:
      /^src\/main\/ai\/session\/observability\/(?:(?:diagnostics|auxiliary-usage|usage)(?:\.[cm]?[jt]s)?$|projections\/(?:writer|queries|index)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/session/observability/projections/manifest must stay a pure leaf inside observability/',
    remediation:
      'Keep projection manifest serialization and ProjectionToolsCache independent of writers, queries, and diagnostics.'
  },
  {
    source: /^src\/main\/ai\/session\/observability\/projections\/writer(?:\.[cm]?[jt]s)?$/,
    target:
      /^src\/main\/ai\/session\/observability\/(?:(?:diagnostics|auxiliary-usage|usage)(?:\.[cm]?[jt]s)?$|projections\/(?:queries|index)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/session/observability/projections/writer must stay independent of queries and diagnostics',
    remediation: 'Depend only on ./manifest and ../../persistence/ inside projections/writer.ts.'
  },
  {
    source: /^src\/main\/ai\/session\/goals\//,
    target: /^src\/main\/ai\/session\/(?!(?:goals|persistence)(?:\/|$))/,
    reason:
      'src/main/ai/session/goals (S2) must stay independent of lifecycle, store, host, and peer S1 domains',
    remediation:
      'Depend only on sibling goals/ modules or ../persistence/; inject runtime callbacks through ResearchGoalRuntime.'
  },
  {
    source: /^src\/main\/ai\/session\/lifecycle\//,
    target:
      /^src\/main\/ai\/session\/(?:(?:goals|store|host)(?:\/|$)|observability\/projections\/(?:queries|index)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/session/lifecycle (S2) must stay independent of goals, store, host, and projection queries',
    remediation:
      'Inject goal predicates from store/sqlite-session-store.ts and import projection writers directly from ../observability/projections/{manifest,writer}.'
  },
  {
    source: /^src\/main\/ai\/session\/store\//,
    target: /^src\/main\/ai\/session\/host(?:\/|$)/,
    reason: 'src/main/ai/session/store (S3) must stay independent of host/',
    remediation: 'Compose SqliteSessionStore from host/session-host.ts.'
  },
  // src/main/ai/models/ (M3 index -> M2 models -> M1 provider-library/configuration -> M0 leaves)
  {
    source:
      /^src\/main\/ai\/models\/(?:network|provider-cache|provider-library-codec|configuration)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/models\//,
    reason:
      'src/main/ai/models/{network,provider-cache,provider-library-codec,configuration} must stay pure leaves inside models/',
    remediation:
      'Keep network timeouts, LRU cache, row codecs, and secret/digest configuration independent of sibling models/ files.'
  },
  {
    source:
      /^src\/main\/ai\/models\/(?:network|provider-cache|provider-library-codec|configuration|provider-library)(?:\.[cm]?[jt]s)?$/,
    target:
      /^(?:packages\/coding-agent\/src\/(?!knowledge(?:\.[cm]?[jt]s)?$|sandbox(?:\.[cm]?[jt]s)?$)|packages\/code-mode\/)/,
    reason:
      'Non-facade src/main/ai/models/ modules must stay independent of the assembled coding-agent runtime',
    remediation:
      'Use @mico/coding-agent/knowledge or @mico/protocol in models/ leaf modules; keep ModelSelectionError in models/models.ts.'
  },
  {
    source: /^src\/main\/ai\/models\/provider-library(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/models\/(?!provider-library-codec(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/models/provider-library (M1) must depend only on ./provider-library-codec inside models/',
    remediation:
      'Keep SQLite provider library queries below models.ts, configuration.ts, cache, and network.'
  },
  {
    source: /^src\/main\/ai\/models\/models(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/models\/provider-library-codec(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/models/models must access row codecs through ./provider-library',
    remediation: 'Expose query/mapping helpers from provider-library.ts instead of bypassing it.'
  },
  // src/main/ai/workspace/ (W2 workspaces -> W1 skills/inspector -> W0 paths)
  {
    source: /^src\/main\/ai\/workspace\/paths\//,
    target: /^src\/main\/ai\/workspace\/(?!paths(?:\/|$))/,
    reason: 'src/main/ai/workspace/paths (W0) must stay a pure containment leaf',
    remediation:
      'Keep workspace path containment independent of skills/, inspector/, and workspaces.ts.'
  },
  {
    source: /^src\/main\/ai\/workspace\/skills\//,
    target: /^src\/main\/ai\/workspace\/(?!(?:skills|paths)(?:\/|$))/,
    reason: 'src/main/ai/workspace/skills (W1) must stay independent of inspector/ and workspaces',
    remediation: 'Depend only on sibling skills/ modules or ../paths inside workspace/skills/.'
  },
  {
    source: /^src\/main\/ai\/workspace\/skills\/fs(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/skills\/(?:importer|manager)(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/workspace/skills/fs must stay below importer and manager',
    remediation: 'Keep skill filesystem helpers independent of importer.ts and manager.ts.'
  },
  {
    source: /^src\/main\/ai\/workspace\/skills\/importer(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/skills\/manager(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/workspace/skills/importer must stay below manager',
    remediation: 'Depend only on ./fs and ../paths inside workspace/skills/importer.ts.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\//,
    target: /^src\/main\/ai\/workspace\/(?!(?:inspector|paths)(?:\/|$))/,
    reason: 'src/main/ai/workspace/inspector (W1) must stay independent of skills/ and workspaces',
    remediation:
      'Depend only on sibling inspector/ modules or ../paths inside workspace/inspector/.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\//,
    target: /^src\/main\/ai\/workspace\/inspector(?:\/index(?:\.[cm]?[jt]s)?)?$/,
    reason: 'src/main/ai/workspace/inspector modules must not import inspector/index',
    remediation: 'Import sibling inspector modules directly (e.g., ./file-tree, ./git-runner).'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\/git-errors(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\//,
    reason: 'src/main/ai/workspace/inspector/git-errors must stay a pure leaf',
    remediation: 'Keep sanitized Git error helpers independent of sibling workspace modules.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\/git-runner(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/(?!inspector\/git-errors(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/ai/workspace/inspector/git-runner must depend only on ./git-errors',
    remediation:
      'Keep bounded Git execution independent of file-tree, changes-tracker, and git-diff.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\/file-tree(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/(?!paths(?:\/|$))/,
    reason: 'src/main/ai/workspace/inspector/file-tree must depend only on ../paths',
    remediation: 'Keep file tree traversal and previews independent of Git inspector modules.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\/changes-tracker(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/(?!inspector\/git-runner(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/ai/workspace/inspector/changes-tracker must depend only on ./git-runner',
    remediation: 'Keep Git status tracking independent of file-tree and git-diff.'
  },
  {
    source: /^src\/main\/ai\/workspace\/inspector\/git-diff(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/workspace\/inspector\/changes-tracker(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/workspace/inspector/git-diff must stay independent of changes-tracker',
    remediation: 'Depend only on ./file-tree, ./git-runner, and ../paths inside git-diff.ts.'
  },
  // src/main/ai/memory/ (M3 memories -> M2 ipc -> M1.5 recall -> M1 store -> M0 contracts)
  {
    source: /^src\/main\/ai\/memory\/contracts\//,
    target: /^src\/main\/ai\/memory\/(?!contracts(?:\/|$))/,
    reason: 'src/main/ai/memory/contracts (M0) must stay a pure leaf inside memory/',
    remediation: 'Keep memory schema constants and types independent of store/, recall/, and ipc/.'
  },
  {
    source: /^src\/main\/ai\/memory\/store\//,
    target: /^src\/main\/ai\/memory\/(?!(?:store|contracts)(?:\/|$))/,
    reason:
      'src/main/ai/memory/store (M1) must stay synchronous SQLite independent of recall/, ipc/, and memories',
    remediation: 'Depend only on sibling store/ modules or ../contracts/ inside memory/store/.'
  },
  {
    source: /^src\/main\/ai\/memory\/store\/fts(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/memory\//,
    reason: 'src/main/ai/memory/store/fts must stay a pure leaf inside memory/',
    remediation: 'Keep FTS5 query builders independent of sibling memory modules.'
  },
  {
    source: /^src\/main\/ai\/memory\/store\/rows(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/memory\/(?!contracts(?:\/|$))/,
    reason: 'src/main/ai/memory/store/rows must depend only on ../contracts/ inside memory/',
    remediation: 'Keep SQLite row codecs independent of fts, repository, and mutations.'
  },
  {
    source: /^src\/main\/ai\/memory\/store\/repository(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/memory\/store\/mutations(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/memory/store/repository must stay below store/mutations',
    remediation: 'Keep sync query primitives in repository.ts independent of mutations.ts.'
  },
  {
    source: /^src\/main\/ai\/memory\/recall\//,
    target: /^src\/main\/ai\/memory\/(?!(?:recall|store|contracts)(?:\/|$))/,
    reason: 'src/main/ai/memory/recall must stay independent of ipc/ and memories',
    remediation:
      'Depend only on sibling recall/, ../store/, and ../contracts/ inside memory/recall/.'
  },
  {
    source: /^src\/main\/ai\/memory\/recall\/pack(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/memory\/recall\/context-snapshot(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai/memory/recall/pack must stay below recall/context-snapshot',
    remediation: 'Keep shared recall packing independent of turn context-snapshot orchestration.'
  },
  {
    source: /^src\/main\/ai\/memory\/ipc\//,
    target:
      /^src\/main\/ai\/memory\/(?!(?:ipc|store|contracts)(?:\/|$)|recall\/pack(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/ai/memory/ipc (M2) must stay independent of context-snapshot and memories',
    remediation:
      'Depend only on sibling ipc/, ../recall/pack, ../store/, and ../contracts/ inside memory/ipc/.'
  },
  {
    source: /^src\/main\/ai\/memory\/ipc\/mappers(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/memory\/(?!contracts(?:\/|$))/,
    reason: 'src/main/ai/memory/ipc/mappers must stay a pure view-mapper leaf over ../contracts/',
    remediation: 'Keep IPC view mapping independent of manage-dispatcher, recall/, and store/.'
  },
  // src/main/ai/mcp/ (T4 index -> T3 servers -> T2b revalidation -> T2a pool -> T1 catalog/connection -> T0 leaves; isolated marketplace/)
  {
    source: /^src\/main\/ai\/mcp\/(?:errors|tool-input|parameter-headers)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/mcp\//,
    reason:
      'src/main/ai/mcp/{errors,tool-input,parameter-headers} (T0) must stay pure leaves inside mcp/',
    remediation:
      'Keep MCP error taxonomy, JSON schema validation, and parameter header encoding independent of sibling mcp/ files.'
  },
  {
    source: /^src\/main\/ai\/mcp\/marketplace\//,
    target: /^src\/main\/ai\/mcp\/(?!marketplace(?:\/|$))/,
    reason:
      'src/main/ai/mcp/marketplace must stay isolated from core MCP transport, pool, and servers',
    remediation:
      'Depend only on sibling marketplace/ modules and shared schemas inside mcp/marketplace/.'
  },
  {
    source: /^src\/main\/ai\/mcp\/marketplace\/(?:runtimes|sanitize)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/mcp\//,
    reason: 'src/main/ai/mcp/marketplace/{runtimes,sanitize} must stay pure leaves inside mcp/',
    remediation:
      'Keep runtime probes and registry sanitization independent of marketplace/service.ts.'
  },
  {
    source: /^src\/main\/ai\/mcp\/catalog(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/mcp\/(?!(?:errors|tool-input)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/mcp/catalog (T1) must stay independent of connection, pool, revalidation, servers, and marketplace',
    remediation: 'Depend only on ./errors and ./tool-input inside mcp/catalog.ts.'
  },
  {
    source: /^src\/main\/ai\/mcp\/connection(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/mcp\/(?!(?:errors|parameter-headers)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/ai/mcp/connection (T1) must stay independent of catalog, pool, revalidation, servers, and marketplace',
    remediation: 'Depend only on ./errors and ./parameter-headers inside mcp/connection.ts.'
  },
  {
    source: /^src\/main\/ai\/mcp\/pool(?:\.[cm]?[jt]s)?$/,
    target:
      /^src\/main\/ai\/mcp\/(?:(?:revalidation|servers)(?:\.[cm]?[jt]s)?$|marketplace(?:\/|$))/,
    reason:
      'src/main/ai/mcp/pool (T2a) must stay independent of revalidation, servers, and marketplace',
    remediation: 'Depend only on ./catalog, ./connection, and ./errors inside mcp/pool.ts.'
  },
  {
    source: /^src\/main\/ai\/mcp\/revalidation(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ai\/mcp\/(?:servers(?:\.[cm]?[jt]s)?$|marketplace(?:\/|$))/,
    reason: 'src/main/ai/mcp/revalidation (T2b) must stay independent of servers and marketplace',
    remediation: 'Keep revalidation and schema digest computation beneath servers.ts.'
  },
  // Cross-domain src/main/ boundaries
  {
    source: /^src\/main\/ai\//,
    target: /^src\/main\/security\/secret-vault(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/ai must not import src/main/security/secret-vault directly',
    remediation:
      'Depend on the narrow contract interface from @main/security/contracts and inject the vault implementation from src/main/main.ts.'
  },
  {
    source: /^src\/main\/desktop\//,
    target: /^src\/main\/ipc(?:\/|$)/,
    reason: 'src/main/desktop must not import src/main/ipc',
    remediation:
      'Inject callbacks or Electron primitives from src/main/main.ts or src/main/ipc/ so desktop stays independent of IPC transport, handlers, and registration.'
  },
  {
    source: /^src\/main\/desktop\//,
    target: /^src\/main\/(?:ai|security)(?:\/|$)/,
    reason: 'src/main/desktop must stay independent of src/main/ai and src/main/security',
    remediation:
      'Compose desktop services with ai/ and security/ in src/main/main.ts or src/main/ipc/, sharing contracts via src/shared/ or @mico/protocol.'
  },
  // src/main/ipc/ 3-tier acyclic DAG (I2 register -> I1 handlers -> I0 transport)
  {
    source: /^src\/main\/ipc\/transport\//,
    target: /^src\/main\/(?!ipc\/transport(?:\/|$))/,
    reason: 'src/main/ipc/transport (I0) must stay a pure IPC transport leaf',
    remediation:
      'Keep channel wrappers, event emission, sender gates, and stream coalescers independent of handlers/, register.ts, desktop/, ai/, security/, data/, and main.ts.'
  },
  {
    source: /^src\/main\/ipc\/transport\/(?:define-channel|event-emitter)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ipc\/transport\//,
    reason:
      'src/main/ipc/transport/{define-channel,event-emitter} must stay pure transport leaves independent of stream-coalescer and renderer-sender-gate',
    remediation:
      'Keep channel definition and IPC event emission below renderer-sender-gate and stream-coalescer.'
  },
  {
    source: /^src\/main\/ipc\/handlers\//,
    target: /^src\/main\/(?:ipc\/register(?:\.[cm]?[jt]s)?$|data(?:\/|$))/,
    reason: 'src/main/ipc/handlers (I1) must not import ipc/register or src/main/data',
    remediation:
      'Wire handler registration in src/main/ipc/register.ts and access persistence through domain services injected via HandlerDeps in ./types.'
  },
  {
    source: /^src\/main\/ipc\/handlers\/(?:types|subagent-stream)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ipc\/handlers\//,
    reason:
      'src/main/ipc/handlers/{types,subagent-stream} must stay leaf helpers independent of domain handlers',
    remediation:
      'Keep shared HandlerDeps and subagent stream reducers below domain handler modules.'
  },
  {
    source: /^src\/main\/ipc\/handlers\/agents(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/ipc\/handlers\/(?!(?:types|subagent-stream)(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/ipc/handlers/agents must stay independent of sibling domain handlers',
    remediation:
      'Share dependencies through ./types (HandlerDeps) or ./subagent-stream instead of importing sibling handler modules.'
  },
  {
    source: /^src\/main\/ipc\/handlers\/(?!(?:types|subagent-stream|agents)(?:\.[cm]?[jt]s)?$)/,
    target: /^src\/main\/ipc\/handlers\/(?!types(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/ipc/handlers domain modules must stay independent of sibling handlers',
    remediation:
      'Depend only on ./types (HandlerDeps) and ../transport/ inside domain IPC handlers; compose cross-domain wiring in src/main/ipc/register.ts.'
  },
  // src/main/desktop/ acyclic tiers (D0 root leaves, D1 domain isolation, internal sub-DAGs)
  {
    source: /^src\/main\/desktop\/[^/]+\.[cm]?[jt]s$/,
    target: /^src\/main\/desktop(?:\/|$)/,
    reason: 'src/main/desktop root leaves (D0) must stay independent of desktop/ modules',
    remediation:
      'Keep env.ts, paths.ts, and lifecycle.ts as pure root leaves without importing sibling or nested desktop/ files.'
  },
  ...desktopDomains.map(desktopDomainGuard),
  {
    source: /^src\/main\/desktop\/external-apps\//,
    target: /^src\/main\/desktop\/external-apps(?:\/index(?:\.[cm]?[jt]s)?)?$/,
    reason: 'src/main/desktop/external-apps modules must not import external-apps/index',
    remediation:
      'Import sibling external-apps modules directly (e.g., ./types, ./probes) to keep the domain acyclic.'
  },
  {
    source: /^src\/main\/desktop\/external-apps\/types(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/external-apps\//,
    reason: 'src/main/desktop/external-apps/types must stay a pure leaf inside external-apps/',
    remediation:
      'Keep external app descriptor types independent of probes, platform detectors, opener, and index.'
  },
  {
    source: /^src\/main\/desktop\/external-apps\/probes(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/external-apps\/(?!types(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/desktop/external-apps/probes must depend only on ./types inside external-apps/',
    remediation: 'Keep binary/filesystem probes below platform detectors, opener, and index.'
  },
  {
    source: /^src\/main\/desktop\/external-apps\/detect-(?:macos|win32|linux)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/external-apps\/(?!(?:types|probes)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/desktop/external-apps/detect-{macos,win32,linux} must stay isolated from sibling detectors, opener, and index',
    remediation: 'Depend only on ./types, ./probes, and ../env inside platform detectors.'
  },
  {
    source: /^src\/main\/desktop\/terminal\//,
    target: /^src\/main\/desktop\/terminal(?:\/index(?:\.[cm]?[jt]s)?)?$/,
    reason: 'src/main/desktop/terminal modules must not import terminal/index',
    remediation:
      'Import sibling terminal modules directly (e.g., ./types, ./shell-env, ./pty-session) to keep the domain acyclic.'
  },
  {
    source: /^src\/main\/desktop\/terminal\/(?:types|posix-pty-bridge)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/terminal\//,
    reason:
      'src/main/desktop/terminal/{types,posix-pty-bridge} must stay pure leaves inside terminal/',
    remediation:
      'Keep terminal contracts and the POSIX PTY bridge independent of shell-env, pty-session, manager, and index.'
  },
  {
    source: /^src\/main\/desktop\/terminal\/shell-env(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/terminal\/(?!types(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/desktop/terminal/shell-env must depend only on ./types inside terminal/',
    remediation:
      'Keep shell environment resolution below posix-pty-bridge, pty-session, manager, and index.'
  },
  {
    source: /^src\/main\/desktop\/terminal\/pty-session(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/terminal\/(?:manager|index)(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/desktop/terminal/pty-session must stay below manager and index',
    remediation:
      'Depend only on ./types, ./shell-env, and ./posix-pty-bridge inside pty-session.ts.'
  },
  {
    source: /^src\/main\/desktop\/window\/closing(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/window\//,
    reason: 'src/main/desktop/window/closing must stay a leaf below main-window',
    remediation:
      'Keep window-closing and quit coordination decoupled from main-window, tray, and activity via structural interfaces.'
  },
  {
    source: /^src\/main\/desktop\/window\/(?:tray|activity)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/desktop\/window\//,
    reason:
      'src/main/desktop/window/{tray,activity} must stay independent of main-window, closing, and sibling window modules',
    remediation:
      'Depend on structural window interfaces (e.g., MainWindowPresenter) or Electron BrowserWindow instead of importing ./main-window or ./closing.'
  },
  // src/main/security/ boundary & leaf contracts
  {
    source: /^src\/main\/security\/contracts(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\//,
    reason: 'src/main/security/contracts must stay a pure leaf inside src/main/',
    remediation:
      'Keep SecretVaultPort and secret contract types free of src/main/ dependencies so ai/, ipc/, and security/ can share them acyclically.'
  },
  {
    source: /^src\/main\/security\//,
    target: /^src\/main\/(?!(?:security(?:\/|$)|data\/atomic-json(?:\.[cm]?[jt]s)?$))/,
    reason:
      'src/main/security may only import sibling security/ modules or src/main/data/atomic-json inside src/main/',
    remediation:
      'Keep secret storage decoupled from ai/, desktop/, ipc/, main.ts, and SQLite databases; inject host hooks from src/main/main.ts.'
  },
  // src/main/data/ acyclic tiers & protocol-only isolation
  {
    source: /^src\/main\/data\//,
    target: /^src\/main\/(?!data(?:\/|$))/,
    reason: 'src/main/data must stay isolated from other src/main/ layers',
    remediation:
      'Keep SQLite and JSON storage modules below ai/, desktop/, ipc/, security/, and main.ts; share contracts via src/shared/ or @mico/protocol.'
  },
  {
    source: /^src\/main\/data\//,
    target: /^packages\/(?!protocol(?:\/|$))/,
    reason: 'src/main/data may only import @mico/protocol workspace packages',
    remediation:
      'Keep data persistence decoupled from @mico/ai-providers, @mico/agent-core, @mico/code-mode, and @mico/coding-agent; share data types via @mico/protocol or @mico/protocol/schemas.'
  },
  {
    source: /^src\/main\/data\/[^/]+\.[cm]?[jt]s$/,
    target: /^src\/main\/data(?:\/|$)/,
    reason: 'src/main/data root leaves (D0) must stay independent of data/ modules',
    remediation:
      'Keep sqlite-database.ts, atomic-json.ts, and canonical-json.ts as pure root leaves without importing sibling or domain data/ files.'
  },
  ...dataDomains.map(dataDomainGuard),
  // src/main/data/sessions/ 5-tier DAG (S4 database -> S3 migrations, artifact-handle-store -> S2 cas-blobs -> S1 mvcc -> S0 branch-history, artifact-chunker)
  {
    source: /^src\/main\/data\/sessions\/(?:branch-history|artifact-chunker)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\//,
    reason:
      'src/main/data/sessions/{branch-history,artifact-chunker} (S0) must stay pure leaves without src/main/data/ imports',
    remediation:
      'Keep branch-history traversal and artifact chunking pure without importing SQLite or sibling data/ modules.'
  },
  {
    source: /^src\/main\/data\/sessions\/mvcc(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/sessions\//,
    reason: 'src/main/data/sessions/mvcc (S1) must stay independent of sibling sessions/ modules',
    remediation:
      'Depend only on ../sqlite-database inside mvcc.ts so cas-blobs, migrations, and stores layer cleanly above it.'
  },
  {
    source: /^src\/main\/data\/sessions\/cas-blobs(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/sessions\/(?!mvcc(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/data/sessions/cas-blobs (S2) may only import ./mvcc inside data/sessions/',
    remediation: 'Keep CAS blob storage below migrations, artifact-handle-store, and database.'
  },
  {
    source: /^src\/main\/data\/sessions\/artifact-handle-store(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/sessions\/(?:migrations|database)(?:\.[cm]?[jt]s)?$/,
    reason:
      'src/main/data/sessions/artifact-handle-store (S3) must stay independent of migrations and database',
    remediation:
      'Depend only on ./cas-blobs, ./mvcc, ./branch-history, ./artifact-chunker, and ../sqlite-database inside artifact-handle-store.ts.'
  },
  {
    source: /^src\/main\/data\/sessions\/migrations(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/sessions\/(?!cas-blobs(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/data/sessions/migrations (S3) may only import ./cas-blobs inside data/sessions/',
    remediation:
      'Keep session schema migrations below database.ts and independent of artifact-handle-store, mvcc, branch-history, and artifact-chunker.'
  },
  // src/main/data/catalog/ 5-tier DAG (C4 index -> C3 catalog-store -> C2 mcp-index, skills-index -> C1 database -> C0 migrations, catalog-fts)
  {
    source: /^src\/main\/data\/catalog\//,
    target: /^src\/main\/data\/catalog(?:\/index(?:\.[cm]?[jt]s)?)?$/,
    reason: 'src/main/data/catalog modules must not import data/catalog/index',
    remediation:
      'Import sibling catalog modules directly (e.g., ./database, ./catalog-fts, ./mcp-index) to keep the domain acyclic.'
  },
  {
    source: /^src\/main\/data\/catalog\/(?:migrations|catalog-fts)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/catalog\//,
    reason:
      'src/main/data/catalog/{migrations,catalog-fts} (C0) must stay pure leaves inside data/catalog/',
    remediation:
      'Keep catalog migrations and FTS query helpers independent of database, indexes, catalog-store, and index.'
  },
  {
    source: /^src\/main\/data\/catalog\/database(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/catalog\/(?!migrations(?:\.[cm]?[jt]s)?$)/,
    reason: 'src/main/data/catalog/database (C1) may only import ./migrations inside data/catalog/',
    remediation:
      'Keep CatalogDatabase below catalog-fts, mcp-index, skills-index, catalog-store, and index.'
  },
  {
    source: /^src\/main\/data\/catalog\/(?:mcp-index|skills-index)(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/catalog\/(?!(?:catalog-fts|database)(?:\.[cm]?[jt]s)?$)/,
    reason:
      'src/main/data/catalog/{mcp-index,skills-index} (C2) may only import ./catalog-fts and ./database inside data/catalog/',
    remediation:
      'Keep MCP and skills indexes isolated from each other, migrations, catalog-store, and index.'
  },
  // src/main/data/{memory,providers}/
  {
    source: /^src\/main\/data\/(?:memory|providers)\/migrations(?:\.[cm]?[jt]s)?$/,
    target: /^src\/main\/data\/(?:memory|providers)\/database(?:\.[cm]?[jt]s)?$/,
    reason: 'src/main/data/{memory,providers}/migrations must not import sibling database',
    remediation:
      'Keep schema migrations independent of database facades; depend only on ../sqlite-database.'
  },
  {
    source: /^src\/renderer\/components\/settings\//,
    target: /^src\/renderer\/components\/settings\/settings-main(?:\.[cm]?[jt]sx?)?$/,
    reason: 'Settings pages cannot import the entry point that loads them',
    remediation: 'Use settings-navigation for navigation and settings-catalog for page types.'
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

function forbiddenTargetLabel(target, electron, native, isUiSdk) {
  if (target) return target
  if (electron) return 'electron'
  if (native) return 'node built-in'
  if (isUiSdk) return 'React / UI runtime'
  return 'external package'
}

function forbiddenRemediation(source, target, electron, native, isUiSdk) {
  if (source === 'protocol') {
    return "Keep @mico/protocol root environment-neutral, Zod-free, and free of third-party SDKs; only internal non-schema protocol files and 'vitest' (in tests) are allowed. Place Zod schemas in colocated *.schema.ts files exposed through packages/protocol/src/schemas.ts."
  }
  if (source === 'protocol-schemas') {
    return "Keep @mico/protocol/schemas environment-neutral and free of third-party UI SDKs; only internal protocol files, 'zod', and 'vitest' (in tests) are allowed."
  }
  if (target === 'protocol-schemas' && ['renderer', 'preload'].includes(source)) {
    return "Import pure types, constants, and helpers from '@mico/protocol' instead of Zod-backed '@mico/protocol/schemas' to keep preload and renderer bundles Zod-free."
  }
  if (target === 'eval') {
    return 'Production packages and Electron processes must not depend on @mico/eval; move shared production verification primitives into @mico/coding-agent or @mico/protocol.'
  }
  if (
    (target === 'coding-agent' || target === 'code-mode') &&
    ['renderer', 'preload', 'shared'].includes(source)
  ) {
    return "Import environment-neutral types and helpers from '@mico/protocol' (or '@mico/protocol/schemas' in shared) instead of Node-only '@mico/coding-agent' or '@mico/code-mode'."
  }
  if (source === 'renderer' && (target === 'main' || target === 'preload' || electron || native)) {
    return 'Expose a typed IPC channel in src/shared/IpcChannel.ts + src/shared/ipc/contracts.ts, handle it in src/main/ipc/, and call window.api from the renderer.'
  }
  if ((source === 'agent-core' || source === 'ai-providers') && native) {
    return 'Keep core/provider runtime environment-neutral; inject Node/FS capabilities through a port interface from @mico/coding-agent or src/main/.'
  }
  if (
    electron &&
    [
      'ai-providers',
      'agent-core',
      'code-mode',
      'coding-agent',
      'eval',
      'protocol',
      'protocol-schemas'
    ].includes(source)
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
  if (source === 'code-mode') {
    return `Keep @mico/code-mode as a pure QuickJS sandbox substrate independent of @mico/coding-agent, @mico/agent-core, and Electron (allowed owners: ${allowed[source].join(', ')}); inject host tool dispatch through callbacks.`
  }
  if (source === 'coding-agent') {
    return `Keep @mico/coding-agent decoupled from Electron app layers (allowed owners: ${allowed[source].join(', ')}); inject desktop storage, approvals, and configuration through host port interfaces from src/main/ai/.`
  }
  if (source === 'main') {
    return "Keep src/main/ decoupled from renderer, preload, and UI modules; share schemas via '@shared/*' or '@mico/protocol/schemas' and communicate with windows through typed IPC channels."
  }
  return `Import only from allowed owners for ${source} (${allowed[source].join(', ')}) through their public interfaces.`
}

function resolvePublicPackageEntry(specifier, targetPath) {
  if (targetPath) {
    if (PROTOCOL_SCHEMA_PATH.test(targetPath)) {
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
    return "Import from '@mico/coding-agent', '@mico/coding-agent/knowledge', '@mico/coding-agent/sandbox', or '@mico/coding-agent/testing' instead of deep internal paths."
  }
  if (
    entry === '@mico/code-mode' ||
    entry === '@mico/ai-providers' ||
    entry === '@mico/agent-core'
  ) {
    const dir = entry.slice('@mico/'.length)
    return `Import from '${entry}' instead of deep internal paths. Re-export new public symbols from packages/${dir}/src/index.ts.`
  }
  return "Import from a declared workspace package entry ('@mico/protocol', '@mico/ai-providers', '@mico/agent-core', '@mico/code-mode', '@mico/coding-agent', '@mico/eval', or '@mico/ui')."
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
      mainAiElectron:
        'src/main/ai must not import "{{specifier}}". Fix: Keep src/main/ai/ pure Node by injecting Electron-derived paths or callbacks (e.g., getUserDataPath) from src/main/main.ts.',
      mainDesktopElectron:
        'src/main/desktop modules outside window/ must not import "{{specifier}}". Fix: Keep non-window desktop modules pure Node by isolating Electron APIs in src/main/desktop/window/ and injecting paths or callbacks from src/main/main.ts.',
      mainSecurityElectron:
        'src/main/security must not import "{{specifier}}". Fix: Keep src/main/security/ pure Node by injecting Electron safeStorage or path callbacks from src/main/main.ts.',
      directWindowApi:
        'Renderer modules outside src/renderer/api/ must not access window.api directly. Fix: Route desktop IPC calls through @renderer/api (desktopApi, getDesktopApi, isMacPlatform, useIpcEvent) or @renderer/stores.',
      directAppQuit:
        'Main modules outside lifecycle entrypoints must not call app.{{method}}() directly. Fix: Coordinate termination through src/main/desktop/window/closing.ts and src/main/main.ts.'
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
    const isMainAi = path.startsWith('src/main/ai/')
    const isMainDesktopNonWindow =
      path.startsWith('src/main/desktop/') && !path.startsWith('src/main/desktop/window/')
    const isMainSecurity = path.startsWith('src/main/security/')
    const allowsDirectWindowApi =
      source !== 'renderer' || isTest || path.startsWith('src/renderer/api/')
    const allowsDirectAppQuit =
      source !== 'main' ||
      isTest ||
      /^src\/main\/(?:main\.ts|desktop\/window\/(?:closing|tray)\.ts)$/.test(path)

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
      if (isMainAi && !isTest && electron) {
        context.report({ node, messageId: 'mainAiElectron', data: { specifier } })
        return
      }
      if (isMainDesktopNonWindow && !isTest && electron) {
        context.report({ node, messageId: 'mainDesktopElectron', data: { specifier } })
        return
      }
      if (isMainSecurity && electron) {
        context.report({ node, messageId: 'mainSecurityElectron', data: { specifier } })
        return
      }
      const isUiSdk = sdk || /^react(?:-dom)?(?:\/|$)/.test(specifier)
      const restrictedProtocolRoot =
        source === 'protocol' && !target && !(specifier === 'vitest' && isTest)
      const restrictedProtocolSchemas =
        source === 'protocol-schemas' &&
        !target &&
        specifier !== 'zod' &&
        !(specifier === 'vitest' && isTest)
      const forbiddenAiSdk =
        (specifier === 'ai' || specifier.startsWith('@ai-sdk/')) &&
        ['ai-providers', 'agent-core', 'code-mode', 'coding-agent', 'eval'].includes(source)
      if (
        (target && !allowed[source].includes(target)) ||
        (electron && source !== 'main' && source !== 'preload') ||
        (native &&
          (['renderer', 'shared', 'ui', 'protocol', 'protocol-schemas'].includes(source) ||
            (['agent-core', 'ai-providers'].includes(source) && !isTest))) ||
        (source === 'shared' && isUiSdk) ||
        restrictedProtocolRoot ||
        restrictedProtocolSchemas ||
        forbiddenAiSdk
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
      if (
        source === 'ai-providers' &&
        !isTest &&
        /^zod(?:\/|$)/.test(specifier) &&
        /^packages\/ai-providers\/src\/(?:contracts|faux|negotiation|replay)\//.test(path)
      ) {
        context.report({
          node,
          messageId: 'packageDirection',
          data: {
            reason:
              'packages/ai-providers/src/{contracts,faux,negotiation,replay} must remain Zod-free',
            specifier,
            remediation:
              'Keep wire schema validation in discovery/parse-models.ts, transport/http-errors.ts, streaming/, or protocols/.'
          }
        })
        return
      }
      if (source === 'code-mode' && !isTest) {
        if (
          /^quickjs-emscripten(?:\/|$)/.test(specifier) &&
          !path.startsWith('packages/code-mode/src/runtime/')
        ) {
          context.report({
            node,
            messageId: 'packageDirection',
            data: {
              reason: 'Only packages/code-mode/src/runtime/ may import quickjs-emscripten',
              specifier,
              remediation:
                'Keep QuickJS-WASM bindings inside packages/code-mode/src/runtime/; share pure contracts, limits, and preludes via packages/code-mode/src/contracts/.'
            }
          })
          return
        }
        if (/^zod(?:\/|$)/.test(specifier) && path.startsWith('packages/code-mode/src/schema/')) {
          context.report({
            node,
            messageId: 'packageDirection',
            data: {
              reason: 'packages/code-mode/src/schema must remain Zod-free',
              specifier,
              remediation:
                'Keep schema-to-ts.ts a pure JSON Schema compiler; place Zod-to-JSON-Schema helpers in packages/code-mode/src/sdk/builtins.ts.'
            }
          })
          return
        }
      }
      if (
        !isTest &&
        /^zod(?:\/|$)/.test(specifier) &&
        /^src\/main\/security\/contracts(?:\.[cm]?[jt]s)?$/.test(path)
      ) {
        context.report({
          node,
          messageId: 'packageDirection',
          data: {
            reason: 'src/main/security/contracts must remain Zod-free',
            specifier,
            remediation:
              'Keep secret vault contract interfaces pure TypeScript without runtime validation dependencies.'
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
