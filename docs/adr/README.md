# Architecture Decision Records

These records capture decisions that shape module boundaries, durability, security and provider behavior. Each record is intentionally short and points to source code and the commit that introduced or materially changed the decision.

| ADR | Decision | Status | Primary views |
| --- | --- | --- | --- |
| [ADR-001](001-typed-ipc-boundary.md) | Use schema-driven IPC as the only renderer-to-main boundary | Accepted | Desktop architecture |
| [ADR-002](002-durable-journal-replay.md) | Persist intent and settlements for replayable turns | Accepted | Runtime workflow |
| [ADR-003](003-layered-agent-host.md) | Separate environment-neutral agent packages from the durable desktop host | Accepted | Coding agent |
| [ADR-004](004-provider-normalization.md) | Normalize provider protocols behind bounded negotiation | Accepted | AI providers |
| [ADR-005](005-prefix-immutable-context.md) | Keep a stable context prefix and compact only at safe checkpoints | Accepted | Runtime workflow, coding agent |
| [ADR-006](006-side-effect-governance.md) | Gate external side effects with host-owned approval and revalidation | Accepted | Tool execution |

## Record format

Each ADR states the context, decision, status, consequences, rejected alternatives and evidence. A later decision that reverses one of these records must mark the old record as superseded instead of deleting its history.
