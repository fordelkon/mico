# Copy and Documentation

[简体中文](contributing.zh-CN.md)

- User-visible errors explain what happened, where, and what the user can do next.
- Keep one canonical home per fact; link instead of restating. Document stable contracts and procedures, and point to scripts or configuration for changing values.
- Keep READMEs focused on orientation and entry points; place detailed contracts, procedures, and design rationale in corresponding documents.
- Describe the final behavior. After behavior changes, update affected UI strings, tooltips, errors, documentation, agent instructions, and metadata.
- Support claims such as "recommended", "faster", and "better" with project evidence.
- Comments explain rationale, invariants, safety constraints, or external quirks. Public API documentation describes observable contracts.

- Pair English guides with `.zh-CN.md` mirrors. Link the pair both ways, preserve the same warnings and code identifiers, and check localized anchors. Keep one executable rule set in [AGENTS.md](../AGENTS.md).
- For diagram changes, follow the [source and export guide](diagrams/archify/optimization-prompts.md).
