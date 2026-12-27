import * as React from 'react'

import type { Knobs } from '../builder'
import {
  DEFAULT_KNOBS,
  type Density,
  type Dir,
  resolveKnobs,
  stableStringify
} from '../recipes/runtime'
import type { Tier } from '../types'
import { InkDefs } from './defs'
import { InkContext, type InkContextValue, type InkScopeProps } from './hooks'

export interface InkProviderProps {
  enabled?: boolean
  tier?: Tier
  density?: Density
  motion?: 'system' | 'reduced'
  theme?: string
  dir?: Dir
  knobs?: Partial<Knobs>
  defs?: boolean
  children?: React.ReactNode
}

const wrapperStyle: React.CSSProperties = { display: 'contents' }

const num = (cs: CSSStyleDeclaration, name: string, fallback: number): number => {
  const v = Number.parseFloat(cs.getPropertyValue(name))
  return Number.isFinite(v) ? v : fallback
}

function readKnobs(el: Element): Knobs {
  const cs = getComputedStyle(el)
  return {
    wobble: num(cs, '--ll-wobble', 1),
    misreg: num(cs, '--ll-misreg-k', 1),
    bleed: num(cs, '--ll-bleed', 6) / 6,
    width: num(cs, '--ll-stroke-fine', 1.7) / 1.7
  }
}

const sameKnobs = (a: Knobs, b: Knobs) =>
  a.wobble === b.wobble && a.misreg === b.misreg && a.bleed === b.bleed && a.width === b.width

const ATTRS = ['data-theme', 'data-density', 'data-motion', 'data-ink-tier', 'dir']

export function InkProvider({
  enabled = true,
  tier = 'lo',
  density: densityProp,
  motion = 'system',
  theme,
  dir: dirProp,
  knobs: knobsProp,
  defs = true,
  children
}: InkProviderProps) {
  const [css, setCss] = React.useState<Knobs>(DEFAULT_KNOBS)
  const [inheritedDensity, setInheritedDensity] = React.useState<Density>('calm')
  const [inheritedDir, setInheritedDir] = React.useState<Dir>('ltr')

  const scopeRef = React.useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return
      const read = () => {
        const k = readKnobs(el)
        setCss((prev) => (sameKnobs(prev, k) ? prev : k))
        const d = el.parentElement?.closest('[data-density]')?.getAttribute('data-density')
        setInheritedDensity(d === 'compact' || d === 'comfortable' ? d : 'calm')
        const r =
          el.parentElement?.closest('[dir]')?.getAttribute('dir') ??
          el.ownerDocument.documentElement.getAttribute('dir')
        setInheritedDir(r === 'rtl' ? 'rtl' : 'ltr')
      }
      read()
      if (!('MutationObserver' in globalThis) || globalThis.MutationObserver === undefined) return
      const mo = new MutationObserver(read)
      mo.observe(el, { attributes: true, attributeFilter: ATTRS })
      mo.observe(el.ownerDocument.documentElement, { attributes: true, attributeFilter: ATTRS })
      return () => mo.disconnect()
    },
    // Re-sync computed CSS knobs when provider theme, density, tier, or motion attributes change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [theme, densityProp, tier, motion]
  )

  const density = densityProp ?? inheritedDensity
  const dir = dirProp ?? inheritedDir
  const outerScope = React.useContext(InkContext).scope
  const scope = React.useMemo<InkScopeProps>(() => {
    const own: InkScopeProps = {}
    if (densityProp) own['data-density'] = densityProp
    if (tier === 'hi') own['data-ink-tier'] = 'hi'
    if (motion === 'reduced') own['data-motion'] = 'reduced'
    if (theme) own['data-theme'] = theme
    return { ...outerScope, ...own }
  }, [outerScope, densityProp, tier, motion, theme])
  const knobsPropKey = knobsProp ? stableStringify(knobsProp) : ''
  const knobs = React.useMemo(
    () => resolveKnobs(knobsProp ? { ...css, ...knobsProp } : css, density),
    // knobsProp is serialized into knobsPropKey for deterministic memoization across object literals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [css, density, knobsPropKey]
  )
  const value = React.useMemo<InkContextValue>(
    () => ({ enabled, tier, density, dir, motion, knobs, hasProvider: true, scope }),
    [enabled, tier, density, dir, motion, knobs, scope]
  )

  return (
    <InkContext.Provider value={value}>
      <div
        ref={scopeRef}
        data-ll-scope=""
        data-density={densityProp}
        data-ink-tier={tier === 'hi' ? 'hi' : undefined}
        data-motion={motion === 'reduced' ? 'reduced' : undefined}
        data-theme={theme}
        style={wrapperStyle}
      >
        {enabled && defs ? <InkDefs /> : null}
        {children}
      </div>
    </InkContext.Provider>
  )
}
