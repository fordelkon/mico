# Agent 工作指南

[English](agent-guide.md)

## 验证

在仓库根目录执行 [pnpm 脚本](../package.json)。

- 改动代码后依次运行 `pnpm lint`（包含修复与格式化）、`pnpm typecheck`、`pnpm test:lint`（只检查）和 `pnpm test`。
- 改动构建、Vite、electron-vite 配置或依赖时，加跑 `pnpm build`。
- 复查自动修复范围，保留无关改动。报告失败、未验证项及其原因。必需检查仍未解决时，不得宣称全部完成。
- 精简输出时保留失败细节和验证证据，必要时以普通详细度重跑。

## 工作方法

1. 从[任务索引](../AGENTS.md#task-context)选择相关指引。阅读目标目录及父级目录已有的 README。[根目录说明](../README.zh-CN.md)按需读取安装或开发章节。实现任务只需阅读一种语言。
2. 从调用方追踪到负责模块及测试。发生冲突时查当前源码、清单与工作流。跨包工作使用[架构索引](architecture/README.zh-CN.md)。只有图表任务才需要读取图源或生成的 HTML。
3. 修复负责模块及直接依赖，仅移除本次改动淘汰的代码。能机械判定的重复问题用可执行检查约束。仅在工具无法表达约束时添加指令。
4. 对照需求检查差异。验证行为并报告假设、证据与未完成项。

## 文档与上下文

检查相对链接、标题锚点、代码路径和双语对应关系。图源变化时按[重建流程](diagrams/archify/optimization-prompts.zh-CN.md)生成图表。修改上下文路由后执行[钩子检查](agent-context-loading.zh-CN.md#验证)，区分子进程验证和客户端实际注入。

## 开发

安装与启动见[快速开始](../README.zh-CN.md#快速开始)，额外测试的触发条件见 [CI 与发布](ci.zh-CN.md)。
