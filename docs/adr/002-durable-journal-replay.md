# ADR-002: Durable journal and replay

- Status: Accepted
- Date: 2026-12-18
- Evidence: `2aee22e`, `e28a3e6`, `f4d0cc3`, `c086952`

## Context

Model steps and tools can be interrupted by cancellation, renderer loss, process failure or provider errors. Repeating a tool after a crash can duplicate an external side effect. Display state also needs to remain useful while the provider stream is still active.

## Decision

Persist model intent, tool starts, and complete tool settlements in an append-only session journal. Pin a turn to its source checkpoint and execution profile. Publish tool outcomes after durable settlement. On restart or retry, replay the original checkpoint and block automatic retry when a started tool has no known outcome.

## Consequences

Mico can recover conversations, preserve tool order, and avoid silently re-running an uncertain side effect. The design requires migrations, integrity checks, replay projection and explicit run-state transitions. A blocked unknown outcome needs user inspection before work can continue.

## Rejected alternatives

Rebuilding state from the visible transcript was rejected because it omits intent, partial work and integrity metadata. Retrying the whole turn was rejected because it can repeat completed tools.

## Evidence paths

`src/main/ai/session/journal/event-log.ts`, `src/main/ai/session/journal/tool-journal.ts`, `src/main/ai/session/journal/checkpoints.ts`, `src/main/ai/session/journal/replay.ts`, `src/main/ai/session/runs.ts`, `src/main/data/sessions/migrations.ts`.

