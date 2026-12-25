# Workspace Tools, Skills, MCP, and Security Guardrails

[简体中文](tools-skills-mcp.zh-CN.md) · [Architecture hub](README.md) · [ADRs](../adr/README.md)

Mico separates model proposals from host execution authority ([ADR-006](../adr/006-side-effect-governance.md)). Every built-in workspace tool, skill catalog entry, and external MCP server passes through deterministic policy gates before reading sensitive files, mutating the workspace, spawning processes, or crossing network boundaries. Follow the [tool execution diagram](../diagrams/mico-tool-execution.html) ([SVG](../diagrams/mico-tool-execution.svg)) alongside this reference.

Jump to [Workspace Tools and Sandbox](#workspace-tools-and-sandbox) · [Skills Discovery, Lint, and Trust](#skills-discovery-lint-and-trust) · [MCP Catalog and Revalidation](#mcp-catalog-and-revalidation) · [Lethal Trifecta Guardrail](#lethal-trifecta-guardrail)

## Workspace Tools and Sandbox

Built-in workspace capabilities are composed by [`createWorkspaceTools`](../../packages/coding-agent/src/tools/workspace-tools.ts) and dispatched through [`ToolRegistry`](../../packages/coding-agent/src/tools/registry.ts). Each tool defines a single `z.strictObject` schema via [`defineAgentTool`](../../packages/coding-agent/src/tools/contract.ts) that drives both provider JSON Schema projection and runtime validation, with fail-closed defaults (`isConcurrencySafe: () => false`, `operation: () => ({ kind: 'unknown' })`).

### Profiles, Interceptors, and Pluggable Operations

The [batch scheduler](../../packages/coding-agent/src/tools/execution/batch.ts) runs up to six adjacent concurrency-safe calls per batch at once. It reviews interceptor rewrites before grouping and executes unsafe calls alone. Free slots accept the next call while slower siblings run. A rejected dispatch or cancellation stops new admissions and lets active work drain. Ordinary tool error results still settle. Replay preserves submission order.

| `ToolProfile` | Included built-in tools (when `cwd` is bound) |
| --- | --- |
| `'minimal'` | `Read`, `Write`, `Edit`, `Bash` |
| `'read-only'` | `Read`, `Glob`, `Grep` |
| `'standard'` | `Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep` |
| `'full'` | All `'standard'` tools plus `RunToolProgram`, and conditional `ReadToolResult`, `DelegateResearch`, `ReadTaskProgress`/`RecordTaskProgress`, `SearchMcpTools`/`CallMcpTool`, `FoldContext`, `SearchSkills`/`LoadSkill`/`ReadSkillResource`, and `SearchMemory`/`RememberMemory`/`ForgetMemory` |

`createWorkspaceTools` defaults to `'full'` (while headless [`createHarnessTools`](../../packages/coding-agent/src/harness/active-tools.ts) defaults to `'minimal'`). Callers can further narrow or suppress built-ins with `includeTools` (or `onlyBuiltInTools: []` in [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/context.ts)), `excludeTools`, and `customTools`.

- **`ToolInterceptors`** ([`execution/interceptors.ts`](../../packages/coding-agent/src/tools/execution/interceptors.ts)): `beforeToolCall` receives deep-frozen input snapshots (`snapshotToolCall`) and returns `'allow'`, `'ask'`, `'block'`, or `'modify'` (with optional `askReason`). Errors and hook timeouts (`hookTimeoutMs`, defaulting to `10,000 ms`) fail closed to `'block'`. `afterToolCall` can patch `output`, `details`, or `isError`.
- **Extension adaptation**: [`ExtensionRunner.toToolInterceptors`](../../packages/coding-agent/src/extensions/runner.ts) adapts registered `onToolCall` and `onToolResult` handlers into `ToolInterceptors` using the runner's `hookTimeoutMs`, attaching hooks only when handlers exist so read-only extensions incur zero batch-serialization overhead.
- **Pluggable `WorkspaceOperations`** ([`operations/types.ts`](../../packages/coding-agent/src/tools/operations/types.ts)): callers may replace `read`, `write`, `edit`, `bash`, and `search` backends for virtualized workspaces, remote sandboxes, or deterministic tests without changing authorization or schema validation.

### Path Containment, Mutation Serialization, `Edit`, and Protected Paths

Local `Edit`, `HashlineEdit` and [transactional plans](../../packages/coding-agent/src/tools/code-mode-edit-plan.ts) require valid UTF-8 and bound both source and final content to 1 MiB. The reader preserves the BOM and rejects size changes during the read. Bulk replacements check expansion before building repeated text. Final checks include restored line endings and the BOM.

- **Canonical path containment and post-approval revalidation**: [`resolveWorkspacePath`](../../packages/coding-agent/src/tools/path-policy.ts) resolves both lexical and canonical (`realpath`) workspace roots and targets. When `allowMissing: true`, `resolveMissingPath` follows dangling symlinks (up to `40` hops) and resolves `..` segments iteratively (`MAX_DOT_DOT_ITERATIONS = 128`) without prematurely normalizing across symlinks. [`authorizeTool`](../../packages/coding-agent/src/tools/permissions.ts) invokes `target.revalidate()` after every approval wait (and `Read`/`SaveSkill` revalidate before I/O), aborting if the canonical target shifted while waiting for consent.
- **Same-path serialization**: [`withFileMutationQueue`](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts) serializes concurrent mutations targeting the same canonical path (case-folded on macOS and Windows; follows dangling symlinks up to `40` hops) while allowing mutations to distinct files to proceed concurrently.
- **Fuzzy-fallback `Edit`**: [`createEditTool`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) supports single and atomic multi-hunk replacements (`additional_edits`, up to `19` extra hunks; `MAX_WRITE_BYTES = 1 MiB`), preserves UTF-8 BOM (`\uFEFF`) and line endings (`\r\n` vs `\n`), attempts exact matching first before falling back to conservative NFKC/smart-quote/Unicode-dash/Unicode-space/trailing-whitespace fuzzy matching ([`edit-diff.ts`](../../packages/coding-agent/src/tools/filesystem/edit-diff.ts)), generates windowed unified diffs, and runs a fail-open `1,500 ms` post-write syntax diagnostic ([`syntax-check.ts`](../../packages/coding-agent/src/tools/filesystem/syntax-check.ts)) on `.json`, `.js`/`.mjs`/`.cjs` (`node --check`), and `.ts`/`.mts`/`.cts` (`stripTypeScriptTypes` + `vm.Script`).
- **Protected paths and approval policy**: [`isProtectedPath`](../../packages/coding-agent/src/tools/path-policy.ts) normalizes segments (NFKC, strips Windows NTFS Alternate Data Stream `:...` suffixes and trailing dots/spaces) and flags:
  - Protected directories: `.git`, `.mico`, `.claude`, `.vscode`, `.husky`, `.github`, `.cursor`, `.codex`, `.pi`, `.agents`, `.gemini`, `.devcontainer`, `.idea`, `.direnv`.
  - All 6 project skill roots (`PROJECT_SKILL_ROOTS`).
  - Protected files: `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `DESIGN.md`, build/hook/package/shell files (`package.json`, `pnpm-workspace.yaml`, `Makefile`, `GNUmakefile`, `Justfile`, `pyproject.toml`, `setup.py`, `setup.cfg`, `conftest.py`, `Cargo.toml`, `.cargo/config.toml`, `.pre-commit-config.yaml`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.yarnrc.*`, `.gitmodules`, `.gitattributes`, `.gitconfig`, `.env`, `.env.*`, `.envrc`, shell profiles).
  - Under [`canAutoApprove`](../../packages/coding-agent/src/tools/permission-policy.ts), writes to protected paths require explicit user approval in **both** `'default'` and `'acceptEdits'` permission modes. Optional `protectSensitiveReads` also gates reads of `.env`, `.env.*`, `.npmrc`, `.yarnrc*`, `.netrc`, and `.pypirc`. [`rememberDenials`](../../packages/coding-agent/src/tools/permissions.ts) caches denied `(toolName, input)` pairs per turn attempt.
- **File activity and scoped guidance**: [`FileActivity`](../../packages/coding-agent/src/workspace/file-activity.ts) tracks unverified modified paths between verification checks and lazily queues subdirectory `AGENTS.md` and frontend `DESIGN.md` guidance for tail-latched injection.

### `Read`: Lockfile Noise Guard and 29-Extension JumpTable Outline

[`createReadTool`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) reads complete UTF-8 line windows up to `MAX_READ_LINES = 2,000` lines or `MAX_READ_BYTES = 256 KiB` and enforces two context-hygiene guards:

- **Lockfile noise guard (`HIGH_NOISE_LOCKFILES`, 8 files)**: `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `bun.lock`, `composer.lock`, `poetry.lock`, and `Gemfile.lock`. Unbounded reads or reads with `limit > 200` (`MAX_LOCKFILE_DIRECT_READ_LINES = 200`) short-circuit before reading disk, directing the model to the companion manifest (`package.json`, `Cargo.toml`, `composer.json`, `pyproject.toml`, `Gemfile`), `Grep`, or a targeted `limit <= 200` window.
- **Automatic JumpTable outline**: triggers **only** when both `offset` and `limit` are omitted on an extension in `ALL_OUTLINE_EXTENSIONS` ([`workspace/symbol-outline.ts`](../../packages/coding-agent/src/workspace/symbol-outline.ts)) whose window exceeds `24 KiB` (`AUTO_OUTLINE_MIN_BYTES`) or `500` lines (`AUTO_OUTLINE_MIN_LINES`, or `hasMore`) and yields at least one extracted symbol. It preserves up to `40` verbatim header lines (`AUTO_OUTLINE_HEADER_LINES = 40`, capped at `8 KiB` against minified lines) plus up to `80` top-level symbols (`AUTO_OUTLINE_MAX_SYMBOLS = 80`) with `L<start>-L<end>` JumpTable ranges. Any explicit `offset` or `limit` bypasses auto-outline for exact verbatim reading.

| Extension group (`ALL_OUTLINE_EXTENSIONS` — 29 total) | Count | Extensions |
| --- | --- | --- |
| Core code (`OUTLINE_EXTENSIONS`) | 11 | `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, `.py`, `.go`, `.rs` |
| Extended code (`EXTENDED_CODE_OUTLINE_EXTENSIONS`) | 7 | `.c`, `.h`, `.cpp`, `.hpp`, `.java`, `.swift`, `.sh` |
| Document / markup / config (`DOCUMENT_OUTLINE_EXTENSIONS`) | 11 | `.md`, `.mdx`, `.json`, `.yaml`, `.yml`, `.sql`, `.css`, `.scss`, `.html`, `.vue`, `.svelte` |

### `Bash`: Environment Scrubbing, OS Sandboxing, Intent Classifier, and Pre-Spill Capture

[`createBashTool`](../../packages/coding-agent/src/tools/bash-tool.ts) executes foreground-only shell commands (`run_in_background: false`, default timeout `120,000 ms`, cap `600,000 ms`, inline output cap `MAX_BASH_OUTPUT_BYTES = 256 KiB` with tail-biased 25% head / 75% tail truncation and ANSI CSI/OSC stripping).

- **Environment scrubbing (`scrubbedParentEnv`)**: [`operations/process.ts`](../../packages/coding-agent/src/tools/operations/process.ts) strips variables matching `/KEY|PASSWORD|SECRET|TOKEN|AUTH|CREDENTIAL|COOKIE|PRIVATE/i`, cloud/CI prefixes (`AWS_*`, `AZURE_*`, `GCP_*`, `GITHUB_*`, `GH_*`), and exact names (`GOOGLE_APPLICATION_CREDENTIALS`, `NPM_TOKEN`, `ELECTRON_RUN_AS_NODE`), while injecting `NO_COLOR=1`, `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`. Unix runs the shell non-interactively (`-c`) so login profiles cannot re-export scrubbed secrets.
- **OS sandbox modes (`LocalBashSandboxMode`: `'none' | 'seatbelt' | 'bwrap' | 'auto'`)**: configured in [`operations/bash.ts`](../../packages/coding-agent/src/tools/operations/bash.ts). `'seatbelt'` ([`seatbelt.ts`](../../packages/coding-agent/src/tools/operations/seatbelt.ts)) generates a macOS `/usr/bin/sandbox-exec` SBPL profile allowing writes only to canonical `cwd`, temp roots, and `/dev/{null,tty,ptmx}` while re-denying writes to protected repository/config paths and optional `deniedReadPaths`. `'bwrap'` ([`bwrap.ts`](../../packages/coding-agent/src/tools/operations/bwrap.ts)) runs Linux `bwrap` with `--ro-bind / /`, `--unshare-pid`, `--die-with-parent`, `--tmpfs /tmp`, writable `--bind` on `cwd`, read-only overlays on protected paths, and `--tmpfs`/`/dev/null` masks on `deniedReadPaths`. `'auto'` selects `seatbelt` on macOS or `bwrap` on Linux when available; `failClosed: true` refuses unsandboxed fallback.
- **Process-group cleanup and post-exit pipe idle grace**: Unix spawns with `detached: true`; `terminateProcessTree` signals `-pid` with `SIGTERM` (`500 ms` grace) escalating to `SIGKILL` (`5,000 ms` deadline; Windows runs `taskkill.exe /f /t /pid`). After shell `exit`, `waitForChildProcess` runs a resetting `100 ms` (`DEFAULT_POST_EXIT_PIPE_IDLE_MS`) pipe-idle timer so flushing stdout/stderr completes without letting background descendants hang the command until timeout.
- **`nah`-inspired intent classification (`classifyBashCommandIntent`)**: zero-token deterministic classifier returning `'dangerous' | 'read_only' | 'workspace_verify' | 'standard'`. Flags five dangerous classes: `network_pipe_exec` (`curl|sh` / process substitution), `encoded_pipe_exec` (`base64 -d | sh`), `env_binary_hijack` (`LD_PRELOAD`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`, `BASH_ENV`, etc.), `destructive_fs_delete` (high-blast-radius `rm -rf`), and `destructive_git_history` (`git push --force`, `reset --hard`, `clean -f`, `checkout -- .`). `isReadOnlyBashCommand` gates parallel scheduling conservatively (no redirects, expansions, quotes, env assignments, or sensitive paths). `autoAllowSafeCommands` permits `read_only` and `workspace_verify` without prompting; `blockDangerousCommands` hard-blocks `dangerous` before approval.
- **512 KiB pre-spill capture**: while streaming, `executeShell` captures up to `MAX_BASH_CAPTURE_BYTES = 512 KiB`. When output overflows the `256 KiB` inline ceiling, `onFullOutput` writes the complete ANSI-stripped capture into `observations.storeExternal(...)` (persisted to durable CAS when an `ObservationBackingStore` is attached) **before** middle bytes are dropped, embedding the 24-hex `ReadToolResult` handle in the truncation notice.

### `ReadToolResult`: Four Retrieval Modes

[`createReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) recovers spilled Bash/MCP payloads, shortened tool results, archived edit arguments, and durable session observations via a 24-hex `handle` (`/^[a-f0-9]{24}$/`) or cross-observation `query`:

| Mode | Parameters | Limits & behavior |
| --- | --- | --- |
| Keyword search | `query` (optional `handle`, `limit`) | FTS5 (when CAS-backed) or in-memory search across session observations; capped at `MAX_SEARCH_LIMIT = 20` hits. |
| Regex line filter | `handle` + `regex` (optional `limit`) | Up to `MAX_REGEX_MATCHES = 50` matches, `512` chars/line, capped at `MAX_REGEX_OUTPUT_CHARS = 16,384` chars (`16 KiB` UTF-16). |
| Line slice | `handle` + `lineStart`/`lineEnd` (optional `limit`) | 1-based inclusive window (default `100` lines), capped at `MAX_LINE_SPAN = 400` lines per call. |
| UTF-16 paging & literal find | `handle` + `offset`/`limit`/`find` | Surrogate-pair-safe (`splitsPair`) slicing up to `MAX_PAGE_CHARS = 4,096` chars/page, returning `{ offset, text, nextOffset }`. |

### `RunToolProgram`, `DelegateResearch`, and `FoldContext`

- [`RunToolProgram`](../../packages/coding-agent/src/tools/tool-program.ts) schedules a read-only dependency graph with [independent limits](../../packages/coding-agent/src/contracts/tool-program.ts) of 12 steps, 24 total subcalls and six concurrent subcalls. Workspace reads, skill and memory searches, result retrieval, MCP discovery and eligible read-only idempotent MCP calls share the graph. Callers can select multiple outputs within a 16 KiB inline budget.
- **`DelegateResearch`** ([`delegate-research-tool.ts`](../../packages/coding-agent/src/tools/delegate-research-tool.ts), [`contracts/research.ts`](../../packages/coding-agent/src/contracts/research.ts)): fans out parallel read-only subagent investigations under strict budgets:
  - **Budgets**: `MAX_TASKS_PER_BATCH = 3`, `MAX_TASKS_PER_TURN = 6`, `MAX_MODEL_STEPS = 5`, `MAX_TOOL_CALLS = 8` read calls per worker, input budget `32,000` tokens (`'isolated'`) or `128,000` tokens default (`'fork'`, floor `32K`), `512 KiB` raw stream cap (`boundedResearchProvider`), `8,192`-char report cap, `TASK_TIMEOUT_MS = 120,000 ms` (`120 s`).
  - **Deterministic Premise-Guard (`validateResearchPremises`)**: rejects tasks asserting unlabelled `Fact:` or `Memory:` lines unless each line carries `[checked: ...]`, `[verified: ...]`, `[memory: ...]`, or `[hypothesis]` — or callers provide structured `premises: [{ kind, source, claim }]` (max `16`). Whenever structured `premises` or `[memory: ...]` tags are present, workers must end their report with a `Premise Verdicts:` section classifying each `[memory]` item as `confirmed`, `contradicted (evidence)`, or `not checked`.
  - **KV-cache `fork` mode**: when `mode: 'fork'` is requested, `allowFork !== false`, and the parent prompt cache is warm (`!idleTtlExpired`), `buildSettledForkPrefix` deep-clones the parent messages, pops any trailing unsettled assistant `tool-call` message, and reuses the parent's **verbatim Token-0 `tools[]`** and `sessionId` so Step 1 hits the provider's KV cache. Runtime dispatch remains pinned strictly to the read-only `reads` `ToolRegistry` (`Read`, `Glob`, `Grep`); final synthesis sets `toolChoice: 'none'` instead of mutating `tools[]`. Cold or unavailable prefixes fall back transparently to `'isolated'`.
- **`FoldContext`** ([`fold-context-tool.ts`](../../packages/coding-agent/src/tools/fold-context-tool.ts)): collapses a completed exploration span (`spanKey`, `gist <= 2,048` chars, up to `128` `coveredToolCallIds`) in the active working projection without mutating durable history or losing raw `ReadToolResult` handles. See [Observations, crushing, and folding](context-and-memory.md#observations-crushing-and-folding) for the full projection and persistence mechanics.

## Skills Discovery, Lint, and Trust

Skills follow the Agent Skills specification across 12 compatibility roots defined in [`skills/roots.ts`](../../packages/coding-agent/src/skills/roots.ts) and [`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts), listed in exact shadow-precedence order:

| Tier | Precedence | Source ID | Directory |
| --- | --- | --- | --- |
| Project (`cwd`) | 1–6 | `project-agents`, `project-claude`, `project-gemini`, `project-cursor`, `project-github`, `project-skills` | `.agents/skills`, `.claude/skills`, `.gemini/skills`, `.cursor/skills`, `.github/skills`, `skills` |
| User (`userHome`) | 7–12 | `user-agents`, `user-claude`, `user-config-agents`, `user-codex`, `user-cursor`, `user-gemini` | `~/.agents/skills`, `~/.claude/skills`, `~/.config/agents/skills`, `~/.codex/skills`, `~/.cursor/skills`, `~/.gemini/skills` |

### Containment, Layout Descent, Shadowing, Parsing, and TOCTOU Guards

A [skill snapshot](../../packages/coding-agent/src/skills/snapshot.ts) scans up to four roots concurrently with up to sixteen candidate probes per root. Results retain input order. Discovery skips `node_modules` and `.git` below a root, including canonical directory and document aliases into those trees. Hidden catalogs such as `.curated` and `.system` remain eligible.

- **Containment & 1-level catalog descent**: every root must resolve canonically inside its owner (`cwd` or `userHome`), and every skill directory and `SKILL.md` must stay contained via `assertContained`. Directories without a direct `SKILL.md` that resolve inside `canonicalRoot` are probed **one extra level deep** to support nested catalog layouts; external symlink aliases are skipped. Root and owner `(dev, ino)` and `realpath` identities are re-checked after discovery completes.
- **Deduplication & shadow precedence**: identical canonical `SKILL.md` paths are deduplicated first. Among distinct files sharing a `name`, the highest-precedence root wins (project always outranks user). Within the same scope tier (`project` or `user`), byte-identical (`contentHash` SHA-256) compatibility copies stay quiet; cross-tier overrides and divergent content emit shadowing diagnostics. User preference filtering (`disabledSources`, `disabledSkills`) runs **after** collision resolution so disabling a winner never activates an unreviewed shadowed copy.
- **Frontmatter parsing** ([`skills/document.ts`](../../packages/coding-agent/src/skills/document.ts)): parses YAML using the `core` schema (`uniqueKeys: true`, `maxAliasCount: 0`; unclosed `---` throws; missing frontmatter derives `name` from folder and `description` from the first non-empty line with a warning). Supports `name` (`/^[a-z0-9][a-z0-9._-]{0,63}$/`), `description` (truncated to `1,024` UTF-16 units in catalogs), `when-to-use` (`whenToUse`), `when-not-to-use` (`whenNotToUse`), `excludes` (up to `32`), `domain` (<= `64` chars), `tags` (up to `32`), `allowed-tools` (validated for compatibility; never grants permissions in Mico), `user-invocable` (default `true`), and `disable-model-invocation` (default `false`). Unsupported fields (`context`, `agent`, `hooks`, `model`, `effort`) emit warnings.
- **Separate budgets & TOCTOU protection** ([`skills/files.ts`](../../packages/coding-agent/src/skills/files.ts)): `MAX_SKILL_DOCUMENT_BYTES = 256 KiB` for `SKILL.md` instructions and `MAX_SKILL_RESOURCE_BYTES = 48 KiB` for relative resources (`ReadSkillResource` rejects absolute paths, backslashes, `..`, NUL bytes, non-UTF-8, and non-regular files). `readSkillFileWithStat` captures `(dev, ino)` across every lexical and canonical ancestor, opens the canonical leaf with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (preventing FIFO hangs), and verifies `realpath`, ancestor `(dev, ino)`, and `handle.stat()` both before and after reading.

### Stat-Gate LRU Cache, Lazy Body Mode, and `catalog.db` Mirroring

- **Cross-call stat-gate LRU cache** (`statGateCache` in [`skills/snapshot.ts`](../../packages/coding-agent/src/skills/snapshot.ts)): caches up to `MAX_STAT_CACHE_ENTRIES = 2,048` parsed entries and `MAX_STAT_CACHE_DOCUMENT_BYTES = 16 MiB` of pinned document text. On matching `canonicalDocument`, `folderName`, `(dev, ino, mtimeNs, ctimeNs, size)`, and `realpath` check, discovery reuses cached metadata, lint results, and trust grades without re-reading disk.
- **Lazy body mode (`{ lazyBody: true }`)**: omits retaining full `SKILL.md` bodies in memory; `readSkillBody(idOrName)` and `load(idOrName)` read on demand while verifying `(dev, ino, mtimeNs, ctimeNs, size)` match the turn snapshot.
- **`catalog.db` mirroring**: [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) (`skillCatalog` / `skillSettingsCatalog`) opens snapshots in `lazyBody: true` mode and syncs rows into SQLite `skill_entries` and FTS5 table `skills_fts` (`unicode61 remove_diacritics 2`, tracked by `catalog_revisions`) defined in [`src/main/data/catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts).

### Static Linter and Collision Detection (`skills/lint.ts`)

[`lintSkillDocument`](../../packages/coding-agent/src/skills/lint.ts) evaluates 6 static rules:

| Rule | Severity | Condition |
| --- | --- | --- |
| `name-matches-folder` | `warning` | Frontmatter `name` differs from directory name. |
| `desc-max-length` | `error` / `warning` | `error` if `rawDescriptionLength > 1,024`; `warning` if `> 512` (`RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH`). |
| `desc-has-use-when` | `warning` | Missing `when-to-use` and no explicit applicability trigger clause in `description`. |
| `desc-has-negative-trigger` | `warning` | Missing negative trigger (`Do not use for...`), `when-not-to-use`, or `excludes`. |
| `body-max-lines` | `error` | `bodyLines > 500` (`MAX_SKILL_BODY_LINES = 500`). |
| `excessive-verification` | `warning` | `>= 4` rigid verification directives or `>= 6` checklist bullets under a verification/checklist heading. |

**TF-IDF cosine collision detection (`detectSkillCollisions` / `checkSkillCollisionAgainstCatalog`)**: strips negative-trigger clauses first (`splitNegativeClauses(description).positive`) so `"Do not use for X, use sibling-Y"` never collides with `sibling-Y`, builds TF-IDF vectors across `name + positiveDesc + whenToUse`, and flags pairs with cosine similarity `>= 0.45` (`DEFAULT_SKILL_COLLISION_THRESHOLD`).

### Static Trust Grader (`skills/trust.ts`)

[`gradeSkillTrust`](../../packages/coding-agent/src/skills/trust.ts) inspects raw text for hidden zero-width/bidirectional control characters (`U+200B–200F`, `U+202A–202E`, `U+2066–2069`) and NFKC-normalized text across 8 rules yielding 4 grades:

| Grade | Rules | Enforcement |
| --- | --- | --- |
| `REJECT` | `prompt-injection` (hidden bidi/zero-width chars or override directives), `download-and-exec` (`curl\|sh`, `iex(irm ...)`), `secret-exfiltration` (piping `env`/keys/`.env` to network commands), `shell-persistence` (mutating `.bashrc`/`.zshrc`/`authorized_keys`/`crontab`/`LaunchAgents`/`systemd`) | **Automatically sets `disableModelInvocation = true`** during discovery, emits a diagnostic, and blocks `SaveSkill`. |
| `UNSAFE` | `destructive-shell` (`rm -rf /`, `chmod 777`, `mkfs`, `dd if=/dev/zero`), `opaque-exec` (`base64 -d \| sh`, `eval "$(curl ...)"`) | Surfaced in Settings and `SearchSkills` facets. |
| `CAUTION` | `external-network` (`curl`/`wget`/`ncat`), `secret-reference` (`~/.ssh/id_`, `~/.aws/credentials`, API key env vars) | Surfaced in Settings and `SearchSkills` facets. |
| `SAFE` | None matched | Default clean grade. |

### L0 Domain Map, Skill Tools, and `SaveSkill` 4-Gate Pipeline

- **Fair water-filling L0 domain map** ([`buildL0SkillDomainMap`](../../packages/coding-agent/src/skills/snapshot.ts), [`skillDiscovery`](../../packages/coding-agent/src/prompt/agent-instructions.ts)):
  - If all model-invocable `{ id, description }` rows fit within `4 KiB` (`MAX_CATALOG_BYTES = 4,096`), injects every row verbatim (`mode: 'full'`).
  - Otherwise, if project skills fit within `4 KiB`, pins top project skills up to `40%` of available budget (descriptions truncated to `140` chars) and allocates remaining budget across domain clusters (`domain(count): slug1, slug2 (+N)`) using fair water-filling so giant domains never starve small ones.
  - If even project rows exceed `4 KiB`, falls back to compact cluster-only mode (`MAX_L0_CLUSTER_BYTES = 1,024`, `1 KiB`) instead of dropping to empty. Turn-local `suggest()` independently surfaces up to `3` Hybrid BM25 matches within `2 KiB`.
  - The compact catalog directs the model to load a matching skill ID immediately and search when a match is missing.
- **`SearchSkills`, `LoadSkill`, and `ReadSkillResource`** ([`tools/skill-tools.ts`](../../packages/coding-agent/src/tools/skill-tools.ts)): `SearchSkills` filters by `scope` (`'project' | 'user'`), `domain`, and `trustGrade`, ranks queries with [`searchHybridBm25`](../../packages/coding-agent/src/search/hybrid-bm25.ts) (dual positive/negative clause scoring, stemmer + CJK bigrams + 1-edit typo tolerance + proximity boost + structured abstention), and paginates at `16 KiB`. `LoadSkill` enforces `assertModelAccess` (blocking `disableModelInvocation` skills unless explicitly authorized via `$skill` in `authorizedSkillIds`) and prepends `SKILL_APPLICABILITY_GATE_REMINDER` (`"Check scope/preconditions; apply only steps relevant to the user's task and skip unrelated optional checklists."`).
- **`SaveSkill` 4-gate pipeline** ([`tools/save-skill.ts`](../../packages/coding-agent/src/tools/save-skill.ts)): triggered only after a verified workspace mutation (`SKILL_EXTRACTION_REMINDER`), writes exclusively (`flag: 'wx'`, `mode: 0o600`) to `.agents/skills/learned-<name>/SKILL.md` with `disable-model-invocation: true`, requires user approval in all modes, and enforces 4 validation gates before prompting:
  1. **Knowledge safety** (`unsafeKnowledgeReason`) blocking secrets/paths/unsafe payloads.
  2. **Trust grading** (`gradeSkillTrust`) blocking `REJECT`.
  3. **Lint error gate** (`lintSkillDocument`) blocking any `severity === 'error'` violation.
  4. **Collision gate** (`checkSkillCollisionAgainstCatalog`) blocking cosine similarity `>= 0.45` against existing project skills.

## MCP Catalog and Revalidation

External MCP servers are persisted and pooled in the main process ([`src/main/ai/mcp/servers.ts`](../../src/main/ai/mcp/servers.ts), [`connection.ts`](../../src/main/ai/mcp/connection.ts)) and exposed to the model solely through the fixed Token-0 meta-tools `SearchMcpTools` and `CallMcpTool` ([`tools/mcp-tools.ts`](../../packages/coding-agent/src/tools/mcp-tools.ts)).

### Scale, Limits, and Storage

| Parameter | Limit / Value | Source |
| --- | --- | --- |
| Max saved servers (`MAX_MCP_SERVERS`) | `64` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max allowed tools across all servers (`MAX_MCP_ALLOWED_TOOLS`) | `2,048` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max tools per server catalog (`MAX_MCP_CATALOG_TOOLS`) | `512` | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |
| Max pagination pages (`MAX_CATALOG_PAGES`) | `64` | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| Max serialized catalog size (`MAX_CATALOG_BYTES`) | `2 MiB` | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| `mcp-servers.json` ceiling (`maxStorage`) | `16 MiB` (`mode: 0o600`) | [`servers.ts`](../../src/main/ai/mcp/servers.ts) |
| SQLite mirror (`catalog.db`) | `mcp_servers`, `mcp_tools`, `mcp_tools_fts` | [`catalog/migrations.ts`](../../src/main/data/catalog/migrations.ts) |
| Per-server `timeoutMs` | `5,000 ms – 120,000 ms` (default `30,000 ms`) | [`schemas/mcp.ts`](../../src/shared/ipc/schemas/mcp.ts) |

### Dual-Protocol Transport and Endpoint Hardening

- **Modern stateless (`MODERN = '2026-07-28'`) vs legacy stateful fallback** ([`connection.ts`](../../src/main/ai/mcp/connection.ts)): `Connection.open()` probes stateless `server/discover` first, sending `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method` headers (and on `tools/call`, `Mcp-Name` plus `Mcp-Param-<name>` headers mirrored from `x-mcp-header`-annotated properties via [`parameterHeaders`](../../src/main/ai/mcp/parameter-headers.ts), using `=?base64?...?=` encoding for non-ASCII or padded values). If the initial probe returns a non-protocol failure (or times out after `2,500 ms` on stdio), it falls back to stateful `initialize` + `notifications/initialized` and terminates HTTP sessions via `DELETE` (`3,000 ms` timeout) on close. Negotiated `protocolMode` (`'modern' | 'legacy'`) is persisted per `(serverId, revision)` in `mcp-servers.json` and `catalog.db` so pooled connections skip redundant probes.
- **HTTP hardening**: [`isEndpoint`](../../src/shared/ipc/schemas/mcp.ts) allows only `https://` or local `http://` (`localhost`, `127.0.0.1`, `[::1]`) without URL credentials, query strings, or fragments. The custom `fetch` blocks unsolicited `GET` streams (`405`), sets `redirect: 'error'` and `credentials: 'omit'`, and wraps responses in `boundedResponse` enforcing a `1 MiB` streaming cap.
- **Stdio hardening**: [`isExecutable`](../../src/shared/ipc/schemas/mcp.ts) rejects shell interpreters (`cmd`, `powershell`, `pwsh`, `sh`, `bash`, `zsh`, `fish`, `dash`, `ksh`), shell metacharacters, and credential-like argument strings (`api_key`, `token`, `secret`, `password`, `authorization`, `bearer `, up to `32` args / `3,000` serialized chars). Processes spawn with `cwd: homedir()`, `stderr: 'ignore'`, and `maxBufferSize: 1 MiB`.

### Connection Pooling and Pre-Call Revalidation

- **Revision-pinned pool**: [`McpServers`](../../src/main/ai/mcp/servers.ts) pools at most one `Connection` per `serverId` pinned to `(revision, target)` with a `5 min` idle TTL (`MCP_POOL_IDLE_TTL_MS = 300,000 ms`) and single-flight serialization (`activeEntry.queue = previous.then(() => selfDone)`).
- **Dirty signaling & reconnect rules**: incoming `notifications/tools/list_changed` sets `connection.catalogDirty = true`. Tool application errors (`isToolError`) preserve the warm session; transport, timeout, cancellation, and schema-drift failures evict it. A warm pooled transport failing during `prepare` *before* `tools/call` is dispatched may reconnect **at most once** (`wasWarm && !retried && !dispatched && isReconnectablePreCallError`); post-dispatch failures never retry.
- **Pre-call revalidation**:
  - The warm-TTL fast-path (`DEFAULT_CATALOG_TTL_MS = 60,000 ms`) skips a live `readCatalog` **only** for non-destructive tools (`annotations.destructiveHint === false`) on an open, warm, non-dirty connection whose `verifiedCatalogId` and `serverInfo` match the approved snapshot within `60 s`.
  - Destructive tools (including tools with omitted annotations, which default fail-closed to `readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true`), cold connections, dirty sessions, and expired TTLs **always** run a live `readCatalog` and require `isDeepStrictEqual` on the canonical tool definition (name, description, title, normalized `inputSchema`, normalized annotations) plus exact server `name` and `version`, failing with SERF `schema_drift` (`retryable: false`) on any mismatch.
  - Formally model-checked in [`src/main/ai/mcp/models/McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla) (`SingleFlightTransport`, `AtMostOnceSideEffect`, `NoStaleDispatch`, `NoWarmBypassWhenDirtyOrExpired`, `NoRetryAfterDispatch`, `ReconnectOnlyWhenWarmAndUndispatched`, `QueuedCallersNeverDeadlock`).

### Bounded JSON Schema Normalizer (`tool-input.ts`)

[`normalizeMcpInputSchema`](../../src/main/ai/mcp/tool-input.ts) compiles only tree-shaped schemas bounded to `MAX_MCP_SCHEMA_NODES = 256`, `MAX_MCP_SCHEMA_DEPTH = 10`, and `MAX_MCP_SCHEMA_BYTES = 16 KiB`. It resolves local `#/$defs/...` and `#/definitions/...` references with cycle detection, folds nullable `anyOf`/`oneOf` and two-element `type` unions into `type: [T, 'null']`, enforces declarable property keys (`/^[a-zA-Z0-9_.-]{1,64}$/`), preserves `format`, and rejects remote `$ref`, cyclic `$ref`, `pattern` regexes, and arbitrary combinators fail-closed. Validators compile with AJV Draft-07 (`Ajv`) or Draft 2020-12 (`Ajv2020`) backed by a `WeakMap` and `256`-entry LRU cache (`MAX_VALIDATOR_CACHE_ENTRIES`).

### Discovery, Presenter Firewall, SERF Errors, and `McpAnnotationGate`

The server map reserves complete names, tool counts and an omission hint before sharing remaining bytes among sample tool names. The desktop [connection](../../src/main/ai/mcp/connection.ts) masks configured binding values and recognized secrets before applying its 64 KiB success limit or 1,536-byte error limit. The latter includes the ellipsis. The [redactor](../../packages/coding-agent/src/tools/security/secret-redactor.ts) merges overlapping matches and masks the entire view after 4,096 binding matches. Short bindings may also hide ordinary text. Host replacements appear as `[REDACTED_SECRET]`. The `redactedSecrets` field counts additional replacements by the tool layer.

- **[`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp-tools.ts)** ranks matches with Hybrid BM25 and filters by server, namespace and tool annotations. For multiple matches, catalogs above 16 tools or 12 KiB of schemas defer `inputSchema` by default and show `requiredParams` and `schemaBytes`. Ranked searches in these catalogs default to five results, including when `includeSchema: true` requests full schemas. Pass `nextOffset` as `offset` with the same filters to continue, or set `limit` for a wider page. Browsing without a query, exact lookups and small catalogs with inline schemas keep the 32 KiB byte limit without a default count limit. [`buildL0McpServerMap`](../../packages/coding-agent/src/tools/mcp-tools.ts) supplies a 1,536 B Ring-1 capability digest.
- **`CallMcpTool` outbound Presenter firewall**: arguments cap at `16 KiB`, `isConcurrencySafe` holds only when `readOnlyHint && idempotentHint`, and every invocation requires approval (`operation.kind === 'mcp'`). Output passes through four ordered stages:
  1. **Secret redaction first (`redactMcpSecrets` — Late Guillotine)**: replaces PEM private keys and inline Bearer/`sk-ant-`/`sk-`/`gh*`/`github_pat_`/`AKIA`/`ASIA` credentials with `[REDACTED_SECRET]` *before* projection or spilling.
  2. **Optional JSON field projection (`extract`)**: extracts up to `32` dotted, array, or indexed paths (`applyJsonFieldProjection`).
  3. **Empty-field pruning & structural compaction (`presentMcpCallOutput`)**: strips `null`/`""`/`[]`/`{}` fields, enforces `MAX_MCP_INLINE_BYTES = 12 KiB` via binary-searched head/tail JSON array truncation before surrogate-safe UTF-8 slicing (and outer `32 KiB` envelope cap).
  4. **Post-redaction CAS spill**. When truncated, the presenter passes its redacted input to `onSpillObservation` and returns a 24-hex `handle` and `spillHint` for `ReadToolResult`. Bytes already dropped by the host are unavailable.
- **SERF 9-class error envelopes** ([`connection.ts`](../../src/main/ai/mcp/connection.ts), [`contracts/mcp.ts`](../../packages/coding-agent/src/contracts/mcp.ts)): classifies failures into `validation`, `auth`, `rate_limit`, `timeout`, `transport`, `tool_error`, `schema_drift`, `not_found`, and `unknown`, each carrying `{ errorClass, retryable, suggestedAction, detail }` (secret-redacted and bounded to `1,536 B`).
- **Cache-safe `McpAnnotationGate`**: [`setMcpAnnotationGate`](../../packages/coding-agent/src/harness/active-tools.ts) installs a fail-closed `beforeToolCall` predicate (`createMcpAnnotationPredicate`) enforcing `readOnlyOnly` and/or `excludeDestructive` (with optional workflow `phase`) without mutating Token-0 `tools[]`, keeping prompt-cache prefixes byte-identical across plan/review/execute phase transitions.

```mermaid
flowchart TD
    A["CallMcpTool request (serverId, tool, args, extract?)"] --> B{"McpAnnotationGate and Lethal Trifecta check"}
    B -->|"Blocked by annotation gate"| X1["Return blocked error (Token-0 unchanged)"]
    B -->|"privateDataRead + untrustedExternalIngested + non-readOnly open-world"| C["Force explicit approval (action: ask)"]
    B -->|"Allowed by gate"| D["Local AJV schema validation + User approval dialog"]
    C --> D
    D -->|"Denied or invalid"| X2["Abort without transport I/O"]
    D -->|"Approved"| E["Acquire single-flight pooled session (revision-pinned, 5 min idle TTL)"]
    E --> F{"Non-destructive, warm, !catalogDirty, and TTL < 60s?"}
    F -->|"Yes (fast-path)"| H["Dispatch tools/call (Mcp-Param-* headers if modern)"]
    F -->|"No (destructive / cold / dirty / expired)"| G["Live readCatalog + isDeepStrictEqual verification"]
    G -->|"Mismatch"| X3["Evict pool + SERF schema_drift (retryable: false)"]
    G -->|"Pre-call warm transport error (retried = false)"| E
    G -->|"Verified"| H
    H -->|"isError / transport / timeout"| X4["Redacted SERF 9-class error envelope (tool_error keeps warm pool; never retries)"]
    H -->|"2xx payload"| I["1. Late Guillotine secret redaction (PEM, Bearer, API tokens)"]
    I --> J["2. Optional extract JSON field projection"]
    J --> K["3. Empty-field strip + structural compaction (<= 12 KiB inline cap)"]
    K -->|"Truncated"| L["4. Spill full post-redaction text to CAS (return 24-hex ReadToolResult handle)"]
    K -->|"Fits inline"| M["Return bounded MCP envelope"]
    L --> M
    M --> N["runtimeAfterToolCall: update SessionTurnState taint (openWorldHint !== false sets untrustedExternalIngested)"]
```

## Lethal Trifecta Guardrail

The **Lethal Trifecta** occurs when a single session combines (1) private data access, (2) exposure to untrusted external content, and (3) external write/exfiltration capability. Mico tracks legs 1 and 2 monotonically in [`SessionTurnState`](../../packages/coding-agent/src/runtime/session-runtime.ts) (cleared only on `resetSessionTurnState` / compaction) and enforces leg 3 and persistent-memory anti-poisoning in [`captureTurnContext`](../../packages/coding-agent/src/runtime/turn/context.ts) and [`src/main/ai/memory/memories.ts`](../../src/main/ai/memory/memories.ts):

1. **Leg 1 (`privateDataRead`)**: latched to `true` in `runtimeAfterToolCall` after any successful `Read`, `Grep`, `SearchMemory`, or closed-world (`openWorldHint === false`) `CallMcpTool`.
2. **Leg 2 (`untrustedExternalIngested`)**: latched to `true` in `runtimeAfterToolCall` after any successful open-world (`openWorldHint !== false`) `CallMcpTool`.
3. **Leg 3 (External write gate)**: in `runtimeBeforeToolCall`, whenever `privateDataRead && untrustedExternalIngested` and a `CallMcpTool` invocation targets a non-readOnly (`readOnlyHint !== true`) open-world (`openWorldHint !== false`) tool, the runtime forces explicit interactive confirmation (`{ action: 'ask', reason: 'Lethal Trifecta guard: ...' }`) regardless of permissive hooks.
4. **Memory poisoning defense (`taintLevel: 'untrusted_context'`)**: whenever `sessionState.untrustedExternalIngested` is true, `captureTurnContext` opens the turn's memory context with `taintLevel: 'untrusted_context'`. Because [`MemoryToolRememberInputSchema`](../../packages/coding-agent/src/memory/schema.ts) strips `provenance` and `taintLevel`, model tool calls cannot spoof `'clean'` or `sourceKind: 'user'`. In [`src/main/ai/memory/memories.ts`](../../src/main/ai/memory/memories.ts) (`remember()` and `#mutate()`), any write attempting `enforcement: 'hard_guardrail'` under `taintLevel === 'untrusted_context'` is hard-blocked, preventing prompt-injected external outputs from poisoning Slot-0 pinned guardrails across future sessions. Non-guardrail assistant writes recorded during tainted sessions retain `taint_level = 'untrusted_context'` in SQLite.
