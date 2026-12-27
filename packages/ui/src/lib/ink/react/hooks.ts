import * as React from 'react'

import type { Knobs } from '../builder'
import {
  type Box,
  bucketBox,
  DEFAULT_KNOBS,
  type Density,
  type Dir,
  INK_LAYER_ORDER,
  type InkLayerName,
  type InkParamValue,
  type Recipe,
  stableStringify
} from '../recipes/runtime'
import type { Tier } from '../types'
import { type Frame, inkFrame } from './cache'
import { ensureInkDefs } from './defs-store'
import { InkSvg } from './svg'

export interface InkScopeProps {
  'data-density'?: Density
  'data-ink-tier'?: Tier
  'data-motion'?: 'reduced'
  'data-theme'?: string
}

const NO_SCOPE: InkScopeProps = {}

export interface InkContextValue {
  enabled: boolean
  tier: Tier
  density: Density
  dir: Dir
  motion: 'system' | 'reduced'
  knobs: Knobs
  hasProvider: boolean
  scope?: InkScopeProps
}

export const DEFAULT_INK_CONTEXT: InkContextValue = {
  enabled: true,
  tier: 'lo',
  density: 'calm',
  dir: 'ltr',
  motion: 'system',
  knobs: DEFAULT_KNOBS,
  hasProvider: false
}

export const InkContext = React.createContext<InkContextValue>(DEFAULT_INK_CONTEXT)

export const useInkContext = (): InkContextValue => React.useContext(InkContext)
export const useInkTier = (): Tier => React.useContext(InkContext).tier
export const useDensity = (): Density => React.useContext(InkContext).density
export const useInkKnobs = (): Knobs => React.useContext(InkContext).knobs

export const useInkScope = (): InkScopeProps => React.useContext(InkContext).scope ?? NO_SCOPE

export function useInkSeed(seed?: string | number): string {
  const id = React.useId()
  return seed === undefined ? id : String(seed)
}

type AnyRef<T> = React.Ref<T> | undefined

export function mergeRefs<T>(...refs: AnyRef<T>[]): React.RefCallback<T> {
  return (node) => {
    const cleanups: Array<() => void> = []
    for (const ref of refs) {
      if (ref instanceof Function) {
        const cleanup = ref(node)
        cleanups.push(cleanup instanceof Function ? cleanup : () => ref(null))
      } else if (ref) {
        ref.current = node
        cleanups.push(() => {
          ref.current = null
        })
      }
    }
    return () => {
      for (const c of cleanups) c()
    }
  }
}

export function useMergedRef<T>(
  refA?: AnyRef<T>,
  refB?: AnyRef<T>,
  refC?: AnyRef<T>,
  refD?: AnyRef<T>
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => mergeRefs(refA, refB, refC, refD)(node),
    [refA, refB, refC, refD]
  )
}

let sharedObserver: ResizeObserver | null = null
let sharedObserverCtor: (new (callback: ResizeObserverCallback) => ResizeObserver) | null = null
const watchers = new WeakMap<Element, Set<() => void>>()

function observe(el: Element, cb: () => void): () => void {
  if (!('ResizeObserver' in globalThis) || globalThis.ResizeObserver === undefined) {
    return () => undefined
  }
  if (!sharedObserver || sharedObserverCtor !== globalThis.ResizeObserver) {
    sharedObserverCtor = globalThis.ResizeObserver
    sharedObserver = new sharedObserverCtor((entries) => {
      for (const e of entries) watchers.get(e.target)?.forEach((f) => f())
    })
  }
  const activeObserver = sharedObserver
  let set = watchers.get(el)
  if (!set) {
    set = new Set()
    watchers.set(el, set)
    activeObserver.observe?.(el)
  }
  set.add(cb)
  return () => {
    set.delete(cb)
    if (!set.size) {
      watchers.delete(el)
      activeObserver.unobserve?.(el)
    }
  }
}

function readSize(el: Element): [number, number] {
  if (el instanceof HTMLElement && el.offsetWidth > 0 && el.offsetHeight > 0) {
    return [el.offsetWidth, el.offsetHeight]
  }
  const r = el.getBoundingClientRect()
  return [r.width, r.height]
}

export interface UseInkBoxResult {
  ref: React.RefCallback<Element>
  box: Box | null
}

export function useInkBox(
  o: { size?: readonly [number, number]; enabled?: boolean } = {}
): UseInkBoxResult {
  const enabled = o.enabled !== false
  const [measured, setMeasured] = React.useState<Box | null>(null)
  const explicit = React.useMemo<Box | null>(
    () => (o.size && o.size[0] > 0 && o.size[1] > 0 ? bucketBox(o.size[0], o.size[1]) : null),
    [o.size]
  )
  const ref = React.useCallback(
    (el: Element | null) => {
      if (!enabled || !el) return
      const update = () => {
        const [w, h] = readSize(el)
        if (!(w > 0 && h > 0)) return
        const b = bucketBox(w, h)
        setMeasured((prev) => (prev && prev.w === b.w && prev.h === b.h ? prev : b))
      }
      update()
      return observe(el, update)
    },
    [enabled]
  )
  return { ref, box: enabled ? (measured ?? explicit) : null }
}

export interface UseInkOptions<P extends InkParamValue> {
  recipe: Recipe<P>
  params: P
  kind?: string
  pad?: number
  size?: readonly [number, number]
  tier?: Tier
  layers?: 'lazy' | 'all' | readonly InkLayerName[]
  seed?: string | number
  still?: boolean
  enabled?: boolean
}

export interface InkHostProps {
  'data-ink-host'?: ''
  'data-ink-ready'?: ''
}

const NO_HOST_PROPS: InkHostProps = {}

export interface UseInkCore {
  hostRef: React.RefCallback<HTMLElement>
  hostProps: InkHostProps
  frame: Frame | null
  box: Box | null
  seed: string
  still: boolean
}

const EMPTY: readonly InkLayerName[] = []

function triggersFor(layer: InkLayerName): readonly string[] {
  switch (layer) {
    case 'focus':
      return ['focusin']
    case 'hover':
      return ['pointerenter']
    case 'pressed':
      return ['pointerdown', 'keydown']
    default:
      return []
  }
}

function focusVisible(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  try {
    return target.matches(':focus-visible')
  } catch {
    return true
  }
}

function detectDir(el: Element): Dir | null {
  const d =
    el.closest('[dir]')?.getAttribute('dir') ?? el.ownerDocument.documentElement.getAttribute('dir')
  return d === 'rtl' || d === 'ltr' ? d : null
}

export function useInkCore<P extends InkParamValue>(o: UseInkOptions<P>): UseInkCore {
  const ctx = useInkContext()
  const enabled = ctx.enabled && o.enabled !== false
  const seed = useInkSeed(o.seed)
  const tier = o.tier ?? ctx.tier
  const { recipe } = o
  const { ref: boxRef, box } = useInkBox({ size: o.size, enabled })
  const [lazyOn, setLazyOn] = React.useState<readonly InkLayerName[]>(EMPTY)
  const [seen, setSeen] = React.useState<{ dir: Dir; under: Dir } | null>(null)
  const dir = seen && (!ctx.hasProvider || seen.under === ctx.dir) ? seen.dir : ctx.dir

  const want = React.useCallback(
    (layer: InkLayerName) => setLazyOn((cur) => (cur.includes(layer) ? cur : [...cur, layer])),
    []
  )
  const lazyDecl = recipe.lazy

  const hostRef = React.useCallback(
    (el: HTMLElement | null) => {
      if (!enabled || !el) return
      const stopBox = boxRef(el)
      const cleanups: Array<() => void> = []
      if (stopBox instanceof Function) cleanups.push(stopBox)
      const d = detectDir(el)
      if (d) setSeen({ dir: d, under: ctx.dir })
      for (const layer of lazyDecl) {
        for (const type of triggersFor(layer)) {
          const on = (e: Event) => {
            if (layer === 'focus' && !focusVisible(e.target)) return
            if (
              e.type === 'keydown' &&
              e instanceof KeyboardEvent &&
              e.key !== 'Enter' &&
              e.key !== ' '
            ) {
              return
            }
            want(layer)
          }
          el.addEventListener(type, on, { passive: true })
          cleanups.push(() => el.removeEventListener(type, on))
        }
      }
      if (
        lazyDecl.includes('focus') &&
        el.contains(el.ownerDocument.activeElement) &&
        focusVisible(el.ownerDocument.activeElement)
      ) {
        want('focus')
      }
      if (!ctx.hasProvider) ensureInkDefs()
      return () => {
        for (const c of cleanups) c()
      }
    },
    [enabled, boxRef, lazyDecl, want, ctx.hasProvider, ctx.dir]
  )

  const eager: readonly InkLayerName[] =
    o.layers === 'all' || (o.layers === undefined && tier === 'hi')
      ? lazyDecl
      : o.layers === 'lazy' || o.layers === undefined
        ? EMPTY
        : o.layers
  const lazyList = React.useMemo<readonly InkLayerName[]>(() => {
    const active = new Set<InkLayerName>([...eager, ...lazyOn])
    return active.size === 0 ? EMPTY : INK_LAYER_ORDER.filter((l) => active.has(l))
  }, [eager, lazyOn])
  const paramsKey = stableStringify(o.params)
  const frame = React.useMemo(
    () =>
      enabled && box
        ? inkFrame(recipe, {
            box,
            params: o.params,
            seed,
            tier,
            density: ctx.density,
            dir,
            knobs: ctx.knobs,
            pad: o.pad,
            paramsKey,
            lazy: lazyList.length ? lazyList : undefined
          })
        : null,
    // o.params is serialized into paramsKey for deterministic memoization across fresh object literals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, recipe, box, seed, tier, ctx.density, dir, ctx.knobs, o.pad, paramsKey, lazyList]
  )
  const still = o.still ?? (tier !== 'hi' || ctx.motion === 'reduced')
  const hostProps: InkHostProps = !enabled
    ? NO_HOST_PROPS
    : frame
      ? { 'data-ink-host': '', 'data-ink-ready': '' }
      : { 'data-ink-host': '' }
  return { hostRef, hostProps, frame, box, seed, still }
}

export interface UseInkResult {
  hostRef: React.RefCallback<HTMLElement>
  hostProps: InkHostProps
  node: React.ReactElement | null
  box: Box | null
  seed: string
}

export function useInk<P extends InkParamValue>(o: UseInkOptions<P>): UseInkResult {
  const { hostRef, hostProps, frame, box, seed, still } = useInkCore(o)
  const node = frame
    ? React.createElement(InkSvg, { key: 'ink', kind: o.kind ?? o.recipe.kind, frame, still })
    : null
  return { hostRef, hostProps, node, box, seed }
}
