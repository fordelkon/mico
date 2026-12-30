# 测试原则

[English](testing.md) · [项目验证](agent-guide.zh-CN.md#验证) · [覆盖率](#覆盖率门禁)

编写、修改、评审或审计测试时使用本指南。测试应保护可观察行为、不变量和契约。静态检查负责机械规则，由评审判断测试能否发现可信的回归。

## 编写前的检查

新增或修改测试前，先回答四个问题。

1. 它保护哪项可观察行为、不变量或契约？
2. 哪种可信的回归会使它失败？
3. 现有测试为什么会漏掉它？每项契约由一个主要归属模块在最有力的边界证明。其他层必须覆盖独立风险，例如传输或生命周期。优先扩展表驱动用例。
4. 是否需要仅供测试使用的导出、开关、包装器或钩子？应通过真实边界测试。

有任何问题未回答时，暂停编写。仅有代码改动或覆盖率缺口不足以证明新增测试有价值。

## 验证可观察行为

- 断言重构后仍应成立的结果、不变量、失败路径和边界情况。重组后先查明契约是否破坏，再决定是否重写或删除测试。
- 只在明确的边界断言委派行为，例如 [IPC 注册](../src/main/ipc/register.test.ts)。
- 回归只在归属边界证明一次。修复前必须因预期原因失败，修复后通过。无法复现基线时需明确说明。

## 低价值模式和保留原则

当测试只做以下事情时，应拒绝该测试。

- 运行代码但不检查结果、自我比较或重复对象身份。
- 照搬夹具、清单、导出或源码，却未验证契约。
- 重复真实边界已证明的私有谓词或委派结构。
- 为每个供应商重复测试共享助手，或跨层重复同一契约。
- 维持测试专用导出、全局变量、包装器或废弃生产路径。
- 通过被测单元计算期望值，或让替身实现正在断言的行为。
- 人为构造应由生产代码生成的回执、持久化结果或回调顺序。
- 复述能力标志而不验证交付或确认。
- 依赖无关检查通过负对照，或检查路径从未写入的存储。
- 标题或夹具承诺了断言从未验证的行为。

保留公共 API、协议、配置、迁移、存储、安全、平台、默认值、包、发布与架构契约，也保留可观察顺序及可信回归。当静态源码检查是保护具有外部意义的键、字节或路径且耐受重构的最低成本方式时，可以使用。仅凭静态检查或运行缓慢不能删除测试。应将保留测试中的基线失败视为产品缺陷，禁止为了通过而删除。

## 先写场景，再写代码

- 每个 `it` 或 `test` 标题以 `user` 开头，用一句 Given/When/Then 描述场景，例如 `user cannot place a duplicate order when resubmitting, then is charged only once`。`describe` 命名单元或功能。
- 单行标题尽量控制在约 80 个字符。每个测试只写一个场景，`then` 描述可见结果，避免绑定实现或仅确认当前代码。

## 使用真实依赖

- 内部组件使用真实实现，包括内存 SQLite、临时目录及子进程。仅在浏览器 API 边界替换剪贴板、画布或加密接口，并注释原因。
- 外部服务无法访问时使用符合契约类型的替身。验证替身契约，明确桩函数类型，例如 `vi.fn<() => void>()`。
- 同时检查源码和类型。仅凭类型无法证明行为一致。替身通过生产接口提供外部输入和故障，避免测试专用入口。
- 定时器使用 `vi.useFakeTimers()` 配合 `vi.advanceTimersByTime*()`。并发测试使用可控 Promise、中止信号或等待迭代器，禁止睡眠等待。

| 需求 | 助手 | 使用范围 |
| --- | --- | --- |
| 预设流和错误 | [`createFauxChatProvider`](../packages/ai-providers/src/faux-provider.ts) | 从 `@mico/ai-providers/testing` 导入。 |
| 内核与按需加载的插件 | [`createKernelTestHarness`](../packages/coding-agent/src/testing.ts) | 从 `@mico/coding-agent/testing` 导入。通过 `createSession` 测试所选插件。 |
| 组装运行时与评测 | [`createTestHarness`](../packages/agent-runtime/src/testing.ts) | 从 `@mico/agent-runtime/testing` 导入。`@mico/eval` 也导出此助手。它调用 `createAgentSession`。 |

这两个助手均在临时工作区使用脚本化模型，默认自动批准请求。测试拒绝场景时，内核助手传入 `policy: 'deny-all'`，运行时助手传入 `policy: { approval: 'deny-all' }`。即使测试失败，也要等待 `cleanup()` 完成。

## 选择归属边界

- 在能使用真实内部实现的最窄边界验证契约。已由模块验证的协议、迁移、存储和安全行为无需在端到端重复。
- 端到端测试负责关键用户旅程与跨进程集成，只替换外部边界。参见[端到端指南](../tests/e2e/README.zh-CN.md)。
- 迭代期间可以运行聚焦检查，交付前仍需执行项目要求的检查。命令和 CI 路由由脚本与工作流定义。

区分运行时、存储和评测的验证目标。[RunCode 测试](../packages/agent-runtime/tests/tools/code-mode/run-code-tool.test.ts)验证审批重放、嵌套调用和存储提交。[编排测试](../packages/agent-runtime/tests/agents/orchestration/orchestration.test.ts)及[预算测试](../packages/agent-runtime/tests/agents/orchestration/budget-and-compaction.test.ts)验证委派、收尾和等待。跨重启断言归属 [SQLite 存储测试](../src/main/ai/session/stores/)。[代码模式评测](../packages/eval/src/code-mode.test.ts)与[多代理评测](../packages/eval/src/multi-agent.test.ts)覆盖组合场景。

### 哪一层能发现回归

| 层次 | 可发现的故障 | 应保留的验证 |
| --- | --- | --- |
| 静态检查 | 非法导入、禁用测试、测试写法不符合约束 | [Lint 规则](../tools/oxlint/anti-slop)和架构检查。额外照抄名称清单收益很小。 |
| 有界协议模型 | 特定交错让两个持有者同时生效、结果丢失或等待者无法退出 | [TLA+ 模型](architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)写清边界与公平性假设。可在临时副本中故意破坏一次转移，检查相应性质能否捕获反例。 |
| 模块或组件 | 分类、排序、焦点或键盘交互错误 | [工具注册表测试](../packages/plugin-governance/src/tools/registry.test.ts)用一次调用同时检查结果和轨迹。[NumberInput](../packages/ui/src/__tests__/components/composites/number-input.test.tsx)负责步进、上下限、长按和重置。渲染层直接转导出不会增加新行为。 |
| 存储或进程集成 | 协议正确，但 SQL 条件、事务边界或传输事件出错 | 分开保留[租约代次](../src/main/data/mvcc.test.ts)和[检查点准入与回放](../src/main/ai/session/sqlite-session-store.test.ts)验证。通过[真实 stdio](../src/main/ai/mcp/servers.test.ts)检查工具目录失效。 |
| 桌面用户流程 | 功能跨 IPC、窗口归属或重启后失效 | [Electron 场景](../tests/e2e/README.zh-CN.md)检查用户能看到的结果。[设置行点击区域](../src/renderer/components/settings/settings-controls.test.tsx)等局部交互仍由渲染层负责。 |
| 评测 | 工具规模增大后漏检，或代理在多步任务中选错操作 | 确定性场景使用[离线探针](architecture/evaluation-and-verification.zh-CN.md#离线上下文评测)。真实模型选择需单独运行付费评测。 |

**以中断恢复为例。** 模型枚举待核对调用的数量和确认顺序。SQLite 验证确认第一项后仍不能重试、最后一项确认后符合条件的聊天回合才解锁，并按调用顺序回放。[目标恢复测试](../src/main/ai/session/research-goal.test.ts)仍需保留，因为目标任务完成核对后必须回到 Goals。复制一条强制使用索引的查询，无法检查调用方是否传错了回合 ID。

## 审计现有测试

发现阶段只读，编辑前报告证据。按归属模块分批检查指令、入口、调用方、被调用方、相邻测试、重叠范围、CI 路由及历史。

删除候选项前记录以下信息。

- 测试名称、位置和可检测的失败。
- 受保护边界的非测试调用方。
- 保留的更强证明，或无需证明的原因。
- 测试或边界的历史及存在原因。
- 可一并移除的内容、风险与验证命令。

证据不足时不得删除。按批迁移保留的回归，合并准备代码与断言，移除废弃的测试专用入口和无用路径。不确定的候选项应保留。禁止新增复述性测试或追求删除数量。Vitest 运行期间不要编辑。报告移除类别、简化内容、保留契约、检查与缺口，以及生产代码和测试代码的行数变化。

## 由静态检查执行机械规则

`pnpm test:lint` 运行 `oxlint --deny-warnings` 和只检查的 ESLint。参见 [Oxlint 配置](../.oxlintrc.json)。

| 标准 | 规则 |
| --- | --- |
| BDD 标题 | `anti-slop/require-bdd-test-title` 要求 `user` 前缀、`when` 和 `then`，最多 140 个字符。 |
| 禁止模拟模块 | `anti-slop/no-module-mocking` 限制 Vitest 和 Jest 模块模拟，允许类型明确的桩。 |
| 确定性等待 | `anti-slop/no-sleep-in-tests` 检查睡眠助手、成员计时器和 `waitFor` 超时。 |
| Vitest 规范 | `vitest/no-focused-tests`、`no-disabled-tests`、`no-identical-title`、`no-commented-out-tests`、`expect-expect`、`no-conditional-expect`、`no-test-prefixes`、`valid-title`。 |

[静态规则](../tools/oxlint/anti-slop)检查语法。评审需判断测试价值、替身可信度、计时器覆盖和桩类型。共享助手和对应的[工具](../packages/agent-runtime/tests/tools/test-helpers.ts)、[运行时](../packages/agent-runtime/src/runtime/test-helpers.ts)或[供应商测试](../packages/ai-providers/src/__tests__/test-helpers.ts)放在一起，避免按调用方添加开关。

## 记忆检索基准

使用 `pnpm exec vitest bench --run src/main/ai/memory/memories.bench.ts` 测量 2,000 条记忆上的检索延迟。基准检查目标结果和 100 毫秒的 P99 预算。CI 的应用任务在覆盖率检查后单独运行该基准。常规测试覆盖当前及历史快照的检索正确性。

## 覆盖率门禁

[根脚本](../package.json)通过 `pnpm test:coverage` 先运行应用覆盖率检查，再依次运行十二个工作区包的独立检查，工作区并发数为一。[CI 矩阵](../.github/workflows/ci.yml)并行运行五个任务。协议、组装运行时、五个插件和评测在 CI 中随应用检查，本地还可单独运行。

| 报告与配置 | 命令 | CI 任务 |
| --- | --- | --- |
| [应用](../vitest.config.mts) | `pnpm test:coverage:app` | `app` |
| [模型循环](../packages/agent-core/vitest.config.ts) | `pnpm --filter @mico/agent-core test:coverage` | `agent-core` |
| [智能体内核](../packages/coding-agent/vitest.config.ts) | `pnpm --filter @mico/coding-agent test:coverage` | `coding-agent` |
| [组装运行时](../packages/agent-runtime/vitest.config.ts) | `pnpm --filter @mico/agent-runtime test:coverage` | 无独立任务 |
| [治理](../packages/plugin-governance/vitest.config.ts) | `pnpm --filter @mico/plugin-governance test:coverage` | 无独立任务 |
| [代码模式](../packages/plugin-code-mode/vitest.config.ts) | `pnpm --filter @mico/plugin-code-mode test:coverage` | 无独立任务 |
| [上下文](../packages/plugin-context/vitest.config.ts) | `pnpm --filter @mico/plugin-context test:coverage` | 无独立任务 |
| [知识](../packages/plugin-knowledge/vitest.config.ts) | `pnpm --filter @mico/plugin-knowledge test:coverage` | 无独立任务 |
| [子代理](../packages/plugin-subagents/vitest.config.ts) | `pnpm --filter @mico/plugin-subagents test:coverage` | 无独立任务 |
| [UI](../packages/ui/vitest.config.ts) | `pnpm --filter @mico/ui test:coverage` | `ui` |
| [供应商](../packages/ai-providers/vitest.config.ts) | `pnpm --filter @mico/ai-providers test:coverage` | `providers` |
| [协议](../packages/protocol/vitest.config.ts) | `pnpm --filter @mico/protocol test:coverage` | 无独立任务 |
| [评测](../packages/eval/vitest.config.ts) | `pnpm --filter @mico/eval test:coverage` | 无独立任务 |

根报告包含主进程、渲染层、共享代码、协议、模型循环、内核、运行时、五个插件和评测源码。主进程测试项目还运行预加载和脚本测试，这两类源码不在根覆盖率统计范围内。`pnpm test` 先运行根测试项目，再运行 UI 和供应商单元测试。CI 的 UI 任务还在 Chromium 中运行 `pnpm --filter @mico/ui test:browser`。

各报告的统计范围有重叠，需分别解读。根项目和配置了 HTML 与 JSON 摘要的包在各自目录生成 `coverage/index.html` 和 `coverage/coverage-summary.json`。CI 上传成功任务的报告。根项目、单独运行 CI 的四个包和 `@mico/agent-runtime` 分别设置语句、分支、函数和行覆盖率阈值。协议、评测和五个插件未设置独立阈值。保留未测试文件的统计，通过行为测试逐步提高较低的基线。

## 验证变更后的契约

执行[项目验证](agent-guide.zh-CN.md#验证)。审计后运行 `git diff --check` 和 `git diff --numstat`，区分生产代码、工具与测试。移除源码检查时运行归属模块的脚本和构建。修改静态规则时分别证明违规输入失败、合法输入通过。报告检查和缺口，仅凭 CI 通过无法证明以上全部规则。
