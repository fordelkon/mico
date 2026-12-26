# ADR-001: Schema-driven IPC boundary

[简体中文](001-typed-ipc-boundary.zh-CN.md) · [Desktop host](../architecture/desktop-host.md#typed-ipc-boundary-and-sender-teardown)

- Status: Accepted
- Date: 2026-12-19
- Evidence: `b77b8e1`, `79132db`, `62d333e`, `7362f59`, `09df55c`, `cd89bcd`

## Context

Electron gives the renderer a browser-like environment while native resources, storage and provider credentials belong to the main process. A broad Electron bridge would make process ownership implicit and would allow request validation to drift between callers.

## Decision

The [renderer API](../../src/renderer/api/index.ts) is the production entry to the named `window.api` bridge. Sandboxed preload constructs methods from the manifest, unwraps [`IpcResult`](../../packages/protocol/src/ipc-result.ts) and multiplexes ordinary push listeners. Main verifies the sender before parsing input and checks the result against shared contracts. [Push validation](../../src/main/ipc/event-emitter.ts) also belongs in main.

## Consequences

The [agents](../../src/main/ipc/handlers/agents.ts) and [approvals](../../src/main/ipc/handlers/approvals.ts) domains register subscriptions per sender. Preserve the host receiver when invoking subscription methods and detach listeners when the sender goes away. A typed payload alone cannot establish either property.

Main owns IPC validation, so preload and renderer can consume typed methods without duplicating checks. New operations require matching manifest, contract and handler changes. Sender teardown tracks window-owned work. The approval lifecycle model covers interactions between approvals, sender loss and settlement.

## Rejected alternatives

A generic Electron transport bridge was rejected because it would expose process capabilities and weaken the ownership boundary. Renderer-side validation alone was rejected because the main process remains the authority for native effects.

## Evidence paths

[`src/shared/ipc/contracts.ts`](../../src/shared/ipc/contracts.ts), [`src/shared/IpcChannel.ts`](../../src/shared/IpcChannel.ts), [`src/preload/desktop-api.ts`](../../src/preload/desktop-api.ts), [`src/main/ipc/define-channel.ts`](../../src/main/ipc/define-channel.ts), [`src/main/ipc/renderer-sender-gate.ts`](../../src/main/ipc/renderer-sender-gate.ts), [`src/main/ai/session/models/ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla).
