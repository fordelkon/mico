import type { Ink } from '../builder'
import { polyPath, TAU } from '../geom'
import { noise1 } from '../noise'
import { n } from '../paint'
import { line, RULER } from '../shapes'
import type { Line, Pt } from '../types'
import { defineRecipe } from './runtime'

export const separatorVariantList = [
  'pencil',
  'dashed',
  'wavy',
  'dotted',
  'tape',
  'stitched',
  'torn'
] as const
export type SeparatorVariant = (typeof separatorVariantList)[number]

export type SeparatorParams = {
  variant: SeparatorVariant
  orientation: 'horizontal' | 'vertical'
}

const num = (v: number) => n(v, 10)

export const separatorRecipe = defineRecipe<SeparatorParams>({
  id: 'separator',
  kind: 'rule',
  layers: ['rest'],
  pad: 12,
  draw(ink, { w, h }, { variant, orientation }, ctx) {
    const vertical = orientation === 'vertical'
    const L = vertical ? h : w
    const c = (vertical ? w : h) / 2
    const at = (t: number, u = 0): Pt => (vertical ? [c + u, t] : [t, c + u])
    const kind: SeparatorVariant =
      ctx.calm && (variant === 'tape' || variant === 'stitched' || variant === 'torn')
        ? 'pencil'
        : variant
    ink.layer('rest', () => {
      switch (kind) {
        case 'pencil': {
          const [x1, y1] = at(0)
          const [x2, y2] = at(L)
          line(ink, x1, y1, x2, y2, { pen: ctx.calm ? 'pencil.fine' : 'pencil' })
          break
        }
        case 'dashed':
          ink.lines(dashes(L, at), 'pencil', { width: 1.35 })
          break
        case 'wavy':
          ink.lines(wave(ink.next('wave'), L, at), 'ink.fine', { width: 1.1 })
          break
        case 'dotted':
          dots(ink, L, at)
          break
        case 'tape':
          tapeStrip(ink, L, c, vertical)
          break
        case 'stitched':
          stitchLine(ink, L, at)
          break
        case 'torn':
          tornStrip(ink, L, c, vertical)
          break
      }
    })
  }
})

function dashes(L: number, at: (t: number, u?: number) => Pt): Line[] {
  const gap = 5
  const count = Math.max(1, Math.round((L + gap) / 17))
  const step = (L + gap) / count
  const out: Line[] = []
  for (let i = 0; i < count; i++) {
    out.push({ pts: [at(i * step), at(i * step + step - gap)], o: RULER })
  }
  return out
}

function wave(rng: ReturnType<Ink['next']>, L: number, at: (t: number, u?: number) => Pt): Line[] {
  const amp = 1.7
  const wl = 13
  const p1 = rng.range(0, TAU)
  const p2 = rng.range(0, TAU)
  const p3 = rng.range(0, TAU)
  let ph = rng.range(0, TAU)
  const build = (a: number, b: number): Pt[] => {
    const pts: Pt[] = []
    for (let t = a; t <= b; t += 2.3) {
      ph += (2.3 / wl) * TAU * (1 + 0.22 * Math.sin(t / 37 + p1) + 0.1 * Math.sin(t / 11 + p2))
      const k = amp * (0.75 + 0.25 * Math.sin(t / 53 + p3))
      pts.push(at(t, Math.sin(ph) * k))
    }
    return pts
  }
  if (L > 300) {
    const m = L * rng.range(0.46, 0.6)
    return [
      {
        pts: build(0, m + 3),
        o: { start: 'soft', end: 'soft', wobble: 0.5, speed: 1.1, simple: true }
      },
      {
        pts: build(m - 3, L),
        o: { start: 'soft', end: 'flick', wobble: 0.5, speed: 1.1, simple: true }
      }
    ]
  }
  return [{ pts: build(0, L), o: { end: 'flick', wobble: 0.5, speed: 1.1, simple: true } }]
}

function dots(ink: Ink, L: number, at: (t: number, u?: number) => Pt): void {
  const r = 1.15
  const count = Math.max(1, Math.round((L - 2 * r) / 6.5))
  const step = (L - 2 * r) / count
  let d = ''
  for (let i = 0; i <= count; i++) {
    const [cx, cy] = at(r + i * step)
    d += `M${num(cx - r)} ${num(cy)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`
  }
  ink.flat('felt', d, 'ink', 0.86)
  ink.grow([0, -3, L, 3])
}

function sawEnd(x0: number, dir: 1 | -1, th: number, rng: ReturnType<Ink['next']>): Pt[] {
  const pitch = rng.range(1.8, 2.4)
  const out: Pt[] = []
  for (let y = 0, k = 0; y < th + 0.1; y += pitch, k++) {
    out.push([x0 + dir * (k % 2 ? rng.range(0.8, 1.8) : 0.2), Math.min(y, th)])
  }
  return out
}

function tapeStrip(ink: Ink, L: number, c: number, vertical: boolean): void {
  const th = 10
  const len = Math.max(24, L)
  const rng = ink.next('tape')
  const left = sawEnd(0.5, 1, th, rng.fork('l'))
  const right = sawEnd(len - 0.5, -1, th, rng.fork('r')).reverse()
  const body = polyPath([...left, ...right], 10)
  const skew = rng.gauss(0, 0.25)
  const tf = vertical
    ? `translate(${num(c + th / 2)} 0) rotate(${num(90 + skew)} 0 0)`
    : `translate(0 ${num(c - th / 2)}) rotate(${num(skew)} ${num(len / 2)} ${num(th / 2)})`
  ink.group({ transform: tf }, () => {
    ink.raw(
      `<path d="${body}" transform="translate(.6 1.2)" fill="var(--ll-ink)" fill-opacity=".12"/>` +
        `<path d="${body}" fill="var(--ll-kraft)" fill-opacity=".86"/>` +
        `<path d="${body}" fill="none" stroke="var(--ll-ink)" stroke-opacity=".22" stroke-width=".6"/>`,
      'top'
    )
  })
  ink.grow(vertical ? [c - th, 0, c + th, len] : [0, c - th, len, c + th])
}

function stitchLine(ink: Ink, L: number, at: (t: number, u?: number) => Pt): void {
  const gap = 4.2
  const count = Math.max(1, Math.round((L - 2 + gap) / (6.4 + gap)))
  const step = (L - 2 + gap) / count
  let d = ''
  for (let i = 0; i < count; i++) {
    const [ax, ay] = at(1 + i * step)
    const [bx, by] = at(1 + i * step + step - gap)
    d += `M${num(ax)} ${num(ay)}L${num(bx)} ${num(by)}`
  }
  const id = `ll-sr${ink.seed.toString(36)}`
  const pass = (stroke: string, sw: number, op: number, tf: string) =>
    `<use href="#${id}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round" stroke-linejoin="round"${tf ? ` transform="${tf}"` : ''}/>`
  ink.raw(
    `<defs><path id="${id}" d="${d}"/></defs>` +
      pass('var(--ll-ink)', 2.1, 0.16, 'translate(.4 .8)') +
      pass('var(--ll-marker)', 1.8, 1, '') +
      pass('var(--ll-photo)', 0.55, 0.4, 'translate(-.3 -.35)'),
    'top'
  )
  const [x0, y0] = at(0, -3)
  const [x1, y1] = at(L, 3)
  ink.grow([Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)])
}

function tornStrip(ink: Ink, L: number, c: number, vertical: boolean): void {
  const th = 8
  const len = Math.max(20, L)
  const rng = ink.next('torn')
  const nTop = noise1(rng.fork('t'), len, 6)
  const nBot = noise1(rng.fork('b'), len, 6)
  const amp = 1.4 * ink.knobs.wobble
  const top: Pt[] = []
  const bot: Pt[] = []
  const cnt = Math.max(6, Math.round(len / 3))
  for (let i = 0; i <= cnt; i++) {
    const x = (i / cnt) * len
    top.push([x, Math.max(0.2, 1.2 + nTop(x) * amp)])
    bot.push([x, th - Math.max(0.2, 1.2 + nBot(x) * amp)])
  }
  const pts = [...top, ...bot.reverse()].map(
    (p): Pt => (vertical ? [c - th / 2 + p[1], p[0]] : [p[0], c - th / 2 + p[1]])
  )
  const body = polyPath(pts, 10)
  const id = `ll-tr${ink.seed.toString(36)}`
  const shadow = vertical ? '1 .4' : '.4 1.3'
  ink.raw(
    `<defs><path id="${id}" d="${body}"/></defs>` +
      `<use href="#${id}" fill="var(--ll-ink)" fill-opacity=".13" transform="translate(${shadow})"/>` +
      `<use href="#${id}" fill="var(--ll-paper-shade)"/>` +
      `<use href="#${id}" fill="none" stroke="var(--ll-ink)" stroke-opacity=".16" stroke-width=".6"/>`,
    'top'
  )
  ink.grow(vertical ? [c - th, 0, c + th, len] : [0, c - th, len, c + th])
}
