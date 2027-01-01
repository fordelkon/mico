# 端到端测试指南

[English](README.md) · [测试原则](../../docs/testing.zh-CN.md) · [CI 与发布](../../docs/ci.zh-CN.md)

## 运行

本地回归请明确选择 **`electron`** 项目，避免触发付费请求。安装依赖 `pnpm install` 后在仓库根目录执行。

```sh
pnpm build
pnpm test:e2e --project=electron
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts
pnpm test:e2e --project=electron --debug
pnpm exec playwright show-report
```

源码改动后需要重新构建。[全局初始化](global-setup.ts)要求 `out/main/index.js` 已存在，打包应用测试也一样。初始化会读取根目录的 `.env`，进程环境变量优先。**不指定项目的 `pnpm test:e2e` 会运行所有已注册项目，包含已启用的付费检查。**

[Playwright](../../playwright.config.ts) 使用单个工作进程，因为 Electron 测试共享前台焦点。测试默认超时 60 秒，本地不重试，CI 最多重试两次。[Electron 测试夹具](fixtures/electron.fixture.ts)为每个测试创建临时工作区、用户主目录（Windows 为 `USERPROFILE`，其他平台为 `HOME`）和 `MICO_USER_DATA_DIR`。重新启动会复用存储。调用 `app.relaunch()` 后重新读取 `app.window` 和 `app.electronApp`，初始夹具别名仍指向旧实例。即使测试失败，清理阶段也会关闭 Electron 并移除临时目录。

## 打包应用冒烟测试

[Release](../../.github/workflows/release.yml) 在发布前测试解包后的应用。[打包冒烟测试](specs/packaged-smoke.spec.ts)检查 `app.isPackaged`、ASAR 地址、通过设置页配置 Provider、内置 Grep 以及重启后的 SQLite 持久化。Windows 还会打开和关闭 ConPTY 终端。当宿主支持原生 MXC 与拒绝路径时，单独检查打包应用能否检测到 MXC，以及隔离命令能否被阻止读取受保护的样本。macOS 夹具为临时签名的构建使用模拟钥匙串。安装器执行和系统对下载文件的放行行为尚未验证。

在 Playwright 读取配置**之前**，在启动进程的环境中设置 `MICO_E2E_EXECUTABLE_PATH`，此时才会注册 `packaged-smoke`。缺少二进制文件会导致启动失败。先运行 `pnpm build`，再按平台选择以下命令。

**Windows x64，PowerShell**

```powershell
pnpm exec electron-builder --win --x64 --dir --publish never
$previousPath = $env:MICO_E2E_EXECUTABLE_PATH
try {
  $env:MICO_E2E_EXECUTABLE_PATH = (Resolve-Path 'dist/win-unpacked/Mico.exe').Path
  pnpm test:e2e --project=packaged-smoke
} finally {
  $env:MICO_E2E_EXECUTABLE_PATH = $previousPath
}
```

**macOS arm64**

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --mac --arm64 --dir --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false
MICO_E2E_EXECUTABLE_PATH="$PWD/dist/mac-arm64/Mico.app/Contents/MacOS/Mico" pnpm test:e2e --project=packaged-smoke
```

## 覆盖范围与职责

[源码测试](specs/)通过回环服务验证真实的适配器、IPC、工具、文件和 SQLite。

| 测试文件 | 场景 |
| --- | --- |
| [app-launch](specs/app-launch.spec.ts)、[architecture-owners](specs/architecture-owners.spec.ts) | 启动时最大化、平台、未暴露通用 Electron 桥、输入框就绪及原生退出时保存草稿 |
| [model-settings](specs/model-settings.spec.ts)、[conversation-navigation](specs/conversation-navigation.spec.ts) | 模型限制、思考深度、深色主题、设置搜索、快捷键、项目选择和草稿隔离 |
| [chat](specs/chat.spec.ts)、[markdown](specs/markdown.spec.ts) | 上下文报告、滚动、代码块、停止、重试、重启、脚注与列表换行 |
| [composer-editing](specs/composer-editing.spec.ts)、[composer-paste](specs/composer-paste.spec.ts) | 技能补全、输入法、原生撤销、粘贴标记、还原窗口与调整尺寸后的镜像对齐、展开复制与发送 |
| [follow-ups](specs/follow-ups.spec.ts)、[steering](specs/steering.spec.ts) | 顺序、导航、停止、恢复、纠偏回执与待审批操作 |
| [mcp](specs/mcp.spec.ts)、[permissions](specs/permissions.spec.ts) | 发现、选择性启用、参数检查、拒绝、停止、会话规则、编辑命令与模型审批 |
| [tools](specs/tools.spec.ts) | 审批后提取技能、发现警告、文件编辑、命令输出与滚动 |
| [sessions](specs/sessions.spec.ts)、[persistence](specs/persistence.spec.ts) | 研究目标、分支隔离、重命名、删除、完整回复和意外结束的流 |
| [compaction](specs/compaction.spec.ts)、[memory](specs/memory.spec.ts) | 摘要取消、回退、重启后检查点与已批准记忆的原始消息 |

### 代理测试的覆盖边界

[代理活动场景](specs/agent-activity.spec.ts)通过本地服务商驱动两个 `SpawnAgent` 工作者，检查运行中与失败状态同时可见、键盘展开报告和查看详情，以及重启后在较窄的深色窗口中恢复调查结果和交接记录。串联两次读取的 `RunCode` 程序在恢复后只能在输出日志中显示筛选后的内容。这些断言覆盖对话视图。[Agents 面板](../../src/renderer/components/chat/workspace-dock/agents-tab.test.tsx)、[权限选择器](../../src/renderer/components/chat/composer/composer-permission-selector.test.tsx)和 [Code Mode 轨迹](../../src/renderer/components/chat/conversation/tools/code-mode-trace.test.tsx)分别验证局部交互。[IPC 测试](../../src/main/ipc/register.test.ts)单独验证订阅处理。

## 编写场景

- 使用[本地 Provider 夹具](fixtures/local-provider.fixture.ts)。默认调用 [`seedLocalProvider`](utils/provider.ts)，通过公共预加载 API 配置并重新加载应用。测试设置页本身时设置 `test.use({ providerSetup: 'ui' })`。禁止通过 IPC 注入回答或工具结果。
- 发送前先[排入模拟响应](utils/local-provider.ts)。显式释放暂停的流。`close()` 直接断开连接，`finish()` 发送结束标记。停止时等待 HTTP 关闭，测试取消重试时观察到 Retry-After 截止时间之后。
- [聊天辅助函数](utils/chat.ts)等待最终回答、复制操作、停止按钮隐藏与输入框可编辑。通过可访问控件和具名区域定位。使用插槽和测试 ID 区分消息正文、推理和工具。
- 同时核对工作区文件内容与用户可见结果。仅在操作系统边界模拟[目录选择器](utils/workspace.ts)。使用合成剪贴板事件保留用户剪贴板。将证据附在报告中。
- 技能发现与路径限制参见[快照测试](../../packages/coding-agent/src/knowledge/skills/snapshot.test.ts)，设置视图参见[设置测试](../../src/renderer/components/settings/skills/skills-settings.test.tsx)。Electron 场景负责验证跨进程调用。

## 失败证据

除真实 Provider 项目外，夹具在每次启动时记录上下文跟踪。测试通过后删除跟踪。失败时可附上跟踪、遮蔽密码的截图、渲染端错误和子进程标准错误输出。没有视频或完整断言历史。本地 Provider 记录到无效或意外请求时，会附上 `local-provider-errors.txt`。

禁止跟踪付费测试。通过 [Provider 辅助函数](utils/provider.ts)在原生输入框写入 API 密钥，截图时遮蔽密码字段，对诊断信息中的凭证脱敏。不得将密钥写入日志、断言或标题。

## 真实 Provider 检查

**这些请求会消耗 Provider 额度。** 仅为当前命令启用开关。通过环境变量或参照[示例](../../.env.example)在 Git 已忽略的 `.env` 中设置 `MICO_E2E_API_KEY`。所有协议共用一个密钥。仅配置准备测试的服务。[未配置的协议](utils/real-provider.ts)会跳过。

| 协议 | 服务地址 | 模型 |
| --- | --- | --- |
| OpenAI 兼容 | `MICO_E2E_OPENAI_BASE_URL` | `MICO_E2E_OPENAI_MODEL` |
| Anthropic 兼容 | `MICO_E2E_ANTHROPIC_BASE_URL` | `MICO_E2E_ANTHROPIC_MODEL` |

[聊天冒烟测试](specs/real-provider.spec.ts)检查是否收到非空且完整的回复。以下命令仅选择 OpenAI 兼容聊天场景。测试另一端点时将 `openai` 替换为 `anthropic`。

```sh
MICO_E2E_REAL_PROVIDER=1 pnpm test:e2e --project=real-provider --grep "through the openai endpoint" --retries=0
```

```powershell
$previousOptIn = $env:MICO_E2E_REAL_PROVIDER
try {
  $env:MICO_E2E_REAL_PROVIDER = '1'
  pnpm test:e2e --project=real-provider --grep "through the openai endpoint" --retries=0
} finally {
  $env:MICO_E2E_REAL_PROVIDER = $previousOptIn
}
```

在线记忆生命周期测试需要**同时开启两个开关**。每次只测试一种协议并禁用重试。

```sh
MICO_E2E_REAL_PROVIDER=1 MICO_E2E_REAL_MEMORY=1 pnpm test:e2e --project=real-provider --grep "online memory via openai" --timeout=240000 --retries=0 --output=test-results/memory-live-openai
```

测试在批准合成的项目偏好之前检查作用域、键和原文。随后重启、验证召回、查看原始消息、编辑记录、切换项目并验证遗忘。读取轮次禁用工具。精确答案匹配可验证指定写入与自动召回，无法证明自发学习。`online-memory-results.json` 仅包含协议、模型、耗时和汇总用量，不含提示词、答案或凭证。

手动触发的 [Provider checks 工作流](../../.github/workflows/provider-checks.yml)可能访问所有配置好的端点。其协议选择只影响可选的在线上下文评测。
