export interface Rng {
  (): number
  readonly seed: number
  range(a: number, b: number): number
  int(a: number, b: number): number
  chance(p: number): boolean
  sign(): 1 | -1
  pick<T>(arr: readonly T[]): T
  gauss(mean?: number, sd?: number): number
  fork(name: string | number): Rng
}

const AVALANCHE = 0x9e3779b9

function avalanche(h: number): number {
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

function isNumericSeed(value: string | number): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

export function hashSeed(s: string | number): number {
  if (isNumericSeed(s)) return (Number.isFinite(s) ? avalanche(s >>> 0) : 0) || AVALANCHE
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return avalanche(h) || AVALANCHE
}

function derive(base: number, name: string): number {
  let h = (0x811c9dc5 ^ base) >>> 0
  h = Math.imul(h, 0x01000193)
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return avalanche(h) || AVALANCHE
}

function build(base: number): Rng {
  let s = base
  let spare: number | null = null
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const rng: Rng = Object.assign(next, {
    seed: base,
    range: (a: number, b: number) => a + (b - a) * next(),
    int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)),
    chance: (p: number) => next() < p,
    sign: (): 1 | -1 => (next() < 0.5 ? -1 : 1),
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
    gauss: (mean = 0, sd = 1) => {
      if (spare !== null) {
        const v = spare
        spare = null
        return mean + sd * v
      }
      let u = 0
      while (u === 0) u = next()
      const r = Math.sqrt(-2 * Math.log(u))
      const a = 2 * Math.PI * next()
      spare = r * Math.sin(a)
      return mean + sd * r * Math.cos(a)
    },
    fork: (name: string | number) => build(derive(base, String(name)))
  })
  return rng
}

export function makeRng(seed: string | number): Rng {
  return build(hashSeed(seed))
}

export const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v)
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
export const smooth = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t))
