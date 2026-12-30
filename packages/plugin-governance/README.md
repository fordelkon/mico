# @mico/plugin-governance

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [Sandbox & approval](../../docs/architecture/tools-skills-mcp.md#sandbox-and-approval-modes) · [ADR-006](../../docs/adr/006-side-effect-governance.md)

This package physically owns Mico's side-effect governance layer: `ToolRegistry`, policy and approval attenuation, Lethal Trifecta taint gating, shell AST analysis, an SSRF-hardened egress proxy, and OS sandboxes (`seatbelt`, `bwrap`, `mxc`). It owns the `@microsoft/mxc-sdk` and `@vscode/ripgrep` runtime dependencies (plus `zod`), and depends only on `@mico/coding-agent`, `@mico/agent-core`, `@mico/ai-providers`, and `@mico/protocol` — with zero cross-plugin or `@mico/agent-runtime` imports.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createGovernancePlugin`](src/plugin.ts) / [`taintStateKey`](src/plugin.ts) | Composable kernel plugin for Lethal Trifecta taint gating and secret redaction | Hooks `onBeforeTurn`, `onBeforeToolCall`, and `onAfterToolResult`; persists `ScopedTaintState` in a compaction-safe `StateKey`. |
| [`ToolRegistry`](src/tools/registry.ts) | Authorization-aware tool registry with preflight, interceptors, and attenuated child views | Enforces approval modes, session rules, grants, `ToolInterceptors`, and `createAttenuatedChild()` ceilings without host DB coupling. |
| [`authorizeTool`](src/policy/evaluator.ts) / [`SessionApprovalRules`](src/policy/session-rules.ts) / [`createAutoPermissionClassifier`](src/policy/auto-classifier/classifier.ts) | Evaluate policy, match scoped grants and review requests | Reads durable grants through [`ApprovalGrantStorePort`](src/ports/approval-grants.ts). See [`evaluateTaintSinkGate`](src/policy/taint-gate.ts) and [`evaluateIfcSinkPolicy`](src/policy/ifc-sink-policy.ts) for information flow checks. |
| [`analyzeShellCommand`](src/shell/analyzed-command.ts) / [`defaultShellAnalyzer`](src/shell/index.ts) | Shell AST analysis for intent, git write scope, network direction, and local-read checks | Cached pure-TS parser ([`parseShellProgram`](src/shell/parser.ts)) classifying destructive commands, safe constructs, and canonical approval keys. |
| [`createEgressProxy`](src/sandbox/egress-proxy.ts) / [`resolveSandboxPosture`](src/operations/bash.ts) | SSRF-hardened TCP/Unix egress allowlist proxy and sandbox posture checks | Enforces domain/subdomain allowlists, private-IP blocking, DNS-rebinding guards, and fail-closed [`isWorkspaceBashBlocked`](src/sandbox/sandbox-posture.ts). |
| [`createLocalBashOperations`](src/operations/bash.ts) | OS-sandboxed Bash execution over [`seatbelt`](src/operations/seatbelt.ts), [`bwrap`](src/operations/bwrap.ts), and [`mxc`](src/operations/mxc.ts) | Auto-detects host sandboxes, masks host credential paths (`denyHostCredentialReads`), and scopes `.git` writes (`resolveWorkspaceGitTargets`). |

## Compose with `createSession`

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createGovernancePlugin } from '@mico/plugin-governance'

export async function runGovernedSession(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    tools: { preset: 'minimal' },
    policy: 'deny-all',
    plugins: [
      createGovernancePlugin({
        enableTaintGate: true,
        redactToolOutputs: true
      })
    ]
  })
  try {
    return await session.prompt('Inspect package.json and summarize the scripts.')
  } finally {
    await session.dispose()
  }
}
```

## Boundaries and invariants

- **Monotone attenuation and `ToolRegistry`.** Child views created via `createAttenuatedChild()` and `resolveChildApprovalMode()` can only narrow active tools, sandbox modes, and approval ceilings (`createAttenuatedSessionRules`, `createReadOnlyGrantView`). Interceptors preserve selector fields (`preserveHookSelector`) and cannot escalate parent permissions.
- **Compaction-safe Lethal Trifecta taint.** [`taintStateKey`](src/plugin.ts) retains `ScopedTaintState` across compaction (`onCompact: (state) => state`) and declassifies only at explicit human turn boundaries (`declassifyOnHumanBoundary`). `createGovernancePlugin` redacts tool outputs with `redactSecrets` and escalates taint on sensitive reads or untrusted external inputs.
- **Fail-closed shell AST analysis.** [`analyzeShellCommand`](src/shell/analyzed-command.ts) lexes and parses shell programs before classifying intent, git write scope, outbound/inbound network direction, and destructive constructs; unparseable or ambiguous shell syntax fails closed.
- **Egress proxy and OS sandboxes.** [`createEgressProxy`](src/sandbox/egress-proxy.ts) checks resolved IPs against private/link-local ranges (`isBlockedIpAddress`) and strict hostname rules (`isDomainAllowed`). [`createLocalBashOperations`](src/operations/bash.ts) isolates Bash with macOS `seatbelt`, Linux `bwrap` (masking missing Tier-0 protected files), or Windows `mxc` (`@microsoft/mxc-sdk` + [`mxc-tools.ts`](src/operations/mxc-tools.ts)), denying host credential reads by default and blocking execution when `failClosed` cannot obtain a supported backend (`workspaceBashBlockReason`).
- **Host storage.** The host implements [`ApprovalGrantStorePort`](src/ports/approval-grants.ts) and persists [session taint](src/ports/session-taint.ts). The evaluator checks the MCP schema digest before reusing a grant and emits [authorization records](src/ports/authorization-audit.ts) through `onAuthorizationDecision`. Import these contracts from `@mico/plugin-governance`.

## Verification

Run `pnpm --filter @mico/plugin-governance test` and `pnpm --filter @mico/plugin-governance typecheck`. For workspace-wide import rules and guardrail details, see [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) and the [Lethal Trifecta guardrail](../../docs/architecture/tools-skills-mcp.md#lethal-trifecta-guardrail).
