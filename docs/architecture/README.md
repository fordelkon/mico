# Mico architecture hub

[简体中文](README.zh-CN.md) · [Project README](../../README.md) · [Design and import rules](../design.md) · [Decision records](../adr/README.md)

## Architecture layer map

Start with the [system context](../diagrams/mico-system-context.html) for external actors or the [desktop overview](../diagrams/mico-architecture.svg) for process boundaries. React reaches the isolated bridge through `@renderer/api`. Main validates IPC and manages storage and approvals. The desktop host and `createAgentSession` both use `CodingAgent` from `@mico/agent-runtime`. Hosts that choose individual plugins can use `createSession` from `@mico/coding-agent`.

## Canonical home lookup

Pick the question closest to your task. Open HTML locally for interaction or use SVG previews in the repository.

| Question | Coverage | Trace |
| --- | --- | --- |
| [Which code owns a behavior?](layered-harness.md) | Kernel, plugins, runtime, desktop host and test fixtures | [HTML](../diagrams/mico-coding-agent.html) · [SVG](../diagrams/mico-coding-agent.svg) |
| [How does one turn run?](session-runtime.md) | Steering, queued requests, tool approvals, retries and run inspection | [HTML](../diagrams/mico-runtime-workflow.html) · [SVG](../diagrams/mico-runtime-workflow.svg) |
| [Where is IPC validated?](desktop-host.md) | Lifecycle, provider settings, renderer stores, chat transport and event delivery | [HTML](../diagrams/mico-architecture.html) · [SVG](../diagrams/mico-architecture.svg) |
| [Can this turn be retried?](storage-and-durability.md) | WAL, leases, CAS handles, checkpoints and interrupted tools | [HTML](../diagrams/mico-durability-recovery.html) · [SVG](../diagrams/mico-durability-recovery.svg) |
| [What reaches the next model step?](context-and-memory.md) | Budget, retrieval, observation recovery, folds, compaction and memory | [HTML](../diagrams/mico-context-assembly.html) · [SVG](../diagrams/mico-context-assembly.svg) |
| [What may run?](tools-skills-mcp.md) | Workspace policy, workers, skill trust, sandbox and MCP revalidation | [HTML](../diagrams/mico-tool-execution.html) · [SVG](../diagrams/mico-tool-execution.svg) |
| [How do protocols converge?](provider-protocols.md) | Discovery, negotiation, SSE, NDJSON, tool arguments and replay | [HTML](../diagrams/mico-ai-providers.html) · [SVG](../diagrams/mico-ai-providers.svg) |
| [What proves the behavior?](evaluation-and-verification.md) | Formal models, offline checks, paid probes and paired trials | [CI](../ci.md) · [Tests](../testing.md) |

## Architecture decision records

The [decision records](../adr/README.md) cover IPC, journaling, host composition, protocols, context, authorization, storage, retrieval and formal verification. [ADR-010](../adr/010-minimal-agent-kernel-and-plugins.md) explains how the kernel and plugins divide responsibilities. Check the [import rules](../../scripts/lint/architecture.mjs) when changing dependencies.

## Diagrams and package guides

- The [five-view explorer](../diagrams/harness-explorer.html) supports both languages and path tracing. Browse the [nine architecture maps](layered-harness.md#architecture-view-assessment) or follow [streamed tool arguments](../diagrams/mico-provider-stream.html).
- [Desktop AI host](../../src/main/ai/README.md) explains how main connects to the workspace packages. Find each package guide by responsibility below.

| Responsibility | Workspace packages |
| --- | --- |
| Shared types, provider protocols and model loop | [@mico/protocol](../../packages/protocol/README.md) · [@mico/ai-providers](../../packages/ai-providers/README.md) · [@mico/agent-core](../../packages/agent-core/README.md) |
| Kernel and assembled runtime | [@mico/coding-agent](../../packages/coding-agent/README.md) · [@mico/agent-runtime](../../packages/agent-runtime/README.md) |
| Approval, isolated execution and delegation | [@mico/plugin-governance](../../packages/plugin-governance/README.md) · [@mico/plugin-code-mode](../../packages/plugin-code-mode/README.md) · [@mico/plugin-subagents](../../packages/plugin-subagents/README.md) |
| Context, skills, memory and MCP | [@mico/plugin-context](../../packages/plugin-context/README.md) · [@mico/plugin-knowledge](../../packages/plugin-knowledge/README.md) |
| Evaluation and shared UI | [@mico/eval](../../packages/eval/README.md) · [@mico/ui](../../packages/ui/README.md) |
