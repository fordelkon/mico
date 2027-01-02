# @mico/eval

[English](README.md)

评测使用产品的[会话工厂](../coding-agent/src/create-agent-session.ts)。评测场景、评分、故障注入和报告对比由本包维护。产品代码须能脱离评测包运行。通过[公共入口](src/index.ts)导入辅助函数。

## 选择检查方式

先运行 `pnpm eval --suite harness-offline --out-dir test-results/calibration`。用已知正确补丁和刻意设置的错误校准评分器。检查 `harness-offline.md` 以及 JSON 中的 `calibration.mismatches`。在线配对报告的 `coverage.status` 为 `incomplete` 时，只用剩余数据排查问题。

- [`createTestHarness`](../coding-agent/src/testing.ts) 复导出自 `@mico/coding-agent/testing`。它创建临时工作区，使用来自 `@mico/ai-providers/testing` 的脚本化模型。该助手默认自动批准请求，请只使用可信的测试夹具。将 `policy.approval` 设为 `'deny-all'` 即可采用生产环境的默认审批策略。用完后执行 `await harness.cleanup()`。
- [运行器](src/runner/paired-suite.ts)和[单次试验](src/execution/trial-execution.ts)执行场景，[评分](src/grading/grader.ts)与[统计](src/statistics/inference.ts)处理证据。保留失败尝试，区分未运行和运行失败。
- 包测试使用 `pnpm --filter @mico/eval test`。在仓库根目录运行 `pnpm eval --suite harness-lint` 检查项目指令，运行 `pnpm eval --suite context-offline` 检查本地上下文。

运行 `pnpm eval --suite coordination-offline`，用三个脚本化子代理检查定向共享与主代理回复。[离线探针](../../scripts/eval/coordination-offline.mjs)会核对订阅方和独立对照方各自的模型输入，再验证补丁。报告只含检查结果和计数，不含消息正文。加上 `--out-dir test-results/coordination` 即可保存 JSON。

在评测组中设置 `subagents: { enabled: true, managedDelegation: true, coordination: true }`，出现[协作事件](src/execution/subagent-telemetry.ts)时就会生成 `metrics.coordination`。计数分别表示已排队的发现、按 ID 匹配的回复和已进入接收方模型输入的消息。仅凭进入输入无法判断模型是否采纳。恢复后的新任务需独立提供工作区操作和并行执行的证据。

用 `pnpm eval --suite code-mode-offline` 验证本地 `RunCode` 路径。`code-mode`、`ptc`、`multi-agent`、`auto-multi-agent` 和 `stamina-curve` 属于在线编程套件，会调用真实模型。付费运行前可[预览模型与推理档位矩阵](../../docs/architecture/evaluation-and-verification.zh-CN.md#模型与推理档位矩阵)。[自动分派测试](../../scripts/eval/auto-multi-agent.test.mjs)使用脚本化回复离线检查相同样本。

**费用提醒。** 显式指定套件。省略时[命令行入口](../../scripts/eval/run.mjs)默认运行收费基线。配置、隔离、评分和历史结果见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
