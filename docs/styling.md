# Styling Principles

[简体中文](styling.zh-CN.md) · [Shared components](../packages/ui/README.md) · [Appearance lifecycle](architecture/desktop-host.md#renderer-stores-and-appearance)

Use this guide for CSS, components and themes. Preserve public styling contracts unless a change is intentional.

## Separate Theme Values from Component Behavior

- Consume semantic roles (surface, foreground, border, selected state) by meaning, not current color—brand, primary action, and selection are not interchangeable.
- Keep preset selectors and palette values at the theme boundary; never branch on presets inside components.
- Put palette changes in presets, shared semantic defaults in the shared theme, product visual relationships in the renderer, and layout/interaction changes in the owning component.
- Derive product colors and effects from semantic tokens when intentional; add explicit appearance or preset overrides only when derivation falls short.
- Consume the resolved appearance from [`useAppearance`](../src/renderer/components/appearance-provider.tsx). The [store](../src/renderer/stores/appearance-store.ts) applies `data-appearance`, `data-theme-preset`, `.dark` and `color-scheme` at the root. Components should never infer appearance or branch on presets. Keep syntax highlighting separate from app colors.
- Looseleaf `--ll-*` paper, ink, and shadow tokens bridge from Mico semantic tokens across light, `.dark`, and presets. Never hardcode paper or surface colors on components in ways that bypass this bridge and break presets or dark mode.

Shared contracts live in [the UI theme](../packages/ui/src/styles/theme.css) and [the Looseleaf ink layer](../packages/ui/src/styles/looseleaf-ink.css); product derivations live in [the renderer theme](../src/renderer/assets/theme.css); palette overrides live in [theme presets](../src/renderer/assets/theme-presets.css).

## Give Every Token a Purpose and an Owner

- Reuse existing tokens and primitive defaults first. Add a token only for a distinct semantic role, deliberate theme variation, or shared relationship—repeated literals alone do not justify one.
- Keep component-local measurements local; promote to product or shared scope only when consumers and meaning justify it. Shared primitives must never depend on renderer-only tokens.
- Name tokens by role or state, not palette value. Before renaming or repurposing an exported token, check consumers, presets, and standalone UI rendering.
- Prefer established spacing, radius, typography, and shadow scales; use a local value for a concrete layout or platform need rather than tokenizing every dimension.
- Keep raw palette colors at the theme boundary. Local fixed colors are allowed only for theme-independent content, platform conventions, previews, or mask geometry—explain non-obvious intent.
- Expose tokens through Tailwind only when utility consumers need them; use ordinary CSS custom properties otherwise, and `@theme inline` for runtime-variable mappings ([Tailwind theme variables](https://tailwindcss.com/docs/theme#referencing-other-variables)).

## Choose Styling by Scope

- Start with `@mico/ui` components and variants. Extend a reusable primitive at its owner when the behavior belongs there; keep product compositions in the renderer.
- Use Tailwind for one-off element layout/styling and simple local states. Use nearby product CSS for coordinated parent/child states, platform rules, pseudo-elements, animations, and complex selectors.
- Reserve global CSS for application-wide behavior; colocate feature selectors with the feature.
- Use inline styles only for runtime values static classes cannot express (measured dimensions, user values); keep static design in utilities or CSS.
- Match surrounding convention; converting between CSS and utilities requires a task-related benefit, not stylistic uniformity alone.

## Keep Overrides Predictable

- Inspect inheritance, primitive defaults, and winning declarations before adding overrides. Fix the owning rule when possible and delete obsolete utilities, props, or no-op class merges.
- Scope selectors to the owning component or region via intentional classes, state attributes, and slots rather than incidental DOM structure; keep unavoidable third-party structure hooks narrow and documented.
- Reuse accessible and existing state attributes; group coordinated state rules instead of scattering equivalent conditions across descendants.
- Preserve [the renderer import order](../src/renderer/assets/tailwind.css) from shared defaults through product derivations to preset overrides. Check specificity, variable scope and computed values.
- Use `!important` only for a concrete constraint ordinary ownership or cascade cannot solve; scope narrowly and document why rather than stacking selectors.

## Preserve Interaction and Accessibility

- Keep hover, focus, active, selected, and disabled states distinguishable. Hover-revealed actions must stay keyboard-accessible, and decorative layers—including Looseleaf `svg[data-ink]` overlays—must remain `pointer-events: none` and `aria-hidden="true"` so they never intercept input.
- Drive Looseleaf ink states and density from host attributes in `looseleaf-ink.css`. The stylesheet starts with comfortable spacing and supplies `calm` and `compact` overrides. Preserve scoped reduced-motion and `forced-colors` fallbacks without overriding unrelated component transitions.
- Preserve foreground/background contrast across appearances and presets, including muted text, borders, destructive actions, and overlays.
- Keep scroll and overflow ownership explicit: let flex/grid children shrink and contain wide content at its viewport rather than clipping overflow to hide layout defects.
- Animate only required properties, provide reduced-motion behavior preserving state and usability, and keep platform drag regions separate from interactive controls.

## Verify the Changed Contract

For desktop layout, inspect both the maximized [startup window](../src/main/desktop/window/main-window.ts) and its restored bounds on a small display. The [Agents tab](../src/renderer/components/chat/workspace-dock/use-agents-tab.ts) switches between a single pane and a split view at 600 px of dock width. Check keyboard selection, focus return and long output on both sides of that breakpoint.

Apply [repository verification requirements](agent-guide.md#verification). Inspect UI behavior, layout, or styling changes in the running app across affected appearances and presets, interaction states (loading/error, keyboard focus, hover/active/disabled), window resizing, streaming, scrolling, and reduced motion. For shared `@mico/ui` changes, also inspect standalone Storybook rendering so renderer overrides do not mask missing defaults. Check runtime console errors and report observed cases and gaps; static checks or existing CSS never prove visual or interaction correctness.
