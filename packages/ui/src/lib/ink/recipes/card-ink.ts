import { roundRectPoly } from '../geom'
import type { PaintKey } from '../paint'
import { clamp } from '../rng'
import { box, chain, line, squiggle } from '../shapes'
import { defineRecipe } from './runtime'

export type CardTone = 'card' | 'paper' | 'slip' | 'paper-shade'

export type CardParams = {
  tone?: CardTone
  radius?: number
  elevated?: boolean
  interactive?: boolean
}

export const cardRecipe = defineRecipe<CardParams>({
  id: 'card',
  kind: 'card',
  layers: ['rest', 'hover'],
  lazy: ['hover'],
  pad: 10,
  draw(ink, { w, h }, { tone = 'card', radius, elevated = false, interactive = false }, ctx) {
    ink.lean()
    const r =
      radius ??
      (ctx.calm ? clamp(Math.min(w, h) * 0.08, 8, 12) : clamp(Math.min(w, h) * 0.04, 3, 6))
    const body = roundRectPoly(1, 1, w - 2, h - 2, r)
    const fillKey: PaintKey = tone
    const wide = w > 360

    if (interactive) {
      ctx.lazy('hover', (hink) => {
        box(hink, 0.8, 0.8, w - 1.6, h - 1.6, {
          pen: ctx.calm ? 'pencil.fine' : 'ink.fine',
          corner: r,
          loose: ctx.calm ? 0.36 : 0.6,
          wobble: ctx.calm ? 0.2 : undefined,
          opts: ctx.calm ? { alpha: 0.9, width: 1.16, simple: true } : { alpha: 0.72, simple: true }
        })
      })
    }
    if (ctx.lazyOnly) return

    ink.layer('rest', () => {
      ink.poly('under', body, fillKey, 0.96)
      box(ink, 0.5, 0.5, w - 1, h - 1, {
        pen: ctx.calm ? 'pencil.fine' : 'pencil',
        corner: r,
        loose: ctx.calm ? 0.36 : 0.85,
        wobble: ctx.calm ? 0.22 : undefined,
        opts: ctx.calm ? { alpha: 0.68, width: 1.12, simple: wide } : { alpha: 0.88, simple: wide }
      })
      if (elevated && !ctx.calm) {
        const d = 3
        ink.lines(
          [
            {
              pts: chain(
                [
                  [r + d + 2, h + d],
                  [w + d, h + d],
                  [w + d, r + d + 2]
                ],
                [0.2, -0.15],
                Math.max(2.5, r),
                ink.next('drop')
              ),
              o: { start: 'soft', end: 'soft', wobble: 0.25, dry: 0 }
            }
          ],
          'pencil.fine',
          { alpha: 0.55, width: 1.15, simple: wide }
        )
      }
    })
  }
})

export type CardRuleStyle = 'pencil' | 'dashed' | 'wavy'

export type CardRuleParams = {
  edge: 'top' | 'bottom'
  style?: CardRuleStyle
}

export const cardRuleRecipe = defineRecipe<CardRuleParams>({
  id: 'card-rule',
  kind: 'rule',
  layers: ['rest'],
  pad: 8,
  draw(ink, { w, h }, { edge, style = 'pencil' }, ctx) {
    const y = edge === 'bottom' ? h - 1 : 1
    const x0 = Math.min(14, w * 0.05)
    const x1 = w - x0
    ink.layer('rest', () => {
      if (ctx.calm) {
        line(ink, x0, y, x1, y, { pen: 'pencil.fine', opts: { alpha: 0.7, wobble: 0.2 } })
      } else if (style === 'dashed') {
        const r = ink.next('dash')
        const dash = 8
        const gap = 5.5
        for (let x = x0 + r.range(0, 3); x < x1 - dash; x += dash + gap + r.gauss(0, 0.6)) {
          const yy = y + r.gauss(0, 0.45) - ((x - x0) / (x1 - x0)) * 0.9
          ink.stroke(
            [
              [x, yy],
              [x + dash * r.range(0.85, 1.1), yy + r.gauss(0, 0.35)]
            ],
            'pencil',
            { simple: true, wobble: 0.3, start: 'soft', end: 'soft', width: 0.9 }
          )
        }
      } else if (style === 'wavy') {
        squiggle(ink, x0, y, x1 - x0, { pen: 'pencil.fine', h: 3, amp: 1.3, wl: 15 })
      } else {
        line(ink, x0, y, x1, y, { pen: 'pencil' })
      }
    })
  }
})
