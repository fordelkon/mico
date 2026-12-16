import '@testing-library/jest-dom/vitest'

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Alert, AlertTitle } from '../../../components/primitives/alert'
import { Button } from '../../../components/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '../../../components/primitives/dialog'
import { Input } from '../../../components/primitives/input'
import {
  buttonRecipe,
  DEFAULT_INK_CONTEXT,
  ensureInkDefs,
  InkDefs,
  InkLayer,
  InkProvider,
  inkCache,
  mergeRefs,
  useDensity,
  useEnsureInkDefs,
  useInk,
  useInkContext,
  useInkKnobs,
  useInkScope,
  useInkSeed,
  useInkTier,
  useMergedRef
} from '../../../lib/ink'

afterEach(() => {
  document.querySelectorAll('[data-ll-defs="injected"]').forEach((el) => el.remove())
  document.documentElement.removeAttribute('dir')
})

function ContextProbe() {
  const ctx = useInkContext()
  const tier = useInkTier()
  const density = useDensity()
  const knobs = useInkKnobs()
  const scope = useInkScope()
  const seed = useInkSeed('fixed-seed')
  const autoSeed = useInkSeed()
  return (
    <div
      data-testid="probe"
      data-tier={tier}
      data-density-val={density}
      data-dir={ctx.dir}
      data-provider={String(ctx.hasProvider)}
      data-seed={seed}
      data-auto-seed={autoSeed}
      data-wobble={String(knobs.wobble)}
      data-scope-theme={scope['data-theme'] ?? ''}
      data-scope-motion={scope['data-motion'] ?? ''}
    />
  )
}

function InkButtonHost({
  enabled = true,
  size,
  seed = 'btn-1',
  forwardedRef
}: {
  enabled?: boolean
  size?: readonly [number, number]
  seed?: string
  forwardedRef?: React.Ref<HTMLButtonElement>
}) {
  const { hostRef, hostProps, node, box } = useInk({
    recipe: buttonRecipe,
    params: { variant: 'default', size: 'default' },
    size,
    seed,
    enabled
  })
  const merged = useMergedRef<HTMLButtonElement>(hostRef, forwardedRef)
  return (
    <button
      ref={merged}
      type="button"
      data-testid="ink-btn"
      data-box={box ? `${box.w}x${box.h}` : 'none'}
      {...hostProps}
    >
      {node}
      Save
    </button>
  )
}

function StandaloneDefsProbe() {
  useEnsureInkDefs()
  return <div data-testid="standalone">ok</div>
}

describe('InkProvider, InkDefs, and React ink runtime', () => {
  it('user mounts InkProvider with defaults when starting the app, then calm context and CSP-safe masks mount without links', () => {
    expect(DEFAULT_INK_CONTEXT.tier).toBe('lo')
    expect(DEFAULT_INK_CONTEXT.density).toBe('calm')

    render(
      <InkProvider theme="warm" motion="reduced" knobs={{ bleed: 1.2 }}>
        <ContextProbe />
      </InkProvider>
    )

    const probe = screen.getByTestId('probe')
    expect(probe).toHaveAttribute('data-tier', 'lo')
    expect(probe).toHaveAttribute('data-density-val', 'calm')
    expect(probe).toHaveAttribute('data-dir', 'ltr')
    expect(probe).toHaveAttribute('data-provider', 'true')
    expect(probe).toHaveAttribute('data-seed', 'fixed-seed')
    expect(probe).toHaveAttribute('data-scope-theme', 'warm')
    expect(probe).toHaveAttribute('data-scope-motion', 'reduced')

    const defsSvgs = document.querySelectorAll('svg[data-ll-defs]')
    expect(defsSvgs).toHaveLength(1)
    expect(document.getElementById('ll-felt-0')).not.toBeNull()
    expect(document.getElementById('ll-stamp-0')).not.toBeNull()
    expect(document.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(0)
    expect(document.querySelector('[data-ll-fonts]')).toBeNull()
  })

  it('user mounts nested InkDefs and providers when overriding density, then only one SVG defs block stays active and density propagates', () => {
    const { rerender } = render(
      <div data-density="compact" dir="rtl">
        <InkProvider>
          <InkDefs />
          <ContextProbe />
        </InkProvider>
      </div>
    )

    expect(document.querySelectorAll('svg[data-ll-defs]')).toHaveLength(1)
    expect(screen.getByTestId('probe')).toHaveAttribute('data-density-val', 'compact')
    expect(screen.getByTestId('probe')).toHaveAttribute('data-dir', 'rtl')

    rerender(
      <InkProvider density="comfortable" defs={false}>
        <ContextProbe />
      </InkProvider>
    )
    expect(screen.getByTestId('probe')).toHaveAttribute('data-density-val', 'comfortable')
    expect(document.querySelectorAll('svg[data-ll-defs]')).toHaveLength(0)
  })

  it('user mounts standalone ink controls when no InkProvider wraps them, then ensureInkDefs injects masks once with zero link tags', () => {
    render(<StandaloneDefsProbe />)
    ensureInkDefs()

    expect(document.querySelectorAll('svg[data-ll-defs="injected"]')).toHaveLength(1)
    expect(document.querySelectorAll('link')).toHaveLength(0)
  })

  it('user renders useInk with explicit size when interacting, then deterministic SVG renders and lazy focus/pressed layers hydrate on events', async () => {
    const user = userEvent.setup()
    const refObj = React.createRef<HTMLButtonElement>()
    render(
      <InkProvider>
        <InkButtonHost size={[120, 40]} seed="save-btn" forwardedRef={refObj} />
      </InkProvider>
    )

    const button = screen.getByTestId('ink-btn')
    expect(refObj.current).toBe(button)
    expect(button).toHaveAttribute('data-ink-host', '')
    expect(button).toHaveAttribute('data-ink-ready', '')
    expect(button).toHaveAttribute('data-box', '120x40')

    const svg = button.querySelector('svg[data-ink="button"]')
    expect(svg).not.toBeNull()
    expect(svg?.querySelector('g[data-layer="rest"]')).not.toBeNull()
    expect(svg?.querySelector('g[data-layer="pressed"]')).toBeNull()

    fireEvent.keyDown(button, { key: 'Escape' })
    expect(svg?.querySelector('g[data-layer="pressed"]')).toBeNull()

    fireEvent.keyDown(button, { key: 'Enter' })
    expect(svg?.querySelector('g[data-layer="pressed"]')).not.toBeNull()

    await user.tab()
    expect(button).toHaveFocus()
    expect(svg?.querySelector('g[data-layer="focus"]')).not.toBeNull()
  })

  it('user resizes a measured ink host when layout changes, then useInk updates the bucketed box and SVG viewBox', () => {
    let observerCallback: ResizeObserverCallback | null = null
    const OriginalResizeObserver = globalThis.ResizeObserver
    class CapturingResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb
      }
      disconnect() {}
      observe() {}
      unobserve() {}
      takeRecords(): ResizeObserverEntry[] {
        return []
      }
    }
    try {
      globalThis.ResizeObserver = CapturingResizeObserver
      const rect = { width: 100, height: 36 }
      // SAFETY: jsdom reports 0x0 layout boxes; spying on getBoundingClientRect simulates real browser layout sizing.
      const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
        () =>
          ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: rect.width,
            bottom: rect.height,
            width: rect.width,
            height: rect.height,
            toJSON: () => ({})
          }) as DOMRect
      )
      try {
        render(
          <InkProvider>
            <InkButtonHost />
          </InkProvider>
        )
        const button = screen.getByTestId('ink-btn')
        expect(button).toHaveAttribute('data-box', '100x36')

        rect.width = 160
        rect.height = 44
        const entry: ResizeObserverEntry = {
          target: button,
          contentRect: button.getBoundingClientRect(),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: []
        }
        act(() => {
          observerCallback?.([entry], new CapturingResizeObserver(() => undefined))
        })
        expect(button).toHaveAttribute('data-box', '160x44')
      } finally {
        rectSpy.mockRestore()
      }
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver
    }
  })

  it('user opts out of ink via enabled=false when rendering bare controls, then no SVG, host attrs, or frame work occur', () => {
    inkCache.clear()
    const statsBefore = inkCache.stats()

    render(
      <InkProvider>
        <InkButtonHost size={[120, 40]} enabled={false} />
      </InkProvider>
    )

    const button = screen.getByTestId('ink-btn')
    expect(button).not.toHaveAttribute('data-ink-host')
    expect(button).not.toHaveAttribute('data-ink-ready')
    expect(button).toHaveAttribute('data-box', 'none')
    expect(button.querySelector('svg')).toBeNull()
    expect(inkCache.stats().runs).toBe(statsBefore.runs)
  })

  it('user disables ink on InkProvider when rendering primitives, then ink SVG overlays are omitted', () => {
    inkCache.clear()
    const statsBefore = inkCache.stats()
    // SAFETY: jsdom reports 0x0 boxes; supplying a non-zero DOMRect proves ink is skipped by provider opt-out rather than missing layout.
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 240,
          bottom: 48,
          width: 240,
          height: 48,
          toJSON: () => ({})
        }) as DOMRect
    )
    try {
      render(
        <InkProvider enabled={false} tier="lo" density="calm">
          <Button>Save</Button>
          <Input aria-label="Workspace name" />
          <Alert variant="note" role="status">
            <AlertTitle>Editorial tip</AlertTitle>
          </Alert>
          <Dialog open modal={false}>
            <DialogContent>
              <DialogTitle>Preferences</DialogTitle>
              <DialogDescription>Adjust desktop settings.</DialogDescription>
            </DialogContent>
          </Dialog>
        </InkProvider>
      )

      expect(document.querySelectorAll('svg[data-ll-defs]')).toHaveLength(0)

      const button = screen.getByRole('button', { name: 'Save' })
      expect(button).not.toHaveAttribute('data-ink-host')
      expect(button).not.toHaveAttribute('data-ink-ready')
      expect(button).not.toHaveAttribute('data-ink-sink')
      expect(button.querySelector('svg[data-ink]')).toBeNull()

      const input = screen.getByRole('textbox', { name: 'Workspace name' })
      expect(input.closest('[data-slot="input-frame"]')).toBeNull()
      expect(input.parentElement?.querySelector('svg[data-ink]')).toBeNull()

      const note = screen.getByRole('status')
      expect(note).not.toHaveAttribute('data-ink-host')
      expect(note).not.toHaveAttribute('data-stock')
      expect(note.className).not.toContain('ll-paper')
      expect(note.querySelector('svg[data-ink]')).toBeNull()

      const dialog = screen.getByRole('dialog', { name: 'Preferences' })
      expect(dialog).not.toHaveAttribute('data-ink-host')
      expect(dialog).not.toHaveAttribute('data-ink-ready')
      expect(dialog.className).not.toContain('ll-paper')
      expect(dialog.querySelector('svg[data-ink]')).toBeNull()

      expect(inkCache.stats().runs).toBe(statsBefore.runs)
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('user mounts useInk with zero-sized DOM or no ResizeObserver when rendering, then it returns null box safely', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver
    try {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: undefined
      })

      render(
        <InkProvider>
          <InkButtonHost />
        </InkProvider>
      )

      const button = screen.getByTestId('ink-btn')
      expect(button).toHaveAttribute('data-ink-host', '')
      expect(button).not.toHaveAttribute('data-ink-ready')
      expect(button).toHaveAttribute('data-box', 'none')
      expect(button.querySelector('svg')).toBeNull()
    } finally {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: OriginalResizeObserver
      })
    }
  })

  it('user mounts InkLayer component when decorating a container, then parent receives host attributes and enabled=false removes them', () => {
    const { rerender, unmount } = render(
      <InkProvider>
        <div data-testid="layer-host">
          <InkLayer
            recipe={buttonRecipe}
            params={{ variant: 'outline', size: 'default' }}
            size={[100, 32]}
            seed="layer-seed"
          />
        </div>
      </InkProvider>
    )

    const host = screen.getByTestId('layer-host')
    expect(host).toHaveAttribute('data-ink-host', '')
    expect(host).toHaveAttribute('data-ink-ready', '')
    expect(host.querySelector('svg[data-ink="button"]')).not.toBeNull()

    rerender(
      <InkProvider>
        <div data-testid="layer-host">
          <InkLayer
            recipe={buttonRecipe}
            params={{ variant: 'outline', size: 'default' }}
            size={[100, 32]}
            seed="layer-seed"
            enabled={false}
          />
        </div>
      </InkProvider>
    )

    expect(host.querySelector('svg')).toBeNull()
    expect(host).not.toHaveAttribute('data-ink-ready')
    unmount()
  })

  it('user merges callback and object refs when attaching elements, then all refs receive nodes and clean up on detach', () => {
    const cleanupSpy = vi.fn<() => void>()
    const cbWithCleanup = vi.fn<(el: HTMLDivElement | null) => () => void>(() => cleanupSpy)
    const cbPlain = vi.fn<(el: HTMLDivElement | null) => void>()
    const objRef: React.RefObject<HTMLDivElement | null> = { current: null }

    const merged = mergeRefs<HTMLDivElement>(cbWithCleanup, cbPlain, objRef, undefined)
    const div = document.createElement('div')
    const detach = merged(div)

    expect(cbWithCleanup).toHaveBeenCalledWith(div)
    expect(cbPlain).toHaveBeenCalledWith(div)
    expect(objRef.current).toBe(div)

    if (detach instanceof Function) detach()
    expect(cleanupSpy).toHaveBeenCalledTimes(1)
    expect(cbPlain).toHaveBeenCalledWith(null)
    expect(objRef.current).toBeNull()
  })
})
