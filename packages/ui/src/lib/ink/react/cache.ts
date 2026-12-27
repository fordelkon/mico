import type { Knobs } from '../builder'
import {
  type Box,
  bucketBox,
  type Density,
  type Dir,
  INK_LAYER_ORDER,
  type InkLayerName,
  type InkParamValue,
  knobsKey,
  type RawFrame,
  type Recipe,
  runCounter,
  runRecipe,
  stableStringify
} from '../recipes/runtime'
import type { Tier } from '../types'

export interface FrameRequest<P extends InkParamValue> {
  box: Box
  params: P
  seed: string
  tier: Tier
  density: Density
  dir: Dir
  knobs: Knobs
  pad?: number
  lazy?: readonly InkLayerName[]
  paramsKey?: string
}

export interface Frame {
  key: string
  parts: Partial<Record<InkLayerName, string>>
  layers: InkLayerName[]
  pad: number
  w: number
  h: number
  chars: number
}

export interface InkCacheStats {
  hits: number
  misses: number
  runs: number
  size: number
  chars: number
}

interface Entry {
  raw: RawFrame
  lazy: Partial<Record<InkLayerName, string>>
  chars: number
}

class InkCache {
  private map = new Map<string, Entry>()
  private max = 600
  private maxChars = 6_000_000
  private chars = 0
  hits = 0
  misses = 0

  get(key: string): Entry | undefined {
    const e = this.map.get(key)
    if (e) {
      this.map.delete(key)
      this.map.set(key, e)
    }
    return e
  }

  set(key: string, e: Entry): void {
    const old = this.map.get(key)
    if (old) this.chars -= old.chars
    this.map.delete(key)
    this.map.set(key, e)
    this.chars += e.chars
    this.evict()
  }

  grow(e: Entry, chars: number): void {
    e.chars += chars
    this.chars += chars
    this.evict()
  }

  private evict(): void {
    for (const k of this.map.keys()) {
      if (this.map.size <= 1 || (this.map.size <= this.max && this.chars <= this.maxChars)) break
      const e = this.map.get(k)
      if (e) this.chars -= e.chars
      this.map.delete(k)
    }
  }

  resize(o: { max?: number; maxChars?: number }): void {
    if (o.max !== undefined) this.max = Math.max(1, o.max)
    if (o.maxChars !== undefined) this.maxChars = Math.max(1, o.maxChars)
    this.evict()
  }

  clear(): void {
    this.map.clear()
    this.chars = 0
  }

  stats(): InkCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      runs: runCounter.runs,
      size: this.map.size,
      chars: this.chars
    }
  }
}

export const inkCache = new InkCache()

const sum = (parts: Partial<Record<InkLayerName, string>>): number => {
  let c = 0
  for (const k of INK_LAYER_ORDER) c += parts[k]?.length ?? 0
  return c
}

const presentLayers = (parts: Partial<Record<InkLayerName, string>>): InkLayerName[] =>
  INK_LAYER_ORDER.filter((k) => parts[k] !== undefined && parts[k] !== '')

function frameKeyForBox<P extends InkParamValue>(
  recipe: Recipe<P>,
  req: FrameRequest<P>,
  box: Box
): string {
  return [
    `${recipe.id}@${recipe.rev}`,
    `${box.w}x${box.h}`,
    req.seed,
    req.tier,
    req.density,
    req.dir,
    req.pad ?? '',
    req.paramsKey ?? stableStringify(req.params),
    knobsKey(req.knobs)
  ].join('|')
}

export function frameKey<P extends InkParamValue>(recipe: Recipe<P>, req: FrameRequest<P>): string {
  return frameKeyForBox(recipe, req, bucketBox(req.box.w, req.box.h))
}

export function inkFrame<P extends InkParamValue>(recipe: Recipe<P>, req: FrameRequest<P>): Frame {
  const box = bucketBox(req.box.w, req.box.h)
  const key = frameKeyForBox(recipe, req, box)
  const want = (req.lazy ?? []).filter((l) => recipe.lazy.includes(l))
  const run = (lazy: readonly InkLayerName[], lazyOnly: boolean): RawFrame =>
    runRecipe(recipe, { ...req, box, lazy, lazyOnly })
  let entry = inkCache.get(key)
  if (entry) {
    inkCache.hits++
  } else {
    inkCache.misses++
    const raw = run(want, false)
    const lazy: Entry['lazy'] = {}
    const parts: RawFrame['parts'] = {}
    for (const k of raw.layers) {
      if (raw.lazyLayers.includes(k)) lazy[k] = raw.parts[k]
      else parts[k] = raw.parts[k]
    }
    for (const l of want) lazy[l] ??= ''
    entry = {
      raw: { ...raw, parts, layers: presentLayers(parts) },
      lazy,
      chars: sum(parts) + sum(lazy)
    }
    inkCache.set(key, entry)
  }
  const missing = want.filter((l) => entry.lazy[l] === undefined)
  if (missing.length) {
    const raw = run(missing, true)
    for (const l of missing) entry.lazy[l] = raw.parts[l] ?? ''
    inkCache.grow(entry, sum(raw.parts))
  }
  const parts: Frame['parts'] = { ...entry.raw.parts }
  for (const l of want) if (entry.lazy[l]) parts[l] = entry.lazy[l]
  return {
    key,
    parts,
    layers: presentLayers(parts),
    pad: entry.raw.pad,
    w: box.w,
    h: box.h,
    chars: sum(parts)
  }
}

export function frameSvg(
  frame: Pick<Frame, 'parts' | 'layers'>,
  layers?: readonly InkLayerName[],
  wrap = true
): string {
  let out = ''
  for (const k of frame.layers) {
    if (layers && !layers.includes(k)) continue
    const markup = frame.parts[k] ?? ''
    out += wrap ? `<g data-layer="${k}">${markup}</g>` : markup
  }
  return out
}

export { bucketBox }
