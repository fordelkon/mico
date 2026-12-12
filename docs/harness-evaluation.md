# Evaluating long coding sessions

[简体中文](harness-evaluation.zh-CN.md) · [Execution guide](agent-harness.md)

Mico's [session lifecycle](design.md#main-ai-modules) defines the current behavior. The checks below distinguish delivery, recovery and presentation from the quality of a model's decisions. A scripted provider can reproduce a timing race. It cannot tell us whether a model would choose the right next action.

## What the local checks establish

| Question | Evidence |
| --- | --- |
| Can I add work while a reply streams without interrupting it? | [Electron follow-up scenarios](../tests/e2e/specs/follow-ups.spec.ts) check the actual order of user requests received by the local endpoint across navigation. A second scenario stops, relaunches, removes a message and resumes. [Session tests](../src/main/ai/conversation/runtime.test.ts) reject stale text and out-of-order dispatch. |
| Can I find out why work has stopped? | [Approval scenarios](../tests/e2e/specs/permissions.spec.ts) return to a waiting conversation through the sidebar and check that the cancelled command left no file. [Research scenarios](../tests/e2e/specs/agent-activity.spec.ts) keep one worker running while another fails and inspect the surviving report and saved handoff after relaunch. |
| Does the agent repeat an unsuccessful action indefinitely? | [Permission tests](../packages/coding-agent/src/tools/permissions.test.ts) distinguish a repeated denied write from a new decision. [Loop tests](../packages/agent-core/src/model-loop.test.ts) check repeated failed batches and attempts to keep calling tools after withdrawal. Changing arguments or succeeding can reset the guard. |
| What survives input pressure? | [Projection tests](../packages/coding-agent/src/context/provider-input.test.ts) check multibyte previews, worker failures and continuation metadata. [Turn tests](../src/main/ai/conversation/turn.test.ts) compare the model input with the journal and check handoff isolation. [Host tests](../src/main/ai/conversation/conversations.test.ts) check that a settled prefix remains eligible for compaction after a budget stop. |

## Decisions for interactive work

We used [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) as an index of integration, observability and orchestration patterns. The following choices reuse the desktop's existing approval flow, tool registry and journal. Each one has a local check that can fail independently of the model's judgement.

| Design question | Decision and evidence |
| --- | --- |
| How should an expanding tool catalog affect a request? | [Anthropic's tool search design](https://www.anthropic.com/research/advanced-tool-use) suggests deferring definitions until the model needs them. Mico adds two tools to eligible project turns. The search tool reads selected definitions locally in bounded pages. [Tool tests](../packages/coding-agent/src/tools/mcp-tools.test.ts) check pagination and filtering. |
| What happens if a server changes while approval is pending? | The MCP host checks the saved revision and compares the server and tool definition after approval. [Host tests](../src/main/ai/mcp/servers.test.ts) cover stale definitions, response bounds, cancellation, modern HTTP and legacy stdio. The [Electron scenario](../tests/e2e/specs/mcp.spec.ts) checks discovery, opt-in, denial, one approved call and persistence against an independent HTTP endpoint. See [supported transports and limits](mcp.md). |
| What can we learn from a run without exporting conversations? | [OpenAI's harness account](https://openai.com/index/harness-engineering/) emphasizes making application behavior observable. Mico reads local attempt counts, timing and reported usage on demand. [Diagnostics tests](../src/main/ai/conversation/diagnostics.test.ts) check unavailable data, denials, repeats and omission of private content. A completed attempt only describes execution. Scoring task quality requires checking the actual outcome as described in [Anthropic's evaluation guide](https://www.anthropic.com/research/demystifying-evals-for-ai-agents). |
| What can we recover after an interruption? | [Recovery tests](../src/main/ai/conversation/recovery.test.ts) reopen a SQLite file without a final assistant snapshot, then verify the ordering of recorded text, a correction and tool results across retry. Output that was still in flight and never recorded cannot be reconstructed. |

[OpenAI's workflow guide](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) and [VS Code's chat controls](https://code.visualstudio.com/docs/chat/chat-overview#_send-messages-while-a-request-is-running) distinguish a queued request from a correction to ongoing work. Mico keeps the existing shortcut for queuing and makes steering explicit. The two actions have different delivery boundaries. [Electron steering scenarios](../tests/e2e/specs/steering.spec.ts) inspect the external request after an approval, check where a correction appears between text blocks, and verify that stopped work cannot silently forward an unused correction. [Host scenarios](../src/main/ai/conversation/conversations.test.ts) cover stale targets, duplicate IDs, tool pairing and retry.

[Anthropic's long-running agent study](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) motivates keeping progress available when a session resumes. Mico surfaces the latest handoff at the top of the conversation. It preserves individual worker failures beside surviving reports and shows dependencies in a read sequence without displaying discarded intermediate results. A handoff describes what the agent recorded. Users should verify the underlying files and test outcomes before relying on it.

Following [W3C disclosure guidance](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) and [status message guidance](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html), controls expose expansion state and feedback stays separate from keyboard focus. The [Electron activity scenarios](../tests/e2e/specs/agent-activity.spec.ts) exercise keyboard expansion, partial failure and restart. [Context scenarios](../tests/e2e/specs/compaction.spec.ts) check that manual compaction preserves unsent input.

## Coding agent review, December 12, 2026

The [design primitives in Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering#design-primitives) guided this review. Each row links the underlying work and a local check. Thresholds are Mico policies. Published scores and savings belong to the respective authors' workloads.

| Area and source | Local decision and evidence |
| --- | --- |
| Agent loop and verification · [LangChain's loop detection and verification](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering) | The failure guard counts failed batches. Successful edits need a separate signal. [Turn tests](../src/main/ai/conversation/turn.test.ts) verify a reminder after three consecutive single-file changes without an intervening check. It consumes spare space and cannot authorize or execute anything. Whether the model follows it requires a separate outcome evaluation. |
| Planning and handoffs · [Planfence](https://arxiv.org/abs/2609.03340), [Anthropic on long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | A recent plan may still reflect superseded instructions. Mico uses the journal order of applied corrections and saved handoffs as a local invalidation signal. [Replay tests](../src/main/ai/conversation/runtime-replay.test.ts) distinguish pending, expired, applied and subsequently refreshed plans. There is no inferred dependency graph. |
| Context delivery · [SoL-Pi ObservationPack](https://github.com/NVlabs/SoL-Pi), [Scroll](https://arxiv.org/abs/2608.21690) | The [projection](../packages/coding-agent/src/context/provider-input.ts) substitutes a reference for duplicate or oversized evidence. [Paging tests](../packages/coding-agent/src/tools/read-tool-result.test.ts) check Unicode boundaries, invalid offsets and isolation. The index addresses the existing replay strings, without a second disk archive or a code execution service. |
| Compaction · [Pi cut points](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts), [Compaction Cliff](https://arxiv.org/abs/2608.22752), [Governance Decay](https://arxiv.org/abs/2606.22528) | [Summary planning](../packages/coding-agent/src/context/summary-input-plan.test.ts) prefers complete exchanges. An oversized exchange can include the first result fragment with the call. [Compactor tests](../packages/coding-agent/src/conversation/compaction.test.ts) check fixed checkpoint cost during overflow recovery and model changes between batches. Authorization stays in the tool layer. Summary instructions cannot guarantee fact retention. |
| Tool design · [Pi Read](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/read.ts), [Anthropic on tool responses](https://www.anthropic.com/research/writing-tools-for-agents) | [Read](../packages/coding-agent/src/tools/file-tools.test.ts) scans bounded windows and returns a line offset. A single line over 256 KiB must be skipped. [Bash](../packages/coding-agent/src/tools/bash-tool.test.ts) retains the beginning and end of long output. Handles can recover only what a tool returned. |
| Skills and MCP · [OpenAI on skill routing](https://developers.openai.com/blog/skills-shell-tips), [Anthropic on deferred discovery](https://www.anthropic.com/research/advanced-tool-use) | Discovery descriptions have no system role. [Skill search](../packages/coding-agent/src/tools/skill-tools.test.ts) pages metadata without bodies or manual-only skills. [MCP search](../packages/coding-agent/src/tools/mcp-tools.test.ts) ranks exact names ahead of incidental matches. [Structured previews](../packages/coding-agent/src/context/provider-input.test.ts) keep whole entries and flag omissions. |
| Permissions and human review · [OWASP Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) | [Approval tests](../packages/coding-agent/src/tools/permissions.test.ts) cover edits to project instructions and supported project skill directories, including in `acceptEdits` mode. Shell scheduling is a concurrency hint. Commands still require review and run without an OS sandbox. |
| Memory and state · [Anthropic on memory layers](https://www.anthropic.com/research/components-of-agent-memory), [LongMemEval](https://arxiv.org/abs/2410.10813) | [Retrieval tests](../src/main/ai/memory/memories.test.ts) cover competing scopes, Chinese near matches, technical identifiers, full-width keys, long pastes and byte limits. [Conversation tests](../src/main/ai/conversation/memory.test.ts) check stale summaries after deletion. Lexical retrieval makes no guarantee on paraphrases. |
| Task orchestration · [Isolated worker context](https://www.langchain.com/blog/organizing-context-in-a-multi-agent-harness), [programmatic tool calling](https://www.anthropic.com/research/advanced-tool-use) | [Workers](../packages/coding-agent/src/tools/delegate-research-tool.test.ts) receive a remaining read allowance and bounded evidence. [Read programs](../packages/coding-agent/src/tools/tool-program.test.ts) reject invalid step dependencies before the first read or approval. Each resolved operation still passes its own authorization checks. |
| Observability, debugging and recovery · [OpenAI's agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/), [fault injection study](https://arxiv.org/abs/2611.23353) | [Display reconstruction](../packages/coding-agent/src/conversation/display.test.ts) separates repeated stream IDs around tools. [Cancellation tests](../packages/coding-agent/src/conversation/turn.test.ts) release admission when a read-only lookup stalls. The underlying lookup can finish later. Side effects still drain. [Turn tests](../src/main/ai/conversation/turn.test.ts) inspect provider requests, model input counters, approvals, file contents and the SQLite journal across retries. |

### Reproduce the pressure checks

Run `pnpm exec vitest run packages/coding-agent/src/context/provider-input.test.ts src/main/ai/conversation/turn.test.ts` from the workspace root. These scenarios use real local storage and scripted provider responses. They follow the [outcome and trace checks in OpenAI's evaluation guide](https://developers.openai.com/blog/eval-skills).

* With two identical 16,384-byte observations surrounding a changed one, the older duplicate takes at most 128 bytes. The changed output and latest copy remain intact even with a reused call ID. The full duplicate can be retrieved by handle. This saves at least 16,256 bytes of projected output in this fixture.
* With a 12,000-token application budget and 65,009 ASCII characters in one `Write`, the next model step previously stopped. The current test injects a transport failure on that step. It checks one approval, the resulting file, identical retry inputs, the original call in the journal and a successful lookup of the end of the archived input.
* With a 100-token budget, the retrieved page must still parse and resume at the first omitted UTF-16 position. With a changed file on disk, a lookup must return the original observation.

These checks establish deterministic delivery and recovery. Real model success, cache hit rates, latency and cost need controlled provider runs. The existing [diagnostics privacy tests](../src/main/ai/conversation/diagnostics.test.ts) keep content out of run summaries.

### Reproduce the desktop checks

Run the following from the workspace root. The [Electron fixture](../tests/e2e/README.md) starts a built app with isolated storage and a local scripted endpoint. The selected scenarios cover tool execution, skills, approvals, context, MCP, workers, steering, follow-ups and persistence.

```sh
pnpm --filter @mico/coding-agent test
pnpm test
pnpm test:coverage
pnpm build
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts tests/e2e/specs/agent-activity.spec.ts tests/e2e/specs/steering.spec.ts tests/e2e/specs/permissions.spec.ts tests/e2e/specs/mcp.spec.ts tests/e2e/specs/compaction.spec.ts tests/e2e/specs/follow-ups.spec.ts tests/e2e/specs/persistence.spec.ts --reporter=list
```

On December 12, 2026 the workspace test command passed 1,349 tests, including 270 coding agent tests. All five coverage reports met their thresholds. The package report measured 87.06% line coverage and 74.71% branch coverage. All 23 selected Electron scenarios passed. The package tests also run inside the application suite and count only once in the total.

### Historical measurements

The December 10 review compared the earlier projection and batch planner against `e484102a`. The values below predate the current handle index and edit projection. Use the pressure checks above for current behavior.

| Earlier fixture | Baseline | December 10 result |
| --- | ---: | ---: |
| Projected output bytes for 24 successful rounds of Read, Grep, Glob and Bash, each returning 16,384 ASCII bytes | 393,216 | 107,520 |
| Estimated tokens for that request with one user message and no tool definitions | 98,478 | 27,054 |
| Median batch selection time for 2,000 short user messages | 674.25 ms | 17.36 ms |

The earlier projection kept six recent results and 512 bytes of each older one. Each planner input was `Evidence ` followed by its zero-based index, with `Summarize.`, a 12,000-token budget and no previous summary. Both versions reached the same cumulative counts of 750, 1,491 and 2,000 records. The measurements used Node 24.19.0 on an Intel Core Ultra 9 275HX, two warm-ups per version and five timed runs per version in alternating order. Timing covered batch selection alone.

## Open capabilities and acceptance criteria

1. **Generative checkpoints inside an active turn.** [Anthropic's context engineering guidance](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) describes the trade-off between reducing history and keeping crucial details. Request-only projection now covers settled file payloads. When mandatory context still exceeds the budget, Mico stops at a settled boundary. A mid-turn generative checkpoint would also need interruption tests during summary generation, verification that file mutations happen once and access to original receipts.
2. **Independent workers that can edit.** The [Codex workflow guide](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) describes separate worktrees. Mico's research workers are read-only. A writable worker needs an isolated checkout, explicit permission scope, a reviewable patch and conflict handling. Two workers editing one file should produce two inspectable proposals without touching the user's uncommitted changes. A worktree alone does not restrict shell or network access.
3. **Durable goals and independent evaluation.** [Codex goals](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex) use idle boundaries and completion evidence. Mico stores a handoff, but has no autonomous goal scheduler. Before adding one, compare single-agent and delegated runs against identical repositories with seeded defects. Follow [Anthropic's evaluation guidance](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) by grading the resulting files and tests. Record repeated actions, failed approvals, elapsed time and reported usage across parent and worker requests. Keep unavailable usage separate from zero.
4. **Semantic recall and background consolidation.** Compare paraphrase recall, false matches and stale results against the lexical baseline. Include corrected and deleted records, unrelated projects and explicit user denials.
5. **General-purpose execution and resumable workers.** The current read program has a fixed sequence. Research workers end with the parent attempt. Before adding loops or independent execution, test isolation, cancellation, resource limits, restart identity and reconciliation of partial effects.
