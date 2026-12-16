import { GRAINS } from '../builder'
import { type GrainMaskKind, inkDefsSvg, svgMaskDefs } from '../textures'

const instances = new Set<symbol>()
const listeners = new Set<() => void>()
const markupCache = new Map<string, string>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function registerInkDefsInstance(token: symbol): () => void {
  instances.add(token)
  emit()
  return () => {
    instances.delete(token)
    emit()
  }
}

export function subscribeInkDefs(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function hasInjectedDefs(): boolean {
  if (!('document' in globalThis)) return false
  return document.querySelector('[data-ll-defs="injected"]') !== null
}

export function isInkDefsOwner(token: symbol): boolean {
  if (hasInjectedDefs()) return false
  if (instances.size === 0) return true
  const first = instances.values().next().value
  return first === token
}

export function defsMarkup(kinds: readonly GrainMaskKind[]): string {
  const key = kinds.join(',')
  let s = markupCache.get(key)
  if (s === undefined) {
    s = svgMaskDefs({ kinds })
    markupCache.set(key, s)
  }
  return s
}

export function ensureInkDefs(): void {
  if (!('document' in globalThis) || instances.size > 0) return
  if (document.querySelector('[data-ll-defs]') || document.getElementById('ll-felt-0')) return
  const holder = document.createElement('div')
  holder.innerHTML = inkDefsSvg({ kinds: GRAINS })
  const svg = holder.firstElementChild
  if (!svg) return
  svg.setAttribute('data-ll-defs', 'injected')
  document.body.appendChild(svg)
}
