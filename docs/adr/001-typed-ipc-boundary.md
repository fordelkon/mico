# ADR-001: Schema-driven IPC boundary

- Status: Accepted
- Date: 2026-12-19
- Evidence: `b77b8e1`, `79132db`, `62d333e`

## Context

Electron gives the renderer a browser-like environment while native resources, storage and provider credentials belong to the main process. A broad Electron bridge would make process ownership implicit and would allow request validation to drift between callers.

## Decision

The renderer reaches desktop capabilities only through the named `window.api` facade. Shared IPC contracts define channel names, request schemas, response schemas and push-event schemas. Preload exposes the facade, and main validates the sender before parsing and dispatching a request.

## Consequences

Positive consequences include a single auditable transport, compile-time and runtime validation, and a clear place to bind window ownership and teardown. The contract manifest and composition root add maintenance work, and every new desktop operation must be registered in more than one layer.

## Rejected alternatives

A generic Electron transport bridge was rejected because it would expose process capabilities and weaken the ownership boundary. Renderer-side validation alone was rejected because the main process remains the authority for native effects.

## Evidence paths

[`src/shared/ipc/contracts.ts`](../../src/shared/ipc/contracts.ts), [`src/shared/IpcChannel.ts`](../../src/shared/IpcChannel.ts), [`src/preload/desktop-api.ts`](../../src/preload/desktop-api.ts), [`src/main/ipc/define-channel.ts`](../../src/main/ipc/define-channel.ts), [`src/main/ipc/renderer-sender-gate.ts`](../../src/main/ipc/renderer-sender-gate.ts), [`src/main/ai/session/models/ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla).
