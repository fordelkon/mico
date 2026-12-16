import { describe, expect, it } from 'vitest'

import { splitFieldClass } from '../../../lib/field-class'
import {
  area,
  arrow,
  asterisk,
  bandFill,
  bandPoly,
  bboxOf,
  blobFill,
  blobPts,
  box,
  bracket,
  burst,
  centroid,
  check,
  clamp,
  clipFill,
  cloud,
  contourArcs,
  cross,
  dashedBox,
  defaultMis,
  densify,
  densifyClosed,
  dot,
  edgeBand,
  ellipsePoly,
  esc,
  fillet,
  flatFill,
  fmtUnits,
  focusRing,
  GRAIN_KINDS,
  GRAIN_TILES,
  grainMaskId,
  grainMaskUrl,
  grainPhase,
  grainVariantFor,
  hashSeed,
  hatch,
  highlight,
  Ink,
  inkDefsSvg,
  inkViewBox,
  inside,
  lerp,
  line,
  loop,
  MASK_IDS,
  makeRng,
  maskId,
  maskPhase,
  misreg,
  n,
  noise1,
  offsetPoly,
  PAINT_KEYS,
  type PaintKey,
  PathWriter,
  PENS,
  type PenName,
  type Pt,
  paint,
  pathLength,
  pen,
  pillPoly,
  polyFill,
  polyPath,
  rectPoly,
  resample,
  rough,
  rounded,
  roundRectPoly,
  scanSpans,
  scribble,
  seg,
  simplePath,
  simplifyClosed,
  smooth,
  smoothClosed,
  solidFill,
  spiral,
  spline,
  squiggle,
  star,
  stipple,
  strike,
  stroke,
  svgMaskDefs,
  sweepFill,
  TIERS,
  tally,
  underline,
  wander,
  wash,
  wobblePoly,
  xform
} from '../../../lib/ink'

describe('ink core engine', () => {
  it('user runs deterministic RNG when given identical seeds, then sequences match and distinct seeds diverge', () => {
    const a = makeRng('button-save')
    const b = makeRng('button-save')
    const c = makeRng('button-cancel')

    const seqA = [
      a(),
      a.range(10, 20),
      a.int(1, 5),
      a.chance(0.5),
      a.sign(),
      a.pick(['x', 'y', 'z']),
      a.gauss(0, 1),
      a.gauss(2, 0.5)
    ]
    const seqB = [
      b(),
      b.range(10, 20),
      b.int(1, 5),
      b.chance(0.5),
      b.sign(),
      b.pick(['x', 'y', 'z']),
      b.gauss(0, 1),
      b.gauss(2, 0.5)
    ]

    expect(seqA).toEqual(seqB)
    expect(a.seed).toBe(b.seed)
    expect(a.seed).not.toBe(c.seed)
    expect(a.fork('edge')()).toBe(b.fork('edge')())
    expect(a.fork('edge')()).not.toBe(a.fork('fill')())
    expect(hashSeed(42)).toBe(hashSeed(42))
    expect(hashSeed(Number.NaN)).toBeGreaterThan(0)
    expect(clamp(5, 0, 3)).toBe(3)
    expect(clamp(-2, 0, 3)).toBe(0)
    expect(clamp(2, 0, 3)).toBe(2)
    expect(lerp(10, 20, 0.25)).toBe(12.5)
    expect(smooth(-1)).toBe(0)
    expect(smooth(2)).toBe(1)
    expect(smooth(0.5)).toBe(0.5)
  })

  it('user evaluates noise and wander when sampling curves, then deterministic bounded values are produced', () => {
    const n1 = noise1(makeRng('noise-a'), 100, 16)
    const n2 = noise1(makeRng('noise-a'), 100, 16)
    const w1 = wander(makeRng('wander-a'), 20, 7)
    const w2 = wander(makeRng('wander-a'), 20, 7)

    expect(n1(24)).toBe(n2(24))
    expect(n1(1000)).toBe(n2(1000))
    expect(w1(15)).toBe(w2(15))
    expect(Math.abs(w1(15))).toBeLessThan(2)
  })

  it('user resolves paint tokens and formats SVG numbers when generating markup, then values are CSS vars and escaped safely', () => {
    expect(paint('ink')).toBe('var(--ll-ink)')
    expect(paint('current')).toBe('currentColor')
    expect(PAINT_KEYS.length).toBeGreaterThan(30)
    // SAFETY: exercising runtime guard for an invalid external paint key.
    expect(() => paint('not-a-paint' as PaintKey)).toThrow(/unknown paint key/)
    expect(fmtUnits(0, 20)).toBe('0')
    expect(fmtUnits(-25, 20)).toBe('-1.25')
    expect(fmtUnits(5, 10)).toBe('.5')
    expect(n(3.14159, 100)).toBe('3.14')
    expect(n(Number.POSITIVE_INFINITY)).toBe('0')
    expect(esc(`<tag attr="a&b">'`)).toBe('&lt;tag attr=&quot;a&amp;b&quot;&gt;&#39;')
  })

  it('user transforms polygons and writes paths when building geometry, then measurements and closed paths are valid', () => {
    const rng = makeRng('geom')
    const linePts = seg(0, 0, 40, 0, 4, 8)
    expect(linePts).toHaveLength(9)
    expect(pathLength(linePts)).toBeGreaterThan(40)

    const dense = densify(
      [
        [0, 0],
        [10, 0]
      ],
      2
    )
    expect(dense.length).toBe(6)
    const curve = spline(
      [
        [0, 0],
        [10, 5],
        [20, 0],
        [30, 5]
      ],
      2
    )
    expect(curve.length).toBeGreaterThan(10)
    expect(
      spline(
        [
          [0, 0],
          [10, 0]
        ],
        2
      ).length
    ).toBe(6)

    const sharp: Pt[] = [
      [0, 0],
      [20, 0],
      [20, 20]
    ]
    expect(fillet(sharp, 4).length).toBeGreaterThan(sharp.length)
    expect(
      fillet(
        [
          [0, 0],
          [10, 0]
        ],
        4
      )
    ).toHaveLength(2)
    expect(rounded(sharp, 4, rng).length).toBeGreaterThan(sharp.length)
    expect(
      rounded(
        [
          [0, 0],
          [0.5, 0],
          [0.5, 0.5]
        ],
        4,
        rng
      )
    ).toHaveLength(3)

    const sampled = resample(curve, 3)
    expect(sampled.L).toBeGreaterThan(25)
    expect(sampled.X.length).toBe(sampled.Y.length)

    const rect = rectPoly(0, 0, 40, 20, 0)
    expect(rect).toHaveLength(4)
    expect(area(rect)).toBe(800)
    expect(bboxOf(rect)).toEqual([0, 0, 40, 20])
    expect(centroid(rect)).toEqual([20, 10])
    expect(
      centroid([
        [0, 0],
        [10, 0],
        [5, 0]
      ])
    ).toEqual([5, 0])
    expect(inside(rect, 20, 10)).toBe(true)
    expect(inside(rect, 50, 10)).toBe(false)

    const moved = xform(rect, { dx: 5, dy: 3, rot: Math.PI / 2, sx: 1.1 })
    expect(moved).toHaveLength(4)

    const roundedRect = roundRectPoly(0, 0, 60, 30, 6)
    const pill = pillPoly(0, 0, 80, 24)
    const ellipse = ellipsePoly(20, 20, 15, 10, 24, 0.2)
    expect(smoothClosed(ellipse, TIERS.hi)).toMatch(/^M.*z$/)
    expect(
      smoothClosed(
        [
          [0, 0],
          [1, 1]
        ],
        TIERS.lo
      )
    ).toBe('')
    expect(simplePath(roundedRect, TIERS.lo)).toMatch(/^M.*z$/)
    expect(simplePath([[0, 0]], TIERS.lo)).toBe('')
    expect(polyPath(pill, 10)).toMatch(/^M.*z$/)
    expect(polyPath([[0, 0]], 10)).toBe('')
    expect(simplifyClosed(rect, 0.1)).toHaveLength(4)

    const wobbled = wobblePoly(densifyClosed(rect, 4), rng, 1.2)
    const inset = offsetPoly(rect, -2, 1, 1)
    expect(wobbled.length).toBeGreaterThan(10)
    expect(inset).toHaveLength(4)

    const evenSpans = scanSpans(rect, 0.3, 5, rng, { even: true, inset: 2 })
    const looseSpans = scanSpans(rect, 0.3, 5, rng, { even: false })
    expect(evenSpans.length).toBeGreaterThan(0)
    expect(looseSpans.length).toBeGreaterThan(0)

    const pw = new PathWriter(10)
    pw.M(0, 0).L(10, 0).Q(15, 5, 10, 10).Z()
    expect(pw.d).toMatch(/^M0 0l10 0q.*z$/)
  })

  it('user strokes paths across pen media when rendering lo and hi tiers, then ribbon layers match pen physics', () => {
    expect(pen('ink').kind).toBe('felt')
    expect(pen(PENS.pencil, { W: 2.5 }).W).toBe(2.5)
    // SAFETY: exercising runtime guard for an invalid pen name.
    expect(() => pen('missing-pen' as PenName)).toThrow(/unknown pen/)

    const path: Pt[] = [
      [0, 10],
      [25, 10],
      [50, 25],
      [80, 10]
    ]
    const feltHi = stroke(path, 'ink.brush', makeRng('s1'), {
      tier: 'hi',
      start: 'pool',
      end: 'pool',
      press: (t) => 0.8 + 0.4 * t
    })
    const feltLo = stroke(path, 'ink', makeRng('s1'), {
      tier: 'lo',
      end: 'flick',
      poly: true,
      round: 3
    })
    const pencilHi = stroke(path, 'pencil', makeRng('s2'), { tier: 'hi' })
    const pencilSimple = stroke(path, 'red.fine', makeRng('s2'), { simple: true, raw: true })
    const markerHi = stroke(path, 'terracotta', makeRng('s3'), { tier: 'hi', end: 'flick' })
    const hlLo = stroke(path, 'hi', makeRng('s4'), { tier: 'lo' })
    const emptyRes = stroke([[Number.NaN, 0]], 'ink', makeRng('s5'))
    const singlePt = stroke([[12, 14]], 'ink', makeRng('s5'), { tier: 'hi' })
    const pencilDot = dot(10, 10, 3, 'pencil', makeRng('s6'), { tier: 'hi' })

    expect(feltHi.layers.some((l) => l.k === 'hair')).toBe(true)
    expect(feltHi.layers.some((l) => l.k === 'pool')).toBe(true)
    expect(feltLo.layers.some((l) => l.k === 'body')).toBe(true)
    expect(pencilHi.layers.some((l) => l.k === 'smear')).toBe(true)
    expect(pencilSimple.layers).toHaveLength(1)
    expect(markerHi.layers.some((l) => l.k === 'rim')).toBe(true)
    expect(markerHi.layers.some((l) => l.k === 'streak')).toBe(true)
    expect(hlLo.kind).toBe('hl')
    expect(emptyRes.layers).toEqual([])
    expect(singlePt.layers.some((l) => l.k === 'halo')).toBe(true)
    expect(pencilDot.layers.some((l) => l.k === 'smear')).toBe(true)
    expect(blobPts(0, 0, 5, 0.1, makeRng('b'))).toHaveLength(10)
  })

  it('user composes layers, fills, and hand-drawn primitives on Ink builder when exporting SVG, then deterministic markup is emitted', () => {
    const buildScene = (seed: string, calm: boolean) => {
      const ink = new Ink(seed, {
        tier: calm ? 'lo' : 'hi',
        calm,
        knobs: { wobble: 1, misreg: 1, bleed: 1.1, width: 1 }
      })
      ink.lean()
      const rect = roundRectPoly(2, 2, 116, 46, 5)
      const mis = misreg(rect, ink.next('mis'), defaultMis(rect))
      expect(mis).toHaveLength(rect.length)
      expect(bandPoly([0, 0], [40, 0], 8, ink.next('bp')).length).toBeGreaterThan(4)
      expect(rough(rect, ink.next('r')).length).toBeGreaterThan(4)

      ink.layer('rest', () => {
        const clip = ink.clipDef(polyPath(rect, 10))
        ink.flat('under', polyPath(rect, 10), 'slip', 0.9, { clip })
        ink.flat('top', polyPath(rect, 10), 'ink', 0.8, { stroke: 'ink', sw: 1 })
        solidFill(ink, rect, 'marker', { inset: 2 })
        flatFill(ink, rect, 'hi', 0.3)
        bandFill(ink, rect, 'teal', { passes: 2 })
        clipFill(ink, rect, 'sky', { rough: 0.2 })
        blobFill(ink, rect, 'grass')
        wash(ink, rect, 'paper-shade')
        hatch(ink, [4, 4, 40, 20], { cross: true, tones: 3, skip: 0.1 })
        hatch(ink, rect, { cross: 60, gap: 8 })
        edgeBand(ink, 2, 2, 116, 46, 'b')
        edgeBand(ink, 2, 2, 116, 46, 't')
        edgeBand(ink, 2, 2, 116, 46, 'l')
        edgeBand(ink, 2, 2, 116, 46, 'r')
        stipple(ink, 4, 4, 30, 15, 6)
        contourArcs(ink, 60, 25, 16, 10, { n: 3 })
        highlight(ink, 4, 8, 50, 12)
        polyFill(ink, rect, 'lemon')
        sweepFill(ink, 4, 4, 30, 12, 'grape')
        const sym = ink.define(() => {
          line(ink, 0, 0, 20, 0)
        })
        ink.use(sym, { x: 4, y: 4, transform: 'scale(1)' })
        ink.group(
          { clip: polyPath(rect, 10), opacity: 0.9, id: 'g1', part: 'p1', mask: 'll-felt-0' },
          () => {
            ink.text(60, 25, 'Hello & <world>', { size: 12, anchor: 'middle', weight: 600 })
          }
        )
      })
      ink.layer('hover', () => {
        squiggle(ink, 2, 40, 320)
        underline(ink, 2, 42, 60, { kind: 'single' })
        underline(ink, 2, 44, 60, { kind: 'double' })
        underline(ink, 2, 46, 60, { kind: 'wavy' })
        strike(ink, 2, 20, 50, { double: true })
        box(ink, 2, 2, 116, 46)
        loop(ink, 60, 25, 20, 12, { clean: true })
        loop(ink, 60, 25, 20, 12)
        arrow(ink, 4, 4, 40, 20, { head: 'v', curl: true })
        arrow(ink, 4, 10, 40, 26, { head: 'two' })
        arrow(ink, 4, 16, 40, 32, { head: 'open' })
        arrow(ink, 4, 22, 40, 38, { head: 'solid' })
        arrow(ink, 4, 28, 40, 44, { head: 'none' })
        check(ink, 10, 10, 14)
        cross(ink, 30, 10, 12)
        asterisk(ink, 50, 15, 10)
        spiral(ink, 70, 15, 8)
        star(ink, 90, 15, 8)
        expect(tally(ink, 10, 28, 7, 12)).toBeGreaterThan(10)
        bracket(ink, 4, 4, 30, { kind: 'square' })
        bracket(ink, 12, 4, 30, { kind: 'curly' })
        bracket(ink, 20, 4, 30, { kind: 'round' })
        cloud(ink, 60, 25, 50, 24)
        scribble(ink, 10, 10, 40, 10)
        burst(ink, 60, 25, 14)
        focusRing(ink, 2, 2, 116, 46, { contour: 'rect', ticks: true })
        focusRing(ink, 2, 2, 116, 46, { contour: 'ellipse', ticks: true })
        dashedBox(ink, 2, 2, 116, 46, { r: 0 })
        dashedBox(ink, 2, 2, 116, 46, { r: 6 })
        ink.dot(10, 10, 2)
      })
      return ink.toSvg({ w: 120, h: 50 })
    }

    const first = buildScene('scene-1', false)
    const repeat = buildScene('scene-1', false)
    const other = buildScene('scene-2', false)
    const calm = buildScene('scene-1', true)

    expect(first.svg).toBe(repeat.svg)
    expect(first.svg).not.toBe(other.svg)
    expect(first.svg).not.toBe(calm.svg)
    expect(first.layers).toEqual(['rest', 'hover'])
    expect(first.svg).toContain('data-layer="rest"')
    expect(first.svg).toContain('data-layer="hover"')
    expect(inkViewBox(first)).toContain(`${first.w + 2 * first.pad}`)
    expect(MASK_IDS).toHaveLength(30)
    expect(maskId('felt', -1)).toBe('ll-felt-5')
    expect(maskPhase(1).rot).toBe(90)
  })

  it('user generates grain mask defs when inspecting CSP compliance, then only inline PNG data URIs are emitted', () => {
    const defs = svgMaskDefs({ region: 'bbox' })
    const svg = inkDefsSvg()

    expect(GRAIN_KINDS).toHaveLength(5)
    for (const kind of GRAIN_KINDS) {
      expect(GRAIN_TILES[kind].uri.startsWith('data:image/png;base64,')).toBe(true)
      expect(svg).toContain(`id="${grainMaskId(kind, 0)}"`)
      expect(svg).toContain(`id="${grainMaskId(kind)}"`)
    }
    expect(defs).not.toContain('http://')
    expect(defs).not.toContain('https://')
    expect(svg).not.toContain('<link')
    expect(grainMaskUrl('stamp', 2)).toBe('url(#ll-stamp-2)')
    expect(grainPhase(7).rot).toBe(90)
    expect(grainVariantFor(12345)).toBeGreaterThanOrEqual(0)
  })

  it('user splits field classes when styling input shells, then padding and control variants move to the inner control', () => {
    const split = splitFieldClass(
      'w-full px-3 py-2 placeholder:text-muted focus-visible:ring-0 aria-invalid:text-red resize-none field-sizing-content data-[state=open]:opacity-100 !pl-4'
    )
    expect(split.frame).toBe('w-full data-[state=open]:opacity-100')
    expect(split.control).toBe(
      'px-3 py-2 placeholder:text-muted focus-visible:ring-0 aria-invalid:text-red resize-none field-sizing-content !pl-4'
    )
    expect(splitFieldClass(undefined)).toEqual({ frame: '', control: '' })
  })
})
