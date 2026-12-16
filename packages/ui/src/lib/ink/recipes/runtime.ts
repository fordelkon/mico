import { Ink, type InkOptions, type Knobs } from '../builder'
import type { LayerName, Tier } from '../types'

export type InkLayerName = LayerName
export type Density = 'comfortable' | 'compact' | 'calm'
export type Dir = 'ltr' | 'rtl'

export type Box = {
  w: number
  h: number
}

export type InkParamPrimitive = string | number | boolean | null | undefined
export type InkParamValue =
  | InkParamPrimitive
  | readonly InkParamValue[]
  | { readonly [key: string]: InkParamValue }
export type InkParams = { readonly [key: string]: InkParamValue }

export const INK_LAYER_ORDER: readonly InkLayerName[] = [
  'rest',
  'disabled',
  'invalid',
  'checked',
  'indeterminate',
  'open',
  'busy',
  'hover',
  'pressed',
  'focus'
]

export function orderLayers<T extends InkLayerName>(names: readonly T[]): T[] {
  const rank = (k: InkLayerName): number => {
    const i = INK_LAYER_ORDER.indexOf(k)
    return i < 0 ? INK_LAYER_ORDER.length : i
  }
  return [...names].sort((a, b) => rank(a) - rank(b))
}

export interface RecipeContext {
  readonly tier: Tier
  readonly density: Density
  readonly calm: boolean
  readonly knobs: Knobs
  readonly dir: Dir
  readonly seed: string
  wants(layer: InkLayerName): boolean
  lazy(layer: InkLayerName, fn: (ink: Ink) => void): void
  readonly lazyOnly: boolean
}

export interface RecipeDef<P extends InkParamValue = Record<string, never>> {
  id: string
  kind?: string
  layers: readonly InkLayerName[]
  lazy?: readonly InkLayerName[]
  pad: number | ((box: Box, params: P, ctx: RecipeContext) => number)
  draw(ink: Ink, box: Box, params: P, ctx: RecipeContext): void
}

export interface Recipe<P extends InkParamValue = Record<string, never>> extends RecipeDef<P> {
  readonly lazy: readonly InkLayerName[]
  readonly kind: string
  readonly isInkRecipe: true
  readonly rev: number
}

const ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const registry = new Map<string, Recipe<never>>()

export function defineRecipe<P extends InkParamValue = Record<string, never>>(
  def: RecipeDef<P>
): Recipe<P> {
  if (!ID_RE.test(def.id)) {
    throw new Error(`ink recipe id "${def.id}" must be kebab-case (letters, digits, hyphens)`)
  }
  const lazy = def.lazy ?? []
  for (const l of lazy) {
    if (!def.layers.includes(l)) {
      throw new Error(`ink recipe "${def.id}": lazy layer "${l}" is not in layers`)
    }
  }
  const recipe: Recipe<P> = {
    ...def,
    lazy,
    kind: def.kind ?? def.id,
    isInkRecipe: true,
    rev: (registry.get(def.id)?.rev ?? 0) + 1
  }
  registry.set(def.id, recipe)
  return recipe
}

export function getRecipe(id: string): Recipe<never> | undefined {
  return registry.get(id)
}

export function allRecipes(): Recipe<never>[] {
  return [...registry.values()]
}

export const DEFAULT_KNOBS: Knobs = { wobble: 1, misreg: 1, bleed: 1, width: 1 }

export function resolveKnobs(themeKnobs: Knobs, density: Density): Knobs {
  if (density === 'calm') return { ...DEFAULT_KNOBS, bleed: themeKnobs.bleed }
  if (density === 'compact') {
    return {
      ...themeKnobs,
      misreg: themeKnobs.misreg * 0.85,
      width: themeKnobs.width * 0.94
    }
  }
  return themeKnobs
}

export interface RunRequest<P extends InkParamValue> {
  box: Box
  params: P
  seed: string
  tier: Tier
  density: Density
  dir: Dir
  knobs: Knobs
  pad?: number
  lazy?: readonly InkLayerName[]
  lazyOnly?: boolean
}

export interface RawFrame {
  parts: Partial<Record<InkLayerName, string>>
  layers: InkLayerName[]
  lazyLayers: InkLayerName[]
  pad: number
  w: number
  h: number
}

export const runCounter = { runs: 0 }

export function runRecipe<P extends InkParamValue>(
  recipe: Recipe<P>,
  req: RunRequest<P>
): RawFrame {
  const { box, params } = req
  const calm = req.density === 'calm'
  const tier: Tier = calm ? 'lo' : req.tier
  const wanted = new Set<InkLayerName>(req.lazy ?? [])
  const inkOpts: InkOptions = { tier, calm, knobs: req.knobs }
  const seed = `${req.seed}|${recipe.id}`
  const lazyOnly = req.lazyOnly === true
  const ctxBase = {
    tier,
    density: req.density,
    calm,
    knobs: req.knobs,
    dir: req.dir,
    seed,
    lazyOnly
  }
  const lazyParts: Partial<Record<InkLayerName, string>> = {}
  const pad0 = req.pad ?? (recipe.pad instanceof Function ? undefined : recipe.pad)
  const ctx: RecipeContext = {
    ...ctxBase,
    wants: (layer) => wanted.has(layer),
    lazy(layer, fn) {
      if (!wanted.has(layer)) return
      const li = new Ink(`${seed}|${layer}`, inkOpts)
      li.layer(layer, () => fn(li))
      lazyParts[layer] = li.toSvg({ w: box.w, h: box.h, pad: pad0 ?? 12 }).parts[layer] ?? ''
    }
  }
  const ink = new Ink(seed, inkOpts)
  runCounter.runs++
  recipe.draw(ink, box, params, ctx)
  const pad =
    req.pad ?? (recipe.pad instanceof Function ? recipe.pad(box, params, ctx) : recipe.pad)
  const parts: Partial<Record<InkLayerName, string>> = {}
  const layerSet = new Set<InkLayerName>()
  if (!lazyOnly) {
    const res = ink.toSvg({ w: box.w, h: box.h, pad })
    for (const k of res.layers) {
      const markup = res.parts[k]
      if (markup) {
        parts[k] = markup
        layerSet.add(k)
      }
    }
  }
  const lazyLayers: InkLayerName[] = []
  for (const k of INK_LAYER_ORDER) {
    const markup = lazyParts[k]
    if (markup) {
      parts[k] = markup
      layerSet.add(k)
      lazyLayers.push(k)
    }
  }
  return {
    parts,
    layers: orderLayers([...layerSet]),
    lazyLayers: orderLayers(lazyLayers),
    pad,
    w: box.w,
    h: box.h
  }
}

function isNumberValue(v: InkParamValue): v is number {
  return Object.prototype.toString.call(v) === '[object Number]'
}

function isStringValue(v: InkParamValue): v is string {
  return Object.prototype.toString.call(v) === '[object String]'
}

export function stableStringify(v: InkParamValue): string {
  if (v === null || v === undefined) return 'null'
  if (v === true) return 'true'
  if (v === false) return 'false'
  if (isNumberValue(v)) return Number.isFinite(v) ? String(v) : '"NaN"'
  if (isStringValue(v)) return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const keys = Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`
}

export function knobsKey(k: Knobs): string {
  const f = (x: number) => String(Math.round(x * 100) / 100)
  return `${f(k.wobble)},${f(k.misreg)},${f(k.bleed)},${f(k.width)}`
}

export function bucketBox(w: number, h: number, q: readonly [number, number] = [4, 2]): Box {
  return {
    w: Math.max(q[0], Math.round(w / q[0]) * q[0]),
    h: Math.max(q[1], Math.round(h / q[1]) * q[1])
  }
}
