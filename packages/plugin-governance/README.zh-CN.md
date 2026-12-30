# @mico/plugin-governance

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [沙箱与审批模式](../../docs/architecture/tools-skills-mcp.zh-CN.md#沙箱与审批模式) · [ADR-006](../../docs/adr/006-side-effect-governance.zh-CN.md)

这个包物理持有 Mico 的副作用治理层：`ToolRegistry`、策略与审批单调衰减、Lethal Trifecta 污点门控、Shell AST 分析器、抗 SSRF 出站代理以及操作系统沙箱（`seatbelt`、`bwrap`、`mxc`）。它独占 `@microsoft/mxc-sdk` 与 `@vscode/ripgrep` 运行时依赖（另含 `zod`），并且仅依赖 `@mico/coding-agent`、`@mico/agent-core`、`@mico/ai-providers` 与 `@mico/protocol`——零跨插件导入，零 `@mico/agent-runtime` 导入。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createGovernancePlugin`](src/plugin.ts) / [`taintStateKey`](src/plugin.ts) | 面向内核的 Lethal Trifecta 污点门控与密钥脱敏插件 | 挂接 `onBeforeTurn`、`onBeforeToolCall` 与 `onAfterToolResult`；在跨压缩保留的 `StateKey` 中保存 `ScopedTaintState`。 |
| [`ToolRegistry`](src/tools/registry.ts) | 支持预检、拦截器与衰减子视图的完整授权工具注册表 | 强制执行审批模式、会话规则、持久化授权、`ToolInterceptors` 与 `createAttenuatedChild()` 权限上限，不耦合宿主存储。 |
| [`authorizeTool`](src/policy/evaluator.ts) / [`SessionApprovalRules`](src/policy/session-rules.ts) / [`createAutoPermissionClassifier`](src/policy/auto-classifier/classifier.ts) | 评估策略、按作用域匹配授权并审核请求 | 通过 [`ApprovalGrantStorePort`](src/ports/approval-grants.ts) 读取持久授权。信息流检查见 [`evaluateTaintSinkGate`](src/policy/taint-gate.ts) 和 [`evaluateIfcSinkPolicy`](src/policy/ifc-sink-policy.ts)。 |
| [`analyzeShellCommand`](src/shell/analyzed-command.ts) / [`defaultShellAnalyzer`](src/shell/index.ts) | 分析命令意图、Git 写入范围、网络方向与本地读取的 Shell AST 分析器 | 基于带缓存的纯 TS 解析器（[`parseShellProgram`](src/shell/parser.ts)）识别破坏性命令、安全结构与规范化审批键。 |
| [`createEgressProxy`](src/sandbox/egress-proxy.ts) / [`resolveSandboxPosture`](src/operations/bash.ts) | 抗 SSRF 的 TCP/Unix 出站白名单代理与沙箱态势解析 | 执行域名/严格子域白名单、内网 IP 拦截、DNS 重绑定防护及失败关闭检查 [`isWorkspaceBashBlocked`](src/sandbox/sandbox-posture.ts)。 |
| [`createLocalBashOperations`](src/operations/bash.ts) | 基于 [`seatbelt`](src/operations/seatbelt.ts)、[`bwrap`](src/operations/bwrap.ts) 与 [`mxc`](src/operations/mxc.ts) 的 OS 沙箱 Bash 执行 | 自动探测宿主沙箱，默认屏蔽宿主凭据路径（`denyHostCredentialReads`），并按 `resolveWorkspaceGitTargets` 限定 `.git` 写入范围。 |

## 搭配 `createSession` 使用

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

## 边界与不变量

- **单调衰减与 `ToolRegistry`。** 通过 `createAttenuatedChild()` 与 `resolveChildApprovalMode()` 派生的子视图只能收窄可用工具、沙箱模式和审批上限（`createAttenuatedSessionRules`、`createReadOnlyGrantView`）。拦截器保留选择器字段（`preserveHookSelector`），绝不能突破父级授权。
- **跨压缩不丢失的 Lethal Trifecta 污点。** [`taintStateKey`](src/plugin.ts) 在上下文压缩期间原样保留 `ScopedTaintState`（`onCompact: (state) => state`），仅在明确的人工回合边界降级（`declassifyOnHumanBoundary`）。`createGovernancePlugin` 使用 `redactSecrets` 脱敏工具输出，并在读取敏感数据或摄入不受信任外部内容时单调升级污点。
- **默认失败关闭的 Shell AST 分析。** [`analyzeShellCommand`](src/shell/analyzed-command.ts) 先完成词法与语法解析再判定意图、Git 写入范围、入站/出站网络方向与破坏性结构；无法解析或存在歧义的命令默认失败关闭。
- **出站代理与操作系统沙箱。** [`createEgressProxy`](src/sandbox/egress-proxy.ts) 校验解析后的 IP 是否落入内网/链路本地地址（`isBlockedIpAddress`）并执行严格域名匹配（`isDomainAllowed`）。[`createLocalBashOperations`](src/operations/bash.ts) 通过 macOS `seatbelt`、Linux `bwrap`（为缺失的 Tier-0 受保护文件挂载只读遮罩）或 Windows `mxc`（`@microsoft/mxc-sdk` 与 [`mxc-tools.ts`](src/operations/mxc-tools.ts)）隔离 Bash，默认禁止读取宿主凭据，且在启用 `failClosed` 而无可用后端时拒绝执行（`workspaceBashBlockReason`）。
- **宿主存储。** 宿主实现 [`ApprovalGrantStorePort`](src/ports/approval-grants.ts) 并持久化[会话污点](src/ports/session-taint.ts)。策略评估器在复用授权前核对 MCP 参数结构摘要，并通过 `onAuthorizationDecision` 发送[授权审计记录](src/ports/authorization-audit.ts)。使用方从 `@mico/plugin-governance` 导入这些契约。

## 验证

运行 `pnpm --filter @mico/plugin-governance test` 与 `pnpm --filter @mico/plugin-governance typecheck`。工作区导入边界规则与护栏细节见 [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) 与 [Lethal Trifecta 安全护栏](../../docs/architecture/tools-skills-mcp.zh-CN.md#lethal-trifecta-安全护栏)。
