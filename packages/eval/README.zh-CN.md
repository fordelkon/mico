# @mico/eval

[English](README.md)

评测使用产品的[会话工厂](../coding-agent/src/presets/create-agent-session.ts)。评测场景、评分、故障注入和报告对比由本包维护。产品代码须能脱离评测包运行。通过[公共入口](src/index.ts)导入辅助函数。

## 选择检查方式

先运行 `pnpm eval --suite harness-offline --out-dir test-results/calibration`。用已知正确补丁和刻意设置的错误校准评分器。检查 `harness-offline.md` 以及 JSON 中的 `calibration.mismatches`。在线配对报告的 `coverage.status` 为 `incomplete` 时，只用剩余数据排查问题。

- [`createTestHarness`](../coding-agent/src/testing.ts) 与 `@mico/coding-agent/testing` 共用同一实现。它创建临时工作区，使用来自 `@mico/ai-providers/testing` 的脚本化模型。该助手默认自动批准请求，请只使用可信的测试夹具。将 `policy.approval` 设为 `'deny-all'` 即可采用生产环境的默认审批策略。用完后执行 `await harness.cleanup()`。
- [运行器](src/runner.ts)和[单次试验](src/trial-execution.ts)执行场景，[评分](src/grader.ts)与[统计](src/statistics.ts)处理证据。保留失败尝试，区分未运行和运行失败。
- 包测试使用 `pnpm --filter @mico/eval test`。在仓库根目录运行 `pnpm eval --suite harness-lint` 检查项目指令，运行 `pnpm eval --suite context-offline` 检查本地上下文。

用 `pnpm eval --suite code-mode-offline` 验证本地 `RunCode` 路径。`code-mode`、`ptc`、`multi-agent`、`auto-multi-agent` 和 `stamina-curve` 属于在线编程套件，会调用真实模型。付费运行前可[预览模型与推理档位矩阵](../../docs/architecture/evaluation-and-verification.zh-CN.md#模型与推理档位矩阵)。[自动分派测试](../../scripts/eval/auto-multi-agent.test.mjs)使用脚本化回复离线检查相同样本。

**费用提醒。** 显式指定套件。省略时[命令行入口](../../scripts/eval/run.mjs)默认运行收费基线。配置、隔离、评分和历史结果见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
