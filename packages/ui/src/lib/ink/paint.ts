export type PaintKey =
  | 'ink'
  | 'ink-inverse'
  | 'ink-soft'
  | 'ink-you'
  | 'pencil'
  | 'pencil-mark'
  | 'red'
  | 'green'
  | 'marker'
  | 'hi'
  | 'focus'
  | 'paper'
  | 'paper-shade'
  | 'slip'
  | 'card'
  | 'graph'
  | 'kraft'
  | 'check'
  | 'photo'
  | 'desk'
  | 'desk-deep'
  | 'rule-blue'
  | 'rule-red'
  | 'pad'
  | 'pad-rule'
  | 'check-rule'
  | 'ink-muted'
  | 'pencil-text'
  | 'orange-text'
  | 'hi-deep'
  | 'tape'
  | 'tape-edge'
  | 'tomato'
  | 'tangerine'
  | 'lemon'
  | 'grass'
  | 'teal'
  | 'sky'
  | 'grape'
  | 'bubblegum'
  | 'sticky-yellow'
  | 'sticky-green'
  | 'sticky-orange'
  | 'sticky-pink'
  | 'sticky-blue'
  | 'current'

export const PAINT_KEYS: readonly PaintKey[] = [
  'ink',
  'ink-inverse',
  'ink-soft',
  'ink-you',
  'pencil',
  'pencil-mark',
  'red',
  'green',
  'marker',
  'hi',
  'focus',
  'paper',
  'paper-shade',
  'slip',
  'card',
  'graph',
  'kraft',
  'check',
  'photo',
  'desk',
  'desk-deep',
  'rule-blue',
  'rule-red',
  'pad',
  'pad-rule',
  'check-rule',
  'ink-muted',
  'pencil-text',
  'orange-text',
  'hi-deep',
  'tape',
  'tape-edge',
  'tomato',
  'tangerine',
  'lemon',
  'grass',
  'teal',
  'sky',
  'grape',
  'bubblegum',
  'sticky-yellow',
  'sticky-green',
  'sticky-orange',
  'sticky-pink',
  'sticky-blue',
  'current'
]

const KNOWN = new Set<string>(PAINT_KEYS)

export const BLEND = 'var(--ll-blend)'

export function paint(key: PaintKey): string {
  if (key === 'current') return 'currentColor'
  if (!KNOWN.has(key)) throw new Error(`ink: unknown paint key "${key}"`)
  return `var(--ll-${key})`
}

export type Q = 10 | 20 | 100

function buildFracTable(q: Q): readonly string[] {
  const digits = q === 10 ? 1 : 2
  const scale = 10 ** digits / q
  const out: string[] = ['']
  for (let frac = 1; frac < q; frac++) {
    out.push(
      `.${String(frac * scale)
        .padStart(digits, '0')
        .replace(/0+$/, '')}`
    )
  }
  return out
}

const FRAC_10 = buildFracTable(10)
const FRAC_20 = buildFracTable(20)
const FRAC_100 = buildFracTable(100)

export function fmtUnits(k: number, q: Q): string {
  if (k === 0) return '0'
  const neg = k < 0
  const a = neg ? -k : k
  const whole = Math.floor(a / q)
  const frac = a - whole * q
  const table = q === 20 ? FRAC_20 : q === 10 ? FRAC_10 : FRAC_100
  const f = table[frac]
  if (whole === 0) return neg ? `-${f}` : f
  return neg ? `-${whole}${f}` : `${whole}${f}`
}

export function n(v: number, q: Q = 20): string {
  return Number.isFinite(v) ? fmtUnits(Math.round(v * q), q) : '0'
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  )
}
