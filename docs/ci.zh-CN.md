# CI 与发布流程

[English](ci.md) · [本地验证](agent-guide.zh-CN.md#验证) · [Electron 测试](../tests/e2e/README.zh-CN.md)

## 工作流职责

| 工作流 | 触发方式 | 权限与费用 |
| --- | --- | --- |
| [CI](../.github/workflows/ci.yml) | 拉取请求、推送到 `main`、合并队列、手动触发，以及传入 `ref` 和 `skip_e2e` 的复用调用 | `contents: read`。使用离线检查与回环服务进行 Electron 测试，无付费 Provider 调用。 |
| [Release](../.github/workflows/release.yml) | 推送 `v*` 标签或指定已有标签手动触发 | 验证和构建只读。仅 `publish` 在 `release` 环境中获得写权限。 |
| [Provider checks](../.github/workflows/provider-checks.yml) | 仅手动触发 | `contents: read`，使用 `e2e` 环境的凭证。**调用可能产生费用。** |

[工作区初始化](../.github/actions/setup-workspace/action.yml)安装 pnpm，按 [`.nvmrc`](../.nvmrc) 选择 Node 并执行 `pnpm install --frozen-lockfile`。启动或打包 Electron 的任务设置 `electron: 'true'`，缓存并检查运行时二进制文件。[`build:bundle`](../package.json) 只打包应用。CI 另有独立任务执行类型检查。

[Electron 构建配置](../electron.vite.config.ts)在主进程之外声明了单独的 [Code Mode 工作线程入口](../packages/coding-agent/src/governance/sandbox/code-mode/worker-entry.ts)。打包时需保留外部 QuickJS 运行时。Grep 冒烟场景未覆盖此工作线程。

复用的 CI 保持只读，以便 Release 在相同权限下调用。需要更高权限或特殊触发权限的任务放入独立工作流。同一拉取请求或 `main` 上的新 CI 运行会取消旧运行。Release 按标签串行执行，不取消进行中的任务。

## 变更范围与必需检查

[范围选择器](../.github/actions/select-scope/action.yml)优先对比拉取请求合并提交与其第一个父提交，必要时回退到基准提交比较。推送使用变更前后的提交。所有改动路径的检查范围取并集。 重命名同时检查原路径与新路径。

| 变更路径 | 选中的检查 |
| --- | --- |
| 仅 `docs/**`、规则匹配的 README、`CONTRIBUTING.md` 或许可证 | 范围选择与汇总门禁 |
| `AGENTS.md`、`CLAUDE.md`、`.agents/**`、`.claude/**` | **Formal & offline evals** 中的 Harness 静态检查 |
| `.github/workflows/**` 或 `.github/actions/**` | 工作流检查与所有代码检查 |
| 其他 `.github/**` 元数据 | 仅工作流检查 |
| 根目录或包的清单、`pnpm-lock.yaml`、`pnpm-workspace.yaml` | 代码检查，拉取请求和合并队列另做依赖评审 |
| 其他文件，包括测试与静态检查脚本 | 代码检查 |

合并队列或缺少可靠差异时选择全部范围。依赖评审仍只针对拉取请求与合并队列。复用调用传入非空 `ref` 时只选代码和 Harness。Release 传入已解析的提交并设置 `skip_e2e: true`，其构建矩阵直接运行源码端到端回归。

在分支保护和合并队列规则中要求 **CI** 汇总任务通过。该任务先检查 Scope 是否成功，再核对每项任务是否符合预期的 `success` 或 `skipped`。摘要会列出范围标志、预期与实际结果。重命名或删除任务后需另行更新仓库规则。

## 应用内部验证

- **Workflow checks** 先核验固定版本 `actionlint` 压缩包的校验和，再检查工作流。**Dependency review** 对高危及以上问题报错。[Dependabot](../.github/dependabot.yml) 每周检查 npm 和 GitHub Actions，npm 更新有三天冷却期。
- **Lint & format** 执行 `pnpm format:check` 和 `pnpm test:lint`。**Typecheck** 执行 `pnpm typecheck`。
- **Tests** 有五个覆盖率任务，分别为应用、agent-core、coding-agent、UI 和 providers。[根 Vitest 配置](../vitest.config.mts)已将 protocol 和 eval 纳入应用任务。本地 `pnpm test:coverage` 还会为这两个包生成独立报告。详见[覆盖率门禁](testing.zh-CN.md#覆盖率门禁)。UI 任务还会使用 Chromium 测试 Storybook。
- **Formal & offline evals** 执行 `harness-lint`。若涉及代码改动，还会运行 [TLA+ 验证](architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)、`subsystem-offline` 与 `negative-control`。某个子系统探针失败后，其余探针与负控仍会运行。`eval-out/subsystem-offline.json` 记录各项状态和已完成探针的指标，包括评分校准、会话历史与 Code Mode 回放。[汇总](../scripts/eval/subsystem-offline.mjs)区分失败（`FAIL`）与未运行（`NOT_RUN`），两者都会阻止 CI 通过。CLI 与 CI 还要求 `eval-out/negative-control.json` 的负控选择非空，每个选中场景恰好通过一次。
- **E2E** 在选中代码检查且未跳过端到端测试时，在 `windows-latest` 与 `macos-latest` 上打包应用并运行 `pnpm test:e2e --project=electron`。CI 对覆盖率报告、已有评测报告及 UI 或 Electron 失败证据保留七天。

### 手动 Provider 检查

在 `e2e` 环境中将 `MICO_E2E_API_KEY` 配为密钥，并在变量中设置至少一组完整的服务地址和模型。参见[凭证与隔离](../tests/e2e/README.zh-CN.md#真实-provider-检查)。工作流先检查配置，再在指定的 Windows 或 macOS 运行器上执行 `real-provider`。

**所有已配置的协议都可能触发付费聊天检查。** `include_memory` 另启在线记忆生命周期测试。`protocol` 只筛选可选的 `run_context_live` 评测。默认值 `both` 要求两组服务地址和模型都已配置。启用后，可用报告上传为 `context-live-results`。CI 重试可能重复产生费用。

## 发布前提

配置仓库的 `release` 环境，允许版本标签。如果设置了审批人，仅最终发布任务需要审批。该任务使用 `GITHUB_TOKEN`，权限为 `contents: write`、`actions: read`、`id-token: write` 和 `attestations: write`。此工作流无需个人访问令牌或签名证书。

[发布配置](../electron-builder.release.cjs)继承[基础构建配置](../electron-builder.yml)，要求 `GITHUB_REPOSITORY` 使用 `owner/repo` 格式。Windows 构建不签名。macOS 使用临时签名，关闭强化运行时与公证。下载文件可能触发 SmartScreen 或 Gatekeeper。冒烟测试直接运行打包应用，尚未验证安装器执行和系统对下载文件的放行行为。

[Windows 应用包](../electron-builder.yml)将目标架构的 Microsoft MXC 二进制文件放在 `resources/mxc/bin/<arch>`。[打包钩子](../scripts/prune-native-prebuilds.cjs)检查运行时及解包的同架构 Koffi 扩展。文件齐全后仍需探测宿主支持情况，并按请求策略判断能否执行。

## 发布版本

先通过 `pnpm release beta --dry-run` 离线预览目标版本。[发布脚本](../scripts/release.mjs)在预览模式只读取根版本，不检查仓库也不写入。

**省略 `--dry-run` 会开始发布。** 正式发布需完成 GitHub CLI 身份验证，确保 `main` 工作区干净、与 `origin/main` 同步，只有一个 GitHub 推送地址，并拥有推送分支和标签的权限。

| `pnpm release` 的参数 | 目标 |
| --- | --- |
| `1.2.3-beta.1` 或 `v1.2.3` | 指定规范版本，也允许降级。不能包含构建元数据。 |
| `beta` | 开始 beta 或递增当前 beta |
| `patch` | 递增补丁版本或将预发布转为稳定版 |
| `minor` 或 `major` | 对应的语义化版本递增 |

脚本检查标签在本地和远端均未使用，且工作流已启用。若版本变化则提交根版本，之后创建附注标签、原子推送分支与标签，并跟踪匹配的 Release 运行。脚本核验已发布标签、预发布状态及 EXE、DMG 与 ZIP 文件。

1. **Validate version** 解析标签指向的提交，并校验该提交中的包版本。**Validate** 针对这个提交复用 CI。
2. **Build** 先执行源码回归，再在 `windows-latest` 打包 Windows x64 NSIS，在 `macos-15` 打包 macOS arm64 DMG/ZIP。通过 `codesign --verify --deep --strict` 验证 macOS 签名后运行[打包应用冒烟测试](../tests/e2e/README.zh-CN.md#打包应用冒烟测试)。发布产物保留 14 天。失败证据及已有冒烟日志保留七天。
3. **Publish** 再次核对标签，下载本次运行的产物，拒绝空集合或文件名冲突，生成 `SHA256SUMS.txt` 并签发构建来源证明。工作流使用[自动生成的说明](../.github/release.yml)创建草稿，或继续面向同一提交的现有草稿。预发布不会取代最新稳定版。
4. 发布后核验元数据、每个待发布文件的名称、大小和下载可达性。先发送 HEAD，HTTP 405 时回退到范围请求。摘要中的 SHA-256 根据待发布文件计算。可达性检查未校验下载内容的实际字节。

若推送失败，重试前检查本地提交与标签。若推送后监控或验证失败，先查看 `gh run list --workflow release.yml` 与 `gh release view <tag>`，版本可能已经公开。已有标签尚未发布时，可使用 `gh workflow run release.yml --ref <tag> -f tag=<tag>` 手动触发。
