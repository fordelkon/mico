# @mico/ui

`@mico/ui` is Mico's private workspace React component library (`workspace:*`),
built on [shadcn/ui](https://ui.shadcn.com/) conventions, Radix UI primitives,
Tailwind CSS v4, and the Looseleaf paper-and-ink layer.

Keep `@mico/ui` free of business logic, IPC, and domain stores. It owns
reusable, accessible primitives, composites, theme tokens, and decorative ink
rendering; product compositions live in `src/renderer/`.

## Theme, Typography, and Looseleaf Ink CSS

Import the shared theme once from the application stylesheet:

```css
@import '@mico/ui/styles/theme.css';
```

- [`src/styles/theme.css`](src/styles/theme.css): light and `.dark` semantic
  tokens (`--surface-*`, `--text-*`, `--border-*`, `--brand`, `--danger`,
  `--success`, `--warning`), Tailwind v4 `@theme inline` utility mappings,
  bundled `@fontsource/*` fonts (`Noto Sans SC`, `Noto Serif SC`,
  `JetBrains Mono Variable`), `@import "./looseleaf-ink.css"`, and
  `@import "./controls.css"`.
- [`src/styles/controls.css`](src/styles/controls.css): shared component styles
  for gliding list highlights (`.gliding-highlight-pill`), `SegmentedControl`,
  and `NumberField`/`NumberInput`, including reduced-motion fallbacks.
- [`src/styles/looseleaf-ink.css`](src/styles/looseleaf-ink.css) (also exported
  as `@mico/ui/styles/looseleaf-ink.css`): bundles `Kevin Sans`
  (`KevinSans-*.woff2`, `--font-family-stamp`), derives `--ll-*` paper/ink
  tokens from Mico's semantic tokens so light mode, `.dark`, and renderer
  presets bridge automatically, defines Tailwind `calm:` and `compact:` custom
  variants (`[data-density]`), styles `svg[data-ink]` state layers, and scopes
  reduced-motion and `forced-colors` fallbacks.

See [styling principles](../../docs/styling.md) for token ownership and cascade rules.

## Looseleaf SVG Ink Engine

The SVG ink engine lives in [`src/lib/ink/`](src/lib/ink/index.ts). `@mico/ui`
re-exports the React runtime (`InkProvider`, `InkDefs`, `InkLayer`, `InkSvg`,
`useInk`, `useDensity`, `useInkSeed`, `useInkScope`, `useInkContext`);
`@mico/ui/lib/ink` exposes the full engine, geometry/pen builders, and component
recipes under [`src/lib/ink/recipes/`](src/lib/ink/recipes/index.ts).

- `InkProvider` supplies density (`calm` default, `compact`, `comfortable`),
  motion, direction, CSS-derived knobs, and one deduplicated `<InkDefs />`
  grain-mask block (CSP-safe inline PNG data URIs).
- Recipes emit cached, deterministic, `pointer-events: none` / `aria-hidden`
  SVG overlays whose interactive layers hydrate lazily on state transitions.

## Components and Usage

Import from [`@mico/ui`](src/index.ts) or narrower subpaths
(`@mico/ui/components/...`, `@mico/ui/hooks/...`, `@mico/ui/lib/ink`,
`@mico/ui/lib/...`):

```tsx
import { Button, IconTooltipButton } from '@mico/ui'
import { PlusIcon } from 'lucide-react'

export const Example = () => (
  <div className="flex items-center gap-2">
    <Button>Continue</Button>
    <IconTooltipButton icon={<PlusIcon />} label="Add item" />
  </div>
)
```

- **Primitives** ([`src/components/primitives/index.ts`](src/components/primitives/index.ts)):
  34 composable building blocks across chat/content (including `MessageScroller`),
  stationery surfaces (including `Paper`, `Card`, `Stamp`), forms/feedback, and
  navigation/overlays. Notable contract: `SidebarProvider.resize.collapseThreshold`
  collapses during pointer drags below the unclamped width only when finite,
  nonnegative, and below `minWidth`; otherwise resizing clamps, skips
  `collapsible="none"`, and retains the expanded width.
- **Composites** ([`src/components/composites/index.ts`](src/components/composites/index.ts)):
  10 composite modules (`IconSwap`, `IconMenuButton`, `IconTooltipButton`,
  `NumberField`, `NumberInput`, `RadioSelect`, `SearchPopover`,
  `SearchableListbox`, `SearchableSelectListbox`, `SegmentedControl`, `Toggle`).
- **Hooks** ([`src/hooks/`](src/hooks/)): shared React hooks (`useIsMobile`,
  `useGlidingHighlight`, `useListReorderAnimation`).

## Project Structure

```text
src/
├── __tests__/      # Unit contracts mirroring source ownership
├── components/     # primitives/ and composites/
├── hooks/          # Shared React hooks
├── lib/            # Shared utilities and Looseleaf ink engine (lib/ink/)
├── styles/         # theme.css, looseleaf-ink.css, KevinSans fonts
└── index.ts        # Public entry point
stories/            # Storybook stories for observable states
test/               # Shared Vitest setup
tests/browser/      # Playwright CSS/browser contracts against Storybook
```

Mirror source ownership under `src/__tests__/` (e.g.
`src/__tests__/components/primitives/`, `src/__tests__/components/composites/`,
`src/__tests__/lib/ink/`); never place flat test files at the test root.

## Development

Run from the repository root:

```bash
pnpm --filter @mico/ui storybook        # Start Storybook
pnpm --filter @mico/ui test             # Run unit and ink-engine tests
pnpm --filter @mico/ui typecheck        # Type-check package and Storybook config
pnpm --filter @mico/ui build:storybook  # Build static Storybook
```

When adding a component, place source in `src/components/`, follow shadcn/ui
composition patterns (`className`, standard props, `asChild` where supported),
keep business logic out, add a Storybook story for observable states, and add
unit tests in the matching `src/__tests__/` path. Ink engine unit tests live in
`src/__tests__/lib/ink/` (`engine.test.ts`, `react-runtime.test.tsx`,
`recipes.test.ts`).

### Browser contracts

```bash
pnpm exec playwright install chromium   # Once locally (CI installs Linux deps)
pnpm --filter @mico/ui test:browser     # Run Playwright browser contracts
```

[playwright.config.ts](playwright.config.ts) runs Chromium against Storybook via
Playwright's `webServer` (reusing a local server if running; fresh in CI). The
UI matrix job in [the Test workflow](../../.github/workflows/test.yml) runs
these contracts alongside Vitest coverage.

Tests load real stories and Tailwind CSS through Storybook without copied CSS or
injected visibility rules:

- [`tests/browser/icon-swap.spec.ts`](tests/browser/icon-swap.spec.ts): `IconSwap`
  computed opacity and Tailwind v4 `scale` across From → To → From, intermediate
  transition seeking, and zero animations under reduced motion (jsdom owns
  mounted icons and `aria-hidden`; `toBeVisible()` alone misses `opacity: 0`).
- [`tests/browser/message-scroller.spec.ts`](tests/browser/message-scroller.spec.ts):
  `MessageScroller` auto-follow at end, wheel-up pause preserving reading
  position across appends, live `reducedMotion` switch jumping immediately
  without transition, and auto-follow resumption.

Browser contracts do not pin exact timing/easing and do not count toward Vitest
unit coverage.
