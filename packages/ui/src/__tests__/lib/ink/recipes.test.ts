import { describe, expect, it } from 'vitest'

import {
  type AlertTone,
  alertRecipe,
  allRecipes,
  badgeRecipe,
  badgeVariantList,
  bookmarkRecipe,
  bubbleRadius,
  bubbleReactionsRecipe,
  bubbleRecipe,
  bubbleVariantList,
  bucketBox,
  buttonRecipe,
  buttonVariantList,
  cardRecipe,
  cardRuleRecipe,
  checkboxRecipe,
  closeMarkRecipe,
  DEFAULT_KNOBS,
  type Density,
  type Dir,
  defineRecipe,
  dialogRecipe,
  emptyMediaRecipe,
  emptyRecipe,
  frameKey,
  frameSvg,
  getRecipe,
  INK_LAYER_ORDER,
  type InkLayerName,
  type InkParamValue,
  inkCache,
  inkFrame,
  inputRecipe,
  KEY_DEPTH,
  kbdRecipe,
  knobsKey,
  markTouched,
  NOTCH,
  orderLayers,
  pointerMark,
  popoverRecipe,
  type Recipe,
  radioRecipe,
  resolveKnobs,
  ribbonPoly,
  rubberStamp,
  separatorRecipe,
  separatorVariantList,
  stableStringify,
  stampRecipe,
  type Tier,
  tabsRecipe,
  tallyHeight,
  tallyWidth,
  textareaRecipe,
  tooltipRecipe
} from '../../../lib/ink'

function renderFrame<P extends InkParamValue>(
  recipe: Recipe<P>,
  params: P,
  opts: {
    w?: number
    h?: number
    seed?: string
    density?: Density
    tier?: Tier
    dir?: Dir
    lazy?: readonly InkLayerName[]
  } = {}
) {
  return inkFrame(recipe, {
    box: { w: opts.w ?? 140, h: opts.h ?? 38 },
    params,
    seed: opts.seed ?? 'test-seed',
    tier: opts.tier ?? (opts.density === 'comfortable' ? 'hi' : 'lo'),
    density: opts.density ?? 'calm',
    dir: opts.dir ?? 'ltr',
    knobs: resolveKnobs(DEFAULT_KNOBS, opts.density ?? 'calm'),
    lazy: opts.lazy
  })
}

describe('ink recipe runtime and LRU frame cache', () => {
  it('user validates recipes and resolves knobs when configuring density, then calm and compact rules apply', () => {
    expect(() =>
      defineRecipe({
        id: 'Bad_Id',
        layers: ['rest'],
        pad: 4,
        draw: () => undefined
      })
    ).toThrow(/kebab-case/)

    expect(() =>
      defineRecipe({
        id: 'bad-lazy-check',
        layers: ['rest'],
        lazy: ['focus'],
        pad: 4,
        draw: () => undefined
      })
    ).toThrow(/not in layers/)

    const dynamicPad = defineRecipe<{ extra: number }>({
      id: 'test-dynamic-pad',
      layers: ['rest'],
      pad: (_b, p) => 4 + p.extra,
      draw(ink, { w, h }) {
        ink.layer('rest', () => ink.flat('under', `M0 0H${w}V${h}H0Z`, 'slip', 0.9))
      }
    })
    expect(getRecipe('test-dynamic-pad')).toBe(dynamicPad)
    expect(allRecipes().some((r) => r.id === 'button')).toBe(true)

    const dynFrame = renderFrame(dynamicPad, { extra: 6 })
    expect(dynFrame.pad).toBe(10)

    expect(orderLayers(['focus', 'rest', 'hover'])).toEqual(['rest', 'hover', 'focus'])
    expect(INK_LAYER_ORDER[0]).toBe('rest')
    expect(resolveKnobs({ wobble: 1.5, misreg: 1.4, bleed: 1.2, width: 1.1 }, 'calm')).toEqual({
      wobble: 1,
      misreg: 1,
      bleed: 1.2,
      width: 1
    })
    const compact = resolveKnobs(DEFAULT_KNOBS, 'compact')
    expect(compact.misreg).toBeCloseTo(0.85)
    expect(compact.width).toBeCloseTo(0.94)
    expect(resolveKnobs(DEFAULT_KNOBS, 'comfortable')).toEqual(DEFAULT_KNOBS)

    expect(stableStringify({ b: 2, a: [1, true, false, null, undefined, Number.NaN, 'x'] })).toBe(
      '{"a":[1,true,false,null,null,"NaN","x"],"b":2}'
    )
    expect(knobsKey({ wobble: 1.234, misreg: 0.5, bleed: 1, width: 0.941 })).toBe('1.23,0.5,1,0.94')
    expect(bucketBox(119, 37)).toEqual({ w: 120, h: 38 })
    expect(bucketBox(1, 1)).toEqual({ w: 4, h: 2 })
  })

  it('user requests frames repeatedly when hydrating lazy layers, then hits reuse SVG', () => {
    inkCache.clear()
    const before = inkCache.stats()

    const req = {
      box: { w: 120, h: 36 },
      params: { variant: 'default' as const, size: 'default' as const },
      seed: 'cache-seed',
      tier: 'lo' as const,
      density: 'calm' as const,
      dir: 'ltr' as const,
      knobs: DEFAULT_KNOBS
    }
    const f1 = inkFrame(buttonRecipe, req)
    const f2 = inkFrame(buttonRecipe, req)
    const fLazy = inkFrame(buttonRecipe, { ...req, lazy: ['focus', 'pressed'] })
    const fDiffSeed = inkFrame(buttonRecipe, { ...req, seed: 'other-seed' })

    expect(f1.parts.rest).toBe(f2.parts.rest)
    expect(f1.parts.focus).toBeUndefined()
    expect(fLazy.parts.focus).toContain('<path')
    expect(fLazy.parts.pressed).toContain('<path')
    expect(f1.parts.rest).not.toBe(fDiffSeed.parts.rest)
    expect(frameKey(buttonRecipe, req)).toBe(f1.key)
    expect(frameSvg(fLazy, ['rest'], true)).toContain('data-layer="rest"')
    expect(frameSvg(fLazy, ['rest'], false)).not.toContain('data-layer="rest"')

    const after = inkCache.stats()
    expect(after.misses).toBe(before.misses + 2)
    expect(after.hits).toBe(before.hits + 2)
  })

  const button = (seed: string, lazy?: InkLayerName[]) =>
    renderFrame(buttonRecipe, { variant: 'default', size: 'default' }, { seed, lazy })

  it('user reuses a frame when the cache fills, then the least recently used frame is evicted', () => {
    inkCache.clear()
    try {
      inkCache.resize({ max: 2 })
      button('A')
      button('B')
      button('A')
      button('C')
      const before = inkCache.stats()
      expect(before.size).toBe(2)
      button('A')
      expect(inkCache.stats().hits).toBe(before.hits + 1)
      button('B')
      expect(inkCache.stats().misses).toBe(before.misses + 1)
    } finally {
      inkCache.resize({ max: 600 })
      inkCache.clear()
    }
  })

  it('user loads a lazy layer when the character budget is full, then the expanded frame alone stays cached', () => {
    inkCache.clear()
    try {
      const first = button('A')
      const second = button('B')
      inkCache.resize({ maxChars: first.chars + second.chars })
      expect(inkCache.stats().size).toBe(2)
      const expanded = button('A', ['focus'])
      expect(expanded.chars).toBeGreaterThan(first.chars)
      expect(inkCache.stats()).toMatchObject({ size: 1, chars: expanded.chars })
      inkCache.resize({ maxChars: 1 })
      const before = inkCache.stats()
      button('A', ['focus'])
      expect(inkCache.stats()).toMatchObject({ size: 1, hits: before.hits + 1, runs: before.runs })
    } finally {
      inkCache.resize({ maxChars: 6_000_000 })
      inkCache.clear()
    }
  })
})

describe('ink component recipes', () => {
  it('user renders buttonRecipe across variants and states when switching calm and comfortable modes, then layers render cleanly', () => {
    for (const variant of buttonVariantList) {
      const calm = renderFrame(
        buttonRecipe,
        { variant, size: 'default' },
        { density: 'calm', lazy: ['focus', 'pressed'] }
      )
      const comfy = renderFrame(
        buttonRecipe,
        { variant, size: 'lg', pill: true },
        { w: 40, h: 40, density: 'comfortable', lazy: ['focus', 'pressed'] }
      )
      const disabled = renderFrame(buttonRecipe, { variant, size: 'sm', disabled: true })

      expect(calm.parts.rest ?? '').toMatch(variant === 'ghost' ? /^$/ : /<path/)
      expect(calm.parts.hover).toContain('<path')
      expect(calm.parts.focus).toContain('<path')
      expect(calm.parts.pressed).toContain('<path')
      expect(comfy.parts.rest ?? '').toMatch(variant === 'ghost' ? /^$/ : /<path/)
      expect(disabled.parts.disabled).toContain('<path')
    }

    const calmDefault = renderFrame(
      buttonRecipe,
      { variant: 'default', size: 'default' },
      { density: 'calm' }
    )
    const calmSecondary = renderFrame(
      buttonRecipe,
      { variant: 'secondary', size: 'default' },
      { density: 'calm' }
    )
    expect(calmDefault.parts.rest).toContain('var(--ll-ink-you)')
    expect(calmSecondary.parts.rest).toContain('var(--ll-paper-shade)')
    expect(calmSecondary.parts.rest).not.toContain('var(--ll-hi)')

    // Spacing density (comfortable / compact) stays calm under desktop tier="lo".
    for (const density of ['comfortable', 'calm', 'compact'] as const) {
      const secondaryLo = renderFrame(
        buttonRecipe,
        { variant: 'secondary', size: 'default' },
        { density, tier: 'lo' }
      )
      expect(secondaryLo.parts.rest).toContain('var(--ll-paper-shade)')
      expect(secondaryLo.parts.rest).not.toContain('var(--ll-hi)')
    }
    const secondarySketch = renderFrame(
      buttonRecipe,
      { variant: 'secondary', size: 'default' },
      { density: 'calm', tier: 'hi' }
    )
    expect(secondarySketch.parts.rest).toContain('var(--ll-hi)')

    const wide = renderFrame(
      buttonRecipe,
      { variant: 'default', size: 'default' },
      { w: 420, h: 40 }
    )
    expect(wide.parts.rest).toContain('<path')

    const calmDisabled = renderFrame(
      buttonRecipe,
      { variant: 'outline', size: 'default', disabled: true },
      { density: 'calm' }
    )
    const comfyDisabled = renderFrame(
      buttonRecipe,
      { variant: 'outline', size: 'default', disabled: true },
      { density: 'comfortable' }
    )
    const calmDisabledCircle = renderFrame(
      buttonRecipe,
      { variant: 'default', size: 'icon', disabled: true, pill: true },
      { w: 36, h: 36, density: 'calm' }
    )
    const calmCircleHover = renderFrame(
      buttonRecipe,
      { variant: 'default', size: 'icon', pill: true },
      { w: 36, h: 36, density: 'calm' }
    )
    expect(calmDisabled.parts.disabled).toContain('var(--ll-paper-shade)')
    expect(calmDisabled.parts.disabled).toContain('var(--ll-pencil-mark)')
    expect(calmDisabled.parts.disabled).not.toContain('stroke="var(--ll-pencil-mark)"')
    expect(calmDisabledCircle.parts.disabled).toContain('<path')
    expect(calmCircleHover.parts.hover).toContain('<path')
    expect(comfyDisabled.parts.disabled).toContain('stroke="var(--ll-pencil-mark)"')
  })

  it('user renders inputRecipe and textareaRecipe when invalid, disabled, or read-only, then field frames reflect each state', () => {
    const rest = renderFrame(inputRecipe, {}, { w: 220, h: 36, lazy: ['hover', 'focus'] })
    const invalid = renderFrame(
      inputRecipe,
      { invalid: true },
      { w: 220, h: 36, density: 'comfortable', dir: 'rtl', lazy: ['hover', 'focus'] }
    )
    const disabled = renderFrame(inputRecipe, { disabled: true }, { w: 220, h: 36 })
    const readOnly = renderFrame(inputRecipe, { readOnly: true }, { w: 220, h: 36 })
    const textarea = renderFrame(
      textareaRecipe,
      { ruled: true, grip: true, lineHeight: 24, ruleTop: 6 },
      { w: 240, h: 120, density: 'comfortable' }
    )
    const textareaDisabled = renderFrame(
      textareaRecipe,
      { disabled: true, ruled: true, grip: true },
      { w: 240, h: 120 }
    )

    expect(rest.parts.rest).toContain('<path')
    expect(rest.parts.hover).toContain('<path')
    expect(rest.parts.focus).toContain('<path')
    expect(invalid.parts.invalid).toContain('var(--ll-red)')
    expect(disabled.parts.disabled).toContain('var(--ll-paper-shade)')
    expect(readOnly.parts.rest).toContain('var(--ll-paper-shade)')
    expect(textarea.parts.rest).toContain('var(--ll-rule-blue)')
    expect(textareaDisabled.parts.disabled).toContain('var(--ll-rule-blue)')
  })

  it('user renders cardRecipe and cardRuleRecipe when framing panels and dividers, then card borders and rules emit SVG', () => {
    const calmCard = renderFrame(
      cardRecipe,
      { tone: 'card', elevated: true, interactive: true },
      { w: 280, h: 160, density: 'calm', lazy: ['hover'] }
    )
    const comfyCard = renderFrame(
      cardRecipe,
      { tone: 'paper', elevated: true, interactive: true },
      { w: 400, h: 160, density: 'comfortable', lazy: ['hover'] }
    )
    expect(calmCard.parts.rest).toContain('var(--ll-card)')
    expect(calmCard.parts.hover).toContain('<path')
    expect(comfyCard.parts.rest).toContain('var(--ll-paper)')

    for (const style of ['pencil', 'dashed', 'wavy'] as const) {
      const rule = renderFrame(
        cardRuleRecipe,
        { edge: style === 'wavy' ? 'top' : 'bottom', style },
        { w: 200, h: 12, density: 'comfortable' }
      )
      expect(rule.parts.rest).toContain('<path')
    }
    const calmRule = renderFrame(
      cardRuleRecipe,
      { edge: 'bottom' },
      { w: 200, h: 12, density: 'calm' }
    )
    expect(calmRule.parts.rest).toContain('<path')
  })

  it('user renders surface recipes when opening dialogs, popovers, tooltips, and chat bubbles, then authentic borders appear', () => {
    const dlgCalm = renderFrame(
      dialogRecipe,
      { tone: 'paper' },
      { w: 420, h: 240, density: 'calm' }
    )
    const dlgComfy = renderFrame(
      dialogRecipe,
      { tone: 'card' },
      { w: 420, h: 240, density: 'comfortable' }
    )
    const popCalm = renderFrame(popoverRecipe, {}, { w: 220, h: 140, density: 'calm' })
    const popComfy = renderFrame(popoverRecipe, {}, { w: 220, h: 140, density: 'comfortable' })
    const tip = renderFrame(tooltipRecipe, { tone: 'sticky-yellow' }, { w: 120, h: 28 })
    const close = renderFrame(closeMarkRecipe, { tone: 'red' }, { w: 32, h: 32, lazy: ['focus'] })
    const ptr = pointerMark('ptr-seed', { calm: true })

    expect(dlgCalm.parts.rest).toContain('var(--ll-paper)')
    expect(dlgComfy.parts.rest).toContain('var(--ll-card)')
    expect(popCalm.parts.rest).toContain('var(--ll-slip)')
    expect(popComfy.parts.rest).toContain('var(--ll-slip)')
    expect(tip.parts.rest).toContain('var(--ll-sticky-yellow)')
    expect(close.parts.rest).toContain('var(--ll-red)')
    expect(close.parts.hover).toContain('<path')
    expect(close.parts.focus).toContain('<path')
    expect(ptr.svg).toContain('<path')
    expect(bubbleRadius(100, 40)).toBeGreaterThanOrEqual(7)

    for (const variant of bubbleVariantList) {
      const b = renderFrame(
        bubbleRecipe,
        { variant, tail: variant === 'default' ? 'end' : 'start', pen: 'you', interactive: true },
        { w: 180, h: 48, density: 'comfortable', lazy: ['focus'] }
      )
      expect(b.parts.focus).toContain('<path')
      const bCalm = renderFrame(
        bubbleRecipe,
        { variant, tail: 'start' },
        { w: 180, h: 26, density: 'calm', dir: 'rtl' }
      )
      expect(bCalm.parts.rest ?? '').toMatch(variant === 'ghost' ? /^$/ : /<path/)
    }
    const calmDefaultBubble = renderFrame(
      bubbleRecipe,
      { variant: 'default', tail: 'end' },
      { w: 180, h: 40, density: 'calm', tier: 'lo' }
    )
    expect(calmDefaultBubble.parts.rest).toContain('var(--ll-ink-you)')
    expect(calmDefaultBubble.parts.rest).toContain('fill-opacity=".96"')
    expect(calmDefaultBubble.parts.rest).not.toContain('fill-opacity=".6"')
    const rx = renderFrame(bubbleReactionsRecipe, { dashed: true }, { w: 72, h: 24 })
    expect(rx.parts.rest).toContain('var(--ll-photo)')
  })

  it('user renders badges, alerts, checkboxes, radios, and tabs when interacting across states, then layers match state semantics', () => {
    expect(tallyHeight(24)).toBe(15)
    expect(tallyWidth(7, 24)).toBeGreaterThan(0)
    expect(tallyWidth(5, 24)).toBeGreaterThan(0)

    for (const variant of badgeVariantList) {
      const f = renderFrame(
        badgeRecipe,
        { variant, size: 'default', tally: variant === 'outline' ? 6 : undefined, hoverable: true },
        { w: 80, h: 24, density: 'comfortable', lazy: ['focus'] }
      )
      const fCalm = renderFrame(
        badgeRecipe,
        { variant, size: 'sm', hoverable: true },
        { w: 64, h: 20, density: 'calm' }
      )
      expect(f.parts.focus).toContain('<path')
      expect(fCalm.parts.hover).toContain('<path')
    }

    const badgeDefault = renderFrame(
      badgeRecipe,
      { variant: 'default', size: 'default' },
      { w: 80, h: 24, density: 'calm', tier: 'lo' }
    )
    const badgeCustomTone = renderFrame(
      badgeRecipe,
      { variant: 'default', size: 'default', tone: 'sky' },
      { w: 80, h: 24, density: 'calm', tier: 'lo' }
    )
    expect(badgeDefault.parts.rest).toContain('var(--ll-ink-you)')
    expect(badgeDefault.parts.rest).not.toContain('var(--ll-marker)')
    expect(badgeCustomTone.parts.rest).toContain('var(--ll-sky)')

    const badgeSuccess = renderFrame(
      badgeRecipe,
      { variant: 'outline', size: 'default', borderTone: 'success' },
      { w: 80, h: 24, density: 'calm' }
    )
    const badgeWarning = renderFrame(
      badgeRecipe,
      { variant: 'outline', size: 'default', borderTone: 'warning' },
      { w: 80, h: 24, density: 'calm' }
    )
    expect(badgeSuccess.parts.rest).toContain('var(--ll-green)')
    expect(badgeWarning.parts.rest).toContain('var(--ll-hi-deep)')

    const alertTones: readonly AlertTone[] = [
      'default',
      'destructive',
      'info',
      'success',
      'warning',
      'note'
    ]
    for (const tone of alertTones) {
      const aComfy = renderFrame(
        alertRecipe,
        { tone },
        { w: 380, h: 72, density: 'comfortable', tier: 'hi', dir: 'rtl' }
      )
      const aCalm = renderFrame(
        alertRecipe,
        { tone },
        { w: 300, h: 64, density: 'calm', tier: 'lo' }
      )
      expect(aComfy.parts.rest ?? '').toMatch(tone === 'note' ? /^$/ : /<path/)
      expect(aCalm.parts.rest ?? '').toMatch(tone === 'note' ? /^$/ : /<path/)
      expect(Boolean(aComfy.parts.rest?.includes('data-part="icon-mark"'))).toBe(tone !== 'note')
      expect(aCalm.parts.rest ?? '').not.toContain('data-part="icon-mark"')
    }
    const warningCalm = renderFrame(
      alertRecipe,
      { tone: 'warning' },
      { w: 300, h: 64, density: 'calm', tier: 'lo' }
    )
    expect(warningCalm.parts.rest).toContain('var(--ll-hi-deep)')
    expect(warningCalm.parts.rest).not.toContain('var(--ll-hi)')

    const cb = renderFrame(
      checkboxRecipe,
      {},
      { w: 20, h: 20, density: 'comfortable', tier: 'hi', lazy: ['focus'] }
    )
    const cbInvalid = renderFrame(
      checkboxRecipe,
      { invalid: true },
      { w: 16, h: 16, density: 'calm', tier: 'lo' }
    )
    const cbDisabled = renderFrame(checkboxRecipe, { disabled: true }, { w: 20, h: 20 })
    expect(cb.parts.checked).toContain('data-part="reveal"')
    expect(cb.parts.checked).toContain('var(--ll-ink-you)')
    expect(cb.parts.checked).toContain('var(--ll-ink-inverse)')
    expect(cb.parts.indeterminate).toContain('data-part="reveal"')
    expect(cb.parts.indeterminate).toContain('var(--ll-ink-inverse)')
    expect(cb.parts.focus).toContain('<path')
    expect(cbInvalid.parts.checked).toContain('var(--ll-red)')
    expect(cbDisabled.parts.rest).toContain('var(--ll-pencil)')

    const host = document.createElement('div')
    markTouched({ currentTarget: host })
    expect(host.hasAttribute('data-touched')).toBe(true)

    const rd = renderFrame(
      radioRecipe,
      {},
      { w: 20, h: 20, density: 'comfortable', tier: 'hi', lazy: ['focus'] }
    )
    const rdInvalid = renderFrame(
      radioRecipe,
      { invalid: true },
      { w: 16, h: 16, density: 'calm', tier: 'lo' }
    )
    const rdDisabled = renderFrame(radioRecipe, { disabled: true }, { w: 20, h: 20 })
    expect(rd.parts.checked).toContain('data-part="reveal"')
    expect(rd.parts.checked).toContain('var(--ll-ink-you)')
    expect(rd.parts.checked).toContain('var(--ll-ink-inverse)')
    expect(rd.parts.focus).toContain('<path')
    expect(rdInvalid.parts.checked).toContain('var(--ll-red)')
    expect(rdDisabled.parts.checked).toContain('var(--ll-pencil-mark)')

    const tabDefault = renderFrame(
      tabsRecipe,
      { variant: 'default', orientation: 'horizontal' },
      { w: 96, h: 32, lazy: ['focus'] }
    )
    const tabLineVert = renderFrame(
      tabsRecipe,
      { variant: 'line', orientation: 'vertical' },
      { w: 96, h: 32, dir: 'rtl' }
    )
    const tabDisabled = renderFrame(
      tabsRecipe,
      { variant: 'default', orientation: 'horizontal', disabled: true },
      { w: 96, h: 32 }
    )
    expect(tabDefault.parts.checked).toContain('var(--ll-hi)')
    expect(tabDefault.parts.focus).toContain('<path')
    expect(tabLineVert.parts.checked).toContain('var(--ll-ink-you)')
    expect(tabDisabled.parts.disabled).toContain('var(--ll-pencil-mark)')
  })

  it('user renders separator, kbd, empty, bookmark, and stamp recipes when decorating UI, then hand-drawn SVGs render', () => {
    for (const variant of separatorVariantList) {
      const horiz = renderFrame(
        separatorRecipe,
        { variant, orientation: 'horizontal' },
        { w: 320, h: 12, density: 'comfortable' }
      )
      const vert = renderFrame(
        separatorRecipe,
        { variant, orientation: 'vertical' },
        { w: 12, h: 120, density: 'comfortable' }
      )
      const calm = renderFrame(
        separatorRecipe,
        { variant, orientation: 'horizontal' },
        { w: 160, h: 12, density: 'calm' }
      )
      expect(horiz.parts.rest).toContain('<path')
      expect(vert.parts.rest).toContain('<path')
      expect(calm.parts.rest).toContain('<path')
    }

    expect(KEY_DEPTH).toBeGreaterThan(0)
    const kbdSketch = renderFrame(
      kbdRecipe,
      {},
      { w: 36, h: 26, density: 'comfortable', tier: 'hi' }
    )
    const kbdComfyLo = renderFrame(
      kbdRecipe,
      {},
      { w: 36, h: 26, density: 'comfortable', tier: 'lo' }
    )
    const kbdCalm = renderFrame(kbdRecipe, {}, { w: 36, h: 26, density: 'calm', tier: 'lo' })
    expect(kbdSketch.parts.rest).toContain('data-part="depth"')
    expect(kbdComfyLo.parts.rest).not.toContain('data-part="depth"')
    expect(kbdCalm.parts.rest).not.toContain('data-part="depth"')

    const empComfy = renderFrame(emptyRecipe, {}, { w: 220, h: 120, density: 'comfortable' })
    const empCalm = renderFrame(emptyRecipe, {}, { w: 220, h: 120, density: 'calm' })
    const empMedia = renderFrame(emptyMediaRecipe, {}, { w: 64, h: 64, density: 'comfortable' })
    expect(empComfy.parts.rest).toContain('<path')
    expect(empCalm.parts.rest).toContain('<path')
    expect(empMedia.parts.rest).toContain('var(--ll-hi)')

    expect(NOTCH).toBeGreaterThan(0)
    expect(ribbonPoly(24, 40)).toHaveLength(5)
    const bmToggle = renderFrame(
      bookmarkRecipe,
      { tone: 'tomato', mode: 'toggle', disabled: false },
      { w: 24, h: 42, density: 'comfortable' }
    )
    const bmStatic = renderFrame(
      bookmarkRecipe,
      { tone: 'teal', mode: 'static', disabled: false },
      { w: 24, h: 42 }
    )
    const bmDisabled = renderFrame(
      bookmarkRecipe,
      { tone: 'tomato', mode: 'toggle', disabled: true },
      { w: 24, h: 42 }
    )
    expect(bmToggle.parts.checked).toContain('var(--ll-tomato)')
    expect(bmToggle.parts.hover).toContain('var(--ll-tomato)')
    expect(bmStatic.parts.rest).toContain('var(--ll-teal)')
    expect(bmDisabled.parts.disabled).toContain('var(--ll-paper-shade)')

    const stamps = [
      rubberStamp('APPROVAL REQUIRED', { contour: 'rect', tone: 'red', dashed: true, ghost: true }),
      rubberStamp('MCP CALL', { contour: 'pill', tone: 'ink-you', sub: 'TOOL' }),
      rubberStamp('STOPPED', { contour: 'rect', tone: 'tangerine' }),
      rubberStamp('COMPACTED', { contour: 'pill', tone: 'teal', dashed: true }),
      rubberStamp('APPLIED', { contour: 'circle', tone: 'green', stars: 2 }),
      rubberStamp('DEFAULT', { contour: 'pill', tone: 'marker' }),
      rubberStamp('BLOCKERS', { contour: 'rect', tone: 'red' })
    ]
    for (const s of stamps) {
      expect(s.svg).toContain('var(--ll-')
      expect(s.svg).toContain('<text')
      expect(s.svg).toContain('var(--font-stamp')
      expect(s.svg).toContain('ll-stamp-')
    }
    expect(stamps[0].svg).toContain('APPROVAL REQUIRED')
    expect(stamps[0].svg).toBe(
      rubberStamp('APPROVAL REQUIRED', { contour: 'rect', tone: 'red', dashed: true, ghost: true })
        .svg
    )

    const stampFrameRect = renderFrame(
      stampRecipe,
      { contour: 'rect', tone: 'red', ghost: true },
      { w: 120, h: 30, density: 'comfortable' }
    )
    const stampFramePill = renderFrame(
      stampRecipe,
      { contour: 'pill', tone: 'green', dashed: true },
      { w: 96, h: 28, density: 'calm' }
    )
    const stampFrameCircle = renderFrame(
      stampRecipe,
      { contour: 'circle', tone: 'ink-you' },
      { w: 64, h: 64, density: 'calm' }
    )
    expect(stampFrameRect.parts.rest).toContain('var(--ll-red)')
    expect(stampFramePill.parts.rest).toContain('var(--ll-green)')
    expect(stampFrameCircle.parts.rest).toContain('var(--ll-ink-you)')
  })
})
