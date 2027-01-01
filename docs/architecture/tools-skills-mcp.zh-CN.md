# 工作区工具、技能、MCP 与安全护栏

[English](tools-skills-mcp.md) · [架构总览](README.zh-CN.md) · [架构决策记录](../adr/README.zh-CN.md)

[工具执行图](../diagrams/mico-tool-execution.zh-CN.html)展示从提议到结算的一次调用。[桌面策略](../../src/main/ai/session/agent-policy.ts)决定本次尝试可用的能力。[回合组装](../../packages/coding-agent/src/runtime/tools/tool-wiring.ts)结合活跃工具、会话状态、钩子及工作区服务。[ADR-006](../adr/006-side-effect-governance.zh-CN.md)说明执行授权归属。

**审批覆盖哪些操作？** 从具体操作查起。[嵌套调用](#runcode)使用调用者绑定的注册表。[MCP 请求](#mcp-目录与调用前重验)在派发时还会复核访问权限和目录有效性。核实副作用时，查找该调用的[开始记录与结算记录](storage-and-durability.zh-CN.md)。

[![哪些调用可以真正开始执行？](../diagrams/mico-tool-execution.zh-CN.svg)](../diagrams/mico-tool-execution.zh-CN.html)

快速跳转：[工作区工具与沙箱](#工作区工具与沙箱) · [技能发现、静态检查与信任分级](#技能发现静态检查与信任分级) · [MCP 目录与调用前重验](#mcp-目录与调用前重验) · [Lethal Trifecta 安全护栏](#lethal-trifecta-安全护栏)

## 工作区工具与沙箱

[`createWorkspaceTools`](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) 组装注册表，[`ToolRegistry`](../../packages/coding-agent/src/tools/core/registry.ts) 派发调用。工具的[输入模式](../../packages/coding-agent/src/tools/core/contract.ts)用于生成供应商 JSON Schema 并在运行时校验。未分类的调用默认独占执行，操作类型为未知。

[工具目录指南](../../packages/coding-agent/README.zh-CN.md#工具职责)按职责列出源码入口。调用的 `operation` 描述所需权限，调度器另用 `isConcurrencySafe` 判断能否并发。例如，`UpdateTaskGraph` 无需工作区写权限，但必须独占执行，让后续读取能看到更新后的任务图。

### 工具配置档、拦截器与可插拔操作后端

[批调度器](../../packages/coding-agent/src/tools/execution/batch.ts)捕获[输入快照](../../packages/coding-agent/src/tools/core/input-snapshot.ts)，将相邻且可安全并发的调用分组。钩子改写参数后，批量调用和嵌套调用都会重新判断能否并发。[先进先出的读写锁](../../packages/coding-agent/src/tools/execution/async-rw-lock.ts)默认允许最多六个并发读者，保持写入顺序，按提交顺序返回结果。派发异常会停止新任务并等待活跃调用结束，普通工具错误仍正常结算。

| `ToolProfile` | 绑定 `cwd` 时包含的内置工具 |
| --- | --- |
| `'minimal'` | `Read`、`Write`、`Edit`、`Bash` |
| `'read-only'` | `Read`、`Glob`、`Grep` |
| `'standard'` | `Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep` |
| `'full'` | `standard` 加上满足条件的编辑计划、结果读取、技能、记忆、折叠、MCP、任务工具、`RunCode` 和子代理编排。 |

`createWorkspaceTools` 默认使用 `full`。无头工厂 [createAgentSession](../../packages/coding-agent/src/create-agent-session.ts) 在调用方未指定 `tools.profile` 时选择 `minimal`。工厂先用 `includeTools` 筛选内置工具，再按名称合并自定义工具并应用 `excludeTools`。注册 `RunCode` 和编排工具前还要满足额外条件。受限回合可使用 `onlyBuiltInTools` 禁用自定义工具。没有工作区时仍可能提供已注入的记忆、技能与折叠工具。

- **`ToolInterceptors`**（[`execution/interceptors.ts`](../../packages/coding-agent/src/tools/execution/interceptors.ts)）：`beforeToolCall` 接收深度冻结的输入快照（`snapshotToolCall`），可返回 `'allow'`、`'ask'`、`'block'` 或 `'modify'`（可附带 `askReason`）；抛出异常或触发超时（`hookTimeoutMs`，默认 `10,000 ms`）时均失败关闭为 `'block'`。`afterToolCall` 可修订 `output`、`details` 或 `isError`。
- **扩展适配**：[`ExtensionRunner.toToolInterceptors`](../../packages/coding-agent/src/extensions/runner.ts) 将已注册的 `onToolCall` 与 `onToolResult` 处理器适配为 `ToolInterceptors` 并继承 `hookTimeoutMs`；仅在存在实际处理器时挂载对应钩子，避免只读扩展引入工具批处理串行化开销。
- **可插拔 `WorkspaceOperations`**（[`operations/types.ts`](../../packages/coding-agent/src/tools/operations/types.ts)）：调用方可按需替换 `read`、`write`、`edit`、`bash`、`search` 五类操作后端，以接入虚拟工作区、远程沙箱或确定性测试，而无需改动授权与参数校验逻辑。

### 沙箱与审批模式

[协议](../../packages/protocol/src/types/permissions.ts)将沙箱访问与审批拆为两个独立设置。[桌面默认值](../../packages/protocol/src/types/agent-defaults.ts)为 `workspace-write` 和 `ask`。[准入](../../packages/coding-agent/src/runtime/turn/admission.ts)优先处理宿主强制设置，再考虑请求和会话默认值。可请求的操作仍由工具配置决定。

- `sandboxMode` 指定文件系统访问范围。`read-only` 禁用普通编辑的自动批准，`workspace-write` 允许按策略修改工作区，`full-access` 绕过操作系统 Shell 沙箱并放开 Shell 网络访问。还应检查实际启用的后端。
- `approvalMode` 决定符合条件的调用如何继续。[确定性策略](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)在所有模式下都可放行普通读取。敏感、禁止或由钩子升级的请求另受检查。

| 审批模式 | 决策 |
| --- | --- |
| `plan` | 直接策略可放行只读命令，不使用分类器。 |
| `ask` | 未解决的调用交给用户判断，可单独允许安全命令。 |
| `auto` | 可放行非只读模式下的普通工作区写入、只读命令，以及满足[内核隔离条件](../../packages/coding-agent/src/governance/sandbox/sandbox-posture.ts)的验证命令。 |
| `turbo` | 在允许工作区写入且满足内核隔离条件时，还可放行普通命令（不含 Git 写入和远程 Git 命令）和符合条件的可写委派。 |
| `dont-ask` | 拒绝仍需人工批准的请求。 |

按执行顺序查看[策略求值器](../../packages/coding-agent/src/governance/authorization/evaluator.ts)。

1. 解析目标文件，阻止禁止读取的路径及配置为拦截的危险命令。钩子要求显式确认时，跳过自动批准、会话规则、持久授权及分类器。
2. 依次检查确定性策略、[会话规则](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts)和[持久授权](../../src/main/ai/session/stores/approval-grants-repo.ts)。两种授权与审批建议使用[同一套匹配规则](../../packages/coding-agent/src/governance/authorization/grants/matcher.ts)检查实际参数。Bash 前缀和文件路径按规范工作目录匹配。MCP 使用精确的服务器与工具组合及模式摘要。只有实际派发时才登记授权使用记录。
3. 符合条件的请求可交给[分类器](../../packages/coding-agent/src/governance/authorization/classifier/classifier.ts)。第一阶段可直接允许，第二阶段审核不确定的调用。拒绝时可向模型返回阻止结果。超时、无效结论或熔断时升级为人工审核。
4. [桌面审批](../../src/main/ai/session/approvals.ts)将回复绑定到请求窗口。运行时在审核后重新验证目标，重新检查改写的输入，并在本次尝试中记住拒绝决定。[授权账本](../../src/main/ai/session/authorization-ledger.ts)记录决策来源和授权 ID。[定时只读回合](../../src/main/ai/session/agent-policy.ts)强制使用 `read-only` 和 `dont-ask`，限制工具并禁用分类、代码模式与子代理。

### 路径保护与编辑

[路径解析器](../../packages/coding-agent/src/workspace/fs/path-policy.ts)同时检查字面路径和规范路径，涵盖尚不存在的文件，按更严格的等级处理。第 0 级包括 `.git`、`.agents` 及凭据等严格保护的路径，直接文件写入不能交给分类器批准（获批的纯 Git Shell 命令使用独立的受限 `.git` 授权，参见[操作系统沙箱中的受限 Git 写入](#操作系统沙箱中的受限-git-写入)）。第 1 级涵盖 `package.json`、`AGENTS.md`、`.github` 等清单和项目指导，可交给分类器，但不会通过普通编辑自动放行。第 2 级为普通路径。

- [文件变更队列](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts)按规范路径串行执行。[`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) 使用[内容追踪](../../packages/coding-agent/src/tools/filesystem/file-content-tracker.ts)检测冲突，支持多处替换，保留 BOM 和换行符，并检查源文件与最终文件大小。写入后的[语法诊断](../../packages/coding-agent/src/tools/filesystem/syntax-check.ts)仅供参考。
- [`PlanEdits`](../../packages/coding-agent/src/tools/filesystem/edit-plan/edit-plan-tools.ts) 预览改动并返回一次性计划哈希。多文件 `ApplyEditPlan` 的审批覆盖列出的全部目标，复用审批时，必须由同一条会话规则或同一份持久授权覆盖全部目标。否则按整组目标审核计划。[执行器](../../packages/coding-agent/src/tools/filesystem/edit-plan/applier.ts)按顺序锁定路径，写入前复核所有目标及其内容，再逐个写入文件。写入失败时，[回滚逻辑](../../packages/coding-agent/src/tools/filesystem/edit-plan/rollback.ts)尝试恢复已触及的文件。
- **文件活动追踪与作用域指引**：[`FileActivity`](../../packages/coding-agent/src/workspace/file-activity.ts) 在两次验证检查之间记录未验证的已修改文件，并在触及子目录或前端文件时按需排队子目录 `AGENTS.md` 与 `DESIGN.md` 设计指引以供尾部锁存注入。

### `Read`：锁文件噪音护栏与 29 扩展名 JumpTable 自动大纲

[`createReadTool`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) 按完整 UTF-8 行窗口读取文件（单次上限 `MAX_READ_LINES = 2,000` 行或 `MAX_READ_BYTES = 256 KiB`），并内置两道上下文降噪机制：

- **锁文件噪音护栏（`HIGH_NOISE_LOCKFILES`，共 8 类锁文件）**：`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`Cargo.lock`、`bun.lock`、`composer.lock`、`poetry.lock`、`Gemfile.lock`。若未提供显式 `limit` 或 `limit > 200`（`MAX_LOCKFILE_DIRECT_READ_LINES = 200`），将在读取磁盘前直接短路返回提示，引导模型改读清单文件（`package.json`、`Cargo.toml`、`composer.json`、`pyproject.toml`、`Gemfile`）、使用 `Grep` 或指定 `limit <= 200` 的窄窗口。
- **自动 JumpTable 符号大纲**：**仅当**同时省略 `offset` 与 `limit`、文件扩展名属于 `ALL_OUTLINE_EXTENSIONS`（[`workspace/outline/index.ts`](../../packages/coding-agent/src/workspace/outline/index.ts)）、窗口体积超过 `24 KiB`（`AUTO_OUTLINE_MIN_BYTES`）或超过 `500` 行（`AUTO_OUTLINE_MIN_LINES`，或 `hasMore`）且至少提取出一个符号时触发。视图原样保留前 `40` 行头部内容（`AUTO_OUTLINE_HEADER_LINES = 40`，同时受 `8 KiB` 上限约束以防单行压缩文件刷屏）及最多 `80` 个顶层符号（`AUTO_OUTLINE_MAX_SYMBOLS = 80`）的 `L<start>-L<end>` 行号跳转表。传入任意显式 `offset` 或 `limit` 都会完全跳过大纲模式，返回精确原文。

| 扩展名分组（`ALL_OUTLINE_EXTENSIONS`，共 29 种） | 数量 | 扩展名列表 |
| --- | --- | --- |
| 核心代码（`OUTLINE_EXTENSIONS`） | 11 | `.js`、`.jsx`、`.mjs`、`.cjs`、`.ts`、`.tsx`、`.mts`、`.cts`、`.py`、`.go`、`.rs` |
| 扩展代码（`EXTENDED_CODE_OUTLINE_EXTENSIONS`） | 7 | `.c`、`.h`、`.cpp`、`.hpp`、`.java`、`.swift`、`.sh` |
| 文档 / 标记 / 配置（`DOCUMENT_OUTLINE_EXTENSIONS`） | 11 | `.md`、`.mdx`、`.json`、`.yaml`、`.yml`、`.sql`、`.css`、`.scss`、`.html`、`.vue`、`.svelte` |

### Shell 执行

强制要求的沙箱不可用时，直接 Bash 调用和 RunCode 预检都会在请求审批前拒绝命令，执行器在启动前再次检查。使用网络白名单时，桌面端列表为空表示出站代理不允许访问任何目标。只有调用方省略列表时，SDK 才会使用内置开发域名。

[Shell 分类器](../../packages/coding-agent/src/governance/shell/analysis/verification.ts)区分只读、验证、普通与危险命令，[Git 分析器](../../packages/coding-agent/src/governance/shell/analysis/git.ts)进一步识别纯 Git 命令的写入范围与远程操作。[Shell 选择逻辑](../../packages/coding-agent/src/tools/operations/process/child.ts)在 Unix 上使用非登录 Shell，在 Windows 上优先查找 Git Bash，未找到时使用 `cmd.exe`。[进程适配器](../../packages/coding-agent/src/tools/operations/process/child.ts)默认清理敏感环境变量，并管理超时、取消与管道清理。

[沙箱解析器](../../packages/coding-agent/src/tools/operations/process/bash.ts)在后端设为 `auto` 时按可用性选择 macOS 的 [Seatbelt](../../packages/coding-agent/src/tools/operations/sandbox/seatbelt.ts)、Linux 的 [bubblewrap](../../packages/coding-agent/src/tools/operations/sandbox/bwrap.ts)，以及受支持 Windows 上的 [Microsoft MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts)。所请求的后端不可用时，`failClosed` 会阻止退回无沙箱执行。

Windows 的 `mxc` 需要原生 BaseContainer 和拒绝路径能力。自动选中 MXC 和显式指定 MXC 时，Bash 工具都通过 `cmd.exe` 执行，使用最小环境与独立临时目录，并禁止网络和回环通信。启用 MXC 期间，代理或不受限的网络设置都按断网处理。选中 MXC 后若启动失败，命令不会在宿主上重试。显式 `mxc` 在探测失败时也会阻止命令。若希望 `auto` 在没有可用后端时禁止无隔离回退，请开启 `failClosed`。

工作区能否写入取决于隔离模式。MXC 执行配置的禁读规则并保护项目根目录下的文件，下文列出了 Git 的受限访问范围。MXC 还会授予有限的 Windows 与工具安装目录读取权限。[原生测试](../../packages/coding-agent/src/tools/operations/sandbox/mxc.test.ts)在支持的系统上验证文件访问、回环、输出流、超时和取消。探测通过不能保证特定命令一定能启动。路径策略无法覆盖硬链接文件的所有别名。

**Settings → Permissions → Local environment → Tool installations → Detected tools** 列出每种工具的首选安装目录。展开 **Show other installations** 可查看其他版本。扫描只检查目录和文件，不会执行候选程序。切换目录会影响所有工作区之后启动的命令，工作区限制仍然生效。**Rescan** 重新检查磁盘上的安装。修改宿主环境变量后请重启 Mico。候选目录名结合目录状态校验最多缓存 60 秒。重新扫描会刷新缓存，执行前仍检查链接和访问限制。

审批模式与工具发现各自独立。在网络受限的内核沙箱中，Auto、Turbo 和开启常规检查的 Request 可自动批准精确的版本查询，如 `git --version`、`go version`、`node -v`、`python3 --version`、`rustc -V` 和 `cargo --version`。额外参数、重定向、路径和未知命令不会通过这条规则。显式阻止、强制审批和 Plan 限制继续生效。批准版本查询不会增加文件权限。

[macOS 工具发现](../../packages/coding-agent/src/tools/operations/toolchains/macos.ts)保留已有的自定义 PATH 顺序。Finder 只提供系统目录时，优先使用发现的工具安装。检查位置包括 Homebrew、NVM（按数字匹配默认版本）、fnm、Volta、pyenv、uv、Cargo 和 rustup。**Prefer** 把已检测到的整个 bin 目录提前，可能影响该目录下的其他工具。扫描不运行登录脚本，执行时排除指向工作区的工具目录。Seatbelt 默认禁止写入 Git 元数据（仅在 `workspace-write` 模式下对已批准的纯 Git 写入按范围放行），并关闭 Git 可选锁（`GIT_OPTIONAL_LOCKS=0`）和交互式凭据提示（`GIT_TERMINAL_PROMPT=0`）；Linux `bwrap` 与 Windows MXC 同样设置这两项 Git 环境变量。

[Windows 工具发现](../../packages/coding-agent/src/tools/operations/toolchains/windows.ts)会检查受支持的安装布局和 PATH 提示，包括 NVM、uv、Rust 的 `RUSTUP_TOOLCHAIN` 和多个 MSVC 工具链。**Allow and prefer** 将目录移到优先列表首位。MXC 为每个工具选择一个安装，其他候选版本不会因列出而获得挂载权限。通过 `node --version` 或 `python --version` 验证实际版本。运行工作区内程序时请使用显式路径，如 `.\build.cmd`。临时主目录和 Cargo 目录隔离宿主凭据和包缓存。离线构建需要能在沙箱内访问依赖。

在 **Settings → Permissions → Local environment → Tool installations → Windows tool folders** 中，最多可添加 12 个可信的本地安装目录。MXC 按列表顺序优先检查这些目录，再检查宿主环境提示和默认位置。所有工作区里的沙箱命令都能只读访问匹配的安装目录。请填写专用安装目录，避免选择含有私人文件的父目录。已阻止的路径和重定向的安装不会获得授权。

- Rust 支持 `RUSTUP_HOME`、手动指定的 rustup 主目录（如 `D:\Rust\.rustup`）或具体 MSVC 工具链根目录。主目录按本机架构查找 stable。沙箱检查 Cargo、rustc 和标准库，不导入 `.cargo\bin` 代理。用 `rustc --print sysroot` 检查实际选择。自定义链接环境可以添加含有 `bin\Hostx64\x64\link.exe` 的 MSVC 版本目录（ARM64 使用 `Hostarm64\arm64`）和含有 `Lib` 的 Windows SDK 根目录。
- 其他工具填写安装根目录，如包含 `cmd\git.exe` 的 Git 目录或包含 `bin\java.exe` 的 JDK 目录。MXC 也会检查 `GOROOT`、`JAVA_HOME`、`DOTNET_ROOT`、`VCToolsInstallDir` 和 `WindowsSdkDir`。环境变量仅用于发现工具。修改宿主环境后请重新启动 Mico。

**Read Git metadata** 默认关闭。`git status --short`、`git diff --cached` 等[独立查询](../../packages/coding-agent/src/tools/operations/process/cmd.ts)通过常规命令授权后，仅在本次调用中获得对工作区及其根目录下普通 `.git` 目录的只读权限。支持常用参数，`--` 后最多跟一个不含展开的相对路径。管道、重定向、指定历史版本、覆盖配置和其他程序都不能获得此权限。开启此设置会允许所有工作区的**任意** MXC 命令读取仓库配置和历史，其中可能包含凭据或旧版文件内容。此设置不授予写权限。

桌面端的[首轮摘要](../../packages/coding-agent/src/extensions/builtin/local-context-snapshot.ts)遵守拒读路径，拒读配置改变后会重新计算。它不在宿主执行 Git。SDK 仅在受信任仓库显式设置 `includeGitStatus: true` 且没有冲突的拒读限制时采集状态。此选项在回合沙箱外运行 Git。Windows 的 **Git → Review Git access** 可直接定位 MXC 元数据授权。**Changes** 面板使用独立的只读 Git 查询，最多同时请求四份文件差异。

RunCode 预检与直接调用共用模型审核逻辑。执行时仍重新核对权限。[合并验证](../../src/main/ai/session/agent-policy.ts)在自动或延迟合并前检查当前工具设置、项目 Hooks 和沙箱策略。验证阶段不能弹出新审批窗口，命令被阻止、需要单独确认或被判定为危险时，合并会回滚。

解析失败时，`unavailableBackend` 记录原始请求，`engine` 保持为 `none`。重建本地执行器时会保留这一差别，直接 Bash 和 `RunCode` 内嵌调用遵循相同规则。显式关闭后端或选择 `full-access` 仍会关闭隔离。

`turbo` 审批模式直接放行普通 Bash 命令需要实际启用的隔离后端、`workspace-write` 访问权限和 `deny` 或 `allowlist-proxy` 网络策略，且绝不自动放行 Git 写入或远程 Git 命令。代理模式下，[出站代理](../../packages/coding-agent/src/tools/operations/sandbox/egress-proxy.ts)按域名列表检查目标。仅有设置值无法证明操作系统隔离已生效。

[`Bash`](../../packages/coding-agent/src/tools/shell/bash-tool.ts) 内联输出上限为 256 KiB。接入观察存储时，溢出句柄最多可找回 512 KiB 捕获内容。超出上限时应缩小命令范围。

#### 操作系统沙箱中的受限 Git 写入

操作系统沙箱默认禁止写入 `.git`。MXC 仅在获得 Git 授权或开启全局读取设置时允许读取。与 `.git` 重叠的禁读规则优先生效，包括 `.git` 的父路径和子路径。只有在 `workspace-write` 模式下严格通过权限授权后（[`permission-policy.ts`](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)、[`evaluator.ts`](../../packages/coding-agent/src/governance/authorization/evaluator.ts)），[`ToolRegistry`](../../packages/coding-agent/src/tools/core/registry.ts) 才会向 [`bash.ts`](../../packages/coding-agent/src/tools/operations/process/bash.ts) 授予针对纯 Git 命令的 [`ToolExecutionGrant.gitWriteAccess`](../../packages/coding-agent/src/ports/tool-contract.ts)（`'metadata'` 或 `'config'`）。

| 范围（`gitWriteScope`） | 典型纯 Git 命令 | 操作系统沙箱写入放行范围（`workspace-write`） | 治理与复用策略 |
| --- | --- | --- | --- |
| `'none'`（默认） | 只读查询（`status`、`diff`、`log`、`stash list/show`、`worktree list`、`submodule status`、`notes list/show`、`check-ignore`、`count-objects`、`diff-index`、`diff-files`、`for-each-ref`、`show-ref`、`show-branch`、`whatchanged`、只读 `symbolic-ref`）、非 Git 或混合命令、路径覆盖（`-C`、`--git-dir`、`--work-tree`、`--bare`） | 所有后端均禁止写入 `.git`。MXC 的读取权限遵循上文规则。 | 安全只读查询（[`read-analyzer.ts`](../../packages/coding-agent/src/governance/shell/analysis/read.ts)）遵循常规只读策略；非纯 Git 或路径覆盖命令不会解锁 `.git`。 |
| `'metadata'` | 本地元数据写入（`git add`、`git commit`、`git stash push`、`git tag`、`git merge`、`git rebase`、`git cherry-pick`、`git revert`、`git restore`、`git rm`、`git mv`，以及组合命令 `git add && git commit`） | 仅放行仓库 Git 元数据写入（`.git/index`、`objects`、`refs`、`HEAD`、`logs`；在 Seatbelt 与 `bwrap` 中还通过 [`resolveWorkspaceGitTargets`](../../packages/coding-agent/src/tools/operations/sandbox/paths.ts) 放行链接工作树的 `gitdir`/`commondir`，同时保持工作区 `.git` 指针文件只读）。**`.git/hooks`（及子模块 `modules/**/hooks`）、`.git/config`、`.git/config.lock`、`.git/config.worktree`、`.git/info/attributes`、`.env*`、`.husky`、宿主凭据和工作区外路径仍由内核锁定不可写。** | 绝不在 `turbo` 下静默自动批准。具备内核隔离时，可在 `auto`/`turbo` 下交给自动分类器审核。非破坏性命令（`git add`、`git commit`，含单引号字面量 heredoc 提交信息）支持按 `bash_prefix` 创建会话或工作区授权（[`session-rules.ts`](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts)）。 |
| `'config'` | 修改配置或仓库结构的命令（`git config`、`git remote`、`git init`、`git clone`、`git checkout -b`、`git switch -c`、`git branch -m/-d`、`git submodule`、`git worktree`、`git push -u`、`git sparse-checkout`） | 在元数据范围之外额外放行 `.git/config`，并允许在空工作区以 `GIT_TEMPLATE_DIR=''` 执行 `git init`（避免复制默认钩子模板）。**`.git/hooks` 与其余所有第 0 级保护路径仍由内核锁定不可写。** | **硬性底线（Hardline Floor）**：绝不在 `turbo` 下自动批准，排除自动分类器审核，且不允许创建或复用 `bash_prefix` 会话/持久授权；必须逐次人工审批。 |

- **确定性分析与失败关闭边界**：[`analyzeGitCommandAccess`](../../packages/coding-agent/src/governance/shell/analysis/git.ts) 仅接受纯 Git 命令、纯 Git 组合链、可选的下游只读管道过滤器，以及单引号字面量 heredoc 消息写法（`git commit -m "$(cat <<'EOF'...EOF)"`、`git commit -F - <<'EOF'...EOF`）。包含任意命令执行参数（`rebase -x/--exec`、`bisect run`、`submodule foreach`、`--ext-diff`、`--textconv`、`--output`）、未加单引号的 heredoc、常规 Shell 展开、不安全的内联 `-c` 配置或混合非 Git 写入时，均失败关闭为 `writeScope: 'none'`。[`danger-analyzer.ts`](../../packages/coding-agent/src/governance/shell/analysis/danger.ts) 将劫持执行的 `git config` 写入（`core.hooksPath`、`core.sshCommand`、`core.fsmonitor`、`credential.helper`、`alias.*=!...`）、Git 传输层 RCE 参数（`--upload-pack`、`--receive-pack`、`--exec`）及批量递归 `git rm`（`.`、`*`、`..`、`.git`）标为 `dangerous`。
- **远程 Git 命令**：标记为 `isRemote: true` 的命令（`push`、`pull`、`fetch`、`clone`、`ls-remote`、`send-email` 及会修改状态的 `submodule`）始终触发硬性底线（逐次人工审批、禁止 `turbo` 自动批准、禁止自动分类器与 `bash_prefix` 复用），并继续受当前沙箱网络策略（`deny` 或 `allowlist-proxy`；MXC 为完全断网）与宿主凭据隔离（`~/.ssh`、Keychain 及清理后的环境变量）约束。
- **Windows MXC** 每次执行命令时都会重新检查工作区根目录。`git init` 获批完成后，可分别执行 `git status`、`git add <file>` 和 `git diff --cached`。初始化授权随进程结束而失效。元数据写权限允许读取 `.git/config`、`.git/config.worktree` 和 `.git/info/attributes`，这些文件仍不可写。获单次 Git 授权的命令也可读取根目录的 `.gitattributes`。元数据写入时仍禁止访问钩子和 `config.lock`。Windows 上混合命令链、管道和重定向无法获得 Git 写权限。
- **平台与子代理工作树限制**。[Seatbelt](../../packages/coding-agent/src/tools/operations/sandbox/seatbelt.ts)、[bubblewrap](../../packages/coding-agent/src/tools/operations/sandbox/bwrap.ts) 与 [MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts) 统一设置 `GIT_OPTIONAL_LOCKS=0` 与 `GIT_TERMINAL_PROMPT=0`。MXC 从不跟随链接工作树指针或目录联接。[隔离工作树子代理](../../packages/coding-agent/src/agents/isolation/worktree-pool/sandbox.ts)会移除 `gitInspection` 和 `gitWriteAccess` 两种授权。在 Windows 上，子代理的 Git 元数据也会列入禁读路径。

### `ReadToolResult`：四种检索模式

[`createReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) 通过 24 位十六进制 `handle`（`/^[a-f0-9]{24}$/`）或跨观测 `query`，按需回读溢出保存的 Bash/MCP 输出、截断的工具结果、归档的编辑参数及持久化会话观测：

| 模式 | 参数 | 限制与行为 |
| --- | --- | --- |
| 关键词检索 | `query`（可选 `handle`、`limit`） | 在会话观测中执行 FTS5（CAS 持久化后端）或内存检索，上限 `MAX_SEARCH_LIMIT = 20` 条命中。 |
| 正则按行过滤 | `handle` + `regex`（可选 `limit`） | 最多返回 `MAX_REGEX_MATCHES = 50` 条匹配，单行截断至 `512` 字符，总输出上限 `MAX_REGEX_OUTPUT_CHARS = 16,384` 字符。 |
| 按行切片 | `handle` + `lineStart`/`lineEnd`（可选 `limit`） | 从 1 开始的闭区间行窗口（默认 `100` 行），单次跨度上限 `MAX_LINE_SPAN = 400` 行。 |
| UTF-16 分页与字面查找 | `handle` + `offset`/`limit`/`find` | 代理对安全（`splitsPair`）分页，每页上限 `MAX_PAGE_CHARS = 4,096` 字符，返回 `{ offset, text, nextOffset }`。 |

### RunCode

[![父代理和子代理分别绑定工具注册表，嵌套调用受各自权限限制](../diagrams/mico-nested.zh-CN.svg)](../diagrams/mico-nested.zh-CN.html)

[`RunCode`](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts) 在基于[工作线程宿主](../../packages/code-mode/src/sandbox/worker-host.ts)和[缓存 SDK 目录](../../packages/code-mode/src/sandbox/sdk-catalog-cache.ts)的[预热 QuickJS-WASM 工作线程池](../../packages/code-mode/src/sandbox/worker-pool.ts)中执行 JavaScript 或可擦除类型的 TypeScript。每次运行分配全新隔离的 QuickJS 运行时与上下文，同时在正常结束和审批暂停重放间复用已编译的 WASM 模块。[代码模式配置](../../packages/protocol/src/types/code-mode.ts)影响模型看到的工具。内置执行器需要工作区、完整工具配置，且筛选条件允许注册 `RunCode`。

父代理和子代理共用运行时的 [createCodeModeBinding](../../packages/coding-agent/src/tools/code-mode/binding.ts)，分别使用自己的工具注册表检查嵌套调用、处理审批并筛选 MCP 工具。如果无法为子代理绑定预检和执行能力，[子代理派发器](../../packages/coding-agent/src/agents/orchestration/execution/child-dispatch.ts)会移除 `RunCode`，防止沿用父代理的权限。

- `off` 不挂载执行器。默认的 `hybrid` 同时提供执行器及符合条件的工具。使用 `code-only` 且执行器已注册时，外层只可出现 `RunCode`、`ReadToolResult` 和 `FoldContext`。
- 在混合模式下，单次调用只返回少量结果时优先直接使用工具。过滤大结果、汇总多份数据或串联相互依赖的调用时使用程序。[嵌套执行器](../../packages/coding-agent/src/tools/execution/nested-runner.ts)逐次检查权限，禁止递归调用 `RunCode`。[编辑计划](../../packages/coding-agent/src/tools/filesystem/edit-plan/edit-plan-tools.ts)将规划与提交改动分开。
- [SDK 生成器](../../packages/code-mode/src/sandbox/sdk-generator.ts)在筛选和分页前分配可调用的路径。使用 `await searchTools('read', { page: true, readOnly: true })` 分页查找只读工具，默认每页最多五条。结果含 `results`、`total` 和可选的 `nextOffset`。按原筛选条件将其作为 `offset` 继续查询，每页上限 50 条。省略 `page: true` 时仍返回数组。把命中项的 `path` 传给 `describe()` 可区分重名工具。需要全部声明时再使用 `api()`。
- [重放执行器](../../packages/code-mode/src/sandbox/replay-runner.ts)在等待审批前释放工作线程。宿主主动唤醒等待 RPC 的线程，保留强制终止兜底。重放按请求顺序校验参数，按原始结算顺序交付结果。请求不匹配或重放轮数耗尽时停止执行。`store` 缓冲变更只在成功完成后提交，已经发生的工具操作独立结算。
- 内联结果上限 16 KiB。单独返回的对象或数组超限时，仍返回合法 JSON，包含 `truncated`、`originalBytes`、`preview` 和 `hint`。观察存储接收完整结果后还会提供 `handle`，可用 `ReadToolResult` 读取。包含控制台输出或附加提示时沿用文本处理方式。参见[桌面存储](storage-and-durability.zh-CN.md#会话日志与工具账本)。

### 子代理编排

协调器只允许所属会话控制子代理、读取结果和检查工作树。子代理的历史、事件、文件租约与工作树统一用 `runId` 标识，续派时沿用同一个值。启用协作时，每次分派都有独立的 `assignmentId`，避免迟到的答复误投给下一项任务。

每项任务分别取父代理、角色、批次和单项任务中最严格的访问与审批设置。恢复运行时还会应用之前保存的限制，并持久化收紧后的模式。[审批请求](../../packages/protocol/src/types/permissions.ts)通过 `subagentRunId` 标识来源运行，并附带角色。用户可允许当前子代理在本次分派中复用匹配的审批，包括 `RunCode` 内部调用。该授权不会授予父代理、同级代理或续派的任务。子代理工具与嵌套委派共用调度器，钩子改写后的命令仍可要求批次串行执行。

[编排工具](../../packages/coding-agent/src/agents/orchestration/tools.ts)需要工作区、已启用的协调器或供应商，并满足深度和工具筛选要求。桌面研究设置与[角色配置](../../packages/protocol/src/types/subagent.ts)决定可用角色。子注册表只能在父级工具和权限范围内缩小能力。桌面默认最多八个活跃子代理，最大深度为二。内置角色不能继续委派。

任务结束即释放并发名额。可选的[轮次预算](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts)统一统计批量、嵌套与 Code Mode 的启动和续跑。向运行中的子代理发送引导不占启动次数。上报 token 或连续失败次数达到配置上限后停止新派发。[运行器](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts)在下一次模型请求前保存每组完整工具调用与返回。

在 **Settings → Agents** 中，未保存偏好的新聊天默认开启 **Automatic delegation**。已保存的关闭设置继续生效。交互式子代理通常在返回报告时结束，父代理负责核对整合后的结果。较长的任务可能消耗更多 token。托管任务恢复时，按宿主当前策略重新计算步数、工具调用次数和活动时间上限，调高限额也会生效。已保存的访问和审批限制仍然有效。累计步数包括之前的尝试和最后一步无工具报告。

**Worker limits** 可分别限制每轮启动次数、Coder 的步数与工具调用次数、只读角色的步数与工具调用次数以及活动时间。四个开关默认关闭。关闭开关会保留已保存的数值。开启后，每轮启动和恢复合计可设为 1–500 次。两个步数开关共用已保存的步数限制（默认 24 步，最多 200 步），并应用各角色的工具调用上限。Coder 最多调用 64 次工具。内置只读角色最多 12 步（Planner 为 10 步）。活动时间默认 600 秒，最多可调至 14,400 秒，内置只读角色最多 300 秒。等待审批或父代理答复时暂停计时。自动报告仍独立限制为最多 2 个子代理、5 步、120 秒。

[任务图](../../packages/protocol/src/types/task-graph.ts)用 `readyNodeIds` 展示计划就绪项，用 [`autoDispatchableNodeIds`](../../packages/coding-agent/src/tools/tasks/task-graph-tool.ts) 展示无人值守候选项。验收条件、范围、尝试或依赖变化时，相关下游旧证据失效。宿主没有可信的节点凭证验证器时，只有无前置条件的待办可进入无人值守候选。交互分派仍由主代理决定，更新任务图本身不会启动工作者。

恢复任务时，先读[任务交接](context-and-memory.zh-CN.md#planfence-任务交接)了解目标与阻塞项，再用 `ReadTaskGraph` 确认当前分支的节点状态、依赖与验证证据。`RecordTaskProgress` 仅更新交接记录。修改节点时，需向 `UpdateTaskGraph` 提供刚读取的图版本。

#### 启动和等待一批任务

`SpawnAgent` 并行运行 `agents` 中的任务，通常一次返回整批结果。各项分别指定角色、任务和可选的 `ownedPaths`。[输入模式](../../packages/protocol/src/schemas/subagent.ts)也接受单个 `task`。父代理有独立工作可做时可设置 `background: true`。仅当用户明确要求提前返回时，才在后台请求中加上 `detached: true`。桌面聊天管理步数和时长限额。程序化调用时可显式指定限额。

让每个 coder 负责一项改动，使用项目已有命令做针对性验证。即使父代理在等待，前台并行任务仍可能争用构建目录。遇到冲突时协调构建顺序。性能对比由父代理使用同一套基准程序和输入统一执行。各子代理只清理自己创建的临时文件。

在下面的批次中，verifier 能在 explorer 结束调查之前接收其发现。

```json
{
  "agents": [
    { "key": "logs", "role": "explorer", "task": "Find the failing CI assertion." },
    { "key": "tests", "role": "verifier", "task": "Check the failure against the tests.", "shareFrom": ["logs"] }
  ]
}
```

为每个发送者设置批内唯一的 `key`，在接收者的 `shareFrom` 中列出各发送者一次。自引用或未知的键无法通过校验。接收者在自己的权限范围内核对证据。需要独立审查时，省略 `shareFrom`。如果必须先完成上游任务才能启动下一项，请用任务图中的 `dependsOn`。共享一条发现无法满足验收条件。

部分成员建档失败时，`runs` 按请求顺序保留已注册的成员。`launchErrors` 通过 `agents` 中从零开始的索引标出未启动的任务。只重试这些任务。仍在运行的成员可用其 `runId` 调用 `WaitAgents` 等待。整批准入被拒或全部建档失败时，工具仍会报错。

在桌面托管聊天中，`WaitAgents({})` 等待本回合关联的全部后台子代理。用 `runIds` 指定子代理，或用 `mode: "any"` 等待首个结果。其他子代理的阻塞问题或用户纠正意见可以中断等待。继续前先检查 `messages`、`completed` 和 `pending`。父代理也可以结束本步，让运行时自动等待。在 `code-only` 模式下，用返回的运行 ID 在 `RunCode` 内调用 `agents.wait`，再把收到的消息返回给父代理。`StopAgent` 默认中止运行，也可用 `mode: "wrap_up"` 请求最后一次禁用工具的报告。

#### 共享发现与处理决策

桌面交互聊天启用[协作](../../packages/coding-agent/src/agents/orchestration/communication/worker-communication.ts)，[无头会话](../../packages/coding-agent/README.zh-CN.md#代码执行与子代理)默认关闭协作。关闭协作时，可使用 `MessageParent` 的子代理能发送 `kind: "note"`，父代理可回复时还能发送 `kind: "blocked"`。使用其他消息类型或实时共享发现需要启用协作。

实时共享要求参与者均为直属子代理，角色允许使用 `MessageParent`，父代理具备 `SendAgent` 以及 `SpawnAgent`、`WaitAgents` 中至少一个，且未配置 `onAfterDelegate` 审查钩子。前台分叉保留父代理缓存的工具声明，省略 `MessageParent`。需共享发现时，可用隔离上下文或符合条件的后台批次。

请求决定需要支持交互的父代理。[回合运行时](../../packages/coding-agent/src/runtime/step/preparer.ts)会检查能否直接使用编排工具，以及执行限制是否阻止自动投递。独立后台任务不能暂停等待回答。嵌套协调器只能控制直属子任务。

| `MessageParent.kind` | 适用场景 |
| --- | --- |
| `note` | 汇报普通进展，无需唤醒父代理。这是默认类型。 |
| `finding` | 向父代理和指定的同级代理共享证据。可在 `references` 中注明来源位置。普通发现留待下一步，答复父代理请求的发现可唤醒父代理。 |
| `coordinate` | 提醒父代理关注影响计划的变化，同时继续工作。 |
| `question` | 请求决定，同时继续独立工作。 |
| `blocked` | 当前工具交互完成后暂停。将已有问题升级为阻塞时，保留原问题文本并将问题的 `messageId` 作为 `replyTo`。即使父代理此前已读该问题，也可再次唤醒。 |

[回合邮箱](../../packages/coding-agent/src/agents/orchestration/communication/worker-mailbox.ts)为每个子代理单独保留一个未决问题，另可分别保存最多 4 条静默更新和 4 条可唤醒父代理的更新。每条消息限 1,024 个字符。队列满时，新消息可以替换普通进展。若工具提示队列已满，请将剩余发现写入最终报告。

定向共享发现时，`sharedWith` 列出已将证据加入队列的子代理，`undelivered` 记录未能接收的数量。首次投递要求当前步骤允许调用工具且输入预算充足。预算允许时，后续步骤和最终报告仍可使用最近的八条发现，每条只确认一次。接收方本次分派结束时清除这些上下文并取消订阅，续派不会恢复同级证据。

调用 `SendAgent` 时传入子代理的 `runId`，有 `assignmentId` 时带上最新的值。按希望子代理执行的操作指定 `intent`。

- `inform` 补充资料，`steer` 调整方向。两者都不会解答未决问题。
- `ask` 提出具体要求。子代理发送发现并把请求的 `messageId` 作为 `replyTo` 即可答复。设置 `followUp: true` 可要求在指定条件满足时汇报。答复只结束这项跟进。
- `reply` 回答问题，将问题的 `messageId` 作为 `replyTo`。重复或过期答复不能解除其他等待。处于 `waiting_parent` 的子代理保留并发名额，暂停活动计时。
- `resume` 在结算后发起新任务。如果父代理结束时仍未解决阻塞问题，或等待达到两分钟，子代理成功收尾后以 `needs_decision` 状态释放并发名额，关联的任务节点标为 `blocked`。宿主可设置 `decisionTimeoutMs` 调整这段时间，设为零可关闭计时。明确决定后，可在同一分支使用兼容的配置，按当前策略从已保存的历史恢复。新分派获得独立 ID。参见[存储与恢复](storage-and-durability.zh-CN.md#会话日志与工具账本)。

#### 准入与工作区隔离

[启动规划器](../../packages/coding-agent/src/agents/orchestration/planning/launch-planner.ts)接受两种 `contextMode` 取值。`isolated` 不带入父级对话历史，`fork` 请求共享前缀。[工作区规划](../../packages/coding-agent/src/agents/orchestration/planning/workspace-plan.ts)独立决定 `isolationMode`。例如，使用独立对话上下文的 coder 仍可直接编辑共享项目。文件租约约束 `Write` 和 `Edit`。合并工作树前，[补丁检查](../../packages/coding-agent/src/agents/isolation/patch-transaction/security-gate.ts)还会核对实际变更，包括通过 Shell 命令写入的文件。

异步审查结束后，协调器再次检查取消信号、回合配额和共享并发槽位，再统一预留整批任务。ID 冲突时释放本批已取得的槽位。若有工作者建档失败，只退还失败成员的配额。关停时停止准入，先等待建档中的工作者完成注册或退出，再等待已注册的工作者结束。

[协调器](../../packages/coding-agent/src/agents/orchestration/coordinator.ts)记录请求和实际采用的上下文模式。复用热前缀需要兼容模型、允许共享且具备可用上下文。若 fork 继承了成功的工作区工具结果且具备检查工具，任务说明会要求子代理使用已授权的工具独立核验所分派的目标，并说明受阻的检查。仅需汇总的任务可注明继承结论的来源。提示追加在共享前缀之后，不增加权限。任一限额用到 80%，或只剩一步或一次工具调用时，[预算追踪](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts)会在每个仍可使用工具的步骤刷新剩余额度。提醒不会写入保存的历史。达到活动时间上限或收到明确的收尾请求后，系统会阻止启动新调用，包括队列中的调用和 `RunCode` 内部调用。子代理可在剩余宽限时间内完成已经开始的调用并提交一次无工具报告。

父代理需要检查每个已结算任务的 `state`，包括 `WaitAgents.completed` 中的条目。`partial_budget` 表示工作尚未完成，`error` 会标明触发的限额或明确的收尾请求。[子代理工具调度器](../../packages/coding-agent/src/agents/orchestration/execution/child-dispatch.ts)分别记录每项任务成功执行的文件编辑，并提醒有 Bash 工具的子代理进行验证。若最后一次编辑后未观察到成功的[可识别验证命令](../../packages/coding-agent/src/governance/shell/index.ts)，中断详情会指出这一缺口。命令成功本身无法证明测试覆盖范围。应尊重明确的停止要求。对仍获授权的未完工作，先核对当前文件，再由父代理补验或通过 `SendAgent` 续派给原子代理。

只读角色包括 explorer、planner、verifier 和 adversary。如果子代理实际可用的工具仍允许写入，指定 `isolationMode: "shared-readonly"` 会阻止启动。可写的 coder 通常直接编辑共享工作区。给并发写入者指定互不重叠的 `ownedPaths`，为各自的范围获取文件租约。启用工作树池后，写入范围冲突的任务可转入隔离工作树，等待手动审查。

显式指定 `isolationMode: "worktree"` 需要 `ownedPaths`。对可写子代理，`mergePolicy: "manual"` 也会启用工作树。任务级合并策略可以覆盖角色的默认设置。[工作树中的子代理](../../packages/coding-agent/src/agents/orchestration/execution/worktree-runner.ts)通过[补丁事务](../../packages/coding-agent/src/agents/isolation/patch-transaction/)自动合并。手动合并时，已完成修改的任务停留在 `waiting_merge` 等待[审查](../../packages/coding-agent/src/agents/orchestration/state/worktree-review.ts)。

在工作树中执行的子代理以 `needs_decision`、`partial_budget` 或 `timeout` 结算时，通过路径与授权检查的修改会保留在工作树中，等待手动审查。[工作树池](../../packages/coding-agent/src/agents/isolation/worktree-pool/pool.ts)将工作树标为 `ready_for_merge`，运行记录仍显示中断状态。若有待决问题，必须先明确决定并续派，之后仍需手动合并。请在退出应用前审查、续跑或丢弃这些修改。退出时会释放活动工作树，保存的对话记录无法还原工作树。

当前工作树路径必须与工作者记录一致。处理决策时拒绝对同一工作树发起另一次合并、丢弃或可写续跑。丢弃决定须先落库再删除文件。重启后仅凭保存的运行记录无法授权合并或丢弃。

两种合并方式都保留回滚快照直至验证和运行状态写入完成。手动合并若无法保存决定，系统会恢复父工作区并保留补丁。自动合并若未通过退出审核、在保存前检测到取消或无法保存运行状态，系统会恢复父工作区并释放工作树。

## 技能发现、静态检查与信任分级

技能遵循 Agent Skills 规范，跨 [`knowledge/skills/roots.ts`](../../packages/coding-agent/src/knowledge/skills/roots.ts) 与 [`knowledge/skills/snapshot.ts`](../../packages/coding-agent/src/knowledge/skills/snapshot.ts) 定义的 12 个兼容根目录按精确覆盖优先级发现：

| 层级 | 优先级 | Source ID | 目录 |
| --- | --- | --- | --- |
| 项目级（`cwd`） | 1–6 | `project-agents`、`project-claude`、`project-gemini`、`project-cursor`、`project-github`、`project-skills` | `.agents/skills`、`.claude/skills`、`.gemini/skills`、`.cursor/skills`、`.github/skills`、`skills` |
| 用户级（`userHome`） | 7–12 | `user-agents`、`user-claude`、`user-config-agents`、`user-codex`、`user-cursor`、`user-gemini` | `~/.agents/skills`、`~/.claude/skills`、`~/.config/agents/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/skills` |

### 目录优先级与文件校验

[发现流程](../../packages/coding-agent/src/knowledge/skills/discovery.ts)检查路径归属、合并重复文件，并可向目录集合内额外下探一层。[快照](../../packages/coding-agent/src/knowledge/skills/snapshot.ts)先确定同名条目的优先项，再应用偏好。禁用优先项不会激活被遮蔽的副本。[文档头](../../packages/coding-agent/src/knowledge/skills/document.ts)描述适用性和调用方式。`allowed-tools` 不授予权限。

[文件状态缓存](../../packages/coding-agent/src/knowledge/skills/cache.ts)复用未变文件的解析结果。[文件读取](../../packages/coding-agent/src/knowledge/skills/files.ts)复核身份及路径归属。指令上限为 256 KiB，相对资源上限为 48 KiB。[桌面技能管理器](../../src/main/ai/workspace/skill-manager.ts)为目录视图按需加载正文并同步 [SQLite 索引](../../src/main/data/catalog/skills-index.ts)。设置内的编辑与[导入](../../src/main/ai/workspace/skill-importer.ts)也经过该管理器。

### 静态 Linter 与冲突检测（`knowledge/skills/lint.ts`）

[`lintSkillDocument`](../../packages/coding-agent/src/knowledge/skills/lint.ts) 检查 6 条静态质量规则：

| 规则 | 严重级别 | 触发条件 |
| --- | --- | --- |
| `name-matches-folder` | `warning` | Frontmatter `name` 与所在目录名不一致。 |
| `desc-max-length` | `error` / `warning` | `rawDescriptionLength > 1,024` 报 `error`；`> 512`（`RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH`）报 `warning`。 |
| `desc-has-use-when` | `warning` | 缺少 `when-to-use` 且 `description` 中不含显式适用触发条件。 |
| `desc-has-negative-trigger` | `warning` | 缺少负面触发子句（`Do not use for...`）、`when-not-to-use` 或 `excludes`。 |
| `body-max-lines` | `error` | `bodyLines > 500`（`MAX_SKILL_BODY_LINES = 500`）。 |
| `excessive-verification` | `warning` | 包含 `>= 4` 条强制重复验证指令，或在验证/检查清单标题下有 `>= 6` 条清单项。 |

**TF-IDF 余弦冲突检测（`detectSkillCollisions` / `checkSkillCollisionAgainstCatalog`）**：先剥离负面触发子句（`splitNegativeClauses(description).positive`），避免 `"Do not use for X, use sibling-Y"` 与 `sibling-Y` 发生误报冲突；随后基于 `name + positiveDesc + whenToUse` 构建 TF-IDF 向量，标记余弦相似度 `>= 0.45`（`DEFAULT_SKILL_COLLISION_THRESHOLD`）的同伴技能。

### 静态信任分级器（`knowledge/skills/trust.ts`）

[`gradeSkillTrust`](../../packages/coding-agent/src/knowledge/skills/trust.ts) 先检测原始文本中的零宽/双向控制字符（`U+200B–200F`、`U+202A–202E`、`U+2066–2069`），再对 NFKC 归一化文本运行 8 条规则，输出 4 个信任等级：

| 等级 | 命中规则 | 执行策略 |
| --- | --- | --- |
| `REJECT` | `prompt-injection`（隐藏零宽/双向控制字符或提示词覆盖指令）、`download-and-exec`（`curl\|sh`、`iex(irm ...)`）、`secret-exfiltration`（将 `env`/私钥/`.env` 管道传给网络命令）、`shell-persistence`（修改 `.bashrc`/`.zshrc`/`authorized_keys`/`crontab`/`LaunchAgents`/`systemd`） | 发现阶段**自动置 `disableModelInvocation = true`** 并生成诊断；同时拦截 `SaveSkill`。 |
| `UNSAFE` | `destructive-shell`（`rm -rf /`、`chmod 777`、`mkfs`、`dd if=/dev/zero`）、`opaque-exec`（`base64 -d \| sh`、`eval "$(curl ...)"`） | 在设置页与 `SearchSkills` 分面中标记。 |
| `CAUTION` | `external-network`（`curl`/`wget`/`ncat`）、`secret-reference`（`~/.ssh/id_`、`~/.aws/credentials`、API 密钥环境变量） | 在设置页与 `SearchSkills` 分面中标记。 |
| `SAFE` | 未命中任何风险规则 | 默认安全等级。 |

### 技能发现与保存

- [提示词选择](../../packages/coding-agent/src/context/prompt/skill-discovery.ts)使用[目录构建器](../../packages/coding-agent/src/knowledge/skills/catalog-builder.ts)生成不超过 4 KiB 的完整或分组目录。当完整目录超限且没有项目技能或项目技能也超限时，保留 1 KiB 精简目录。最多三条排序建议另有 2 KiB 预算。
- [技能工具](../../packages/coding-agent/src/tools/knowledge/skill-tools.ts)按范围、领域和信任等级搜索。手动调用允许访问指定技能的资源。设置 `disableModelInvocation` 的技能不进入自动发现。
- [`SaveSkill`](../../packages/coding-agent/src/tools/knowledge/save-skill.ts) 需要启用建议且存在[已验证的工作区改动](../../packages/coding-agent/src/runtime/tools/save-skill-tracker.ts)。审批前检查知识安全、信任等级、静态错误与冲突。获批后以独占创建方式写入 `.agents/skills/learned-<name>/SKILL.md` 并设置 `disable-model-invocation: true`。

## MCP 目录与调用前重验

[![为什么已批准的操作仍会被阻止？](../diagrams/mico-mcp.zh-CN.svg)](../diagrams/mico-mcp.zh-CN.html)

[`McpServers`](../../src/main/ai/mcp/servers.ts) 管理已审核的服务器设置。[提供给模型的工具](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts)分开处理本地目录搜索与外部调用。参见 [MCP 配置](session-runtime.zh-CN.md#mcp)。

### 规模、限制与存储

| 参数 | 限制 / 取值 | 源码位置 |
| --- | --- | --- |
| 最大已保存服务器数（`MAX_MCP_SERVERS`） | `64` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 跨服务器最大已勾选工具总数（`MAX_MCP_ALLOWED_TOOLS`） | `2,048` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 单服务器目录最大工具数（`MAX_MCP_CATALOG_TOOLS`） | `512` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 最大分页页数（`MAX_CATALOG_PAGES`） | `64` | [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) |
| 单服务器序列化目录上限（`MAX_CATALOG_BYTES`） | `2 MiB` | [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) |
| `mcp-servers.json` 存储上限（`MAX_STORAGE_BYTES`） | `16 MiB`（`mode: 0o600`） | [`catalog.ts`](../../src/main/ai/mcp/catalog.ts) |
| SQLite 镜像（`catalog.db`） | `mcp_servers`、`mcp_tools`、`mcp_tools_fts` | [`catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts) |
| 单服务器 `timeoutMs` | `5,000 ms – 120,000 ms`（默认 `30,000 ms`） | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |

### 从发现到调用

1. [传输层](../../src/main/ai/mcp/connection.ts)使用 stdio 或 Streamable HTTP。已存储的旧协议模式跳过首个 `server/discover` 探测。其他情况先探测现代模式，连接打开前遇到旧协议响应时可回退。[端点校验](../../src/shared/ipc/schemas/mcp.ts)仅允许 HTTPS 或本机回环 HTTP，并限制可执行文件名及参数。凭据绑定在内存中解析。
2. [发现流程](../../src/main/ai/mcp/revalidation.ts)排除不支持的[输入模式](../../src/main/ai/mcp/tool-input.ts)和无效的[参数请求头](../../src/main/ai/mcp/parameter-headers.ts)。只有已启用服务器中获准的工具进入回合快照。`SearchMcpTools` 在本地搜索此快照。
3. `CallMcpTool` 在授权前校验目标和参数，派发时再次检查。精确的会话规则或符合条件的分类器决策可以授权调用。钩子要求确认时不能走这两条路径。可选的[注解检查](../../packages/coding-agent/src/tools/mcp/annotation-gate.ts)可以限制为只读或非破坏性工具，无需更改工具定义。
4. [连接池](../../src/main/ai/mcp/pool.ts)按服务器串行调用，固定修订号和目标，空闲五分钟后过期。只有非破坏性调用在已打开且未标记目录变更的连接上可跳过实时读取。目录 ID、服务器名及版本必须匹配，且距上次验证时间须小于配置的 TTL（默认 60 秒）。 每次刷新都会替换与已保存定义一致的工具集合。仅集合内的工具可以复用验证结果。分页期间或派发前收到目录变更通知会终止本次调用。
5. 其余情况均需[重新验证](../../src/main/ai/mcp/revalidation.ts)服务身份和规范化工具定义。检测到变化会停止派发并要求重新审核。复用连接在准备阶段遇到可重连错误时可重试一次。派发后连接池不会自动重试。参见 [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla)。

### 搜索与结果限制

服务摘要先为完整服务名、读写计数和省略提示预留空间，剩余字节再分给工具名示例。[桌面连接](../../src/main/ai/mcp/connection.ts)先遮盖已绑定的凭据值和能识别的敏感信息，再将成功响应的文本预览限制在 64 KiB 内、错误详情限制在 1,536 字节内（含省略号）。[脱敏器](../../packages/coding-agent/src/governance/security/secret-redactor.ts)合并重叠匹配区间，单个视图内的绑定值匹配超过 4,096 次时遮盖整个视图。短凭据可能误遮普通文本。主进程以 `[REDACTED_SECRET]` 标记替换位置，`redactedSecrets` 只统计工具层新增的替换。

在 `RunCode` 中，MCP 方法返回对象。宿主可将最多 1 MiB 的脱敏 JSON 单独保留在 `data` 中，服务同时提供文本和结构化数据时也会保留。JSON 的 null 是有效值，需检查 `data` 属性是否存在。`isTruncated` 表示内联文本是否被截断。

- [`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp/catalog.ts) 按服务器、命名空间和工具注解筛选并排序。目录超过 16 个工具或模式总量超过 12 KiB 时，多项匹配默认暂缓返回 `inputSchema`，显示 `requiredParams` 和 `schemaBytes`。此类目录的排序查询默认每页五项，显式请求 `includeSchema: true` 时同样适用。按原筛选条件将 `nextOffset` 作为 `offset` 继续查询，也可指定 `limit`。浏览、精确查找和内联模式的小目录仅保留 32 KiB 字节上限。[`buildL0McpServerMap`](../../packages/coding-agent/src/tools/mcp/server-map.ts) 为前缀提供 1,536 字节的能力摘要。
- [`CallMcpTool`](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) 接受最多 16 KiB 的参数。并发调度要求同时具备只读和幂等注解。[结果处理器](../../packages/coding-agent/src/tools/mcp/presenter.ts)先脱敏，再按需提取 JSON 字段并清理空值，最后限制为 12 KiB 内联结果。溢出句柄指向留存的脱敏文本。[错误](../../packages/protocol/src/types/mcp.ts)含类别、重试提示、建议操作及有界详情。重试提示仅供参考，再次调用前应检查是否已有部分操作生效。

## Lethal Trifecta 安全护栏

[回合适配器](../../packages/coding-agent/src/runtime/guards/taint-trifecta.ts)追踪当前回合、敏感等级及不可信输入。[策略](../../packages/coding-agent/src/governance/information-flow/taint-gate.ts)区分普通工作区源码与敏感凭据、已脱敏的秘密及记忆搜索结果。

- 开放世界 MCP 结果和入站网络命令可能引入不可信数据。不可信上下文禁止通过 `RememberMemory` 写入 `hard_guardrail`。
- 会话与 RunCode 重放共用[信息流策略](../../packages/coding-agent/src/governance/information-flow/ifc-sink-policy.ts)。私有数据与不可信输入同时存在时，即使只读的开放世界 MCP 请求也可能需要确认。如果操作系统后端没有实际限制网络，两条路径都会审核出站 Shell 命令。由于查询参数可能携带私有数据，重放还会审核入站请求。
- 压缩保留污点。新的人类用户回合可以清除上回合的不可信输入标志和普通工作区敏感等级，同时保留敏感秘密分类。[宿主账本](../../src/main/ai/session/authorization-ledger.ts)持久化敏感等级和回合元数据。
