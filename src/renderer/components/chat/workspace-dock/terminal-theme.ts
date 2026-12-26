import type { ITheme } from '@xterm/xterm'

const DEFAULT_MONO_FONT = 'ui-monospace, monospace'
const RGB_OR_HEX_PATTERN =
  /^(?:#[\da-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|\d?\.\d+))?\s*\))$/i

interface ParsedRgbColor {
  readonly r: number
  readonly g: number
  readonly b: number
}

function readTerminalFontFamily(): string {
  try {
    const raw = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue('--font-family-mono')
      .trim()
    return raw.length > 0 ? raw : DEFAULT_MONO_FONT
  } catch {
    return DEFAULT_MONO_FONT
  }
}

function parseRgbOrHexColor(value: string | undefined): ParsedRgbColor | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16)
      const g = Number.parseInt(hex[1] + hex[1], 16)
      const b = Number.parseInt(hex[2] + hex[2], 16)
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? { r, g, b } : null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? { r, g, b } : null
    }
    return null
  }
  const match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(trimmed)
  if (!match) return null
  return {
    r: Math.min(255, Number.parseInt(match[1], 10)),
    g: Math.min(255, Number.parseInt(match[2], 10)),
    b: Math.min(255, Number.parseInt(match[3], 10))
  }
}

function mixCssColors(
  colorA: string | undefined,
  colorB: string | undefined,
  weightA: number
): string | undefined {
  const a = parseRgbOrHexColor(colorA)
  const b = parseRgbOrHexColor(colorB)
  if (!a) return colorB
  if (!b) return colorA
  const wA = Math.max(0, Math.min(1, weightA))
  const wB = 1 - wA
  const r = Math.round(a.r * wA + b.r * wB)
  const g = Math.round(a.g * wA + b.g * wB)
  const bl = Math.round(a.b * wA + b.b * wB)
  return `rgb(${r}, ${g}, ${bl})`
}

function readXtermTheme(): ITheme {
  const root = document.documentElement
  const rootStyle = window.getComputedStyle(root)
  const isDark = root.classList.contains('dark')
  const probe = document.createElement('span')
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  root.appendChild(probe)

  let ctx: CanvasRenderingContext2D | null | undefined

  const getCanvasContext = (): CanvasRenderingContext2D | null => {
    if (ctx !== undefined) return ctx
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      ctx = canvas.getContext('2d', { willReadFrequently: true })
    } catch {
      ctx = null
    }
    return ctx
  }

  const resolveColorExpr = (expr: string, fallbackToken?: string): string | undefined => {
    probe.style.color = ''
    probe.style.color = expr
    const computed = window.getComputedStyle(probe).color.trim()
    if (computed && RGB_OR_HEX_PATTERN.test(computed)) {
      return computed
    }
    if (computed && !computed.startsWith('var(') && !computed.startsWith('color-mix(')) {
      const canvasCtx = getCanvasContext()
      if (canvasCtx) {
        try {
          canvasCtx.clearRect(0, 0, 1, 1)
          canvasCtx.fillStyle = computed
          canvasCtx.fillRect(0, 0, 1, 1)
          const [r, g, b, a] = canvasCtx.getImageData(0, 0, 1, 1).data
          if (a === 255) return `rgb(${r}, ${g}, ${b})`
          if (a === 0) return `rgba(${r}, ${g}, ${b}, 0)`
          return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
        } catch {
          // Fall through to raw CSS custom property value.
        }
      }
    }
    if (fallbackToken) {
      const raw = rootStyle.getPropertyValue(fallbackToken).trim()
      return raw && RGB_OR_HEX_PATTERN.test(raw) ? raw : undefined
    }
    return undefined
  }

  const resolve = (...tokenNames: readonly string[]): string | undefined => {
    for (const tokenName of tokenNames) {
      const resolved = resolveColorExpr(`var(${tokenName})`, tokenName)
      if (resolved) return resolved
    }
    return undefined
  }

  try {
    const background =
      resolve('--surface-code-body', '--surface-secondary', '--background') ?? 'transparent'
    const foreground = resolve('--foreground', '--text-primary')
    const cursor = resolve('--brand', '--foreground')
    const cursorAccent = resolve('--surface-code-body', '--background')
    const selectionBackground = resolve('--surface-active', '--border-default')
    const textSecondary = resolve('--text-secondary')
    const textTertiary = resolve('--text-tertiary')
    const textInverse = resolve('--text-inverse')
    const surfacePrimary = resolve('--surface-primary')
    const surfaceTertiary = resolve('--surface-tertiary')

    const destructive = resolve('--destructive', '--danger')
    const tomato = resolve('--ll-tomato', '--destructive', '--danger')
    const success = resolve('--success')
    const grass = resolve('--ll-grass', '--success')
    const warning = resolve('--warning')
    const tangerine = resolve('--ll-tangerine', '--warning')
    const lemon = resolve('--ll-lemon', '--ll-tangerine', '--warning')
    const sky = resolve('--ll-sky', '--brand')
    const brand = resolve('--brand')
    const grape = resolve('--ll-grape', '--ll-bubblegum')
    const bubblegum = resolve('--ll-bubblegum', '--ll-grape')
    const teal = resolve('--ll-teal')

    const fallbackMagenta = grape ?? mixCssColors(brand, destructive, 0.5) ?? destructive ?? brand
    const fallbackBrightMagenta =
      bubblegum && bubblegum !== fallbackMagenta
        ? bubblegum
        : (mixCssColors(fallbackMagenta, isDark ? foreground : surfacePrimary, 0.72) ??
          fallbackMagenta)
    const fallbackCyan = teal ?? mixCssColors(success, sky ?? brand, 0.5) ?? success

    if (isDark) {
      const black = textInverse ?? surfaceTertiary ?? background
      const brightBlack = textTertiary ?? mixCssColors(foreground, black, 0.55)
      const white = textSecondary ?? mixCssColors(foreground, black, 0.78)
      const brightWhite = foreground ?? surfacePrimary

      const red = tomato ?? destructive
      const brightRed =
        destructive && destructive !== red ? destructive : mixCssColors(red, foreground, 0.78)
      const green = grass ?? success
      const brightGreen = mixCssColors(green, foreground, 0.78)
      const yellow = tangerine ?? warning
      const brightYellow =
        lemon && lemon !== yellow ? lemon : mixCssColors(yellow, foreground, 0.78)
      const blue = sky ?? brand
      const brightBlue = mixCssColors(blue, foreground, 0.78)
      const magenta = fallbackMagenta
      const brightMagenta = fallbackBrightMagenta
      const cyan = fallbackCyan
      const brightCyan = mixCssColors(cyan, foreground, 0.78)

      return {
        background,
        foreground,
        cursor,
        cursorAccent,
        selectionBackground,
        black,
        red,
        green,
        yellow,
        blue,
        magenta,
        cyan,
        white,
        brightBlack,
        brightRed,
        brightGreen,
        brightYellow,
        brightBlue,
        brightMagenta,
        brightCyan,
        brightWhite
      }
    }

    // Light paper surface: deep legible ink for normal ANSI, vibrant Looseleaf crayon accents for bright ANSI.
    const black = foreground ?? textSecondary
    const brightBlack = textTertiary ?? mixCssColors(black, surfacePrimary, 0.58)
    const brightWhite = textInverse ?? surfacePrimary
    const white = mixCssColors(textTertiary ?? textSecondary, brightWhite, 0.52) ?? textSecondary

    const red = destructive ?? mixCssColors(tomato, black, 0.72)
    const brightRed = tomato && tomato !== red ? tomato : mixCssColors(red, brightWhite, 0.78)
    const green = success ?? mixCssColors(grass, black, 0.72)
    const brightGreen = grass && grass !== green ? grass : mixCssColors(green, brightWhite, 0.78)
    const yellow = warning ?? mixCssColors(tangerine, black, 0.72)
    const brightYellow =
      tangerine && tangerine !== yellow ? tangerine : mixCssColors(yellow, brightWhite, 0.78)
    const blue = mixCssColors(sky ?? brand, black, 0.68) ?? sky ?? brand
    const brightBlue = sky ?? brand
    const magenta = mixCssColors(fallbackMagenta, black, 0.72) ?? fallbackMagenta
    const brightMagenta = fallbackBrightMagenta
    const cyan = mixCssColors(fallbackCyan, black, 0.7) ?? fallbackCyan
    const brightCyan = fallbackCyan

    return {
      background,
      foreground,
      cursor,
      cursorAccent,
      selectionBackground,
      black,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white,
      brightBlack,
      brightRed,
      brightGreen,
      brightYellow,
      brightBlue,
      brightMagenta,
      brightCyan,
      brightWhite
    }
  } finally {
    probe.remove()
  }
}

export { readTerminalFontFamily, readXtermTheme }
