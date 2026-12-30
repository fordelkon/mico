# ADR-004: Provider normalization and bounded negotiation

[简体中文](004-provider-normalization.zh-CN.md) · [Provider protocols](../architecture/provider-protocols.md)

- Status: Accepted
- Date: 2026-12-17
- Evidence: `d74c584`, `1a70024`, `a2a366e`, `46fddce`, `320a088`

## Context

OpenAI Responses, Chat Completions, Anthropic Messages and Ollama differ in request shape, streaming events, tool-call fragments, usage and error semantics. Letting those differences leak into the model loop would multiply provider-specific branches and make replay inconsistent.

## Decision

Adapters translate protocol-specific HTTP/SSE/NDJSON events into `ProviderStreamPart` values. Shared replay transformation repairs cross-provider history before serialization. The request negotiator probes optional features in isolation before cumulative fallback and remembers changes only after a successful retry. Native completion, token usage and errors have shared representations.

## Consequences

The loop receives one provider contract and can be tested with a deterministic faux provider from `@mico/ai-providers/testing`. Live connectivity checks use `testChatProvider` from the package root. New protocols must implement the adapter and normalization contract, and negotiation state needs careful limits so a fallback cannot become an unbounded retry loop.

## Rejected alternatives

A third-party SDK per provider was rejected to keep the substrate small and to control protocol-specific behavior. Provider conditionals in `agent-core` were rejected because they couple execution policy to transport details.

## Evidence paths

[`createChatProvider`](../../packages/ai-providers/src/create-provider.ts) · [`providerDescriptors`](../../packages/ai-providers/src/provider-registry.ts) · [`ProviderStreamPart`](../../packages/ai-providers/src/provider/contracts.ts) · [`transformMessages`](../../packages/ai-providers/src/replay/transform-messages.ts) · [`request-negotiator.ts`](../../packages/ai-providers/src/transport/request-negotiator.ts) · [`package.json`](../../packages/ai-providers/package.json)

