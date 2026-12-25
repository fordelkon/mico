# 工作区工具、技能、MCP 与安全护栏

[English](tools-skills-mcp.md) · [架构总览](README.zh-CN.md) · [架构决策记录](../adr/README.md)

Mico 将模型提议与宿主执行权限严格分离（[ADR-006](../adr/006-side-effect-governance.md)）。每个内置工作区工具、技能目录条目与外部 MCP 服务器在读取敏感文件、修改工作区、启动子进程或跨越网络边界之前，都必须经过确定性策略闸门。可结合[工具执行图](../diagrams/mico-tool-execution.zh-CN.html)（[SVG](../diagrams/mico-tool-execution.zh-CN.svg)）对照阅读。

快速跳转：[工作区工具与沙箱](#工作区工具与沙箱) · [技能发现、静态检查与信任分级](#技能发现静态检查与信任分级) · [MCP 目录与调用前重验](#mcp-目录与调用前重验) · [Lethal Trifecta 安全护栏](#lethal-trifecta-安全护栏)

## 工作区工具与沙箱

内置工作区能力由 [`createWorkspaceTools`](../../packages/coding-agent/src/tools/workspace-tools.ts) 组合，并经由 [`ToolRegistry`](../../packages/coding-agent/src/tools/registry.ts) 分派执行。每个工具都通过 [`defineAgentTool`](../../packages/coding-agent/src/tools/contract.ts) 声明单一的 `z.strictObject` Schema，同时驱动服务商 JSON Schema 投影与运行时参数校验，并遵循失败关闭默认值（`isConcurrencySafe: () => false`，`operation: () => ({ kind: 'unknown' })`）。

### 工具配置档、拦截器与可插拔操作后端

[批调度器](../../packages/coding-agent/src/tools/execution/batch.ts)对同一批中相邻且可安全并行的调用最多同时执行 6 个。拦截器改写参数后，调度器会重新检查并行条件。需要独占执行的调用会等待之前的调用结束。空出的并发名额由后续调用补上。取消或派发异常会阻止继续派发，已启动的调用仍会收尾。普通工具错误作为结果返回，回放时按提交顺序排列。

| `ToolProfile` | 绑定 `cwd` 时包含的内置工具 |
| --- | --- |
| `'minimal'` | `Read`、`Write`、`Edit`、`Bash` |
| `'read-only'` | `Read`、`Glob`、`Grep` |
| `'standard'` | `Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep` |
| `'full'` | 全部 `'standard'` 工具外加 `RunToolProgram`，并按条件挂载 `ReadToolResult`、`DelegateResearch`、`ReadTaskProgress`/`RecordTaskProgress`、`SearchMcpTools`/`CallMcpTool`、`FoldContext`、`SearchSkills`/`LoadSkill`/`ReadSkillResource` 与 `SearchMemory`/`RememberMemory`/`ForgetMemory` |

`createWorkspaceTools` 默认使用 `'full'`（无头入口 [`createHarnessTools`](../../packages/coding-agent/src/harness/active-tools.ts) 默认使用 `'minimal'`）。调用方还可通过 `includeTools`（或 [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/context.ts) 中的 `onlyBuiltInTools: []`）、`excludeTools` 与 `customTools` 进一步裁剪或扩展工具集。

- **`ToolInterceptors`**（[`execution/interceptors.ts`](../../packages/coding-agent/src/tools/execution/interceptors.ts)）：`beforeToolCall` 接收深度冻结的输入快照（`snapshotToolCall`），可返回 `'allow'`、`'ask'`、`'block'` 或 `'modify'`（可附带 `askReason`）；抛出异常或触发超时（`hookTimeoutMs`，默认 `10,000 ms`）时均失败关闭为 `'block'`。`afterToolCall` 可修订 `output`、`details` 或 `isError`。
- **扩展适配**：[`ExtensionRunner.toToolInterceptors`](../../packages/coding-agent/src/extensions/runner.ts) 将已注册的 `onToolCall` 与 `onToolResult` 处理器适配为 `ToolInterceptors` 并继承 `hookTimeoutMs`；仅在存在实际处理器时挂载对应钩子，避免只读扩展引入工具批处理串行化开销。
- **可插拔 `WorkspaceOperations`**（[`operations/types.ts`](../../packages/coding-agent/src/tools/operations/types.ts)）：调用方可按需替换 `read`、`write`、`edit`、`bash`、`search` 五类操作后端，以接入虚拟工作区、远程沙箱或确定性测试，而无需改动授权与参数校验逻辑。

### 路径约束、同路径串行化、`Edit` 与受保护路径

本地 `Edit`、`HashlineEdit` 和[事务编辑计划](../../packages/coding-agent/src/tools/code-mode-edit-plan.ts)要求文件为有效 UTF-8，原文件和最终内容各自最多 1 MiB。读取时保留 BOM，若文件长度变化则停止编辑。批量替换会预先检查重复文本的总大小，写入前再计入恢复后的换行符和 BOM。

- **规范路径约束与审批后重验**：[`resolveWorkspacePath`](../../packages/coding-agent/src/tools/path-policy.ts) 同时校验词法路径与规范路径（`realpath`）必须位于工作区根目录下。当 `allowMissing: true` 时，`resolveMissingPath` 沿悬空符号链接最多追踪 `40` 跳，并迭代解析 `..`（`MAX_DOT_DOT_ITERATIONS = 128`），避免跨符号链接提前词法归一化。[`authorizeTool`](../../packages/coding-agent/src/tools/permissions.ts) 在每次审批等待结束后调用 `target.revalidate()`（`Read` 与 `SaveSkill` 在 I/O 前亦执行重验），若等待期间规范目标发生变化则立即中止。
- **同路径写入串行化**：[`withFileMutationQueue`](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts) 对指向同一规范路径的并发修改按序排队（在 macOS 与 Windows 上忽略大小写，并追踪悬空符号链接最多 `40` 跳），同时允许不同文件的修改并发执行。
- **支持模糊回退的 `Edit`**：[`createEditTool`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) 支持单块或原子多块替换（`additional_edits` 最多 `19` 个附加块；`MAX_WRITE_BYTES = 1 MiB`），保留 UTF-8 BOM（`\uFEFF`）与换行符（`\r\n` / `\n`）；先尝试精确匹配，再回退到保守的 NFKC / 智能引号 / Unicode 破折号 / Unicode 空格 / 行尾空白模糊匹配（[`edit-diff.ts`](../../packages/coding-agent/src/tools/filesystem/edit-diff.ts)），生成带窗口的统一 diff，并对 `.json`、`.js`/`.mjs`/`.cjs`（`node --check`）与 `.ts`/`.mts`/`.cts`（`stripTypeScriptTypes` + `vm.Script`）执行失败开放的 `1,500 ms` 写后语法诊断（[`syntax-check.ts`](../../packages/coding-agent/src/tools/filesystem/syntax-check.ts)）。
- **受保护路径与审批策略**：[`isProtectedPath`](../../packages/coding-agent/src/tools/path-policy.ts) 对路径段做 NFKC 归一化、剥离 Windows NTFS 备用数据流 `:...` 后缀与尾随点/空格，并保护以下目标：
  - 受保护目录：`.git`、`.mico`、`.claude`、`.vscode`、`.husky`、`.github`、`.cursor`、`.codex`、`.pi`、`.agents`、`.gemini`、`.devcontainer`、`.idea`、`.direnv`。
  - 全部 6 个项目级技能根目录（`PROJECT_SKILL_ROOTS`）。
  - 受保护文件：`AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`、`DESIGN.md`、构建/钩子/包管理/Shell 配置文件（`package.json`、`pnpm-workspace.yaml`、`Makefile`、`GNUmakefile`、`Justfile`、`pyproject.toml`、`setup.py`、`setup.cfg`、`conftest.py`、`Cargo.toml`、`.cargo/config.toml`、`.pre-commit-config.yaml`、`.npmrc`、`.yarnrc`、`.yarnrc.yml`、`.yarnrc.*`、`.gitmodules`、`.gitattributes`、`.gitconfig`、`.env`、`.env.*`、`.envrc` 及各类 Shell 启动脚本）。
  - 在 [`canAutoApprove`](../../packages/coding-agent/src/tools/permission-policy.ts) 下，无论处于 `'default'` 还是 `'acceptEdits'` 权限模式，写入受保护路径都**必须**经由人工显式审批。开启 `protectSensitiveReads` 后，读取 `.env`、`.env.*`、`.npmrc`、`.yarnrc*`、`.netrc`、`.pypirc` 同样需要审批。[`rememberDenials`](../../packages/coding-agent/src/tools/permissions.ts) 会在同一次回合尝试内记住被拒绝的 `(toolName, input)`。
- **文件活动追踪与作用域指引**：[`FileActivity`](../../packages/coding-agent/src/workspace/file-activity.ts) 在两次验证检查之间记录未验证的已修改文件，并在触及子目录或前端文件时按需排队子目录 `AGENTS.md` 与 `DESIGN.md` 设计指引以供尾部锁存注入。

### `Read`：锁文件噪音护栏与 29 扩展名 JumpTable 自动大纲

[`createReadTool`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) 按完整 UTF-8 行窗口读取文件（单次上限 `MAX_READ_LINES = 2,000` 行或 `MAX_READ_BYTES = 256 KiB`），并内置两道上下文降噪机制：

- **锁文件噪音护栏（`HIGH_NOISE_LOCKFILES`，共 8 类锁文件）**：`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`Cargo.lock`、`bun.lock`、`composer.lock`、`poetry.lock`、`Gemfile.lock`。若未提供显式 `limit` 或 `limit > 200`（`MAX_LOCKFILE_DIRECT_READ_LINES = 200`），将在读取磁盘前直接短路返回提示，引导模型改读清单文件（`package.json`、`Cargo.toml`、`composer.json`、`pyproject.toml`、`Gemfile`）、使用 `Grep` 或指定 `limit <= 200` 的窄窗口。
- **自动 JumpTable 符号大纲**：**仅当**同时省略 `offset` 与 `limit`、文件扩展名属于 `ALL_OUTLINE_EXTENSIONS`（[`workspace/symbol-outline.ts`](../../packages/coding-agent/src/workspace/symbol-outline.ts)）、窗口体积超过 `24 KiB`（`AUTO_OUTLINE_MIN_BYTES`）或超过 `500` 行（`AUTO_OUTLINE_MIN_LINES`，或 `hasMore`）且至少提取出一个符号时触发。视图原样保留前 `40` 行头部内容（`AUTO_OUTLINE_HEADER_LINES = 40`，同时受 `8 KiB` 上限约束以防单行压缩文件刷屏）及最多 `80` 个顶层符号（`AUTO_OUTLINE_MAX_SYMBOLS = 80`）的 `L<start>-L<end>` 行号跳转表。传入任意显式 `offset` 或 `limit` 都会完全跳过大纲模式，返回精确原文。

| 扩展名分组（`ALL_OUTLINE_EXTENSIONS`，共 29 种） | 数量 | 扩展名列表 |
| --- | --- | --- |
| 核心代码（`OUTLINE_EXTENSIONS`） | 11 | `.js`、`.jsx`、`.mjs`、`.cjs`、`.ts`、`.tsx`、`.mts`、`.cts`、`.py`、`.go`、`.rs` |
| 扩展代码（`EXTENDED_CODE_OUTLINE_EXTENSIONS`） | 7 | `.c`、`.h`、`.cpp`、`.hpp`、`.java`、`.swift`、`.sh` |
| 文档 / 标记 / 配置（`DOCUMENT_OUTLINE_EXTENSIONS`） | 11 | `.md`、`.mdx`、`.json`、`.yaml`、`.yml`、`.sql`、`.css`、`.scss`、`.html`、`.vue`、`.svelte` |

### `Bash`：环境变量清洗、OS 沙箱、意图分类与溢出前捕获

[`createBashTool`](../../packages/coding-agent/src/tools/bash-tool.ts) 仅支持前台执行（`run_in_background: false`，默认超时 `120,000 ms`，上限 `600,000 ms`，内联输出上限 `MAX_BASH_OUTPUT_BYTES = 256 KiB`，采用偏向尾部的 25% 头部 / 75% 尾部截断并剥离 ANSI CSI/OSC 转义序列）。

- **环境变量清洗（`scrubbedParentEnv`）**：[`operations/process.ts`](../../packages/coding-agent/src/tools/operations/process.ts) 清除名称匹配 `/KEY|PASSWORD|SECRET|TOKEN|AUTH|CREDENTIAL|COOKIE|PRIVATE/i`、云/CI 前缀（`AWS_*`、`AZURE_*`、`GCP_*`、`GITHUB_*`、`GH_*`）及特定键名（`GOOGLE_APPLICATION_CREDENTIALS`、`NPM_TOKEN`、`ELECTRON_RUN_AS_NODE`）的变量，并注入 `NO_COLOR=1`、`TERM=dumb`、`PAGER=cat`、`GIT_PAGER=cat`。Unix 上以非登录模式（`-c`）启动 Shell，防止登录脚本重新导出已清洗的密钥。
- **OS 级沙箱模式（`LocalBashSandboxMode`: `'none' | 'seatbelt' | 'bwrap' | 'auto'`）**：由 [`operations/bash.ts`](../../packages/coding-agent/src/tools/operations/bash.ts) 解析。`'seatbelt'`（[`seatbelt.ts`](../../packages/coding-agent/src/tools/operations/seatbelt.ts)）生成 macOS `/usr/bin/sandbox-exec` SBPL 策略，仅允许写入规范 `cwd`、临时目录与 `/dev/{null,tty,ptmx}`，并对受保护仓库/配置路径及可选 `deniedReadPaths` 再次拒绝访问；`'bwrap'`（[`bwrap.ts`](../../packages/coding-agent/src/tools/operations/bwrap.ts)）调用 Linux `bwrap` 执行 `--ro-bind / /`、`--unshare-pid`、`--die-with-parent`、`--tmpfs /tmp`、可写 `--bind` 工作区、对受保护路径叠加 `--ro-bind` 并对 `deniedReadPaths` 使用 `--tmpfs`/`/dev/null` 遮罩；`'auto'` 按平台自动选用 `seatbelt` 或 `bwrap`，开启 `failClosed: true` 时在沙箱不可用时拒绝降级为无沙箱运行。
- **进程组清理与退出后管道空闲宽限**：Unix 以 `detached: true` 创建独立进程组；`terminateProcessTree` 向 `-pid` 发送 `SIGTERM`（`500 ms` 宽限），未退出则升级为 `SIGKILL`（`5,000 ms` 强杀截止；Windows 调用 `taskkill.exe /f /t /pid`）。Shell `exit` 后，`waitForChildProcess` 启动可重置的 `100 ms`（`DEFAULT_POST_EXIT_PIPE_IDLE_MS`）管道空闲定时器，既确保正在刷新的 stdout/stderr 不丢字节，又避免后台子进程继承的文件描述符把命令拖死到超时。
- **类 `nah` 命令意图分类（`classifyBashCommandIntent`）**：零 Token 确定性分类器，返回 `'dangerous' | 'read_only' | 'workspace_verify' | 'standard'`。识别五类高危模式：`network_pipe_exec`（`curl|sh` 或进程替换）、`encoded_pipe_exec`（`base64 -d | sh`）、`env_binary_hijack`（`LD_PRELOAD`、`NODE_OPTIONS`、`GIT_SSH_COMMAND`、`BASH_ENV` 等）、`destructive_fs_delete`（高爆炸半径 `rm -rf`）与 `destructive_git_history`（`git push --force`、`reset --hard`、`clean -f`、`checkout -- .`）。`isReadOnlyBashCommand` 保守判定并发安全性（禁止重定向、展开、引号、环境变量赋值与敏感路径）。`autoAllowSafeCommands` 可免审批放行 `read_only` 与 `workspace_verify`；`blockDangerousCommands` 可在进入审批前直接硬拦截 `dangerous` 命令。
- **512 KiB 溢出前捕获**：流式输出期间，`executeShell` 捕获最多 `MAX_BASH_CAPTURE_BYTES = 512 KiB` 的完整内容。当输出超过 `256 KiB` 内联上限时，在丢弃中间字节**之前**调用 `onFullOutput`，将去 ANSI 后的完整内容通过 `observations.storeExternal(...)` 写入持久化 CAS（若配置了 `ObservationBackingStore`），并把 24 位十六进制 `ReadToolResult` 句柄嵌入截断提示。

### `ReadToolResult`：四种检索模式

[`createReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) 通过 24 位十六进制 `handle`（`/^[a-f0-9]{24}$/`）或跨观测 `query`，按需回读溢出保存的 Bash/MCP 输出、截断的工具结果、归档的编辑参数及持久化会话观测：

| 模式 | 参数 | 限制与行为 |
| --- | --- | --- |
| 关键词检索 | `query`（可选 `handle`、`limit`） | 在会话观测中执行 FTS5（CAS 持久化后端）或内存检索，上限 `MAX_SEARCH_LIMIT = 20` 条命中。 |
| 正则按行过滤 | `handle` + `regex`（可选 `limit`） | 最多返回 `MAX_REGEX_MATCHES = 50` 条匹配，单行截断至 `512` 字符，总输出上限 `MAX_REGEX_OUTPUT_CHARS = 16,384` 字符（`16 KiB` UTF-16）。 |
| 按行切片 | `handle` + `lineStart`/`lineEnd`（可选 `limit`） | 从 1 开始的闭区间行窗口（默认 `100` 行），单次跨度上限 `MAX_LINE_SPAN = 400` 行。 |
| UTF-16 分页与字面查找 | `handle` + `offset`/`limit`/`find` | 代理对安全（`splitsPair`）分页，每页上限 `MAX_PAGE_CHARS = 4,096` 字符，返回 `{ offset, text, nextOffset }`。 |

### `RunToolProgram`、`DelegateResearch` 与 `FoldContext`

- [`RunToolProgram`](../../packages/coding-agent/src/tools/tool-program.ts) 按依赖关系执行只读任务图。[子调用预算](../../packages/coding-agent/src/contracts/tool-program.ts)独立计算，每个程序最多 12 步、24 次子调用，同时执行最多 6 次。支持工作区读取、技能与记忆搜索、结果回读、MCP 发现及符合条件的只读幂等 MCP 调用。可选择返回多个步骤的输出，内联上限为 16 KiB。
- **`DelegateResearch`**（[`delegate-research-tool.ts`](../../packages/coding-agent/src/tools/delegate-research-tool.ts)、[`contracts/research.ts`](../../packages/coding-agent/src/contracts/research.ts)）：在严格预算内并行派发只读研究子代理：
  - **预算上限**：`MAX_TASKS_PER_BATCH = 3`、`MAX_TASKS_PER_TURN = 6`、`MAX_MODEL_STEPS = 5`、单个子代理 `MAX_TOOL_CALLS = 8` 次只读调用；输入预算在 `'isolated'` 模式下为 `32,000` Token、`'fork'` 模式下默认 `128,000` Token（下限 `32K`）；原始流上限 `512 KiB`（`boundedResearchProvider`）、报告上限 `8,192` 字符、单任务超时 `TASK_TIMEOUT_MS = 120,000 ms`（`120 s`）。
  - **确定性 Premise-Guard（`validateResearchPremises`）**：若任务文本包含未标注来源的 `Fact:` 或 `Memory:` 断言行，必须显式标记 `[checked: ...]`、`[verified: ...]`、`[memory: ...]` 或 `[hypothesis]`，或改传结构化 `premises: [{ kind, source, claim }]`（最多 `16` 条），否则失败关闭拒绝执行。只要存在结构化 `premises` 或 `[memory: ...]` 标签，子代理报告末尾就必须输出 `Premise Verdicts:` 小节，逐条给出 `confirmed`、`contradicted (evidence)` 或 `not checked` 裁定。
  - **KV 缓存 `fork` 模式**：当请求 `mode: 'fork'`、`allowFork !== false` 且父回合前缀缓存仍温热（`!idleTtlExpired`）时，`buildSettledForkPrefix` 深拷贝父消息数组并剥离末尾未结算的 assistant `tool-call` 消息，同时原样复用父回合的 **Token-0 `tools[]`** 与 `sessionId`，使第 1 步直接命中服务商 KV 缓存。运行时分派仍严格锁死在只读 `reads` `ToolRegistry`（仅 `Read`、`Glob`、`Grep`），最终综合步骤通过 `toolChoice: 'none'` 禁调工具而不破坏 Token-0。缓存已冷或不可用时自动无感降级为 `'isolated'` 模式。
- **`FoldContext`**（[`fold-context-tool.ts`](../../packages/coding-agent/src/tools/fold-context-tool.ts)）：将已完成的探索跨度（`spanKey`、`gist <= 2,048` 字符、最多 `128` 个 `coveredToolCallIds`）折叠为工作视图摘要，不改写持久历史且保留 `ReadToolResult` 原文回读能力。完整的投影与持久化机制见[观察生命周期、确定性压缩与上下文折叠](context-and-memory.zh-CN.md#观察生命周期确定性压缩与上下文折叠)。

## 技能发现、静态检查与信任分级

技能遵循 Agent Skills 规范，跨 [`skills/roots.ts`](../../packages/coding-agent/src/skills/roots.ts) 与 [`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts) 定义的 12 个兼容根目录按精确覆盖优先级发现：

| 层级 | 优先级 | Source ID | 目录 |
| --- | --- | --- | --- |
| 项目级（`cwd`） | 1–6 | `project-agents`、`project-claude`、`project-gemini`、`project-cursor`、`project-github`、`project-skills` | `.agents/skills`、`.claude/skills`、`.gemini/skills`、`.cursor/skills`、`.github/skills`、`skills` |
| 用户级（`userHome`） | 7–12 | `user-agents`、`user-claude`、`user-config-agents`、`user-codex`、`user-cursor`、`user-gemini` | `~/.agents/skills`、`~/.claude/skills`、`~/.config/agents/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/skills` |

### 路径约束、目录布局下探、覆盖规则、解析与 TOCTOU 防护

每份[技能快照](../../packages/coding-agent/src/skills/snapshot.ts)最多并行扫描 4 个根目录，每个根目录最多并行探测 16 个候选项。结果保留原有优先顺序。扫描会跳过根目录下的 `node_modules` 与 `.git`，也会排除实际指向这些目录内部的目录或文档别名。`.curated`、`.system` 等兼容目录仍可参与发现。

- **路径约束与 1 层目录布局下探**：每个根目录都必须规范落于其所属主体（`cwd` 或 `userHome`）之内，每个技能目录与 `SKILL.md` 均受 `assertContained` 约束。若一级子目录本身不含 `SKILL.md` 且规范路径仍在 `canonicalRoot` 内，`discoverRoot` 会额外下探 **1 层**以支持合集目录布局；指向外部的符号链接别名会被直接跳过。发现结束后重新校验根目录与所属主体的 `(dev, ino)` 及 `realpath`。
- **去重与覆盖优先级**：先按规范路径对同一 `SKILL.md` 去重；不同文件若 `name` 相同，由最高优先级根目录胜出（项目级始终高于用户级）。在同一作用域层级（`project` 或 `user`）内，字节完全一致（`contentHash` SHA-256 相同）的兼容副本保持静默；跨层级覆盖或内容分歧会产生遮蔽诊断。用户的禁用偏好（`disabledSources`、`disabledSkills`）在冲突裁决**之后**生效，因此禁用高优先级副本绝不会意外激活未经审查的被遮蔽副本。
- **Frontmatter 解析**（[`skills/document.ts`](../../packages/coding-agent/src/skills/document.ts)）：采用 YAML `core` Schema（`uniqueKeys: true`、`maxAliasCount: 0`；未闭合的 `---` 直接报错；无 frontmatter 时以目录名和首行非空正文推导元数据并附告警）。支持字段包括 `name`（`/^[a-z0-9][a-z0-9._-]{0,63}$/`）、`description`（目录截断至 `1,024` UTF-16 单元）、`when-to-use`（`whenToUse`）、`when-not-to-use`（`whenNotToUse`）、`excludes`（最多 `32` 项）、`domain`（<= `64` 字符）、`tags`（最多 `32` 项）、`allowed-tools`（仅做兼容校验，在 Mico 中不授予任何工具权限）、`user-invocable`（默认 `true`）与 `disable-model-invocation`（默认 `false`）。不支持字段（`context`、`agent`、`hooks`、`model`、`effort`）记录告警。
- **分立预算与 TOCTOU 防护**（[`skills/files.ts`](../../packages/coding-agent/src/skills/files.ts)）：`SKILL.md` 指令文档上限为 `MAX_SKILL_DOCUMENT_BYTES = 256 KiB`，相对资源读取上限为 `MAX_SKILL_RESOURCE_BYTES = 48 KiB`（`ReadSkillResource` 拒绝绝对路径、反斜杠、`..`、NUL 字节、非 UTF-8 与非常规文件）。`readSkillFileWithStat` 会记录词法与规范路径所有祖先节点的 `(dev, ino)`，以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开规范叶文件（避免 FIFO 阻塞），并在读取前后两次核验 `realpath`、祖先 `(dev, ino)` 与 `handle.stat()`。

### Stat 门控 LRU 缓存、懒加载正文与 `catalog.db` 镜像

- **跨调用 Stat 门控 LRU 缓存**（[`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts) 中的 `statGateCache`）：最多缓存 `MAX_STAT_CACHE_ENTRIES = 2,048` 条解析结果与 `MAX_STAT_CACHE_DOCUMENT_BYTES = 16 MiB` 常驻文档正文。只要 `canonicalDocument`、`folderName`、`(dev, ino, mtimeNs, ctimeNs, size)` 与 `realpath` 复核全部命中，即可直接复用元数据、Lint 警告与信任分级而无需重新读盘。
- **懒加载正文模式（`{ lazyBody: true }`）**：不在内存中常驻完整 `SKILL.md` 正文；调用 `readSkillBody(idOrName)` 或 `load(idOrName)` 时按需读取，并验证 `(dev, ino, mtimeNs, ctimeNs, size)` 与当前回合快照一致。
- **`catalog.db` 镜像**：[`Workspaces`](../../src/main/ai/workspace/workspaces.ts)（`skillCatalog` / `skillSettingsCatalog`）以 `lazyBody: true` 打开快照，并将结果同步至 SQLite `skill_entries` 与 FTS5 虚拟表 `skills_fts`（`unicode61 remove_diacritics 2`，由 `catalog_revisions` 追踪修订号，表结构见 [`src/main/data/catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts)）。

### 静态 Linter 与冲突检测（`skills/lint.ts`）

[`lintSkillDocument`](../../packages/coding-agent/src/skills/lint.ts) 检查 6 条静态质量规则：

| 规则 | 严重级别 | 触发条件 |
| --- | --- | --- |
| `name-matches-folder` | `warning` | Frontmatter `name` 与所在目录名不一致。 |
| `desc-max-length` | `error` / `warning` | `rawDescriptionLength > 1,024` 报 `error`；`> 512`（`RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH`）报 `warning`。 |
| `desc-has-use-when` | `warning` | 缺少 `when-to-use` 且 `description` 中不含显式适用触发条件。 |
| `desc-has-negative-trigger` | `warning` | 缺少负面触发子句（`Do not use for...`）、`when-not-to-use` 或 `excludes`。 |
| `body-max-lines` | `error` | `bodyLines > 500`（`MAX_SKILL_BODY_LINES = 500`）。 |
| `excessive-verification` | `warning` | 包含 `>= 4` 条强制重复验证指令，或在验证/检查清单标题下有 `>= 6` 条清单项。 |

**TF-IDF 余弦冲突检测（`detectSkillCollisions` / `checkSkillCollisionAgainstCatalog`）**：先剥离负面触发子句（`splitNegativeClauses(description).positive`），避免 `"Do not use for X, use sibling-Y"` 与 `sibling-Y` 发生误报冲突；随后基于 `name + positiveDesc + whenToUse` 构建 TF-IDF 向量，标记余弦相似度 `>= 0.45`（`DEFAULT_SKILL_COLLISION_THRESHOLD`）的同伴技能。

### 静态信任分级器（`skills/trust.ts`）

[`gradeSkillTrust`](../../packages/coding-agent/src/skills/trust.ts) 先检测原始文本中的零宽/双向控制字符（`U+200B–200F`、`U+202A–202E`、`U+2066–2069`），再对 NFKC 归一化文本运行 8 条规则，输出 4 个信任等级：

| 等级 | 命中规则 | 执行策略 |
| --- | --- | --- |
| `REJECT` | `prompt-injection`（隐藏零宽/双向控制字符或提示词覆盖指令）、`download-and-exec`（`curl\|sh`、`iex(irm ...)`）、`secret-exfiltration`（将 `env`/私钥/`.env` 管道传给网络命令）、`shell-persistence`（修改 `.bashrc`/`.zshrc`/`authorized_keys`/`crontab`/`LaunchAgents`/`systemd`） | 发现阶段**自动置 `disableModelInvocation = true`** 并生成诊断；同时拦截 `SaveSkill`。 |
| `UNSAFE` | `destructive-shell`（`rm -rf /`、`chmod 777`、`mkfs`、`dd if=/dev/zero`）、`opaque-exec`（`base64 -d \| sh`、`eval "$(curl ...)"`） | 在设置页与 `SearchSkills` 分面中标记。 |
| `CAUTION` | `external-network`（`curl`/`wget`/`ncat`）、`secret-reference`（`~/.ssh/id_`、`~/.aws/credentials`、API 密钥环境变量） | 在设置页与 `SearchSkills` 分面中标记。 |
| `SAFE` | 未命中任何风险规则 | 默认安全等级。 |

### L0 域图、技能工具与 `SaveSkill` 四道闸门

- **公平注水算法 L0 域图**（[`buildL0SkillDomainMap`](../../packages/coding-agent/src/skills/snapshot.ts)、[`skillDiscovery`](../../packages/coding-agent/src/prompt/agent-instructions.ts)）：
  - 若全部可由模型调用的 `{ id, description }` 条目总大小 `<= 4 KiB`（`MAX_CATALOG_BYTES = 4,096`），则以 `mode: 'full'` 原样注入。
  - 否则，若项目技能子集可装入 `4 KiB`，则用至多 `40%` 可用预算固定顶层项目技能（描述截断至 `140` 字符），剩余预算通过公平注水算法（water-filling）分配给各域摘要行（`domain(count): slug1, slug2 (+N)`），防止超大域饿死小域。
  - 若仅项目技能就超过 `4 KiB`，则退回至紧凑的纯聚类模式（`MAX_L0_CLUSTER_BYTES = 1,024`，即 `1 KiB`）而非跌落为空。回合局部的 `suggest()` 另外在 `2 KiB` 预算内提供最多 `3` 条 Hybrid BM25 建议。
- **`SearchSkills`、`LoadSkill` 与 `ReadSkillResource`**（[`tools/skill-tools.ts`](../../packages/coding-agent/src/tools/skill-tools.ts)）：`SearchSkills` 支持 `scope`（`'project' | 'user'`）、`domain`、`trustGrade` 分面过滤，使用 [`searchHybridBm25`](../../packages/coding-agent/src/search/hybrid-bm25.ts)（正负双列评分、词干提取 + 中日韩二元组 + 1-编辑容错 + 邻近加权 + 结构化弃权汇报）排序，并按 `16 KiB` 分页。`LoadSkill` 通过 `assertModelAccess` 阻止模型私自加载 `disableModelInvocation` 技能（除非当前回合经 `$skill` 显式授权列入 `authorizedSkillIds`），并在返回正文前附加 `SKILL_APPLICABILITY_GATE_REMINDER`（适用性闸门提醒）。
- **`SaveSkill` 四道验证闸门**（[`tools/save-skill.ts`](../../packages/coding-agent/src/tools/save-skill.ts)）：仅在已验证的工作区改动之后开放（`SKILL_EXTRACTION_REMINDER`），以独占创建模式（`flag: 'wx'`、`mode: 0o600`）写入 `.agents/skills/learned-<name>/SKILL.md` 并固定 `disable-model-invocation: true`，在任何权限模式下均需人工审批，且在弹窗前必须连续通过 4 道闸门：
  1. **知识安全检查**（`unsafeKnowledgeReason`）：拦截密钥、私密路径与不安全内容。
  2. **信任分级检查**（`gradeSkillTrust`）：拒绝 `REJECT` 级文档。
  3. **静态 Lint 错误检查**（`lintSkillDocument`）：拒绝任何 `severity === 'error'` 违规。
  4. **目录冲突检查**（`checkSkillCollisionAgainstCatalog`）：拒绝与现有项目技能余弦相似度 `>= 0.45` 的提案。

## MCP 目录与调用前重验

外部 MCP 服务器由主进程负责持久化与连接池管理（[`src/main/ai/mcp/servers.ts`](../../src/main/ai/mcp/servers.ts)、[`connection.ts`](../../src/main/ai/mcp/connection.ts)），并仅通过固定的 Token-0 元工具 `SearchMcpTools` 与 `CallMcpTool` 暴露给模型（[`tools/mcp-tools.ts`](../../packages/coding-agent/src/tools/mcp-tools.ts)）。

### 规模、限制与存储

| 参数 | 限制 / 取值 | 源码位置 |
| --- | --- | --- |
| 最大已保存服务器数（`MAX_MCP_SERVERS`） | `64` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 跨服务器最大已勾选工具总数（`MAX_MCP_ALLOWED_TOOLS`） | `2,048` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 单服务器目录最大工具数（`MAX_MCP_CATALOG_TOOLS`） | `512` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| 最大分页页数（`MAX_CATALOG_PAGES`） | `64` | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| 单服务器序列化目录上限（`MAX_CATALOG_BYTES`） | `2 MiB` | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| `mcp-servers.json` 存储上限（`maxStorage`） | `16 MiB`（`mode: 0o600`） | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| SQLite 镜像（`catalog.db`） | `mcp_servers`、`mcp_tools`、`mcp_tools_fts` | [`catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts) |
| 单服务器 `timeoutMs` | `5,000 ms – 120,000 ms`（默认 `30,000 ms`） | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |

### 双协议传输与端点加固

- **现代无状态协议（`MODERN = '2026-07-28'`）与旧版有状态回退**（[`connection.ts`](../../src/main/ai/mcp/connection.ts)）：`Connection.open()` 优先探测无状态 `server/discover`，携带 `MCP-Protocol-Version: 2026-07-28` 与 `Mcp-Method` 请求头（执行 `tools/call` 时附加 `Mcp-Name` 以及经 [`parameterHeaders`](../../src/main/ai/mcp/parameter-headers.ts) 从 `x-mcp-header` 标注属性映射出的 `Mcp-Param-<name>` 请求头，非 ASCII 或首尾带空白的值使用 `=?base64?...?=` 编码）。若初次探测返回非协议不兼容错误（或 stdio 探测 `2,500 ms` 超时），则自动回退到有状态 `initialize` + `notifications/initialized`，关闭 HTTP 会话时发送 `DELETE`（超时 `3,000 ms`）。协商得到的 `protocolMode`（`'modern' | 'legacy'`）按 `(serverId, revision)` 持久化至 `mcp-servers.json` 与 `catalog.db`，后续复用连接直接跳过冗余探测。
- **HTTP 加固**：[`isEndpoint`](../../src/shared/ipc/schemas/mcp.ts) 仅允许 `https://` 或本地 `http://`（`localhost`、`127.0.0.1`、`[::1]`），禁止 URL 内嵌凭据、查询参数与片段。自定义 `fetch` 拒绝主动 `GET` 事件流（返回 `405`），固定 `redirect: 'error'` 与 `credentials: 'omit'`，并通过 `boundedResponse` 施加 `1 MiB` 流式响应上限。
- **Stdio 加固**：[`isExecutable`](../../src/shared/ipc/schemas/mcp.ts) 拒绝 Shell 解释器（`cmd`、`powershell`、`pwsh`、`sh`、`bash`、`zsh`、`fish`、`dash`、`ksh`）、Shell 元字符以及凭据样式参数（`api_key`、`token`、`secret`、`password`、`authorization`、`bearer `，最多 `32` 个参数 / 序列化长度 `3,000` 字符）。子进程在 `cwd: homedir()`、`stderr: 'ignore'`、`maxBufferSize: 1 MiB` 下运行。

### 连接池与调用前重验

- **按修订号固定的连接池**：[`McpServers`](../../src/main/ai/mcp/servers.ts) 按 `serverId` 维护最多一条绑定至 `(revision, target)` 的 `Connection`，空闲 `5 min`（`MCP_POOL_IDLE_TTL_MS = 300,000 ms`）自动驱逐，并通过单飞队列（`activeEntry.queue = previous.then(() => selfDone)`）保证每台服务器严格串行互斥。
- **脏标记与重连约束**：收到 `notifications/tools/list_changed` 后将 `connection.catalogDirty` 置为 `true`。工具应用层错误（`isToolError`）保留热连接；传输错误、超时、取消或 Schema 漂移均驱逐连接。若热池连接在 `prepare` 阶段且**尚未派发** `tools/call` 前发生可重连传输错误（`wasWarm && !retried && !dispatched && isReconnectablePreCallError`），允许**至多一次**重连；一旦进入派发阶段则绝不重试。
- **调用前重验**：
  - 热连接 TTL 快路径（`DEFAULT_CATALOG_TTL_MS = 60,000 ms`）**仅**对非破坏性工具（`annotations.destructiveHint === false`）生效，且要求连接已打开、未关闭、`!connection.catalogDirty`，并且 `verifiedCatalogId` 与 `serverInfo` 在 `60 s` 内与已审批快照完全一致。
  - 破坏性工具（含缺省注解工具——按 MCP 规范失败关闭默认 `readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true`）、冷连接、脏连接或 TTL 过期调用，**必须**执行在线 `readCatalog`，逐项核验服务器 `name`/`version` 并以 `isDeepStrictEqual` 比对规范化工具定义（名称、描述、标题、规范化 `inputSchema` 与注解）；任何差异都会在派发前抛出 SERF `schema_drift`（`retryable: false`）。
  - 以上并发、重验与至多一次副作用语义已在 [`src/main/ai/mcp/models/McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla) 中经 TLA+ 模型检验（`SingleFlightTransport`、`AtMostOnceSideEffect`、`NoStaleDispatch`、`NoWarmBypassWhenDirtyOrExpired`、`NoRetryAfterDispatch`、`ReconnectOnlyWhenWarmAndUndispatched`、`QueuedCallersNeverDeadlock`）。

### 有界 JSON Schema 规范化器（`tool-input.ts`）

[`normalizeMcpInputSchema`](../../src/main/ai/mcp/tool-input.ts) 仅接受树形有界 Schema，硬限制为 `MAX_MCP_SCHEMA_NODES = 256`、`MAX_MCP_SCHEMA_DEPTH = 10` 与 `MAX_MCP_SCHEMA_BYTES = 16 KiB`。它会内联解析本地 `#/$defs/...` 与 `#/definitions/...` 并检测循环引用，将可空 `anyOf`/`oneOf` 及二元 `type` 联合折叠为 `type: [T, 'null']`，校验全部属性名符合 `/^[a-zA-Z0-9_.-]{1,64}$/`，保留 `format` 描述性元数据，并对远程 `$ref`、循环 `$ref`、`pattern` 正则与任意组合子失败关闭拒绝。校验器由 AJV Draft-07（`Ajv`）或 Draft 2020-12（`Ajv2020`）编译，并以 `WeakMap` + `256` 条 LRU 缓存（`MAX_VALIDATOR_CACHE_ENTRIES`）加速。

### 工具发现、Presenter 防火墙、SERF 错误信封与 `McpAnnotationGate`

服务摘要先为完整服务名、读写计数和省略提示预留空间，剩余字节再分给工具名示例。[桌面连接](../../src/main/ai/mcp/connection.ts)先遮盖已绑定的凭据值和能识别的敏感信息，再将成功输出限制在 64 KiB 内、错误详情限制在 1,536 字节内（含省略号）。[脱敏器](../../packages/coding-agent/src/tools/security/secret-redactor.ts)合并重叠匹配区间，单个视图内的绑定值匹配超过 4,096 次时遮盖整个视图。短凭据可能误遮普通文本。主进程以 `[REDACTED_SECRET]` 标记替换位置，`redactedSecrets` 只统计工具层新增的替换。

- **`SearchMcpTools` 与 L0 能力图**（[`tools/mcp-tools.ts`](../../packages/coding-agent/src/tools/mcp-tools.ts)）：当已接入目录超过 `16` 个工具（`MCP_DEFERRED_TOOL_COUNT_THRESHOLD`）或总 Schema 体积超过 `12 KiB`（`MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD`）时，多工具检索自动延迟返回 `inputSchema` 正文（标记 `schemaDeferred: true` 并仅暴露 `requiredParams` 与 `schemaBytes`），每次关键词搜索默认返回 `MCP_SEARCH_PAGE_SIZE = 5` 条排序摘要（单页上限 `32 KiB`）。支持 `serverId`、`serverName`、`namespace`、`readOnly`、`excludeDestructive`、`openWorld`、`exactTool`、`includeSchema` 分面与 Hybrid BM25 排序（附结构化弃权信息）。[`buildL0McpServerMap`](../../packages/coding-agent/src/tools/mcp-tools.ts) 使用公平注水算法在 Ring-1 注入 `1,536 B` 服务器能力摘要（`server [N tools: XR/YW] — sample (+more)`）。
- **`CallMcpTool` 出站 Presenter 防火墙**：参数上限 `16 KiB`，仅在 `readOnlyHint && idempotentHint` 时允许并发，每次调用均需审批（`operation.kind === 'mcp'`）。输出依次经过 4 道管线：
  1. **先执行密钥脱敏（`redactMcpSecrets` — Late Guillotine）**：在投影与溢出落盘**之前**，将 PEM 私钥及内联 Bearer/`sk-ant-`/`sk-`/`gh*`/`github_pat_`/`AKIA`/`ASIA` 凭据替换为 `[REDACTED_SECRET]`。
  2. **可选 JSON 字段投影（`extract`）**：按最多 `32` 条点分/数组/下标路径提取目标字段（`applyJsonFieldProjection`）。
  3. **空字段裁剪与结构化压缩（`presentMcpCallOutput`）**：移除 `null`/`""`/`[]`/`{}`，优先对 JSON 数组做二分首尾截断，再在代理对安全前提下强制满足 `MAX_MCP_INLINE_BYTES = 12 KiB`（外层信封上限 `32 KiB`）。
  4. **脱敏后 CAS 溢出存储**。展示层截断结果时，将其收到的脱敏内容交给 `onSpillObservation`，并返回 24 位十六进制 `handle` 与 `spillHint` 供 `ReadToolResult` 回读。主进程已截掉的字节无法回读。
- **SERF 9 类错误信封**（[`connection.ts`](../../src/main/ai/mcp/connection.ts)、[`contracts/mcp.ts`](../../packages/coding-agent/src/contracts/mcp.ts)）：将故障归类为 `validation`、`auth`、`rate_limit`、`timeout`、`transport`、`tool_error`、`schema_drift`、`not_found`、`unknown`，统一携带 `{ errorClass, retryable, suggestedAction, detail }`（经密钥脱敏且 `detail` 上限 `1,536 B`）。
- **缓存安全的 `McpAnnotationGate`**：[`setMcpAnnotationGate`](../../packages/coding-agent/src/harness/active-tools.ts) 注册失败关闭的 `beforeToolCall` 谓词（`createMcpAnnotationPredicate`），按 `readOnlyOnly` 与/或 `excludeDestructive`（可选工作流 `phase` 标签）拦截 `CallMcpTool`，全程不修改 Token-0 `tools[]`，确保在规划/审查/执行阶段切换时提示词缓存前缀保持字节级一致。

```mermaid
flowchart TD
    A["CallMcpTool 请求 (serverId, tool, args, extract?)"] --> B{"McpAnnotationGate 与 Lethal Trifecta 检查"}
    B -->|"被注解闸门拦截"| X1["返回 blocked 错误 (Token-0 保持不变)"]
    B -->|"privateDataRead + untrustedExternalIngested + 非只读开放世界写入"| C["强制人工显式审批 (action: ask)"]
    B -->|"通过前置闸门"| D["本地 AJV Schema 校验 + 用户审批弹窗"]
    C --> D
    D -->|"用户拒绝或参数无效"| X2["中止执行，不发起传输层 I/O"]
    D -->|"审批通过"| E["获取单飞连接池会话 (按修订号固定，5 min 空闲 TTL)"]
    E --> F{"非破坏性、热连接、!catalogDirty 且 TTL < 60s?"}
    F -->|"是 (热缓存快路径)"| H["派发 tools/call (现代协议附带 Mcp-Param-* 头)"]
    F -->|"否 (破坏性 / 冷连接 / 脏连接 / 已过期)"| G["在线 readCatalog + isDeepStrictEqual 深度比对"]
    G -->|"定义不匹配"| X3["驱逐连接池 + SERF schema_drift (retryable: false)"]
    G -->|"派发前热连接传输异常 (retried = false)"| E
    G -->|"核验一致"| H
    H -->|"isError / 传输错误 / 超时"| X4["脱敏后的 SERF 9 类错误信封 (tool_error 保留热连接；绝不重试)"]
    H -->|"2xx 正常负载"| I["1. Late Guillotine 密钥脱敏 (PEM、Bearer、API Token)"]
    I --> J["2. 可选 extract JSON 字段投影"]
    J --> K["3. 空字段裁剪 + 结构化压缩 (<= 12 KiB 内联上限)"]
    K -->|"已截断"| L["4. 将脱敏后全文溢出写入 CAS (返回 24 位十六进制 ReadToolResult 句柄)"]
    K -->|"未超限"| M["返回有界 MCP 响应信封"]
    L --> M
    M --> N["runtimeAfterToolCall: 更新 SessionTurnState 污点 (openWorldHint !== false 置位 untrustedExternalIngested)"]
```

## Lethal Trifecta 安全护栏

当同一会话同时具备（1）私密数据读取、（2）不可信外部内容摄入与（3）外部写入/外泄能力时，就会触发 **Lethal Trifecta（致命三元组）**风险。Mico 在 [`SessionTurnState`](../../packages/coding-agent/src/runtime/session-runtime.ts) 中单调追踪前两项状态（仅在 `resetSessionTurnState` 或压缩重置时清零），并在 [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/context.ts) 与 [`src/main/ai/memory/memories.ts`](../../src/main/ai/memory/memories.ts) 中执行第三项拦截与持久化记忆防投毒：

1. **条件 1（`privateDataRead`）**：在 `runtimeAfterToolCall` 中，只要 `Read`、`Grep`、`SearchMemory` 或闭世界（`openWorldHint === false`）`CallMcpTool` 成功返回即锁存为 `true`。
2. **条件 2（`untrustedExternalIngested`）**：在 `runtimeAfterToolCall` 中，只要开放世界（`openWorldHint !== false`）`CallMcpTool` 成功返回即锁存为 `true`。
3. **条件 3（外部写入闸门）**：在 `runtimeBeforeToolCall` 中，一旦 `privateDataRead && untrustedExternalIngested` 同时成立且本次 `CallMcpTool` 指向非只读（`readOnlyHint !== true`）的开放世界（`openWorldHint !== false`）工具，运行时即返回 `{ action: 'ask', reason: 'Lethal Trifecta guard: ...' }`，强制人工二次确认，覆盖宽松钩子策略。
4. **记忆防投毒传播（`taintLevel: 'untrusted_context'`）**：只要 `sessionState.untrustedExternalIngested` 为真，`captureTurnContext` 便以 `taintLevel: 'untrusted_context'` 打开本回合的记忆上下文。由于 [`MemoryToolRememberInputSchema`](../../packages/coding-agent/src/memory/schema.ts) 严格剥离 `provenance` 与 `taintLevel`，模型无法伪造 `'clean'` 或 `sourceKind: 'user'`。[`src/main/ai/memory/memories.ts`](../../src/main/ai/memory/memories.ts)（`remember()` 与 `#mutate()` 双处校验）会在 `taintLevel === 'untrusted_context'` 时硬拒绝任何 `enforcement: 'hard_guardrail'` 写入，彻底阻断提示词注入污染后续会话的 Slot-0 固定护栏；在污点上下文下保存的非护栏助手记忆亦会在 SQLite 中持久标记为 `taint_level = 'untrusted_context'`。
