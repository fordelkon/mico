# Desktop AI Host

[Main startup](../main.ts) passes models, memory, MCP servers and the session database to [`SessionHost`](session/session-host.ts). It recovers interrupted runs before [registering IPC handlers](../ipc/register.ts). Import each AI module through its `index.ts`.

| Public entry | Where to make a change |
| --- | --- |
| [SessionHost](session/index.ts) | [SQLite session operations](session/sqlite-session-store.ts), [window-scoped approvals](session/approvals.ts) and [run diagnostics](session/diagnostics.ts) |
| [Models](models/index.ts) | [Model discovery and profile resolution](models/models.ts), [saved provider settings](models/provider-library.ts) and [live provider reuse](models/provider-cache.ts) |
| [Workspaces](workspace/index.ts) | [Project registration, workspace selection and skill browsing](workspace/workspaces.ts) |
| [Memories](memory/index.ts) | [User and project records](memory/memories.ts), [recall](memory/recall.ts) and [evidence verification](memory/evidence.ts) |
| [McpServers](mcp/index.ts) | [Reviewed server settings](mcp/servers.ts), [connections](mcp/connection.ts) and [approved tool calls](../../../docs/agent-harness.md#mcp) |

`SessionHost.agent` runs turns through [`@mico/coding-agent`](../../../packages/coding-agent/README.md). `SessionHost.sessions` exposes the desktop operations on the same [`SessionStore`](../../../packages/coding-agent/src/session/session-store.ts) that the agent uses. Permission responses go through `SessionHost.respondToPermission` so only the requesting window can resolve an approval.

For transaction boundaries, replay and shutdown, see [Main AI Modules](../../../docs/design.md#main-ai-modules).
