# Mico 架构总览

[English](README.md) · [项目主页](../../README.zh-CN.md) · [设计原则](../design.md) · [架构决策记录](../adr/README.md)

Mico 将环境无关的智能体工作区包与耐用的 Electron 桌面宿主清晰分层：宿主侧由四个 WAL 模式 SQLite 数据库承载持久化状态，并由 12 个可执行 TLA+ 状态模型在 CI 中持续验证并发与安全不变量。每项架构事实遵循**单一权威文档**原则（见[文案与文档规范](../contributing.md)）；从这里可以直接进入各子系统的权威规格。

```mermaid
flowchart TD
  Host["桌面宿主 (Electron 主进程、隔离预加载桥、React 渲染进程、类型化 IPC)"]
  Storage["四库 SQLite WAL 存储 (sessions.db, memory.db, catalog.db, providers.db, MVCC + CAS + FTS5)"]
  Coding["L2-L4 编程代理 (@mico/coding-agent: 工具、技能、MCP、上下文、折叠、压缩、Harness)"]
  Core["L1 核心循环 (@mico/agent-core: 无策略模型循环、重试预算、重复失败守卫、TextGeneration)"]
  Providers["L0 服务商基底 (@mico/ai-providers: 零 SDK HTTP/SSE/NDJSON 适配器、跨协议重放规整)"]
  Formal["验证体系 (12 个 TLA+ 模型、离线/在线上下文探针、配对 A/B 评测)"]

  Host --> Storage
  Host --> Coding
  Coding --> Core
  Core --> Providers
  Formal -. "验证并发、审批与预算" .-> Host
  Formal -. "验证租约、日志与 MVCC" .-> Storage
  Formal -. "验证队列、会话树与压缩" .-> Coding
  Formal -. "验证重试与失败停机" .-> Core
```

## 架构分层地图

本目录包含全部八篇中英双语子系统架构规格文档。

| 规格文档 | 覆盖范围与核心机制 | 关键章节入口 |
| --- | --- | --- |
| [分层 Harness](layered-harness.zh-CN.md) ([EN](layered-harness.md)) | L0–L5 渐进式光谱、源码定位表、逐层代码导览、接缝归属、Pi v1.10.0 对照与阶段 A/B/C 演进路线 | [按行为定位源码](layered-harness.zh-CN.md#按行为定位源码) · [架构视图评估](layered-harness.zh-CN.md#架构视图评估) |
| [会话运行时](session-runtime.zh-CN.md) ([EN](session-runtime.md)) | 端到端桌面编程会话叙事：从输入框发送、途中纠正与排队，到技能、工具、审批、MCP、上下文压缩、崩溃恢复与运行检查 | [改变方向](session-runtime.zh-CN.md#2-回复进行中如何改变方向) · [MCP 接入与限制](session-runtime.zh-CN.md#mcp) · [流式显示、重试与恢复](session-runtime.zh-CN.md#9-流式显示重试与恢复) |
| [存储与持久化](storage-and-durability.zh-CN.md) ([EN](storage-and-durability.md)) | 统一加固的 `SqliteDatabase` 引擎、4 个 WAL 数据库（`sessions.db`、`memory.db`、`catalog.db`、`providers.db`）、SHA-256 `CasBlobStore` 与 24 位十六进制 `ArtifactHandleStore`（FTS5 分块）、`MvccClock` 与代际隔离 `SessionLeaseManager`、8 状态 `tool_ledger` 与显式崩溃和解 | [四个 SQLite 数据库](storage-and-durability.zh-CN.md#四个-sqlite-数据库) · [CAS Blob 与产物句柄](storage-and-durability.zh-CN.md#cas-blob-存储与产物句柄) · [8 状态工具账本](storage-and-durability.zh-CN.md#8-状态工具账本与显式崩溃和解) |
| [上下文与记忆](context-and-memory.zh-CN.md) ([EN](context-and-memory.md)) | Ring-1 前缀稳定性与会话约束隔离区、可加 8 桶估算与 EMA 校准、4 阶段观察压缩/截断/`FoldContext`、5 类 TypeCompact 与 ROI 门控压缩、零依赖 `hybrid-bm25`、双时态 MVCC 记忆与 6 态代码证据校验、PlanFence v2 任务交接 | [提示词封装与前缀稳定性](context-and-memory.zh-CN.md#提示词封装与前缀稳定性) · [观察压缩与折叠](context-and-memory.zh-CN.md#观察生命周期确定性压缩与上下文折叠) · [压缩与知识分级](context-and-memory.zh-CN.md#压缩与知识分级治理) · [双时态 MVCC 记忆](context-and-memory.zh-CN.md#双时态-mvcc-记忆) |
| [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) ([EN](tools-skills-mcp.md)) | 工作区工具、配置档、拦截器、OS 沙箱、29 扩展名 JumpTable 自动大纲；技能发现、静态 `lint`、`trust` 分级、L0 域图与 `SaveSkill`；MCP 双协议传输、连接池、60 秒热 TTL 重验、Presenter 防火墙、SERF 错误信封与 `McpAnnotationGate`；Lethal Trifecta 安全护栏 | [工作区工具与沙箱](tools-skills-mcp.zh-CN.md#工作区工具与沙箱) · [技能发现、检查与信任](tools-skills-mcp.zh-CN.md#技能发现静态检查与信任分级) · [MCP 目录与重验](tools-skills-mcp.zh-CN.md#mcp-目录与调用前重验) · [Lethal Trifecta](tools-skills-mcp.zh-CN.md#lethal-trifecta-安全护栏) |
| [桌面宿主](desktop-host.zh-CN.md) ([EN](desktop-host.md)) | Electron 有序启动与关闭排空、Schema 校验 IPC 与 `RendererSenderGate`、`Models` 与 `ProviderDatabase`/渲染端自动保存对账、`Workspaces` 目录、渲染端聊天传输、输入框草稿、8 桶 `/context` 报告、跟进队列、实时纠偏、运行诊断与单一来源 `ThemeState` | [进程生命周期与 IPC](desktop-host.zh-CN.md#进程生命周期与-ipc) · [模型与 Provider 库](desktop-host.zh-CN.md#模型与-provider-库) · [渲染端聊天与输入框](desktop-host.zh-CN.md#渲染端聊天与输入框) · [跟进队列、纠偏与诊断](desktop-host.zh-CN.md#跟进队列实时纠偏与运行诊断) |
| [Provider 协议](provider-protocols.zh-CN.md) ([EN](provider-protocols.md)) | L0 零 SDK HTTP/SSE/NDJSON 协议契约（`openai-responses`、`openai-compatible`、`anthropic-compatible`、`ollama`）、工具传输 JSON 完整报文示例、跨协议重放规整、提示词缓存、单特性降级协商、协议测试与确定性仿真 Provider | [支持的 Provider](provider-protocols.zh-CN.md#支持的-provider) · [跨 Provider 重放](provider-protocols.zh-CN.md#跨-provider-重放与-prompt-caching) · [工具传输](provider-protocols.zh-CN.md#工具传输) · [确定性仿真 Provider](provider-protocols.zh-CN.md#确定性仿真-provider) |
| [评测与验证](evaluation-and-verification.zh-CN.md) ([EN](evaluation-and-verification.md)) | 全部 12 个 TLA+ 形式化模型（`pnpm verify:tla`）、五层评测体系（ETCSOVG 配置披露、Episode Bundle/Cassette、三态 TAP 评分、`AgentProbe` 故障注入、8 规则 SARIF `harness-lint`、$S = d \cdot q$ 归因、`--diff`/CIG 账本与默认失败关闭 `meta-gate`）、零成本 `subsystem-offline` 与 26 场景 `negative-control`、5 个默认 + 2 个按需在线探针及 26 场景配对 A/B Harness 评测基线 | [形式化验证（TLA+）](evaluation-and-verification.zh-CN.md#形式化验证tla) · [离线上下文评测](evaluation-and-verification.zh-CN.md#离线上下文评测) · [在线上下文评测](evaluation-and-verification.zh-CN.md#在线上下文评测) · [五层评测架构](evaluation-and-verification.zh-CN.md#五层评测架构) |

## 权威文档速查

查阅或修改文档时遵循[单一权威归属](../contributing.md)：

| 如果你想了解…… | 阅读权威文档 |
| --- | --- |
| 进程边界、9-owner 导入检查矩阵或模块评审标准 | [设计原则](../design.md) |
| 某项桌面或智能体行为对应的源码入口 | [分层 Harness — 按行为定位源码](layered-harness.zh-CN.md#按行为定位源码) |
| 一次桌面编程回合如何从输入推进到结算与恢复 | [会话运行时](session-runtime.zh-CN.md) |
| SQLite 表结构、WAL 参数、CAS Blob、MVCC 时钟、租约或 8 状态 `tool_ledger` | [存储与持久化](storage-and-durability.zh-CN.md) |
| 提示词缓存前缀、8 桶 `/context` 归因、观察压缩、`FoldContext`、TypeCompact 或 PlanFence v2 | [上下文与记忆](context-and-memory.zh-CN.md) |
| 双时态 `memory.db`、FTS5 召回槽位、污点隔离或 6 态代码证据漂移校验 | [上下文与记忆 — 双时态 MVCC 记忆](context-and-memory.zh-CN.md#双时态-mvcc-记忆) |
| 内置工具配置档、OS 沙箱、29 扩展名符号大纲、技能 `lint`/`trust` 或 Lethal Trifecta | [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) |
| MCP 规模上限、双协议连接池、60 秒重验、Presenter 防火墙或 SERF 错误信封 | [工具、技能与 MCP — MCP 目录与重验](tools-skills-mcp.zh-CN.md#mcp-目录与调用前重验) · [会话运行时 — MCP](session-runtime.zh-CN.md#mcp) |
| Electron 启动/关闭排空、IPC 契约、`RendererSenderGate`、输入框草稿或 `/context` 界面 | [桌面宿主](desktop-host.zh-CN.md) |
| HTTP/SSE/NDJSON 适配器、重放锚点、工具调用 JSON 报文或 Faux Provider 测试 | [Provider 协议](provider-protocols.zh-CN.md) |
| 12 个 TLA+ 形式化模型、`pnpm verify:tla`、离线/在线探针或配对 A/B 基线 | [评测与验证](evaluation-and-verification.zh-CN.md) |
| 某项高逆转成本的边界或设计不变量背后的取舍依据 | [架构决策记录索引](../adr/README.md) |

## 架构决策记录

简明的决策记录（含源码与提交证据）集中保存在 [`docs/adr/`](../adr/README.md)：

| ADR | 决策摘要 | 主要关联视图 |
| --- | --- | --- |
| [ADR-001](../adr/001-typed-ipc-boundary.md) | 将 Schema 驱动的类型化 IPC 作为渲染进程到主进程的唯一边界 | [桌面宿主](desktop-host.zh-CN.md) |
| [ADR-002](../adr/002-durable-journal-replay.md) | 持久化执行意图与结算结果以支撑可重放回合 | [存储与持久化](storage-and-durability.zh-CN.md) · [会话运行时](session-runtime.zh-CN.md) |
| [ADR-003](../adr/003-layered-agent-host.md) | 将环境无关的智能体包与持久化桌面宿主解耦分层 | [分层 Harness](layered-harness.zh-CN.md) |
| [ADR-004](../adr/004-provider-normalization.md) | 在有界特性协商之后对各 Provider 协议进行归一化 | [Provider 协议](provider-protocols.zh-CN.md) |
| [ADR-005](../adr/005-prefix-immutable-context.md) | 保持稳定的上下文前缀并仅在安全检查点执行压缩 | [上下文与记忆](context-and-memory.zh-CN.md) · [会话运行时](session-runtime.zh-CN.md) |
| [ADR-006](../adr/006-side-effect-governance.md) | 由宿主审批与调用前重验把关所有外部副作用 | [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) · [桌面宿主](desktop-host.zh-CN.md) |
| [ADR-007](../adr/007-sqlite-mvcc-cas-storage.md) | 以 MVCC SQLite 与 CAS Blob 承载会话、记忆、服务商与目录数据 | [存储与持久化](storage-and-durability.zh-CN.md) |
| [ADR-008](../adr/008-hybrid-retrieval-and-context-folding.md) | 结合混合 BM25 检索与非破坏性上下文折叠 | [上下文与记忆](context-and-memory.zh-CN.md) · [工具、技能与 MCP](tools-skills-mcp.zh-CN.md) |
| [ADR-009](../adr/009-formal-tla-protocol-verification.md) | 将可执行 TLA+ 协议模型就近放在归属模块并在 CI 中持续验证 | [评测与验证](evaluation-and-verification.zh-CN.md) |

## 交互式图表与工作区包指南

- **交互式架构浏览器**：[Harness Explorer](../diagrams/harness-explorer.html)（5 视图、中英切换、可点击路径追踪至源码）。
- **Archify 可视化图谱**：[`docs/diagrams/`](../diagrams/) 下提供 9 张中英双语交互式 HTML/SVG 架构图——建议先看[桌面架构](../diagrams/mico-architecture.zh-CN.html)、[上下文与审批](../diagrams/mico-context-assembly.zh-CN.html)和[持久化与恢复](../diagrams/mico-durability-recovery.zh-CN.html)，完整索引见[架构视图评估](layered-harness.zh-CN.md#架构视图评估)。
- **工作区包文档**：
  - [`@mico/ai-providers`](../../packages/ai-providers/README.zh-CN.md) ([EN](../../packages/ai-providers/README.md)) — Level-0 协议适配器、模型发现与流归一化。
  - [`@mico/agent-core`](../../packages/agent-core/README.zh-CN.md) ([EN](../../packages/agent-core/README.md)) — Level-1 无策略模型循环、控制器与有界文本生成。
  - [`@mico/coding-agent`](../../packages/coding-agent/README.zh-CN.md) ([EN](../../packages/coding-agent/README.md)) — Level-2 至 Level-5 编程 Harness、工作区工具、扩展机制、上下文流水线与 `@mico/coding-agent/contracts`。
  - [`@mico/ui`](../../packages/ui/README.md) — 与 Electron 及渲染端状态解耦的共享 React UI 原语与组合组件。
