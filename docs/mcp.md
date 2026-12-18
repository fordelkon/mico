# Connect tools over MCP

Use **Settings → MCP servers → Add server**. Give each connection a recognizable name. Check that the endpoint or executable belongs to a source you trust. Settings are local to this installation and apply across project conversations.

| Transport | Enter | What happens on discovery |
| --- | --- | --- |
| Streamable HTTP | An HTTPS endpoint, or HTTP on localhost, 127.0.0.1 or [::1] | Mico contacts the exact endpoint. It does not follow redirects or attach ambient browser credentials. |
| Local stdio | An executable name or absolute path and one argument per line | A native dialog shows the executable and arguments. Confirming starts the program with your account's permissions. It runs outside a sandbox, with the home directory as its working directory. |

Keep credentials out of connection fields. The settings file in the application data directory stores connection details, arguments, selected tools and cached tool definitions in plain text. This integration does not provide OAuth or custom authorization headers.

1. Choose **Discover tools**. Discovery reads the tool directory. A local executable can perform actions as soon as it starts.
2. Review each description, select the tools the model may find, check **Enable server** and choose **Save server**. Discovery alone does not grant access. Editing the destination or refreshing discovery clears the selection for a fresh review.
3. Start a new project turn. For example, ask the assistant to list the enabled tools for your service and look up a specific record. The model can search the local directory and request a call.
4. Check the destination, tool name and arguments in the approval card. **Allow once** sends those arguments. **Deny** leaves the service untouched by that call. An automatic file-edit preference never approves MCP.
5. Inspect the result in the transcript. Treat server descriptions and results as untrusted data. Tool arguments and returned text can be stored in the conversation and sent to your configured model.

To revoke access, edit and disable a server or remove it. Changes invalidate calls awaiting authorization. A call that already reached the server may have taken effect even if the reply stopped or timed out. Check the remote state before trying again.

## Compatibility and limits

- The client supports the tools portion of [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) and [Streamable HTTP and stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports). It also negotiates session-based servers through the SDK's legacy initialization protocol. Only discovery can fall back. Tool calls are never automatically replayed to negotiate a protocol.
- Mico caches reviewed definitions. After approval, it checks the current local settings, validates arguments through cached Ajv Draft-07/2020-12 validators (WeakMap + 256-entry LRU), and reuses or opens a revision-pinned pooled connection (5-minute idle TTL, evicted on config change, transport error, or schema drift).
- Pooled connections serialize calls over a single-flight queue with cancellable queue waiting (`AbortSignal` wakes queued callers immediately without racing active transport work), scope `Mcp-Name` and `Mcp-Param-*` headers strictly to `tools/call` and clear them in `finally`, and attach persistent `onclose`, `onerror`, and `onmessage` listeners that mark catalogs dirty on `notifications/tools/list_changed`. Before every `tools/call`, Mico re-checks live server identity, version, and selected tool definition; if a warm pooled transport fails before side-effecting `tools/call` dispatch, the pool performs at most one idempotent reconnect (a dispatched `tools/call` is never replayed). On eviction, stateful Streamable HTTP sessions issue a bounded `terminateSession()` HTTP `DELETE` (3-second timeout, independent of aborted call signals), and application shutdown awaits an async drain of closing sessions (up to 5 seconds). If server identity or tool definitions have changed, rediscover the tools, review the new selection, and start a new turn.
- Limits are 16 servers, 32 selected tools in total, 64 tools and 16 discovery pages per server, 256 KiB per catalog and 4 MiB of saved configuration. A connection has a 30-second deadline. The client accepts bounded object input schemas, enforces the `isMcpInputSchemaDeclarable()` schema firewall (requiring `properties` keys to match `/^[a-zA-Z0-9_.-]{1,64}$/` while skipping literal data keywords `const`, `enum`, `default`, and `examples`), and excludes unsupported constructs such as regular expressions, references, and schema composition. See [input validation](../src/main/ai/mcp/tool-input.ts).
- Results expose text or serialized structured content. Other media, interactive follow-up requests, resources, prompts and embedded MCP Apps are outside this tool client. The [agent package](../packages/coding-agent/README.md#connect-mcp-tools) documents model-facing bounds.
- If settings cannot load, check the local `mcp-servers.json` file. A malformed file disables MCP while leaving ordinary conversations available. Back up the file before repairing it.
