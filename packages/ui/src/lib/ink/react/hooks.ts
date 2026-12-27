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
  knobsKey,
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
const watchers = new WeakMap<Element, Set<(entry: ResizeObserverEntry) => void>>()

function observe(el: Element, cb: (entry: ResizeObserverEntry) => void): () => void {
  if (!('ResizeObserver' in globalThis) || globalThis.ResizeObserver === undefined) {
    return () => undefined
  }
  if (!sharedObserver || sharedObserverCtor !== globalThis.ResizeObserver) {
    sharedObserverCtor = globalThis.ResizeObserver
    sharedObserver = new sharedObserverCtor((entries) => {
      for (const e of entries) watchers.get(e.target)?.forEach((f) => f(e))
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
  const sizeW = o.size?.[0]
  const sizeH = o.size?.[1]
  const explicit = React.useMemo<Box | null>(
    () =>
      sizeW !== undefined && sizeH !== undefined && sizeW > 0 && sizeH > 0
        ? bucketBox(sizeW, sizeH)
        : null,
    [sizeW, sizeH]
  )
  const ref = React.useCallback(
    (el: Element | null) => {
      if (!enabled || !el) return
      let lastW = 0
      let lastH = 0
      const commit = (w: number, h: number) => {
        if (!(w > 0 && h > 0)) return
        const b = bucketBox(w, h)
        if (b.w === lastW && b.h === lastH) return
        lastW = b.w
        lastH = b.h
        setMeasured((prev) => (prev && prev.w === b.w && prev.h === b.h ? prev : b))
      }
      const [initialW, initialH] = readSize(el)
      commit(initialW, initialH)
      return observe(el, (entry) => {
        const bbs = entry.borderBoxSize?.[0]
        if (bbs && bbs.inlineSize > 0 && bbs.blockSize > 0) {
          commit(bbs.inlineSize, bbs.blockSize)
          return
        }
        const [w, h] = readSize(el)
        commit(w, h)
      })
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
  'data-ink-focus-ring'?: ''
}

const NO_HOST_PROPS: InkHostProps = {}
const HOST_ONLY_PROPS: InkHostProps = { 'data-ink-host': '' }
const HOST_READY_PROPS: InkHostProps = { 'data-ink-host': '', 'data-ink-ready': '' }
const HOST_READY_FOCUS_PROPS: InkHostProps = {
  'data-ink-host': '',
  'data-ink-ready': '',
  'data-ink-focus-ring': ''
}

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
  const hydratedRef = React.useRef<Set<InkLayerName>>(new Set())

  const want = React.useCallback((layer: InkLayerName) => {
    hydratedRef.current.add(layer)
    setLazyOn((cur) => (cur.includes(layer) ? cur : [...cur, layer]))
  }, [])

  const lazyDecl = recipe.lazy
  const eagerRaw: readonly InkLayerName[] =
    o.layers === 'all' || (o.layers === undefined && tier === 'hi')
      ? lazyDecl
      : o.layers === 'lazy' || o.layers === undefined
        ? EMPTY
        : o.layers
  const eagerKey = eagerRaw.length === 0 ? '' : eagerRaw.join(',')
  const eager = React.useMemo<readonly InkLayerName[]>(
    () => (eagerKey ? eagerRaw : EMPTY),
    // eagerKey uniquely encodes the eager layer names across fresh array literals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [eagerKey]
  )

  React.useLayoutEffect(() => {
    if (enabled && !ctx.hasProvider) ensureInkDefs()
  }, [enabled, ctx.hasProvider])

  const hostRef = React.useCallback(
    (el: HTMLElement | null) => {
      if (!enabled || !el) return
      const stopBox = boxRef(el)
      const cleanups: Array<() => void> = []
      if (stopBox instanceof Function) cleanups.push(stopBox)
      const d = detectDir(el)
      if (d && d !== ctx.dir) {
        setSeen((prev) =>
          prev && prev.dir === d && prev.under === ctx.dir ? prev : { dir: d, under: ctx.dir }
        )
      }
      for (const layer of lazyDecl) {
        if (eager.includes(layer) || hydratedRef.current.has(layer)) continue
        if (
          layer === 'focus' &&
          el.contains(el.ownerDocument.activeElement) &&
          focusVisible(el.ownerDocument.activeElement)
        ) {
          want('focus')
          continue
        }
        const types = triggersFor(layer)
        if (types.length === 0) continue
        let detached = false
        const layerCleanups: Array<() => void> = []
        const detachLayer = () => {
          if (detached) return
          detached = true
          for (const c of layerCleanups) c()
          layerCleanups.length = 0
        }
        for (const type of types) {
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
            detachLayer()
            want(layer)
          }
          el.addEventListener(type, on, { passive: true })
          layerCleanups.push(() => el.removeEventListener(type, on))
        }
        cleanups.push(detachLayer)
      }
      return () => {
        for (const c of cleanups) c()
      }
    },
    [enabled, boxRef, lazyDecl, eager, want, ctx.dir]
  )

  const lazyList = React.useMemo<readonly InkLayerName[]>(() => {
    if (eager.length === 0 && lazyOn.length === 0) return EMPTY
    const active = new Set<InkLayerName>(eager)
    for (const l of lazyOn) active.add(l)
    return INK_LAYER_ORDER.filter((l) => active.has(l))
  }, [eager, lazyOn])
  const paramsKey = enabled && box ? stableStringify(o.params) : ''
  const ctxKnobsKey = knobsKey(ctx.knobs)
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
    // o.params and ctx.knobs are keyed by paramsKey and ctxKnobsKey for deterministic memoization.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, recipe, box, seed, tier, ctx.density, dir, ctxKnobsKey, o.pad, paramsKey, lazyList]
  )
  const still = o.still ?? (tier !== 'hi' || ctx.motion === 'reduced')
  const hostProps: InkHostProps = !enabled
    ? NO_HOST_PROPS
    : frame
      ? frame.layers.includes('focus')
        ? HOST_READY_FOCUS_PROPS
        : HOST_READY_PROPS
      : HOST_ONLY_PROPS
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
