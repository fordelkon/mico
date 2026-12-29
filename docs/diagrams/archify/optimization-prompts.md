# Maintaining the Archify maps

[简体中文](optimization-prompts.zh-CN.md) · [Map index](../../architecture/layered-harness.md#architecture-view-assessment) · [Decision records](../../adr/README.md)

Edit the paired `mico-*.json` files here. The [renderer](../../../scripts/docs/render-archify.mjs) builds the English and Simplified Chinese HTML and SVG copies in [the diagrams directory](../). Keep the HTML files together for offline navigation. Network access is needed to follow the source links on GitHub.

## Trace the change

Start from the question in the [map index](../../architecture/layered-harness.md#archify-diagrams). Inspect the implementation at the revision being documented. For a new source investigation, run the local Archify CLI from the repository root. Set `ARCHIFY` to the skill directory that contains `bin/archify.mjs`. In a source checkout this is the inner `archify/` directory.

```sh
node "$ARCHIFY/bin/archify.mjs" draft architecture --repo-root . --brief "How do desktop and headless turns enter CodingAgent?"
node "$ARCHIFY/bin/archify.mjs" draft workflow --repo-root . --brief "Which records prevent an unsafe retry after restart?"
```

Use the evidence as leads. Follow callers, guards, writes, return paths and failures. For each node update `sources`, and for each arrow update `citations`. Use repository-relative files and exact line ranges. Set `meta.repository.revision` to the full commit that contains those lines. Keep node IDs, edges and source ranges aligned across languages. Localize views, cards, labels, child links and `parentHref`. Keep public API and channel names intact.

| Maps | Questions to check in source |
| --- | --- |
| [Desktop](mico-architecture.json) · [System](mico-system-context.json) | How does the [renderer gateway](../../../src/renderer/api/desktop-client.ts) reach preload? Where does main check requests and open the four stores? Which operations leave the host? |
| [Agent](mico-coding-agent.json) · [Turn](mico-runtime-workflow.json) | How does the [headless factory](../../../packages/coding-agent/src/presets/create-agent-session.ts) apply [SessionOptions](../../../packages/coding-agent/src/presets/session-options.ts)? How do [desktop policy](../../../src/main/ai/session/session-host.ts) and [test defaults](../../../packages/coding-agent/src/testing.ts) differ? Which messages stream before settlement? |
| [Recovery](mico-durability-recovery.json) · [Tools](mico-tool-execution.json) | When do [policy checks](../../../packages/coding-agent/src/governance/policy/evaluator.ts) allow execution? How do [starts and settlements](../../../src/main/ai/session/journal/tool-journal.ts) affect retry? |
| [Context](mico-context-assembly.json) | What fits at admission and per step? Where does [local lookup](../../../packages/coding-agent/src/tools/mcp-tools.ts) end and [remote verification](../../../src/main/ai/mcp/revalidation.ts) begin? |
| [Providers](mico-ai-providers.json) · [Stream](mico-provider-stream.json) | What survives [replay](../../../packages/ai-providers/src/create-provider.ts)? When can a [stream fragment](../../../packages/ai-providers/src/adapters/openai-compatible.ts) become an executable call? |

## Regenerate and verify

Use Node and the local Archify installation with Chrome or Chromium. For PowerShell set `$env:ARCHIFY` to the same directory and use `$env:ARCHIFY` in place of `$ARCHIFY`.

```sh
node scripts/docs/render-archify.mjs "$ARCHIFY"
node scripts/docs/render-harness-diagrams.mjs
node scripts/docs/build-harness-explorer.mjs
```

Each command also accepts a trailing `--check` to compare against the published files. The Archify check reruns the entire batch. The last two commands read the separate [five explorer specifications](../harness/specs/). The fifth view keeps its historical filename for existing links.

Archify runs serially in a fresh ignored `.archify/maps-*/` directory. Each source must pass showcase validation, delivery, repository checks and browser checks before SVG export. The script waits for every export before publishing and normalizes line endings and trailing spaces in the copies. Keep the unmodified originals and receipts local. Use those originals for strict provenance checks.

```sh
node "$ARCHIFY/bin/archify.mjs" visual-check "$RUN/mico-architecture.html" --summary --require-provenance --out-dir "$RUN/visual"
```

Set `RUN` to the directory printed by the renderer. Review the SVG at README width, trace each branch to its arrowhead, and open the interactive views to check localized navigation. Fix the JSON and regenerate if a route is ambiguous. Keep source excerpts, local paths and browser evidence out of published files.
