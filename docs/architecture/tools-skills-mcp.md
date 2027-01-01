# Workspace Tools, Skills, MCP, and Security Guardrails

[简体中文](tools-skills-mcp.zh-CN.md) · [Architecture hub](README.md) · [ADRs](../adr/README.md)

Use the [tool execution map](../diagrams/mico-tool-execution.html) to trace one call from proposal to settlement. The [desktop policy](../../src/main/ai/session/agent-policy.ts) determines what is available for an attempt. [Turn wiring](../../packages/coding-agent/src/runtime/tools/tool-wiring.ts) combines the active tools, session state, hooks and workspace services. [ADR-006](../adr/006-side-effect-governance.md) explains who can authorize an action.

**What does approval cover?** Trace the concrete operation. A [nested call](#runcode) uses the registry bound to its caller. An [MCP request](#mcp-catalog-and-revalidation) also checks access and catalog freshness at dispatch. For evidence of a side effect, follow the [start and settlement records](storage-and-durability.md) for that call.

[![Which calls can actually start?](../diagrams/mico-tool-execution.svg)](../diagrams/mico-tool-execution.html)

Jump to [Workspace Tools and Sandbox](#workspace-tools-and-sandbox) · [Skills Discovery, Lint, and Trust](#skills-discovery-lint-and-trust) · [MCP Catalog and Revalidation](#mcp-catalog-and-revalidation) · [Lethal Trifecta Guardrail](#lethal-trifecta-guardrail)

## Workspace Tools and Sandbox

[`createWorkspaceTools`](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) assembles the registry. [`ToolRegistry`](../../packages/coding-agent/src/tools/core/registry.ts) dispatches calls. A tool’s [input schema](../../packages/coding-agent/src/tools/core/contract.ts) drives provider JSON Schema generation and runtime validation. Unclassified calls default to exclusive execution and an unknown operation.

The [tool directory guide](../../packages/coding-agent/README.md#tool-ownership) maps capabilities to implementations. A call’s `operation` describes its permission requirements. The scheduler uses `isConcurrencySafe` independently. For example, `UpdateTaskGraph` needs no workspace write permission, but it runs exclusively so the next read sees the updated graph.

### Profiles, Interceptors, and Pluggable Operations

The [batch scheduler](../../packages/coding-agent/src/tools/execution/batch.ts) takes an [input snapshot](../../packages/coding-agent/src/tools/core/input-snapshot.ts) and groups adjacent parallel-safe calls. Direct batches and nested calls both recheck parallel eligibility after a hook rewrites an input. A [FIFO read/write lock](../../packages/coding-agent/src/tools/execution/async-rw-lock.ts) allows up to six concurrent readers by default, preserving write barriers and submission order in the returned results. A rejected dispatch stops new work and drains active calls. An ordinary tool error still settles.

| `ToolProfile` | Included built-in tools (when `cwd` is bound) |
| --- | --- |
| `'minimal'` | `Read`, `Write`, `Edit`, `Bash` |
| `'read-only'` | `Read`, `Glob`, `Grep` |
| `'standard'` | `Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep` |
| `'full'` | `standard` plus eligible edit plans, result retrieval, skills, memory, folding, MCP, task tools, `RunCode` and subagent orchestration. |

`createWorkspaceTools` defaults to `full`. The headless [createAgentSession](../../packages/coding-agent/src/create-agent-session.ts) factory selects `minimal` unless the caller sets `tools.profile`. The factory filters built-ins by `includeTools`, merges custom tools by name and applies `excludeTools`. `RunCode` and orchestration have additional checks before registration. A restricted turn can set `onlyBuiltInTools` to suppress custom tools. Injected memory, skill and folding tools can be available without a workspace.

- **`ToolInterceptors`** ([`execution/interceptors.ts`](../../packages/coding-agent/src/tools/execution/interceptors.ts)): `beforeToolCall` receives deep-frozen input snapshots (`snapshotToolCall`) and returns `'allow'`, `'ask'`, `'block'`, or `'modify'` (with optional `askReason`). Errors and hook timeouts (`hookTimeoutMs`, defaulting to `10,000 ms`) fail closed to `'block'`. `afterToolCall` can patch `output`, `details`, or `isError`.
- **Extension adaptation**: [`ExtensionRunner.toToolInterceptors`](../../packages/coding-agent/src/extensions/runner.ts) adapts registered `onToolCall` and `onToolResult` handlers into `ToolInterceptors` using the runner's `hookTimeoutMs`, attaching hooks only when handlers exist so read-only extensions incur zero batch-serialization overhead.
- **Pluggable `WorkspaceOperations`** ([`operations/types.ts`](../../packages/coding-agent/src/tools/operations/types.ts)): callers may replace `read`, `write`, `edit`, `bash`, and `search` backends for virtualized workspaces, remote sandboxes, or deterministic tests without changing authorization or schema validation.

### Sandbox and approval modes

The [protocol](../../packages/protocol/src/types/permissions.ts) represents sandbox access and approval as two independent settings. [Desktop defaults](../../packages/protocol/src/types/agent-defaults.ts) are `workspace-write` and `ask`. [Admission](../../packages/coding-agent/src/runtime/turn/admission.ts) applies host overrides ahead of request settings and session defaults. The tool profile still determines which operations the model can request.

- `sandboxMode` controls requested filesystem access. `read-only` disables the ordinary edit shortcut. `workspace-write` permits workspace changes subject to policy. `full-access` bypasses the OS shell sandbox and makes shell networking unrestricted. Always check the active backend.
- `approvalMode` controls how an eligible request proceeds. [Deterministic policy](../../packages/coding-agent/src/governance/authorization/permission-policy.ts) permits ordinary reads across modes. Sensitive, denied or hook-escalated requests have additional checks.

| Approval mode | Decision |
| --- | --- |
| `plan` | Allows read-only commands through the direct policy and excludes the classifier. |
| `ask` | Unresolved calls reach the user. Safe commands can be enabled separately. |
| `auto` | Permits ordinary workspace edits outside read-only mode, read-only commands and verification commands with [kernel containment](../../packages/coding-agent/src/governance/sandbox/sandbox-posture.ts). |
| `turbo` | Also permits standard commands (excluding Git write and remote Git commands) and eligible writable delegation with workspace-write access and kernel containment. |
| `dont-ask` | Denies a request that still needs an interactive decision. |

Follow the [evaluator](../../packages/coding-agent/src/governance/authorization/evaluator.ts) in order.

1. Resolve the file target. Block denied reads and dangerous commands configured for blocking. Hooks can demand explicit review and bypass automatic approval, rules, grants and the classifier.
2. Try deterministic policy, [session rules](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts), then [durable grants](../../src/main/ai/session/stores/approval-grants-repo.ts). Both stores and approval suggestions use the [same matcher](../../packages/coding-agent/src/governance/authorization/grants/matcher.ts) to check actual arguments. Bash prefixes and file paths are scoped to canonical working directories. MCP matches use the exact server/tool pair and schema digest. Only dispatch records grant use.
3. An eligible request may reach the [classifier](../../packages/coding-agent/src/governance/authorization/classifier/classifier.ts). A first-stage allow can complete the decision. A second stage reviews uncertain calls. A denial can return a blocked result to the model. A timeout, malformed verdict or open circuit escalates for review.
4. [Desktop approvals](../../src/main/ai/session/approvals.ts) bind replies to the requesting window. The runtime revalidates targets after review, checks modified inputs again and remembers denials during the attempt. The [ledger](../../src/main/ai/session/authorization-ledger.ts) records decision provenance and grant IDs. [Scheduled read-only turns](../../src/main/ai/session/agent-policy.ts) force `read-only` and `dont-ask`, restrict tools and disable classification, Code Mode and subagents.

### Path protection and edits

The [path resolver](../../packages/coding-agent/src/workspace/fs/path-policy.ts) checks lexical and canonical targets including missing files. The stricter tier wins. Tier 0 covers hard-locked paths such as `.git`, `.agents` and credentials. Direct file writes to these paths cannot use the classifier (approved pure-Git shell commands use separate scoped `.git` grants; see [Scoped Git writes in OS sandboxes](#scoped-git-writes-in-os-sandboxes)). Tier 1 covers manifests and guidance such as `package.json`, `AGENTS.md` and `.github`. These can reach the classifier but skip ordinary edit approval. Tier 2 is the ordinary path class.

- [File mutation queues](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts) serialize operations on a canonical path. [`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) uses a [content tracker](../../packages/coding-agent/src/tools/filesystem/file-content-tracker.ts) for conflicts. It supports multiple hunks, preserves the BOM and line endings and checks source and final size. [Syntax diagnostics](../../packages/coding-agent/src/tools/filesystem/syntax-check.ts) are advisory after a write.
- [`PlanEdits`](../../packages/coding-agent/src/tools/filesystem/edit-plan/edit-plan-tools.ts) previews changes and returns a single-use plan hash. Approval for a multi-file `ApplyEditPlan` covers all listed targets. Reusing approval requires one matching session rule or durable grant that covers every target. Otherwise the policy reviews the plan as a whole. The [applier](../../packages/coding-agent/src/tools/filesystem/edit-plan/applier.ts) locks paths in order and rechecks each target and its content before writing. Writes proceed one file at a time. If a write fails, the [rollback handler](../../packages/coding-agent/src/tools/filesystem/edit-plan/rollback.ts) attempts to restore touched files.
- **File activity and scoped guidance**: [`FileActivity`](../../packages/coding-agent/src/workspace/file-activity.ts) tracks unverified modified paths between verification checks and lazily queues subdirectory `AGENTS.md` and frontend `DESIGN.md` guidance for tail-latched injection.

### `Read`: Lockfile Noise Guard and 29-Extension JumpTable Outline

[`createReadTool`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) reads complete UTF-8 line windows up to `MAX_READ_LINES = 2,000` lines or `MAX_READ_BYTES = 256 KiB` and enforces two context-hygiene guards:

- **Lockfile noise guard (`HIGH_NOISE_LOCKFILES`, 8 files)**: `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `bun.lock`, `composer.lock`, `poetry.lock`, and `Gemfile.lock`. Unbounded reads or reads with `limit > 200` (`MAX_LOCKFILE_DIRECT_READ_LINES = 200`) short-circuit before reading disk, directing the model to the companion manifest (`package.json`, `Cargo.toml`, `composer.json`, `pyproject.toml`, `Gemfile`), `Grep`, or a targeted `limit <= 200` window.
- **Automatic JumpTable outline**: triggers **only** when both `offset` and `limit` are omitted on an extension in `ALL_OUTLINE_EXTENSIONS` ([`workspace/outline/index.ts`](../../packages/coding-agent/src/workspace/outline/index.ts)) whose window exceeds `24 KiB` (`AUTO_OUTLINE_MIN_BYTES`) or `500` lines (`AUTO_OUTLINE_MIN_LINES`, or `hasMore`) and yields at least one extracted symbol. It preserves up to `40` verbatim header lines (`AUTO_OUTLINE_HEADER_LINES = 40`, capped at `8 KiB` against minified lines) plus up to `80` top-level symbols (`AUTO_OUTLINE_MAX_SYMBOLS = 80`) with `L<start>-L<end>` JumpTable ranges. Any explicit `offset` or `limit` bypasses auto-outline for exact verbatim reading.

| Extension group (`ALL_OUTLINE_EXTENSIONS` — 29 total) | Count | Extensions |
| --- | --- | --- |
| Core code (`OUTLINE_EXTENSIONS`) | 11 | `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, `.py`, `.go`, `.rs` |
| Extended code (`EXTENDED_CODE_OUTLINE_EXTENSIONS`) | 7 | `.c`, `.h`, `.cpp`, `.hpp`, `.java`, `.swift`, `.sh` |
| Document / markup / config (`DOCUMENT_OUTLINE_EXTENSIONS`) | 11 | `.md`, `.mdx`, `.json`, `.yaml`, `.yml`, `.sql`, `.css`, `.scss`, `.html`, `.vue`, `.svelte` |

### Shell execution

When a required sandbox is unavailable, direct Bash and RunCode preflight reject the command before asking for approval. The executor checks again before launch. With allowlist networking, an empty desktop list permits no proxy destinations. The SDK uses its development domains only if the caller omits the list.

The [shell classifier](../../packages/coding-agent/src/governance/shell/analysis/verification.ts) distinguishes reads, verification, standard and dangerous commands, while the [Git analyzer](../../packages/coding-agent/src/governance/shell/analysis/git.ts) classifies pure-Git write scopes and remote operations. [Shell selection](../../packages/coding-agent/src/tools/operations/process/child.ts) uses the user's non-login shell on Unix. On Windows it looks for Git Bash and falls back to `cmd.exe`. The [process adapter](../../packages/coding-agent/src/tools/operations/process/child.ts) scrubs sensitive environment variables by default and manages timeout, cancellation and pipe cleanup.

The [sandbox resolver](../../packages/coding-agent/src/tools/operations/process/bash.ts) selects [Seatbelt](../../packages/coding-agent/src/tools/operations/sandbox/seatbelt.ts) on macOS, [bubblewrap](../../packages/coding-agent/src/tools/operations/sandbox/bwrap.ts) on Linux or [Microsoft MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts) on supported Windows systems in `auto` mode. If a requested backend is unavailable, `failClosed` prevents an unsandboxed fallback.

On Windows, `mxc` requires a native BaseContainer with deny-path support. Both automatic selection of MXC and explicit MXC run the Bash tool through `cmd.exe` with a minimal environment, a separate temporary directory, and offline networking including loopback. Proxy and unrestricted network settings are overridden while MXC is active. A selected MXC request that cannot launch fails without retrying on the host. Explicit `mxc` also blocks commands if probing fails. To forbid an unsandboxed fallback in `auto` when no backend is available, enable `failClosed`.

Workspace writes depend on the containment mode. MXC enforces configured blocked paths and protects root-level project files, with scoped Git access as described below. It also grants limited reads of Windows and tool installation directories. The [native tests](../../packages/coding-agent/src/tools/operations/sandbox/mxc.test.ts) exercise filesystem access, loopback, streaming, timeouts and cancellation on capable hosts. A probe alone cannot guarantee a particular command can start. Path policies cannot protect every alias of a hard-linked file.

**Settings → Permissions → Local environment → Tool installations → Detected tools** lists the preferred installation for each tool. Expand **Show other installations** to see alternatives. Scanning checks paths and files without executing candidate programs. Preferences apply to future commands across workspaces, subject to workspace restrictions. **Rescan** checks disk changes. Restart Mico to pick up changes to the host environment. Candidate names are cached for up to 60 seconds with directory stat checks. Rescan refreshes the cache. Execution rechecks links and access restrictions.

Approval mode and tool discovery are independent. Inside a kernel sandbox with restricted networking, Auto, Turbo and Request with routine checks enabled can approve exact version probes such as `git --version`, `go version`, `node -v`, `python3 --version`, `rustc -V` and `cargo --version`. Extra arguments, redirects, explicit paths and unknown commands do not qualify through this rule. Explicit blocks, mandatory prompts and Plan restrictions still apply. Approving a version probe grants no additional file access.

[macOS discovery](../../packages/coding-agent/src/tools/operations/toolchains/macos.ts) preserves a customized PATH. When Finder supplies only system directories, discovered installations take priority. Locations include Homebrew, NVM (numeric default aliases), fnm, Volta, pyenv, uv, Cargo and rustup. **Prefer** moves a discovered bin directory first, which can affect other tools in it. Discovery does not run login scripts. Execution excludes tool folders pointing into the workspace. Seatbelt keeps Git metadata read-only by default (unless a scoped pure-Git write is authorized in `workspace-write` mode) and disables optional Git locks (`GIT_OPTIONAL_LOCKS=0`) and interactive credential prompts (`GIT_TERMINAL_PROMPT=0`). Linux `bwrap` and Windows MXC apply the same two Git environment guards.

[Windows discovery](../../packages/coding-agent/src/tools/operations/toolchains/windows.ts) checks known layouts and PATH hints, including NVM, uv, Rust's `RUSTUP_TOOLCHAIN` and multiple MSVC toolchains. **Allow and prefer** moves a folder to the front of the preference list. MXC selects one installation per tool. Listing alternatives does not mount them. Verify the actual version with `node --version` or `python --version`. Use explicit paths such as `.\build.cmd` for workspace executables. Temporary home and Cargo directories isolate host credentials and package caches. Offline builds need locally available dependencies.

In **Settings → Permissions → Local environment → Tool installations → Windows tool folders**, add up to 12 trusted local installation folders. MXC checks these in order before host environment hints and default locations. Commands in all workspaces get read-only access to matched installations. Choose dedicated installation folders to avoid sharing unrelated private files. Blocked paths and redirected installations remain excluded.

- For Rust, set `RUSTUP_HOME` or add a rustup home such as `D:\Rust\.rustup` or a specific MSVC toolchain root. A rustup home selects stable for the host architecture. MXC checks Cargo, rustc and the standard library and skips `.cargo\bin` proxies. Verify the selection with `rustc --print sysroot`. For custom linker installations, add the MSVC version folder containing `bin\Hostx64\x64\link.exe` (`Hostarm64\arm64` on ARM64) and the Windows SDK root containing `Lib`.
- For other tools, add the installation root, such as the Git folder containing `cmd\git.exe` or the JDK containing `bin\java.exe`. MXC also checks `GOROOT`, `JAVA_HOME`, `DOTNET_ROOT`, `VCToolsInstallDir` and `WindowsSdkDir` as discovery hints. Restart Mico after changing the host environment.

**Read Git metadata** is off by default. After normal command authorization, a [standalone check](../../packages/coding-agent/src/tools/operations/process/cmd.ts) such as `git status --short` or `git diff --cached` gets read-only access to the workspace and its regular root `.git` for that call. This covers common options and at most one literal relative path after `--`. Pipelines, redirects, revisions, configuration overrides and other programs receive no such grant. Turning the setting on lets **any** MXC command in every workspace read repository configuration and history, which may contain credentials or historical file contents. It grants no writes.

The desktop [initial workspace summary](../../packages/coding-agent/src/extensions/builtin/local-context-snapshot.ts) respects blocked paths and refreshes when those settings change. It does not launch host Git. SDK hosts should opt into `includeGitStatus: true` only for trusted repositories without conflicting read restrictions. This runs Git outside the turn sandbox. On Windows, **Git → Review Git access** opens the MXC metadata control. The **Changes** panel uses separate read-only Git queries with at most four concurrent file diff requests.

RunCode preflight and direct calls share model review logic. Execution rechecks permissions. [Merge verification](../../src/main/ai/session/agent-policy.ts) checks current tool settings, project hooks and sandbox policy for automatic and deferred merges. Verification cannot open another approval prompt. Commands that are blocked, require separate confirmation or are classified as dangerous cause a rollback.

When resolution fails, `unavailableBackend` records the request and `engine` stays `none`. Rebuilding local operations preserves this distinction for both direct Bash and calls inside `RunCode`. Explicitly disabling the backend or choosing `full-access` still disables isolation.

Direct approval for standard Bash under `turbo` requires an active backend, `workspace-write` access and either `deny` or `allowlist-proxy` networking, and never auto-approves Git write or remote Git commands. In proxy mode the [egress proxy](../../packages/coding-agent/src/tools/operations/sandbox/egress-proxy.ts) checks destinations against the domain list. A configured policy alone cannot establish active OS containment.

[`Bash`](../../packages/coding-agent/src/tools/shell/bash-tool.ts) limits inline output to 256 KiB. With observation storage attached, the spill handle can recover up to 512 KiB of captured output. Beyond this limit use a narrower command.

#### Scoped Git writes in OS sandboxes

OS sandboxes block `.git` writes by default. MXC also blocks reads unless a Git grant or the global read setting applies. A blocked path overlapping `.git` in either direction takes precedence. Strictly after authorization passes in `workspace-write` mode ([`permission-policy.ts`](../../packages/coding-agent/src/governance/authorization/permission-policy.ts), [`evaluator.ts`](../../packages/coding-agent/src/governance/authorization/evaluator.ts)), [`ToolRegistry`](../../packages/coding-agent/src/tools/core/registry.ts) grants [`ToolExecutionGrant.gitWriteAccess`](../../packages/coding-agent/src/ports/tool-contract.ts) (`'metadata'` or `'config'`) for pure-Git commands into [`bash.ts`](../../packages/coding-agent/src/tools/operations/process/bash.ts).

| Scope (`gitWriteScope`) | Representative pure-Git commands | OS sandbox write allowance (`workspace-write`) | Governance & reuse |
| --- | --- | --- | --- |
| `'none'` (default) | Read-only queries (`status`, `diff`, `log`, `stash list/show`, `worktree list`, `submodule status`, `notes list/show`, `check-ignore`, `count-objects`, `diff-index`, `diff-files`, `for-each-ref`, `show-ref`, `show-branch`, `whatchanged`, read-only `symbolic-ref`), non-Git or mixed commands, path overrides (`-C`, `--git-dir`, `--work-tree`, `--bare`) | All backends block `.git` writes. MXC uses the read rules above. | Safe read-only queries ([`read-analyzer.ts`](../../packages/coding-agent/src/governance/shell/analysis/read.ts)) follow ordinary read-only policy; non-pure or path-overridden commands never unlock `.git`. |
| `'metadata'` | Local metadata writes (`git add`, `git commit`, `git stash push`, `git tag`, `git merge`, `git rebase`, `git cherry-pick`, `git revert`, `git restore`, `git rm`, `git mv`, compound `git add && git commit`) | Unlocks repository Git metadata (`.git/index`, `objects`, `refs`, `HEAD`, `logs`, plus linked worktree `gitdir`/`commondir` on Seatbelt and `bwrap` via [`resolveWorkspaceGitTargets`](../../packages/coding-agent/src/tools/operations/sandbox/paths.ts) while keeping the `.git` pointer file locked). **`.git/hooks` (and submodule `modules/**/hooks`), `.git/config`, `.git/config.lock`, `.git/config.worktree`, `.git/info/attributes`, `.env*`, `.husky`, host credentials, and outside-workspace paths remain kernel write-locked.** | Never silently auto-approved in `turbo`. Eligible for auto-classifier review in `auto`/`turbo` with active kernel containment. Non-destructive commands (`git add`, `git commit`, including single-quoted literal heredoc commit messages) support scoped `bash_prefix` session and workspace grants ([`session-rules.ts`](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts)). |
| `'config'` | Config- or layout-mutating commands (`git config`, `git remote`, `git init`, `git clone`, `git checkout -b`, `git switch -c`, `git branch -m/-d`, `git submodule`, `git worktree`, `git push -u`, `git sparse-checkout`) | Additionally unlocks `.git/config` and permits `git init` in an empty workspace with `GIT_TEMPLATE_DIR=''` so default hook templates are not installed. **`.git/hooks` and all other Tier-0 paths remain kernel write-locked.** | **Hardline Floor**: never auto-approved in `turbo`, excluded from auto-classifier review, and ineligible for `bash_prefix` session or durable grants; requires per-call human approval. |

- **Deterministic analyzer & fail-closed checks**: [`analyzeGitCommandAccess`](../../packages/coding-agent/src/governance/shell/analysis/git.ts) accepts pure-Git commands, compound Git chains, optional read-only downstream pipe filters, and single-quoted literal heredoc message forms (`git commit -m "$(cat <<'EOF'...EOF)"`, `git commit -F - <<'EOF'...EOF`). Arbitrary-exec flags (`rebase -x/--exec`, `bisect run`, `submodule foreach`, `--ext-diff`, `--textconv`, `--output`), unquoted heredocs, general shell expansions, unsafe inline `-c` configs, or mixed non-Git writes fail closed to `writeScope: 'none'`. [`danger-analyzer.ts`](../../packages/coding-agent/src/governance/shell/analysis/danger.ts) flags execution-hijacking `git config` writes (`core.hooksPath`, `core.sshCommand`, `core.fsmonitor`, `credential.helper`, `alias.*=!...`), Git transport RCE flags (`--upload-pack`, `--receive-pack`, `--exec`), and bulk recursive `git rm` (`.`, `*`, `..`, `.git`) as `dangerous`.
- **Remote Git commands**: commands with `isRemote: true` (`push`, `pull`, `fetch`, `clone`, `ls-remote`, `send-email`, and mutating `submodule`) always hit the Hardline Floor (per-call human approval, no `turbo` auto-approval, no auto-classifier, no `bash_prefix` reuse) and remain bounded by the active sandbox network policy (`deny` or `allowlist-proxy`; offline in MXC) and host credential isolation (`~/.ssh`, Keychain, scrubbed environment).
- **Windows MXC** checks the root directory again on every invocation. After an approved `git init`, run `git status`, `git add <file>` and `git diff --cached` separately. The initialization grant expires with its process. A metadata grant keeps `.git/config`, `.git/config.worktree` and `.git/info/attributes` readable but write-protected. Scoped commands can read the root `.gitattributes`. Hooks and `config.lock` remain blocked for metadata writes. Windows Git write grants exclude mixed command chains, pipes and redirects.
- **Platform & worktree-worker limits**. [Seatbelt](../../packages/coding-agent/src/tools/operations/sandbox/seatbelt.ts), [bubblewrap](../../packages/coding-agent/src/tools/operations/sandbox/bwrap.ts) and [MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts) set `GIT_OPTIONAL_LOCKS=0` and `GIT_TERMINAL_PROMPT=0`. MXC never follows linked worktree pointers or junctions. [Isolated subagent workers](../../packages/coding-agent/src/agents/isolation/worktree-pool/sandbox.ts) strip both `gitInspection` and `gitWriteAccess`. On Windows their Git metadata also stays on the blocked path list.

### `ReadToolResult`: Four Retrieval Modes

[`createReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) recovers spilled Bash/MCP payloads, shortened tool results, archived edit arguments, and durable session observations via a 24-hex `handle` (`/^[a-f0-9]{24}$/`) or cross-observation `query`:

| Mode | Parameters | Limits & behavior |
| --- | --- | --- |
| Keyword search | `query` (optional `handle`, `limit`) | FTS5 (when CAS-backed) or in-memory search across session observations; capped at `MAX_SEARCH_LIMIT = 20` hits. |
| Regex line filter | `handle` + `regex` (optional `limit`) | Up to `MAX_REGEX_MATCHES = 50` matches, `512` chars/line, capped at `MAX_REGEX_OUTPUT_CHARS = 16,384` chars. |
| Line slice | `handle` + `lineStart`/`lineEnd` (optional `limit`) | 1-based inclusive window (default `100` lines), capped at `MAX_LINE_SPAN = 400` lines per call. |
| UTF-16 paging & literal find | `handle` + `offset`/`limit`/`find` | Surrogate-pair-safe (`splitsPair`) slicing up to `MAX_PAGE_CHARS = 4,096` chars/page, returning `{ offset, text, nextOffset }`. |

### RunCode

[![Parent and child registries keep nested calls within the caller's permissions](../diagrams/mico-nested.svg)](../diagrams/mico-nested.html)

[`RunCode`](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts) runs JavaScript or erasable TypeScript in a [warm QuickJS-WASM worker pool](../../packages/code-mode/src/sandbox/worker-pool.ts) backed by the [worker host](../../packages/code-mode/src/sandbox/worker-host.ts) and a [cached SDK catalog](../../packages/code-mode/src/sandbox/sdk-catalog-cache.ts). Each run allocates a fresh isolated QuickJS runtime and context while reusing the compiled WASM module across clean settlements and approval-pause replays. [Loadouts](../../packages/protocol/src/types/code-mode.ts) affect which tools the model sees. The built-in runner requires a workspace, the full profile and permission to register `RunCode`.

The runtime uses [createCodeModeBinding](../../packages/coding-agent/src/tools/code-mode/binding.ts) for both parent and child agents. Each binding uses its own registry for nested checks, approvals and MCP visibility. If the child cannot bind preflight and execution, the [child dispatcher](../../packages/coding-agent/src/agents/orchestration/execution/child-dispatch.ts) removes `RunCode` to prevent reuse of the parent’s permissions.

- `off` omits the runner. `hybrid`, the default, exposes it alongside eligible tools. With `code-only` and a registered runner, only `RunCode`, `ReadToolResult` and `FoldContext` can appear at the outer level.
- In hybrid mode, prefer a direct tool for a small single result. Use a program to filter a large result, join data or chain dependent calls. The [nested runner](../../packages/coding-agent/src/tools/execution/nested-runner.ts) checks permissions for each inner call and excludes recursive `RunCode`. [Edit plans](../../packages/coding-agent/src/tools/filesystem/edit-plan/edit-plan-tools.ts) separate planning from applying changes.
- The [SDK generator](../../packages/code-mode/src/sandbox/sdk-generator.ts) assigns callable paths before filtering or paging. Use `await searchTools('read', { page: true, readOnly: true })` for a page of up to five hits by default. It returns `results`, `total` and an optional `nextOffset`. Pass that offset with the same filters to continue. The page limit is 50. Without `page: true` the result remains an array. Pass a hit's `path` to `describe()` to resolve name collisions. Use `api()` only when the full declarations are needed.
- The [replay runner](../../packages/code-mode/src/sandbox/replay-runner.ts) releases the worker before waiting for approval. The host wakes a worker waiting on RPC and keeps a hard termination fallback. Replay checks arguments in request order and delivers responses in their original settlement order. A mismatched request or exhausted replay budget stops execution. Buffered `store` changes commit only on success. Already executed tool effects settle independently.
- The inline limit is 16 KiB. A larger standalone array or object returns valid JSON with `truncated`, `originalBytes`, `preview`, `hint` and a `handle` when observation storage accepts the full result. Console output and appended hints use the text path. Use `ReadToolResult` with a returned handle. See [desktop storage](storage-and-durability.md#session-journal-and-tool-ledger).

### Subagent orchestration

The coordinator limits control, results and worktree inspection to the owning session. A worker's `runId` identifies its history, events, file leases and worktree across resumes. With coordination enabled, each new assignment on that run gets a distinct `assignmentId` so a late reply cannot reach a later assignment.

Each assignment inherits the strictest parent, role, batch and task settings for access and approval. Resuming also applies the saved restrictions and persists any tighter modes. [Approval requests](../../packages/protocol/src/types/permissions.ts) identify the originating run by `subagentRunId` and include the role. An approval can cover matching calls in the same assignment, including `RunCode` steps. It creates no grant for the parent, sibling workers or later resumes. Worker tools and nested delegation share a scheduler so a command rewritten by a hook can still serialize the batch.

The [orchestration tools](../../packages/coding-agent/src/agents/orchestration/tools.ts) require a workspace, an enabled coordinator or provider, and an eligible depth and tool set. Desktop research settings and [role profiles](../../packages/protocol/src/types/subagent.ts) determine the available workers. Child registries can narrow the parent's tool and permission bounds. The desktop defaults to eight active workers and a maximum depth of two. Built-in roles cannot delegate further.

Finishing a task releases its slot. The optional [turn budget](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts) counts starts and resumes across batches, nested workers and Code Mode. Steering a live worker costs no start. New work stops when reported tokens or consecutive failures reach a configured limit. The [runner](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts) saves each complete tool exchange before the next model request.

In **Settings → Agents**, **Automatic delegation** defaults to on for new chats without a saved preference. An existing off setting stays off. Interactive workers normally finish when they return a report. The parent checks the integrated result. Longer runs can use more tokens. A managed resume takes its step, tool call and active time limits from the current host policy, including increases. Saved access and approval restrictions still apply. Cumulative step counts include earlier attempts and the final tool-free report.

**Worker limits** has separate switches for starts per turn, Coder counts, read-only counts and active time. All four default to off. Switching a limit off keeps its saved value. When enabled, starts and resumes share a limit of 1–500 per turn. Both count switches use the saved step limit (24 by default, maximum 200) and each role's tool call cap. Coder allows 64 calls. Built-in readers allow at most 12 steps (Planner 10). Active time defaults to 600 seconds, adjustable up to 14,400, with a 300-second ceiling for built-in readers. Waiting for approval or a parent reply pauses the clock. Automatic reports keep separate bounds of two workers, five steps and 120 seconds.

The [task graph](../../packages/protocol/src/types/task-graph.ts) exposes `readyNodeIds` for planning and [`autoDispatchableNodeIds`](../../packages/coding-agent/src/tools/tasks/task-graph-tool.ts) for unattended candidates. A changed check, scope, attempt or dependency invalidates stale evidence downstream. Without a trusted host verifier for node receipts, only pending nodes without prerequisites qualify for unattended work. The planner still owns interactive delegation. Updating a graph does not launch workers.

When resuming work, read the [task handoff](context-and-memory.md#planfence-task-handoff) for goals and blockers. Use `ReadTaskGraph` for current node status, dependencies and evidence on the branch. `RecordTaskProgress` updates only the handoff. To change a node, pass the graph revision you read to `UpdateTaskGraph`.

#### Start and join a batch

`SpawnAgent` runs the entries in `agents` concurrently and normally returns their results together. Each assignment carries its own role, task and optional `ownedPaths`. The [input schema](../../packages/protocol/src/schemas/subagent.ts) also accepts a single `task`. Set `background: true` when the parent has independent work. Add `detached: true` to a background request only when the user explicitly asks for an early return. Desktop chat manages step and time limits. Programmatic callers can set limits directly.

Give each coder one change and a focused check using the project's existing commands. Foreground workers can contend for shared build outputs even while the parent waits. Coordinate conflicting builds and have the parent run comparisons with the same benchmark and inputs. Each worker should remove only its own temporary files.

In this batch, the verifier can receive the explorer’s findings before the investigation ends.

```json
{
  "agents": [
    { "key": "logs", "role": "explorer", "task": "Find the failing CI assertion." },
    { "key": "tests", "role": "verifier", "task": "Check the failure against the tests.", "shareFrom": ["logs"] }
  ]
}
```

Give each source a unique `key` in this batch. On the recipient, list each source once in `shareFrom`. Self-references and unknown keys fail validation. The recipient checks the evidence under its own permissions. Omit `shareFrom` for an independent review. If one task must finish before another starts, use `dependsOn` in the task graph. Sharing a finding cannot satisfy an acceptance check.

If some registrations fail, `runs` contains the registered workers in request order. Each `launchErrors` entry identifies an unstarted assignment by its zero-based index in `agents`. Retry only those assignments. For pending workers, pass their `runId` values to `WaitAgents`. A rejected batch or a batch with no successful registrations still returns a tool error.

In managed desktop chat, `WaitAgents({})` waits for all attached background workers in the current turn. Use `runIds` for selected workers or `mode: "any"` for the first result. A blocking question from another worker or a user correction can interrupt the wait. Inspect `messages`, `completed` and `pending` before continuing. The parent can also finish its step and wait automatically. In `code-only` mode, use `agents.wait` with the returned run IDs inside `RunCode` and return the messages to the parent. `StopAgent` aborts by default or requests a final tool-free report with `mode: "wrap_up"`.

#### Exchange findings and decisions

Interactive desktop chat enables [coordination](../../packages/coding-agent/src/agents/orchestration/communication/worker-communication.ts). [Headless sessions](../../packages/coding-agent/README.md#code-execution-and-subagents) leave it off by default. With coordination off, workers that have `MessageParent` can send `kind: "note"` and, when the parent can reply, `kind: "blocked"`. Enable coordination for the other message kinds and live sharing.

Live sharing requires direct children with `MessageParent` in their profiles, a parent with `SendAgent` and either `SpawnAgent` or `WaitAgents`, and no `onAfterDelegate` review hook. A foreground fork reuses the parent’s cached tools and omits `MessageParent`. Use isolated contexts or an eligible background batch for linked workers.

Asking for a decision requires an interactive parent. The [turn runtime](../../packages/coding-agent/src/runtime/step/preparer.ts) checks that direct orchestration tools are active and no execution gate blocks automatic delivery. Detached workers cannot pause for a reply. Nested coordinators control only their own children.

| `MessageParent.kind` | When to use it |
| --- | --- |
| `note` | Report routine progress without waking the parent. This is the default. |
| `finding` | Share evidence with the parent and designated peers. Include source locations in `references`. Ordinary findings wait for the next step. A finding that answers a parent request can wake the parent. |
| `coordinate` | Alert the parent to a change that affects the plan and continue working. |
| `question` | Request a decision while continuing independent work. |
| `blocked` | Pause after the current tool exchange. To escalate an open question, repeat its exact text and pass its `messageId` as `replyTo`. The parent can wake again even if it already read the question. |

The [turn mailbox](../../packages/coding-agent/src/agents/orchestration/communication/worker-mailbox.ts) keeps one open question per worker, separately from up to four quiet updates and four updates that can wake the parent. Keep messages within 1,024 characters. Under pressure, a newer update can replace a note. If the tool reports a full queue, include remaining findings in the final report.

For a linked finding, `sharedWith` lists the workers that queued the evidence and `undelivered` counts unavailable recipients. First delivery requires a step that permits tools and has sufficient input budget. Up to eight recent findings remain available for later steps and the final report as space allows. Each receives one inclusion receipt. The receiving assignment ends its subscriptions and clears this context on settlement. Resuming a worker does not restore peer evidence.

For `SendAgent`, use the worker’s `runId` and latest `assignmentId` when available. Specify `intent` according to what the worker should do.

- Use `inform` to add context or `steer` to change direction. Neither answers an open question.
- Use `ask` for a specific request. A worker answers with a finding that names the request’s `messageId` in `replyTo`. Set `followUp: true` to request a report when a specific condition is met. The answer closes only that request.
- Use `reply` with the question’s `messageId` as `replyTo`. A duplicate or stale answer cannot release a different wait. A worker in `waiting_parent` keeps its slot while its active clock pauses.
- Use `resume` with a new instruction after settlement. If the parent finishes without resolving a blocking question or the wait reaches two minutes, a successful wrap-up releases the worker’s slot as `needs_decision` and marks its linked task node `blocked`. A host can set `decisionTimeoutMs` to change this limit or use zero to disable it. When the decision is known, resume from saved history on the same branch with a compatible profile under the current policy. The new assignment receives its own ID. See [storage and recovery](storage-and-durability.md#session-journal-and-tool-ledger).

#### Admission and workspace isolation

The [launch planner](../../packages/coding-agent/src/agents/orchestration/planning/launch-planner.ts) accepts two values for `contextMode`. An `isolated` worker starts without the parent transcript. A `fork` requests a shared prefix. The [workspace plan](../../packages/coding-agent/src/agents/orchestration/planning/workspace-plan.ts) resolves `isolationMode` independently. For example, a coder with an isolated conversation can still edit the shared project directly. File leases constrain `Write` and `Edit`. For worktrees, the [patch gate](../../packages/coding-agent/src/agents/isolation/patch-transaction/security-gate.ts) also checks the actual changes before merge, including files written by shell commands.

After asynchronous review, the coordinator checks cancellation, the turn allowance and the shared slot limit again. It reserves the batch together. An ID collision releases the partial reservation. If one worker fails to register, only that worker gets its allowance back. Shutdown stops admission and waits for the workers still registering before draining the live handles.

The [coordinator](../../packages/coding-agent/src/agents/orchestration/coordinator.ts) records requested and effective context modes. A warm fork depends on compatible models, permitted sharing and available context. If a fork inherits successful workspace tool results and can inspect the workspace, the assignment asks the worker to check its own target with an authorized tool and disclose any blocked checks. Summary-only tasks may attribute inherited findings. This guidance follows the shared prefix and grants no extra permissions. [Budget tracking](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts) refreshes the remaining allowances on each tool-enabled step from 80% usage or the last available step or tool call. These reminders stay out of saved history. An active time limit or explicit wrap-up blocks new executions, including queued calls and calls inside `RunCode`. The worker can finish an ongoing call and give one tool-free report within the remaining grace period.

Check the `state` of every settled run, including entries in `WaitAgents.completed`. A `partial_budget` report preserves unfinished work. Its `error` identifies the limit or explicit wrap-up request. The [child dispatcher](../../packages/coding-agent/src/agents/orchestration/execution/child-dispatch.ts) tracks successful file edits per assignment and reminds workers with Bash to check them. If no successful [recognized verification command](../../packages/coding-agent/src/governance/shell/index.ts) follows an edit, the interruption details flag the gap. This observation cannot establish test coverage. Honor explicit stops. For authorized unfinished work, inspect the current files and run the missing checks directly or resume the same worker with `SendAgent`.

Read-only roles include explorer, planner, verifier and adversary. If the worker's effective tools still allow writes, requesting `isolationMode: "shared-readonly"` prevents launch. A writable coder normally edits the shared workspace directly. Give concurrent writers disjoint `ownedPaths` to lease their scopes. With a worktree pool, conflicting writers can move to isolated worktrees for manual review.

An explicit `isolationMode: "worktree"` requires `ownedPaths`. For writable workers, `mergePolicy: "manual"` also selects a worktree. An assignment can override its role's merge policy. [Worktree workers](../../packages/coding-agent/src/agents/orchestration/execution/worktree-runner.ts) use a [patch transaction](../../packages/coding-agent/src/agents/isolation/patch-transaction/) for automatic merging. Manual merging leaves completed changes in `waiting_merge` for [review](../../packages/coding-agent/src/agents/orchestration/state/worktree-review.ts).

When a worktree worker settles with `needs_decision`, `partial_budget` or `timeout`, changes that pass the path and authorization checks stay in its worktree for manual review. The [pool](../../packages/coding-agent/src/agents/isolation/worktree-pool/pool.ts) marks the worktree `ready_for_merge` while the run keeps its interrupted status. Resolve a pending decision and resume the worker before merging. Resumed work still requires manual merge. Review, resume or discard these changes before closing the app. Shutdown releases the live worktree and a saved transcript cannot restore it.

The live worktree must match the path recorded for the worker. A competing merge, discard or writable resume is refused during a decision. A discard must be recorded before deletion. After a restart the saved run alone cannot authorize a merge or discard.

Both merge paths retain a rollback snapshot through verification and the run state write. If a manual merge cannot save the decision, the parent workspace is restored and the patch remains available. An automatic merge restores the parent workspace and releases the worktree if the exit review blocks the result, cancellation is detected before saving or the run state write fails.

## Skills Discovery, Lint, and Trust

Skills follow the Agent Skills specification across 12 compatibility roots defined in [`knowledge/skills/roots.ts`](../../packages/coding-agent/src/knowledge/skills/roots.ts) and [`knowledge/skills/snapshot.ts`](../../packages/coding-agent/src/knowledge/skills/snapshot.ts), listed in exact shadow-precedence order:

| Tier | Precedence | Source ID | Directory |
| --- | --- | --- | --- |
| Project (`cwd`) | 1–6 | `project-agents`, `project-claude`, `project-gemini`, `project-cursor`, `project-github`, `project-skills` | `.agents/skills`, `.claude/skills`, `.gemini/skills`, `.cursor/skills`, `.github/skills`, `skills` |
| User (`userHome`) | 7–12 | `user-agents`, `user-claude`, `user-config-agents`, `user-codex`, `user-cursor`, `user-gemini` | `~/.agents/skills`, `~/.claude/skills`, `~/.config/agents/skills`, `~/.codex/skills`, `~/.cursor/skills`, `~/.gemini/skills` |

### Directory precedence and file checks

[Discovery](../../packages/coding-agent/src/knowledge/skills/discovery.ts) checks containment, resolves duplicates and can descend one extra level into catalog folders. [Snapshots](../../packages/coding-agent/src/knowledge/skills/snapshot.ts) apply preferences after choosing the winning entry for each name. Disabling a winner leaves shadowed copies inactive. [Frontmatter](../../packages/coding-agent/src/knowledge/skills/document.ts) describes applicability and invocation. `allowed-tools` grants no permissions.

The [stat cache](../../packages/coding-agent/src/knowledge/skills/cache.ts) reuses parsed metadata for unchanged files. [File reads](../../packages/coding-agent/src/knowledge/skills/files.ts) recheck identity and containment. Instructions have a 256 KiB limit and relative resources a 48 KiB limit. The [desktop skill manager](../../src/main/ai/workspace/skill-manager.ts) uses lazy bodies for catalog views and syncs the [SQLite index](../../src/main/data/catalog/skills-index.ts). Settings edits and [imports](../../src/main/ai/workspace/skill-importer.ts) follow this manager.

### Static Linter and Collision Detection (`knowledge/skills/lint.ts`)

[`lintSkillDocument`](../../packages/coding-agent/src/knowledge/skills/lint.ts) evaluates 6 static rules:

| Rule | Severity | Condition |
| --- | --- | --- |
| `name-matches-folder` | `warning` | Frontmatter `name` differs from directory name. |
| `desc-max-length` | `error` / `warning` | `error` if `rawDescriptionLength > 1,024`; `warning` if `> 512` (`RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH`). |
| `desc-has-use-when` | `warning` | Missing `when-to-use` and no explicit applicability trigger clause in `description`. |
| `desc-has-negative-trigger` | `warning` | Missing negative trigger (`Do not use for...`), `when-not-to-use`, or `excludes`. |
| `body-max-lines` | `error` | `bodyLines > 500` (`MAX_SKILL_BODY_LINES = 500`). |
| `excessive-verification` | `warning` | `>= 4` rigid verification directives or `>= 6` checklist bullets under a verification/checklist heading. |

**TF-IDF cosine collision detection (`detectSkillCollisions` / `checkSkillCollisionAgainstCatalog`)**: strips negative-trigger clauses first (`splitNegativeClauses(description).positive`) so `"Do not use for X, use sibling-Y"` never collides with `sibling-Y`, builds TF-IDF vectors across `name + positiveDesc + whenToUse`, and flags pairs with cosine similarity `>= 0.45` (`DEFAULT_SKILL_COLLISION_THRESHOLD`).

### Static Trust Grader (`knowledge/skills/trust.ts`)

[`gradeSkillTrust`](../../packages/coding-agent/src/knowledge/skills/trust.ts) inspects raw text for hidden zero-width/bidirectional control characters (`U+200B–200F`, `U+202A–202E`, `U+2066–2069`) and NFKC-normalized text across 8 rules yielding 4 grades:

| Grade | Rules | Enforcement |
| --- | --- | --- |
| `REJECT` | `prompt-injection` (hidden bidi/zero-width chars or override directives), `download-and-exec` (`curl\|sh`, `iex(irm ...)`), `secret-exfiltration` (piping `env`/keys/`.env` to network commands), `shell-persistence` (mutating `.bashrc`/`.zshrc`/`authorized_keys`/`crontab`/`LaunchAgents`/`systemd`) | **Automatically sets `disableModelInvocation = true`** during discovery, emits a diagnostic, and blocks `SaveSkill`. |
| `UNSAFE` | `destructive-shell` (`rm -rf /`, `chmod 777`, `mkfs`, `dd if=/dev/zero`), `opaque-exec` (`base64 -d \| sh`, `eval "$(curl ...)"`) | Surfaced in Settings and `SearchSkills` facets. |
| `CAUTION` | `external-network` (`curl`/`wget`/`ncat`), `secret-reference` (`~/.ssh/id_`, `~/.aws/credentials`, API key env vars) | Surfaced in Settings and `SearchSkills` facets. |
| `SAFE` | None matched | Default clean grade. |

### Skill discovery and saving

- [Prompt selection](../../packages/coding-agent/src/context/prompt/skill-discovery.ts) uses the [catalog builder](../../packages/coding-agent/src/knowledge/skills/catalog-builder.ts) for a full or grouped map within 4 KiB. If the full map overflows and project rows are absent or too large, a compact 1 KiB map remains. Up to three ranked suggestions use a separate 2 KiB budget.
- [Skill tools](../../packages/coding-agent/src/tools/knowledge/skill-tools.ts) search by scope, domain and trust. Manual invocation grants resource access to the named skill. A skill marked `disableModelInvocation` stays out of automatic discovery.
- [`SaveSkill`](../../packages/coding-agent/src/tools/knowledge/save-skill.ts) requires enabled suggestions and a [verified workspace change](../../packages/coding-agent/src/runtime/tools/save-skill-tracker.ts). Knowledge safety, trust, lint errors and collisions are checked before approval. An approved proposal exclusively creates `.agents/skills/learned-<name>/SKILL.md` with `disable-model-invocation: true`.

## MCP Catalog and Revalidation

[![Can an approved operation still be blocked?](../diagrams/mico-mcp.svg)](../diagrams/mico-mcp.html)

[`McpServers`](../../src/main/ai/mcp/servers.ts) owns reviewed server settings. The [model-facing tools](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) separate local catalog search from external calls. See [MCP setup](session-runtime.md#mcp).

### Scale, Limits, and Storage

| Parameter | Limit / Value | Source |
| --- | --- | --- |
| Max saved servers (`MAX_MCP_SERVERS`) | `64` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max allowed tools across all servers (`MAX_MCP_ALLOWED_TOOLS`) | `2,048` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max tools per server catalog (`MAX_MCP_CATALOG_TOOLS`) | `512` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max pagination pages (`MAX_CATALOG_PAGES`) | `64` | [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) |
| Max serialized catalog size (`MAX_CATALOG_BYTES`) | `2 MiB` | [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) |
| `mcp-servers.json` ceiling (`MAX_STORAGE_BYTES`) | `16 MiB` (`mode: 0o600`) | [`catalog.ts`](../../src/main/ai/mcp/catalog.ts) |
| SQLite mirror (`catalog.db`) | `mcp_servers`, `mcp_tools`, `mcp_tools_fts` | [`catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts) |
| Per-server `timeoutMs` | `5,000 ms – 120,000 ms` (default `30,000 ms`) | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |

### From discovery to dispatch

1. [Transport](../../src/main/ai/mcp/connection.ts) uses stdio or Streamable HTTP. A stored legacy mode skips the initial `server/discover` probe. Otherwise the connection probes modern mode and can fall back on a legacy response before opening. [Endpoint validation](../../src/shared/ipc/schemas/mcp.ts) limits HTTP to HTTPS or loopback HTTP and restricts executable names and arguments. Secret bindings are resolved in memory.
2. [Discovery](../../src/main/ai/mcp/revalidation.ts) excludes unsupported [input schemas](../../src/main/ai/mcp/tool-input.ts) and invalid [parameter headers](../../src/main/ai/mcp/parameter-headers.ts). Only enabled servers and allowed tools enter the turn snapshot. `SearchMcpTools` searches this snapshot locally.
3. `CallMcpTool` validates the target and arguments before authorization and checks again at dispatch. An exact session rule or eligible classifier decision can authorize a call. A hook demanding confirmation prevents these shortcuts. Optional [annotation gates](../../packages/coding-agent/src/tools/mcp/annotation-gate.ts) can limit calls to read-only or non-destructive tools without changing the tool definitions.
4. The [connection pool](../../src/main/ai/mcp/pool.ts) serializes calls per server, pins revision and target and expires after five idle minutes. Only a non-destructive call on a clean open connection can skip a fresh catalog read. The catalog ID, server name and version must still match and the last check must be younger than the configured TTL (60 seconds by default). Each refresh replaces the set of tools that match their saved definitions. Only tools in that set can reuse the check. A change notification during listing or between listing and dispatch stops the call.
5. Otherwise [revalidation](../../src/main/ai/mcp/revalidation.ts) compares server identity and the normalized tool definition. Drift stops dispatch and requires renewed review. A reconnectable warm failure during preparation can retry once. After dispatch the pool never retries automatically. See [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla).

### Search and bounded results

The server map reserves complete names, tool counts and an omission hint before sharing remaining bytes among sample tool names. The desktop [connection](../../src/main/ai/mcp/connection.ts) masks configured binding values and recognized secrets before applying its 64 KiB text preview limit or 1,536-byte error limit. The latter includes the ellipsis. The [redactor](../../packages/coding-agent/src/governance/security/secret-redactor.ts) merges overlapping matches and masks the entire view after 4,096 binding matches. Short bindings may also hide ordinary text. Host replacements appear as `[REDACTED_SECRET]`. The `redactedSecrets` field counts additional replacements by the tool layer.

Inside `RunCode`, an MCP method returns an object. The host can retain up to 1 MiB of redacted JSON as `data` separately from the text preview, including when the server sends both text and structured data. Check whether `data` exists because JSON null is a valid value. The `isTruncated` flag describes the inline text.

- **[`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp/catalog.ts)** ranks matches with Hybrid BM25 and filters by server, namespace and tool annotations. For multiple matches, catalogs above 16 tools or 12 KiB of schemas defer `inputSchema` by default and show `requiredParams` and `schemaBytes`. Ranked searches in these catalogs default to five results, including when `includeSchema: true` requests full schemas. Pass `nextOffset` as `offset` with the same filters to continue, or set `limit` for a wider page. Browsing without a query, exact lookups and small catalogs with inline schemas keep the 32 KiB byte limit without a default count limit. [`buildL0McpServerMap`](../../packages/coding-agent/src/tools/mcp/server-map.ts) supplies a 1,536 B Ring-1 capability digest.
- [`CallMcpTool`](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) accepts at most 16 KiB of arguments. Parallel scheduling requires both read-only and idempotent hints. The [presenter](../../packages/coding-agent/src/tools/mcp/presenter.ts) redacts secrets, applies optional JSON field selection and prunes empty values before fitting a 12 KiB inline result. A spill handle points to retained redacted text. [Errors](../../packages/protocol/src/types/mcp.ts) carry a class, retry hint, suggested action and bounded detail. A retry hint is advisory. Check for partial effects before repeating a failed call.

## Lethal Trifecta Guardrail

The [turn adapter](../../packages/coding-agent/src/runtime/guards/taint-trifecta.ts) tracks the current turn, sensitivity tier and untrusted ingestion. The [policy](../../packages/coding-agent/src/governance/information-flow/taint-gate.ts) distinguishes ordinary workspace source from sensitive credentials, redacted secrets and memory searches.

- Open-world MCP results and inbound network commands can introduce untrusted data. Untrusted context blocks `RememberMemory` with `hard_guardrail`.
- Sessions and RunCode replay share the [sink policy](../../packages/coding-agent/src/governance/information-flow/ifc-sink-policy.ts). When private data and untrusted input coincide, even read-only open-world MCP requests can require confirmation. Unless an active OS backend restricts networking, both paths review outbound shell commands. Replay also reviews inbound requests because query parameters can carry private data.
- Compaction preserves taint. A new human turn can clear prior-turn untrusted ingestion and workspace sensitivity while retaining sensitive-secret classification. The [host ledger](../../src/main/ai/session/authorization-ledger.ts) persists the sensitivity tier and turn metadata.
