# Audit Commands, Smell Taxonomy, and Delegation Contracts

Load this reference when auditing a package or briefing layer subagents under [SKILL.md](../SKILL.md).

## 1. Static Import-Graph & Barrel Audit

Run from the repository root with `TARGET=packages/<pkg>/src` (replace `TARGET` as needed) to surface directory LOC counts, top-level/subdirectory/file cycles (Tarjan SCCs), and external export usage:

```bash
node -e '
const fs = require("fs"), path = require("path");
const root = process.env.TARGET || "packages/coding-agent/src";
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "__tests__") walk(p); }
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts")) files.push(p);
  }
})(root);

function resolveLocal(fromFile, spec) {
  let t = path.normalize(path.join(path.dirname(fromFile), spec)).replace(/\.js$/, ".ts");
  if (!fs.existsSync(t)) {
    if (fs.existsSync(t + ".ts")) t += ".ts";
    else if (fs.existsSync(path.join(t, "index.ts"))) t = path.join(t, "index.ts");
  }
  const rel = path.relative(root, t);
  return rel.startsWith("..") ? null : rel;
}

function sccs(adj) {
  let idx = 0;
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], out = [];
  function visit(v) {
    index.set(v, idx); low.set(v, idx++); stack.push(v); onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const comp = [];
      let w; do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) out.push(comp.sort());
    }
  }
  for (const v of adj.keys()) if (!index.has(v)) visit(v);
  return out;
}

const fileAdj = new Map(), topAdj = new Map(), subAdj = new Map();
const getTop = (r) => r.includes("/") ? r.split("/")[0] : "(root)";
const getSub = (r) => { const p = r.split("/"); return p.length <= 2 ? getTop(r) : `${p[0]}/${p[1]}`; };

for (const f of files) {
  const rel = path.relative(root, f);
  const t = getTop(rel), s = getSub(rel);
  for (const [m, k] of [[fileAdj, rel], [topAdj, t], [subAdj, s]]) if (!m.has(k)) m.set(k, new Set());
  const content = fs.readFileSync(f, "utf8");
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["\x27](\.[^"\x27]+)["\x27]/g;
  for (let m; (m = re.exec(content)) !== null; ) {
    const trel = resolveLocal(f, m[1]);
    if (!trel) continue;
    if (rel !== trel) fileAdj.get(rel).add(trel);
    if (t !== getTop(trel)) topAdj.get(t).add(getTop(trel));
    if (s !== getSub(trel)) subAdj.get(s).add(getSub(trel));
  }
}
console.log("Prod files:", files.length);
console.log("File SCCs:", sccs(fileAdj));
console.log("Subdir SCCs:", sccs(subAdj));
console.log("Top-level SCCs:", sccs(topAdj));
'
```

When auditing public package barrels (`index.ts`, subpath exports):
- Scan both named imports across `src/`, `packages/`, `tests/`, `scripts/` **and** dynamic namespace accesses (`import * as pkg from '@mico/...'`) in `scripts/eval/*.mjs` before removing an export.
- Distinguish symbols only needed by TypeScript inferred return/parameter types of public factories from genuinely unreferenced exports.

## 2. Recurring Conceptual Smells

Look specifically for these structural anti-patterns during audit:

| Smell | Typical Symptom | Standard Resolution |
| --- | --- | --- |
| **Mixed leaf + orchestrator folder** | `core/` holds both pure contract types and the runtime registry/engine that imports `execution/`, creating a multi-folder SCC. | Split into pure leaf `contract/` (Tier 0) and engine `registry/` (Tier 1) that absorbs execution pipeline files. |
| **Test fixture inside production tree** | `*-test-helper.ts` in `src/` imports concrete implementations and `vitest`, pulling reverse edges into leaf folders. | Move to `<owner>/__tests__/` (automatically excluded from production architecture guards). |
| **Filename carveout in lint rules** | `architecture.mjs` uses negative lookahead `(?!leaf-file)` to mask a directory cycle (`assembly <-> diagnostics`). | Relocate the leaf file to the package/domain root or a lower leaf directory and remove the carveout. |
| **DAG-dodge file** | A tiny file parked in a lower folder (e.g., `workspace/`) solely to avoid an upward import between peer domains. | Hoist truly environment-neutral constants to `@mico/protocol`, or inject a callback from composition. |
| **Split domain ports** | `domain/ports/` duplicates `ports/` while `ports/` imports `domain/ports/`, creating a top-level cycle. | Consolidate all host ports into one pure-leaf `ports/` directory with `leafGuard`. |
| **Ceremonial single-impl ports & `Pick` views** | Super-interfaces (`ThreadStore`, `ObservationStore`) and 4–5 `Pick<Store, ...>` aliases for only 2 concrete stores. | Flatten onto one cohesive `Store` interface; let callers take `Store` or a minimal inline structural type. |
| **Hidden module-global side-tables** | Module-level `WeakMap`s or registries silently bridging two layers behind a bare callback signature. | Pass explicit instance ownership or use a structured interface (`{ run, resolveWatermark? }`). |
| **Duplicated primitives** | Multiple hand-rolled path-containment, LCS/diff, glob, shell-lexer, entropy, or BM25 implementations. | Unify on one lower-layer owner (`workspace/paths.ts`, `@mico/protocol`, `governance/shell`, `knowledge/search`). |
| **Speculative unused hooks & options** | Extension hooks, delegation hooks, or rollback modes with zero production/eval callers carrying cross-layer plumbing. | Delete from top callers down; remove obsolete unit tests that only exercise the deleted seam. |
| **Duplicate barrel re-exports** | Symbols re-exported in both root `index.ts` and narrow leaf subpaths (`./knowledge`, `./sandbox`). | Keep leaf utilities on their narrow leaf export and trim root `index.ts`. |

## 3. Subagent Delegation Contract

### Phase A — Parallel Read-Only Audits
Split large targets by domain (3–5 `research` subagents in parallel). Ask each auditor to return:
1. Folder-by-folder inventory (files, LOC, core concepts, exact callers across `src/`, `packages/`, `scripts/`).
2. Every file-level and directory-level cycle with exact culprit edges.
3. Dead/test-only options, duplicated implementations, misplaced files, and hidden globals.
4. Breaking-change target layout and estimated file/LOC reduction.

### Phase B — Sequential Top-to-Down Layer Refactorers
For each layer (`L0` down to `Ln`), define a clear write-enabled brief with:
1. **Strict file boundary**: Exact directories the worker owns (when running parallel sibling workers inside one layer, forbid them from editing shared barrels or `scripts/lint/architecture.mjs`; handle those in the coordinator).
2. **Exact target DAG & guard updates**: Which files move/merge/delete, which cycles must reach 0, and which rules to add to `scripts/lint/architecture.mjs` + `architecture.test.mjs`.
3. **Behavioral invariants to preserve**: Explicit callouts for desktop/eval contracts, security checks, and formal model invariants.
4. **Required handoff report**:
   - `(a)` Files added, moved, deleted, edited.
   - `(b)` Concepts simplified/removed and any latent bugs fixed.
   - `(c)` Verification commands and exact pass counts (cycle audit, `pnpm typecheck`, `pnpm test:lint`, `pnpm format:check`, targeted `vitest`).
   - `(d)` **Newly exposed dead symbols/contracts in lower layers** so the coordinator feeds them directly into the next layer's brief.
