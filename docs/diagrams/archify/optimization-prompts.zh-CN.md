# 维护 Archify 架构图

[English](optimization-prompts.md) · [图表索引](../../architecture/layered-harness.zh-CN.md#架构视图评估) · [决策记录](../../adr/README.zh-CN.md)

在此目录中编辑成对的 `mico-*.json`。[渲染脚本](../../../scripts/docs/render-archify.mjs)在[图表目录](../)生成中英文 HTML 和 SVG。将 HTML 放在同一目录即可离线跳转，访问 GitHub 源码链接需要网络。

## 追踪改动

从[图表索引](../../architecture/layered-harness.zh-CN.md#架构视图评估)的问题出发，检查目标提交的实现。要重新调查源码，在仓库根目录运行本地 Archify。将 `ARCHIFY` 设为包含 `bin/archify.mjs` 的技能目录。使用源码仓库时，这是内层的 `archify/`。

```sh
node "$ARCHIFY/bin/archify.mjs" draft architecture --repo-root . --brief "How do desktop and headless turns enter CodingAgent?"
node "$ARCHIFY/bin/archify.mjs" draft workflow --repo-root . --brief "Which records prevent an unsafe retry after restart?"
```

沿调用链核对守卫条件、写入、返回与失败路径。更新节点的 `sources` 和连线的 `citations`，使用仓库相对路径和准确行号。`meta.repository.revision` 填写这些源码所在提交的完整哈希。两种语言保持节点 ID、连线和源码范围一致。视图、卡片、标签、下钻链接与 `parentHref` 按语言对应，公共 API 与通道名保持原样。

| 图表 | 需要核对的问题 |
| --- | --- |
| [桌面](mico-architecture.zh-CN.json) · [系统](mico-system-context.zh-CN.json) | [渲染端 API](../../../src/renderer/api/desktop-client.ts) 如何访问预加载层？主进程如何校验请求、打开四个存储？哪些操作会离开宿主？ |
| [智能体](mico-coding-agent.zh-CN.json) · [回合](mico-runtime-workflow.zh-CN.json) | [无界面会话工厂](../../../packages/coding-agent/src/presets/create-agent-session.ts)如何应用 [SessionOptions](../../../packages/coding-agent/src/presets/session-options.ts)？[桌面策略](../../../src/main/ai/session/session-host.ts)和[测试默认值](../../../packages/coding-agent/src/testing.ts)有什么差异？哪些事件在结算前推送？ |
| [恢复](mico-durability-recovery.zh-CN.json) · [工具](mico-tool-execution.zh-CN.json) | [策略](../../../packages/coding-agent/src/governance/policy/evaluator.ts)何时放行？[启动和结算记录](../../../src/main/ai/session/journal/tool-journal.ts)如何影响重试？ |
| [上下文](mico-context-assembly.zh-CN.json) | 准入与单步预算如何生效？[本地检索](../../../packages/coding-agent/src/tools/mcp-tools.ts)与[远程复验](../../../src/main/ai/mcp/revalidation.ts)的边界在哪里？ |
| [供应商](mico-ai-providers.zh-CN.json) · [流式解析](mico-provider-stream.zh-CN.json) | [重放](../../../packages/ai-providers/src/create-provider.ts)保留哪些信息？[流式片段](../../../packages/ai-providers/src/adapters/openai-compatible.ts)何时能组成有效调用？ |

## 重建与核对

使用 Node、本地 Archify 与 Chrome 或 Chromium。PowerShell 下设置 `$env:ARCHIFY`，并把示例中的 `$ARCHIFY` 换为 `$env:ARCHIFY`。

```sh
node scripts/docs/render-archify.mjs "$ARCHIFY"
node scripts/docs/render-harness-diagrams.mjs
node scripts/docs/build-harness-explorer.mjs
```

每条命令末尾加 `--check` 即可比对已发布文件。Archify 会重新运行整个批次。后两条命令读取独立的[五份浏览器图源](../harness/specs/)。第五个视图保留历史文件名，兼容已有链接。

Archify 在新建且被 Git 忽略的 `.archify/maps-*/` 目录中串行运行。每份图源须通过 showcase 校验、交付、仓库引用和浏览器检查，才能导出 SVG。所有导出成功后统一发布，副本规范换行并清理行尾空格。原始文件和回执保留在本地，严格来源校验使用原件。

```sh
node "$ARCHIFY/bin/archify.mjs" visual-check "$RUN/mico-architecture.html" --summary --require-provenance --out-dir "$RUN/visual"
```

把 `RUN` 设为渲染脚本输出的目录。在 README 的实际宽度检查 SVG，沿分支追踪箭头，并打开交互视图核对语言和导航。路径不清时修改图源再重建。源码摘录、本地路径与浏览器证据不随文档发布。
