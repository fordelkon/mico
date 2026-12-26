# @mico/ui

[简体中文](README.zh-CN.md) · [Styling and verification](../../docs/styling.md) · [Public exports and scripts](package.json)

Mico's private React library owns accessible primitives, reusable composites, motion hooks and the Looseleaf paper-and-ink theme. It follows shadcn/ui composition patterns and uses Radix UI and Tailwind CSS. Keep business rules, IPC and application stores in the renderer. Pass data and callbacks through props.

## Components and Usage

For example, the renderer's [permission selector](../../src/renderer/components/chat/composer/composer-permission-selector.tsx) owns containment and approval choices. The shared [dropdown primitives](src/components/primitives/dropdown-menu.tsx) own the reusable menu controls.

Use [`@mico/ui`](src/index.ts) or a public subpath such as `@mico/ui/components/primitives/button` or `@mico/ui/hooks/use-mobile`.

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

| Need | Owner |
| --- | --- |
| Buttons, fields, overlays, `MessageScroller`, `Paper` and other building blocks | [Primitives](src/components/primitives/index.ts) |
| Icon controls, number inputs, searchable lists, segmented controls and toggles | [Composites](src/components/composites/index.ts) |
| Moving selection highlights or animating reorders | [useGlidingHighlight](src/hooks/use-gliding-highlight.ts) and [useListReorderAnimation](src/hooks/use-list-reorder-animation.ts), both exported from the root |
| Mobile breakpoint | [useIsMobile](src/hooks/use-mobile.ts) via the hook subpath |

The [sidebar entry](src/components/primitives/sidebar.tsx) combines [state and resize configuration](src/components/primitives/sidebar/context.tsx), [shell and resize handle](src/components/primitives/sidebar/shell.tsx) and [menu parts](src/components/primitives/sidebar/menu.tsx). A pointer drag can collapse an expanded sidebar when the unclamped width drops below a finite, nonnegative `resize.collapseThreshold` less than `minWidth`. Keyboard resizing and `collapsible="none"` clamp width without triggering collapse.

## Theme, Typography, and Looseleaf Ink CSS

Import the shared theme once, as in [the renderer stylesheet](../../src/renderer/assets/tailwind.css).

```css
@import '@mico/ui/styles/theme.css';
```

- [theme.css](src/styles/theme.css) supplies light and dark semantic tokens, Tailwind utility mappings and bundled Noto Sans SC, Noto Serif SC and JetBrains Mono Variable fonts.
- It includes [controls.css](src/styles/controls.css) for shared controls and [looseleaf-ink.css](src/styles/looseleaf-ink.css) for Kevin Sans, paper, ink, density and motion. Derive `--ll-*` values from semantic tokens so renderer presets work without component overrides.

## Looseleaf SVG Ink Engine

The root exports `InkProvider`, `InkDefs`, `InkLayer`, `InkSvg` and ink hooks. [`@mico/ui/lib/ink`](src/lib/ink/index.ts) adds geometry, pen builders and [recipes](src/lib/ink/recipes/index.ts). `InkProvider` supplies density (`calm` by default, `compact` or `comfortable`), motion, direction and shared grain masks. Keep decorative overlays deterministic, hidden from assistive technology and transparent to pointer events.

## Development

Place components under [`src/components/`](src/components/), support standard props and `className`, and preserve `asChild` where supported. Add observable states to [Storybook](stories/). Mirror the source path under [`src/__tests__/`](src/__tests__/) for unit contracts, including [ink engine tests](src/__tests__/lib/ink/).

Run from the repository root.

```sh
pnpm --filter @mico/ui storybook
pnpm --filter @mico/ui test
pnpm --filter @mico/ui typecheck
pnpm --filter @mico/ui build:storybook
```

### Browser contracts

```sh
pnpm exec playwright install chromium
pnpm --filter @mico/ui test:browser
```

[Playwright](playwright.config.ts) runs Chromium against real Storybook stories and styles. [CI](../../.github/workflows/ci.yml) runs browser contracts separately from Vitest coverage. [IconSwap](tests/browser/icon-swap.spec.ts) checks computed opacity, scale and reduced motion. [Toggle](tests/browser/toggle.spec.ts) checks thumb contrast and keyboard activation. [MessageScroller](tests/browser/message-scroller.spec.ts) checks follow, pause, reading position, reduced motion and resumption. Avoid pinning exact easing or timing.
