# ADR-004: Provider normalization and bounded negotiation

- Status: Accepted
- Date: 2026-12-17
- Evidence: `d74c584`, `1a70024`, `a2a366e`

## Context

OpenAI Responses, Chat Completions, Anthropic Messages and Ollama differ in request shape, streaming events, tool-call fragments, usage and error semantics. Letting those differences leak into the model loop would multiply provider-specific branches and make replay inconsistent.

## Decision

Adapters translate protocol-specific HTTP/SSE/NDJSON events into normalized stream parts. Shared replay transformation repairs cross-provider history before serialization. A request negotiator probes isolated optional features and caps distinct attempts before fallback. Usage and provider errors use shared typed forms.

## Consequences

The loop receives one provider contract and can be tested with a deterministic faux provider. New protocols must implement the adapter and normalization contract, and negotiation state needs careful limits so a fallback cannot become an unbounded retry loop.

## Rejected alternatives

A third-party SDK per provider was rejected to keep the substrate small and to control protocol-specific behavior. Provider conditionals in `agent-core` were rejected because they couple execution policy to transport details.

## Evidence paths

[`packages/ai-providers/src/create-provider.ts`](../../packages/ai-providers/src/create-provider.ts), [`packages/ai-providers/src/provider-registry.ts`](../../packages/ai-providers/src/provider-registry.ts), [`packages/ai-providers/src/adapters/`](../../packages/ai-providers/src/adapters/), [`packages/ai-providers/src/streaming/`](../../packages/ai-providers/src/streaming/), [`packages/ai-providers/src/replay/`](../../packages/ai-providers/src/replay/), [`packages/ai-providers/src/transport/request-negotiator.ts`](../../packages/ai-providers/src/transport/request-negotiator.ts).

