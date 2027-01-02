---
name: top-down-refactor
description: Audit and simplify a workspace package or large source directory from the import graph top-to-down by removing cycles, dead abstractions, and compatibility shims layer by layer. Use when restructuring package folders, eliminating architectural cycles, or running multi-layer conceptual refactors; excludes small bug fixes, new feature implementation, and UI visual styling.
---

# Top-Down Conceptual Refactor

Simplify a package or large source subtree by traversing its import graph from top-level entrypoints down to leaf contracts, removing dead concepts and cycles layer by layer.

## Core Principles

1. **Import-graph top-to-down order.** Rank directories strictly by import direction (`entrypoints & composition -> orchestration -> domain modules -> leaves`). Simplify callers first so unused hooks, options, ports, and helpers in lower layers become unambiguously dead before lower layers are touched.
2. **Zero compatibility shims.** When breaking internal changes are authorized, update direct dependents and tests directly. Delete deprecated overloads, pass-through barrels, unused re-exports, and dead branches rather than wrapping them.
3. **Pure core over ceremonial ports.** Keep port interfaces only at genuine multi-implementation host seams (for example SQLite vs in-memory, desktop vs headless). For single-implementation internal subsystems, prefer pure functional cores over `FooPort` wrappers, `Pick<Store, ...>` slices, or hidden module-global `WeakMap`/cache side-tables.
4. **Single source of truth without weakening invariants.** Consolidate duplicated parsers, path-containment checks, diff/glob/hash/search engines, and trackers onto one lower-layer owner while preserving security and durability invariants (`realpath` containment, OS sandboxes, WAL semantics, TLA+ models).
5. **Mechanical layer locks.** Encode every newly purified boundary in [scripts/lint/architecture.mjs](../../../scripts/lint/architecture.mjs) and [scripts/lint/architecture.test.mjs](../../../scripts/lint/architecture.test.mjs) so cycles cannot regress.

## Procedure

1. **Map the import graph and real callers.**
   Consult [references/audit-and-delegation.md](references/audit-and-delegation.md) for the cycle-detection and export-usage audit commands, conceptual smell checklist, and parallel audit brief pattern. Ground every candidate deletion against production callers, `packages/eval/`, and dynamic `import *` scripts under `scripts/eval/` (not just static named imports).
2. **Write the target DAG before editing.**
   Partition the target subtree into topological layers (`L0` entrypoints/composition down to `Ln` pure leaves). Decide which removals are safe internal simplifications versus live desktop/eval contracts, and name the exact acyclic tier structure each layer will enforce.
3. **Execute layer by layer from top to bottom.**
   - Dispatch write-enabled refactor subagents **sequentially across layers** (`L0 -> L1 -> ... -> Ln`) and require each layer report to list newly exposed dead symbols for the next layer down.
   - Parallelize only **disjoint sibling subtrees** within the same layer; keep shared entry barrels (`index.ts`) and `scripts/lint/architecture.mjs` owned by one coordinator step to prevent merge conflicts.
   - Move test-only fixtures out of production folders into `__tests__/` so they leave the production import graph.
   - After each layer, run the cycle audit, `pnpm typecheck`, `pnpm test:lint`, and targeted `vitest` suites before advancing to the next layer.
4. **Sync live docs, formal specs, and lint guards.**
   Update moved or deleted paths across live English and Simplified Chinese guides (`README*.md`, `docs/architecture/*.md`, `docs/testing*.md`), TLA+ source-path comments (`models/*.tla`, comments only), and `docs/diagrams/specs/*.json` (regenerate outputs when the renderer CLI is available). Leave historical `docs/adr/` records unchanged.
5. **Run repository verification and commit by layer.**
   Follow [docs/agent-guide.md](../../../docs/agent-guide.md#verification) (`pnpm lint`, `pnpm typecheck`, `pnpm test:lint`, `pnpm format:check`, `pnpm test`), adding `pnpm run verify:tla` when TLA+ models are affected and `pnpm run build:bundle` when package exports or entrypoints change. Split commits cleanly by architectural layer in `type(scope): summary` form.

## Completion Criteria

- Zero file-level, subdirectory-level, and top-level import cycles in the refactored subtree, enforced in `scripts/lint/architecture.mjs`.
- Repository lint, typecheck, test suite, and relative link checks on updated bilingual docs pass with zero errors.
- Any remaining gaps (such as external diagram rendering tools or out-of-scope IPC contracts) are stated explicitly.
