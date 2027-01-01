# Mico domain architecture

[简体中文](README.zh-CN.md) · [Project README](../../README.md) · [Design and import rules](../design.md) · [Decision records](../adr/README.md)

A single request can span several model steps and tool calls. To investigate a behavior, identify **who makes the decision, what state changes and where the evidence lives**. Arrows trace requests, data or results. The [design rules](../design.md) specify allowed imports.

[![Host entry, decisions during an attempt and the resources they touch](../diagrams/mico-domains.svg)](../diagrams/mico-domains.html)

[Interactive overview](../diagrams/mico-domains.html) · [Source](../diagrams/specs/mico-domains.json) · [Domain glossary](../../CONTEXT.md)

## Three layers of responsibility

1. **Host access and session ownership.** Desktop binds a request to a window. The headless host supplies session settings. Both use the same turn executor. Evaluation opens controlled sessions through the headless entry.
2. **Decisions within an attempt.** The session admits work. The model loop decides whether to continue, context assembly determines what fits in each request, and the registry and policy decide which operations may start.
3. **Resources and durable state.** Memory supplies scoped facts, protocol adapters contact models, and workspaces and MCP servers carry out operations. The desktop journal retains evidence for replay and recovery.

## Find a decision

Open HTML locally and select a component for related diagrams or source ranges. Keep sibling HTML files together for offline navigation. GitHub links require a connection and point to the revision in each specification.

| Domain guide | Question | Preview · interactive · source |
| --- | --- | --- |
| [Desktop access](desktop-host.md) | Which window can start or stop a reply? | [SVG](../diagrams/mico-architecture.svg) · [HTML](../diagrams/mico-architecture.html) · [JSON](../diagrams/specs/mico-architecture.json) |
| [Host composition](layered-harness.md) | Which services must a host supply? | [SVG](../diagrams/mico-coding-agent.svg) · [HTML](../diagrams/mico-coding-agent.html) · [JSON](../diagrams/specs/mico-coding-agent.json) |
| [Turn lifecycle](session-runtime.md) | When is the answer visible, committed or cancelled? | [SVG](../diagrams/mico-runtime-workflow.svg) · [HTML](../diagrams/mico-runtime-workflow.html) · [JSON](../diagrams/specs/mico-runtime-workflow.json) |
| [Context budget](context-and-memory.md) | Why did a request stop before reaching the model? | [SVG](../diagrams/mico-context-assembly.svg) · [HTML](../diagrams/mico-context-assembly.html) · [JSON](../diagrams/specs/mico-context-assembly.json) |
| [Session history](layered-harness.md) | Does switching branches restore files? | [SVG](../diagrams/mico-history.svg) · [HTML](../diagrams/mico-history.html) · [JSON](../diagrams/specs/mico-history.json) |
| [Model routing](provider-protocols.md) | Who normalizes history for the target protocol? | [SVG](../diagrams/mico-ai-providers.svg) · [HTML](../diagrams/mico-ai-providers.html) · [JSON](../diagrams/specs/mico-ai-providers.json) |
| [Tool arguments](provider-protocols.md) | When are streamed arguments complete? | [SVG](../diagrams/mico-provider-stream.svg) · [HTML](../diagrams/mico-provider-stream.html) · [JSON](../diagrams/specs/mico-provider-stream.json) |
| [Tool authorization](tools-skills-mcp.md) | Which calls can actually start? | [SVG](../diagrams/mico-tool-execution.svg) · [HTML](../diagrams/mico-tool-execution.html) · [JSON](../diagrams/specs/mico-tool-execution.json) |
| [RunCode and subagents](tools-skills-mcp.md#runcode) | Can a worker use the parent's tool permissions? | [SVG](../diagrams/mico-nested.svg) · [HTML](../diagrams/mico-nested.html) · [JSON](../diagrams/specs/mico-nested.json) |
| [MCP dispatch](tools-skills-mcp.md#mcp-catalog-and-revalidation) | Can an approved operation still be blocked? | [SVG](../diagrams/mico-mcp.svg) · [HTML](../diagrams/mico-mcp.html) · [JSON](../diagrams/specs/mico-mcp.json) |
| [Data ownership](storage-and-durability.md) | Which desktop database owns a record? | [SVG](../diagrams/mico-system-context.svg) · [HTML](../diagrams/mico-system-context.html) · [JSON](../diagrams/specs/mico-system-context.json) |
| [Recovery decisions](storage-and-durability.md) | What blocks retry after interruption? | [SVG](../diagrams/mico-durability-recovery.svg) · [HTML](../diagrams/mico-durability-recovery.html) · [JSON](../diagrams/specs/mico-durability-recovery.json) |
| [Evaluation](evaluation-and-verification.md) | How does the grader verify file changes? | [SVG](../diagrams/mico-evaluation.svg) · [HTML](../diagrams/mico-evaluation.html) · [JSON](../diagrams/specs/mico-evaluation.json) |

## Trace a file write

The model has streamed write arguments and chat shows a tool card. Check three records to determine whether a file changed.

1. **Proposal.** Arguments can be truncated. A preview alone cannot establish that a call ran.
2. **Execution.** The registry checks the target and permission. A denied call can have an error result without a start. An authorized operation records its start before touching the workspace.
3. **Recovery.** A process can exit after changing a file and before recording a result. Inspect the file and reconcile outstanding calls before determining retry eligibility. Restoring model history and restoring files are separate operations.

## Implementation entry points

The [desktop AI host](../../src/main/ai/README.md) connects the domain services. Use the [source index](layered-harness.md#where-to-change-behavior) to find the code responsible for a specific behavior.

| Responsibility | Workspace packages |
| --- | --- |
| Shared types, provider protocols and model loop | [@mico/protocol](../../packages/protocol/README.md) · [@mico/ai-providers](../../packages/ai-providers/README.md) · [@mico/agent-core](../../packages/agent-core/README.md) |
| QuickJS-WASM Code Mode sandbox substrate | [@mico/code-mode](../../packages/code-mode/README.md) |
| Unified coding agent (tools, governance, context, knowledge, subagents and runtime) | [@mico/coding-agent](../../packages/coding-agent/README.md) |
| Evaluation and shared UI | [@mico/eval](../../packages/eval/README.md) · [@mico/ui](../../packages/ui/README.md) |
