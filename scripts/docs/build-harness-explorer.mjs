import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SPECS_DIR = join(ROOT_DIR, 'docs/diagrams/harness/specs')
const OUTPUT_PATH = join(ROOT_DIR, 'docs/diagrams/harness-explorer.html')

const VALID_DIAGRAM_TYPES = new Set([
  'architecture',
  'workflow',
  'data-flow',
  'tree-lifecycle',
  'roadmap'
])
const VALID_DIRECTIONS = new Set(['TB', 'LR'])
const VALID_TONES = new Set(['slate', 'indigo', 'teal', 'emerald', 'amber', 'rose', 'violet'])
const VALID_ROLES = new Set([
  'substrate',
  'loop',
  'harness',
  'gate',
  'storage',
  'extension',
  'eval',
  'roadmap'
])
const VALID_SIDES = new Set(['top', 'bottom', 'left', 'right'])
const VALID_EDGE_STYLES = new Set(['solid', 'dashed', 'gate'])
const LOCALES = ['en', 'zh']

const ROLE_DEFAULT_TONE = {
  substrate: 'indigo',
  loop: 'teal',
  harness: 'emerald',
  gate: 'rose',
  storage: 'slate',
  extension: 'violet',
  eval: 'rose',
  roadmap: 'amber'
}

const DIAGRAM_EYEBROW = {
  architecture: { en: 'ARCHITECTURE', zh: '架构全景' },
  workflow: { en: 'WORKFLOW', zh: '执行闭环' },
  'data-flow': { en: 'DATA FLOW', zh: '数据管道' },
  'tree-lifecycle': { en: 'TREE & LIFECYCLE', zh: '会话树与压缩' },
  roadmap: { en: 'ROADMAP', zh: '演进路线' }
}

const TAB_LABELS = {
  '01-architecture-spectrum': { en: 'L0–L5 Spectrum', zh: '架构光谱' },
  '02-execution-workflow': { en: 'Execution & Gates', zh: '执行与门禁' },
  '03-replay-dataflow': { en: 'Replay & Caching', zh: '重放与缓存' },
  '04-session-tree-compaction': { en: 'SessionTree & Compaction', zh: '树状会话与压缩' },
  '05-mini-harness-roadmap': { en: 'Mini Harness Roadmap', zh: '演进路线图' }
}

const FOOTER_COPY = {
  en: {
    prefix: 'Mico Harness Architecture · Grounded in refactor/harness-foundation',
    statsPrefix: 'components',
    sourcesLabel: 'verified source files'
  },
  zh: {
    prefix: 'Mico Harness 架构图谱 · 基于 refactor/harness-foundation 源码实证生成',
    statsPrefix: '个组件',
    sourcesLabel: '处已校验源码路径'
  }
}

const HEADER_HEIGHT = 112
const FOOTER_HEIGHT = 34
const NODE_PAD_LEFT = 14
const NODE_PAD_RIGHT = 12
const NODE_PAD_Y = 10
const CORNER_RADIUS = 10

const CJK_CHAR_RE =
  /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F「」『』【】（）《》，。、：；！？—]/
const NARROW_ASCII_RE = /[iljtfr1.,:;|'!\s]/
const WIDE_ASCII_RE = /[WM@%&]/
const UPPER_ASCII_RE = /[A-Z]/

const THEME_TOKENS = {
  paper: {
    id: 'paper',
    gridStyle: 'dots',
    swatch: '#FAF9F6',
    swatchAccent: '#4338CA',
    label: { en: 'Paper Light', zh: '素笺浅色' },
    short: { en: 'Paper', zh: '浅色' },
    chrome: {
      '--chrome-bg': '#F3F1EC',
      '--chrome-surface': '#FAF9F6',
      '--chrome-elevated': '#FFFFFF',
      '--chrome-hover': '#ECE9E1',
      '--chrome-border': '#E4E1DA',
      '--chrome-border-strong': '#CFCBC1',
      '--chrome-text': '#18181B',
      '--chrome-text-secondary': '#52525B',
      '--chrome-text-muted': '#71717A',
      '--chrome-accent': '#4338CA',
      '--chrome-accent-on-solid': '#FFFFFF',
      '--chrome-accent-soft': '#EEF2FF',
      '--chrome-accent-fg': '#3730A3',
      '--chrome-shadow': '0 10px 28px rgba(24, 24, 27, 0.08)',
      '--kbd-bg': '#FFFFFF',
      '--kbd-border': '#D4D0C7',
      '--canvas-stage': '#F5F3EE'
    },
    diagram: {
      '--bg-canvas': '#FAF9F6',
      '--bg-dot': '#DDD9CF',
      '--bg-grid-minor': 'rgba(24, 24, 27, 0.05)',
      '--bg-grid-major': 'rgba(24, 24, 27, 0.1)',
      '--bg-card': '#FFFFFF',
      '--bg-code': '#F4F3EE',
      '--bg-pill': '#FAF9F6',
      '--ink-primary': '#18181B',
      '--ink-secondary': '#52525B',
      '--ink-muted': '#71717A',
      '--hairline': '#E4E1DA',
      '--card-shadow-color': '#0F172A',
      '--card-shadow-opacity': '0.07',
      '--trace-selected': '#4338CA',
      '--trace-upstream': '#0284C7',
      '--trace-downstream': '#059669',
      '--trace-both': '#7C3AED',
      '--search-match': '#D97706',
      '--flow-pulse': '#4338CA',
      '--tone-slate-stroke': '#64748B',
      '--tone-slate-border': '#CBD5E1',
      '--tone-slate-group': '#F1F5F9',
      '--tone-slate-badge-bg': '#E2E8F0',
      '--tone-slate-badge-fg': '#334155',
      '--tone-indigo-stroke': '#4338CA',
      '--tone-indigo-border': '#A5B4FC',
      '--tone-indigo-group': '#EEF2FF',
      '--tone-indigo-badge-bg': '#E0E7FF',
      '--tone-indigo-badge-fg': '#3730A3',
      '--tone-teal-stroke': '#0F766E',
      '--tone-teal-border': '#5EEAD4',
      '--tone-teal-group': '#F0FDFA',
      '--tone-teal-badge-bg': '#CCFBF1',
      '--tone-teal-badge-fg': '#115E59',
      '--tone-emerald-stroke': '#047857',
      '--tone-emerald-border': '#6EE7B7',
      '--tone-emerald-group': '#ECFDF5',
      '--tone-emerald-badge-bg': '#D1FAE5',
      '--tone-emerald-badge-fg': '#065F46',
      '--tone-amber-stroke': '#B45309',
      '--tone-amber-border': '#FCD34D',
      '--tone-amber-group': '#FFFBEB',
      '--tone-amber-badge-bg': '#FEF3C7',
      '--tone-amber-badge-fg': '#92400E',
      '--tone-rose-stroke': '#BE123C',
      '--tone-rose-border': '#FDA4AF',
      '--tone-rose-group': '#FFF1F2',
      '--tone-rose-badge-bg': '#FFE4E6',
      '--tone-rose-badge-fg': '#9F1239',
      '--tone-violet-stroke': '#6D28D9',
      '--tone-violet-border': '#C4B5FD',
      '--tone-violet-group': '#F5F3FF',
      '--tone-violet-badge-bg': '#EDE9FE',
      '--tone-violet-badge-fg': '#5B21B6'
    }
  },
  dark: {
    id: 'dark',
    gridStyle: 'dots',
    swatch: '#0F172A',
    swatchAccent: '#818CF8',
    label: { en: 'Midnight Dark', zh: '午夜深色' },
    short: { en: 'Dark', zh: '深色' },
    chrome: {
      '--chrome-bg': '#0B1120',
      '--chrome-surface': '#111C33',
      '--chrome-elevated': '#1E293B',
      '--chrome-hover': '#263449',
      '--chrome-border': '#293548',
      '--chrome-border-strong': '#3E4F69',
      '--chrome-text': '#F1F5F9',
      '--chrome-text-secondary': '#94A3B8',
      '--chrome-text-muted': '#64748B',
      '--chrome-accent': '#818CF8',
      '--chrome-accent-on-solid': '#0F172A',
      '--chrome-accent-soft': '#1E1B4B',
      '--chrome-accent-fg': '#C7D2FE',
      '--chrome-shadow': '0 12px 32px rgba(2, 6, 23, 0.5)',
      '--kbd-bg': '#1E293B',
      '--kbd-border': '#334155',
      '--canvas-stage': '#0B1120'
    },
    diagram: {
      '--bg-canvas': '#0F172A',
      '--bg-dot': '#243247',
      '--bg-grid-minor': 'rgba(148, 163, 184, 0.08)',
      '--bg-grid-major': 'rgba(148, 163, 184, 0.16)',
      '--bg-card': '#1E293B',
      '--bg-code': '#0F172A',
      '--bg-pill': '#0F172A',
      '--ink-primary': '#F1F5F9',
      '--ink-secondary': '#94A3B8',
      '--ink-muted': '#64748B',
      '--hairline': '#334155',
      '--card-shadow-color': '#020617',
      '--card-shadow-opacity': '0.38',
      '--trace-selected': '#818CF8',
      '--trace-upstream': '#38BDF8',
      '--trace-downstream': '#34D399',
      '--trace-both': '#C084FC',
      '--search-match': '#FBBF24',
      '--flow-pulse': '#38BDF8',
      '--tone-slate-stroke': '#94A3B8',
      '--tone-slate-border': '#475569',
      '--tone-slate-group': '#1E293B',
      '--tone-slate-badge-bg': '#334155',
      '--tone-slate-badge-fg': '#E2E8F0',
      '--tone-indigo-stroke': '#818CF8',
      '--tone-indigo-border': '#4F46E5',
      '--tone-indigo-group': '#1E1B4B',
      '--tone-indigo-badge-bg': '#312E81',
      '--tone-indigo-badge-fg': '#C7D2FE',
      '--tone-teal-stroke': '#2DD4BF',
      '--tone-teal-border': '#0D9488',
      '--tone-teal-group': '#042F2E',
      '--tone-teal-badge-bg': '#115E59',
      '--tone-teal-badge-fg': '#99F6E4',
      '--tone-emerald-stroke': '#34D399',
      '--tone-emerald-border': '#059669',
      '--tone-emerald-group': '#022C22',
      '--tone-emerald-badge-bg': '#065F46',
      '--tone-emerald-badge-fg': '#A7F3D0',
      '--tone-amber-stroke': '#FBBF24',
      '--tone-amber-border': '#D97706',
      '--tone-amber-group': '#451A03',
      '--tone-amber-badge-bg': '#78350F',
      '--tone-amber-badge-fg': '#FDE68A',
      '--tone-rose-stroke': '#FB7185',
      '--tone-rose-border': '#E11D48',
      '--tone-rose-group': '#4C0519',
      '--tone-rose-badge-bg': '#881337',
      '--tone-rose-badge-fg': '#FECDD3',
      '--tone-violet-stroke': '#A78BFA',
      '--tone-violet-border': '#7C3AED',
      '--tone-violet-group': '#2E1065',
      '--tone-violet-badge-bg': '#4C1D95',
      '--tone-violet-badge-fg': '#DDD6FE'
    }
  },
  blueprint: {
    id: 'blueprint',
    gridStyle: 'blueprint',
    swatch: '#0B1D3A',
    swatchAccent: '#38BDF8',
    label: { en: 'Technical Blueprint', zh: '工程蓝图' },
    short: { en: 'Blueprint', zh: '蓝图' },
    chrome: {
      '--chrome-bg': '#071429',
      '--chrome-surface': '#0A1A36',
      '--chrome-elevated': '#10284D',
      '--chrome-hover': '#163563',
      '--chrome-border': '#1D4173',
      '--chrome-border-strong': '#2D5C9A',
      '--chrome-text': '#E0F2FE',
      '--chrome-text-secondary': '#93C5FD',
      '--chrome-text-muted': '#60A5FA',
      '--chrome-accent': '#38BDF8',
      '--chrome-accent-on-solid': '#06182F',
      '--chrome-accent-soft': '#0E3159',
      '--chrome-accent-fg': '#BAE6FD',
      '--chrome-shadow': '0 12px 32px rgba(3, 10, 24, 0.55)',
      '--kbd-bg': '#0E2447',
      '--kbd-border': '#254E85',
      '--canvas-stage': '#081730'
    },
    diagram: {
      '--bg-canvas': '#0B1D3A',
      '--bg-dot': '#2A558C',
      '--bg-grid-minor': 'rgba(125, 211, 252, 0.09)',
      '--bg-grid-major': 'rgba(125, 211, 252, 0.2)',
      '--bg-card': '#10284D',
      '--bg-code': '#081833',
      '--bg-pill': '#0B1D3A',
      '--ink-primary': '#F0F9FF',
      '--ink-secondary': '#BAE6FD',
      '--ink-muted': '#7DD3FC',
      '--hairline': '#254E85',
      '--card-shadow-color': '#020B1A',
      '--card-shadow-opacity': '0.45',
      '--trace-selected': '#38BDF8',
      '--trace-upstream': '#7DD3FC',
      '--trace-downstream': '#5EEAD4',
      '--trace-both': '#C4B5FD',
      '--search-match': '#FDE047',
      '--flow-pulse': '#7DD3FC',
      '--tone-slate-stroke': '#93C5FD',
      '--tone-slate-border': '#3B82F6',
      '--tone-slate-group': '#0E2952',
      '--tone-slate-badge-bg': '#173C70',
      '--tone-slate-badge-fg': '#DBEAFE',
      '--tone-indigo-stroke': '#7DD3FC',
      '--tone-indigo-border': '#38BDF8',
      '--tone-indigo-group': '#0C2D57',
      '--tone-indigo-badge-bg': '#134278',
      '--tone-indigo-badge-fg': '#E0F2FE',
      '--tone-teal-stroke': '#5EEAD4',
      '--tone-teal-border': '#2DD4BF',
      '--tone-teal-group': '#09344C',
      '--tone-teal-badge-bg': '#0E4E63',
      '--tone-teal-badge-fg': '#CCFBF1',
      '--tone-emerald-stroke': '#6EE7B7',
      '--tone-emerald-border': '#34D399',
      '--tone-emerald-group': '#0A3342',
      '--tone-emerald-badge-bg': '#114D56',
      '--tone-emerald-badge-fg': '#D1FAE5',
      '--tone-amber-stroke': '#FCD34D',
      '--tone-amber-border': '#F59E0B',
      '--tone-amber-group': '#282E42',
      '--tone-amber-badge-bg': '#423E3B',
      '--tone-amber-badge-fg': '#FEF3C7',
      '--tone-rose-stroke': '#FDA4AF',
      '--tone-rose-border': '#FB7185',
      '--tone-rose-group': '#2E1E44',
      '--tone-rose-badge-bg': '#4C244E',
      '--tone-rose-badge-fg': '#FFE4E6',
      '--tone-violet-stroke': '#C4B5FD',
      '--tone-violet-border': '#A78BFA',
      '--tone-violet-group': '#1B2459',
      '--tone-violet-badge-bg': '#2E347A',
      '--tone-violet-badge-fg': '#EDE9FE'
    }
  },
  signal: {
    id: 'signal',
    gridStyle: 'dots',
    swatch: '#090D16',
    swatchAccent: '#10B981',
    label: { en: 'Signal Flow', zh: '信号流光' },
    short: { en: 'Signal', zh: '流光' },
    chrome: {
      '--chrome-bg': '#060911',
      '--chrome-surface': '#0C1220',
      '--chrome-elevated': '#131C31',
      '--chrome-hover': '#1B2742',
      '--chrome-border': '#1F2D4A',
      '--chrome-border-strong': '#30456E',
      '--chrome-text': '#ECFEFF',
      '--chrome-text-secondary': '#94A3B8',
      '--chrome-text-muted': '#64748B',
      '--chrome-accent': '#10B981',
      '--chrome-accent-on-solid': '#041E17',
      '--chrome-accent-soft': '#052E24',
      '--chrome-accent-fg': '#6EE7B7',
      '--chrome-shadow': '0 14px 36px rgba(0, 0, 0, 0.6)',
      '--kbd-bg': '#131C31',
      '--kbd-border': '#253554',
      '--canvas-stage': '#060911'
    },
    diagram: {
      '--bg-canvas': '#090D16',
      '--bg-dot': '#1E2B45',
      '--bg-grid-minor': 'rgba(34, 211, 238, 0.06)',
      '--bg-grid-major': 'rgba(34, 211, 238, 0.13)',
      '--bg-card': '#101726',
      '--bg-code': '#080C15',
      '--bg-pill': '#0B111E',
      '--ink-primary': '#F8FAFC',
      '--ink-secondary': '#A5B4CC',
      '--ink-muted': '#64748B',
      '--hairline': '#1E2C47',
      '--card-shadow-color': '#000000',
      '--card-shadow-opacity': '0.52',
      '--trace-selected': '#22D3EE',
      '--trace-upstream': '#38BDF8',
      '--trace-downstream': '#34D399',
      '--trace-both': '#FBBF24',
      '--search-match': '#FACC15',
      '--flow-pulse': '#34D399',
      '--tone-slate-stroke': '#94A3B8',
      '--tone-slate-border': '#475569',
      '--tone-slate-group': '#111827',
      '--tone-slate-badge-bg': '#1F2937',
      '--tone-slate-badge-fg': '#E2E8F0',
      '--tone-indigo-stroke': '#818CF8',
      '--tone-indigo-border': '#6366F1',
      '--tone-indigo-group': '#121536',
      '--tone-indigo-badge-bg': '#23266B',
      '--tone-indigo-badge-fg': '#C7D2FE',
      '--tone-teal-stroke': '#22D3EE',
      '--tone-teal-border': '#06B6D4',
      '--tone-teal-group': '#07222D',
      '--tone-teal-badge-bg': '#0C3B4D',
      '--tone-teal-badge-fg': '#A5F3FC',
      '--tone-emerald-stroke': '#34D399',
      '--tone-emerald-border': '#10B981',
      '--tone-emerald-group': '#05221A',
      '--tone-emerald-badge-bg': '#083E2F',
      '--tone-emerald-badge-fg': '#A7F3D0',
      '--tone-amber-stroke': '#FBBF24',
      '--tone-amber-border': '#F59E0B',
      '--tone-amber-group': '#261705',
      '--tone-amber-badge-bg': '#472B08',
      '--tone-amber-badge-fg': '#FDE68A',
      '--tone-rose-stroke': '#FB7185',
      '--tone-rose-border': '#F43F5E',
      '--tone-rose-group': '#2A0A16',
      '--tone-rose-badge-bg': '#4E1128',
      '--tone-rose-badge-fg': '#FECDD3',
      '--tone-violet-stroke': '#C084FC',
      '--tone-violet-border': '#A855F7',
      '--tone-violet-group': '#1D0F33',
      '--tone-violet-badge-bg': '#361B61',
      '--tone-violet-badge-fg': '#E9D5FF'
    }
  }
}

function isPlainRecord(value) {
  return (
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  )
}

function isString(value) {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isNonEmptyString(value) {
  return isString(value) && value.trim().length > 0
}

function isFiniteNumber(value) {
  return Number.isFinite(value)
}

function isLocalizedText(value) {
  return isPlainRecord(value) && isNonEmptyString(value.en) && isNonEmptyString(value.zh)
}

function serializeEmbeddedJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function charWidthFactor(ch, isMono) {
  if (CJK_CHAR_RE.test(ch)) return 1.05
  if (isMono) return 0.62
  if (ch === ' ') return 0.31
  if (WIDE_ASCII_RE.test(ch)) return 0.82
  if (UPPER_ASCII_RE.test(ch)) return 0.66
  if (NARROW_ASCII_RE.test(ch)) return 0.36
  return 0.56
}

function measureTextWidth(text, fontSize, isMono = false, isBold = false) {
  let width = 0
  for (const ch of text) {
    width += charWidthFactor(ch, isMono) * fontSize
  }
  const boldFactor = isBold ? 1.08 : 1.0
  return width * 1.04 * boldFactor
}

function splitLongToken(token, maxWidth, fontSize, isMono, isBold) {
  const pieces = []
  let current = ''
  for (const ch of token) {
    const candidate = current + ch
    if (current.length > 0 && measureTextWidth(candidate, fontSize, isMono, isBold) > maxWidth) {
      pieces.push(current)
      current = ch
    } else {
      current = candidate
    }
  }
  if (current.length > 0) pieces.push(current)
  return pieces
}

function tokenizeForWrap(text) {
  const tokens = []
  let buffer = ''
  for (const ch of text) {
    if (ch === ' ') {
      if (buffer.length > 0) {
        tokens.push({ text: buffer, spaceAfter: true })
        buffer = ''
      } else if (tokens.length > 0) {
        tokens[tokens.length - 1].spaceAfter = true
      }
      continue
    }
    if (CJK_CHAR_RE.test(ch)) {
      if (buffer.length > 0) {
        tokens.push({ text: buffer, spaceAfter: false })
        buffer = ''
      }
      tokens.push({ text: ch, spaceAfter: false })
      continue
    }
    buffer += ch
    if (ch === '/' || ch === '·' || ch === '→') {
      tokens.push({ text: buffer, spaceAfter: false })
      buffer = ''
    }
  }
  if (buffer.length > 0) {
    tokens.push({ text: buffer, spaceAfter: false })
  }
  return tokens
}

function wrapText(text, maxWidth, fontSize, isMono = false, isBold = false) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  const tokens = tokenizeForWrap(trimmed)
  const lines = []
  let line = ''
  let pendingSpace = false

  for (const token of tokens) {
    const sep = line.length > 0 && pendingSpace ? ' ' : ''
    const candidate = `${line}${sep}${token.text}`
    if (measureTextWidth(candidate, fontSize, isMono, isBold) <= maxWidth) {
      line = candidate
      pendingSpace = token.spaceAfter
      continue
    }
    if (line.length > 0) {
      lines.push(line)
      line = ''
      pendingSpace = false
    }
    if (measureTextWidth(token.text, fontSize, isMono, isBold) <= maxWidth) {
      line = token.text
      pendingSpace = token.spaceAfter
    } else {
      const broken = splitLongToken(token.text, maxWidth, fontSize, isMono, isBold)
      for (let i = 0; i < broken.length - 1; i += 1) {
        lines.push(broken[i])
      }
      line = broken[broken.length - 1]
      pendingSpace = token.spaceAfter
    }
  }

  if (line.length > 0) lines.push(line)
  return lines
}

function layoutNodeText(node, lang) {
  const innerWidth = node.w - NODE_PAD_LEFT - NODE_PAD_RIGHT
  const badgeText = node.badge ? node.badge[lang] : ''
  const badgeW =
    badgeText.length > 0
      ? Math.min(innerWidth, Math.ceil(measureTextWidth(badgeText, 9.8, false, true) + 16))
      : 0
  const titleLines = wrapText(node.title[lang], innerWidth, 12.5, false, true)
  const subtitleLines = node.subtitle
    ? wrapText(node.subtitle[lang], innerWidth, 10.75, false, false)
    : []
  const codeInnerWidth = innerWidth - 12
  const codeLines = node.code ? wrapText(node.code, codeInnerWidth, 9.75, true, false) : []

  let cursorY = NODE_PAD_Y
  const badgeY = cursorY
  if (badgeText.length > 0) cursorY += 18 + 6

  const titleStartY = cursorY
  cursorY += titleLines.length * 16.5
  if (subtitleLines.length > 0) cursorY += 4

  const subtitleStartY = cursorY
  cursorY += subtitleLines.length * 14.5
  if (codeLines.length > 0) cursorY += 6

  const codeBoxY = cursorY
  const codeBoxH = codeLines.length > 0 ? codeLines.length * 13 + 7 : 0

  return {
    innerWidth,
    badgeText,
    badgeW,
    badgeY,
    titleLines,
    titleStartY,
    subtitleLines,
    subtitleStartY,
    codeLines,
    codeBoxY,
    codeBoxH
  }
}

function anchorPoint(node, side, ratio = 0.5) {
  const t = isFiniteNumber(ratio) ? ratio : 0.5
  if (side === 'top') return [node.x + node.w * t, node.y]
  if (side === 'bottom') return [node.x + node.w * t, node.y + node.h]
  if (side === 'left') return [node.x, node.y + node.h * t]
  return [node.x + node.w, node.y + node.h * t]
}

function buildEdgePoints(edge, fromNode, toNode) {
  const start = anchorPoint(fromNode, edge.fromSide, edge.fromOffset)
  const end = anchorPoint(toNode, edge.toSide, edge.toOffset)

  if (Array.isArray(edge.waypoints) && edge.waypoints.length > 0) {
    return [start, ...edge.waypoints, end]
  }

  const [sx, sy] = start
  const [ex, ey] = end
  const alignedX = Math.abs(sx - ex) <= 2
  const alignedY = Math.abs(sy - ey) <= 2

  if (
    (edge.fromSide === 'bottom' && edge.toSide === 'top') ||
    (edge.fromSide === 'top' && edge.toSide === 'bottom')
  ) {
    if (alignedX) return [start, end]
    const midY = Math.round((sy + ey) / 2)
    return [start, [sx, midY], [ex, midY], end]
  }

  if (
    (edge.fromSide === 'right' && edge.toSide === 'left') ||
    (edge.fromSide === 'left' && edge.toSide === 'right')
  ) {
    if (alignedY) return [start, end]
    const midX = Math.round((sx + ex) / 2)
    return [start, [midX, sy], [midX, ey], end]
  }

  if (edge.fromSide === 'bottom' || edge.fromSide === 'top') {
    return [start, [sx, ey], end]
  }
  return [start, [ex, sy], end]
}

function dedupePoints(points) {
  const result = []
  for (const pt of points) {
    const prev = result[result.length - 1]
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.5) {
      result.push(pt)
    }
  }
  return result
}

function pointsToRoundedPath(rawPoints, radius = CORNER_RADIUS) {
  const points = dedupePoints(rawPoints)
  if (points.length < 2) return ''
  if (points.length === 2) {
    return `M ${points[0][0]} ${points[0][1]} L ${points[1][0]} ${points[1][1]}`
  }

  let path = `M ${points[0][0]} ${points[0][1]}`
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]
    const curr = points[i]
    const next = points[i + 1]
    const v1x = curr[0] - prev[0]
    const v1y = curr[1] - prev[1]
    const v2x = next[0] - curr[0]
    const v2y = next[1] - curr[1]
    const len1 = Math.hypot(v1x, v1y)
    const len2 = Math.hypot(v2x, v2y)
    if (len1 < 0.5 || len2 < 0.5) {
      path += ` L ${curr[0]} ${curr[1]}`
      continue
    }
    const r = Math.min(radius, len1 / 2, len2 / 2)
    const p1x = +(curr[0] - (v1x / len1) * r).toFixed(2)
    const p1y = +(curr[1] - (v1y / len1) * r).toFixed(2)
    const p2x = +(curr[0] + (v2x / len2) * r).toFixed(2)
    const p2y = +(curr[1] + (v2y / len2) * r).toFixed(2)
    path += ` L ${p1x} ${p1y} Q ${curr[0]} ${curr[1]} ${p2x} ${p2y}`
  }

  const last = points[points.length - 1]
  path += ` L ${last[0]} ${last[1]}`
  return path
}

function computeEdgeLabelRect(edge, points, lang) {
  if (!edge.label) return null
  const text = edge.label[lang]
  const textWidth = measureTextWidth(text, 10, false, true)
  const w = Math.ceil(textWidth + 16)
  const h = 20

  let cx = 0
  let cy = 0
  if (Array.isArray(edge.labelPos) && edge.labelPos.length === 2) {
    cx = edge.labelPos[0]
    cy = edge.labelPos[1]
  } else {
    let bestLen = -1
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i]
      const b = points[i + 1]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (len > bestLen) {
        bestLen = len
        cx = (a[0] + b[0]) / 2
        cy = (a[1] + b[1]) / 2
      }
    }
  }

  return {
    text,
    cx: Math.round(cx),
    cy: Math.round(cy),
    x: Math.round(cx - w / 2),
    y: Math.round(cy - h / 2),
    w,
    h
  }
}

function resolveCanvasHeight(spec) {
  if (isPlainRecord(spec.canvas) && isFiniteNumber(spec.canvas.height)) {
    return spec.canvas.height
  }
  const padding =
    isPlainRecord(spec.canvas) && isFiniteNumber(spec.canvas.padding) ? spec.canvas.padding : 36
  let maxBottom = HEADER_HEIGHT + 120
  for (const group of spec.groups ?? []) {
    if (isFiniteNumber(group.y) && isFiniteNumber(group.h)) {
      maxBottom = Math.max(maxBottom, group.y + group.h)
    }
  }
  for (const node of spec.nodes ?? []) {
    if (isFiniteNumber(node.y) && isFiniteNumber(node.h)) {
      maxBottom = Math.max(maxBottom, node.y + node.h)
    }
  }
  return maxBottom + padding + FOOTER_HEIGHT
}

function validateSpec(spec, fileName) {
  const errors = []
  const prefix = `[${spec?.id ?? fileName}]`

  if (!isPlainRecord(spec)) {
    return [`${prefix} Spec must be a JSON object.`]
  }
  if (!isNonEmptyString(spec.id)) errors.push(`${prefix} Missing valid id.`)
  if (!VALID_DIAGRAM_TYPES.has(spec.diagramType)) {
    errors.push(`${prefix} Invalid diagramType: ${String(spec.diagramType)}`)
  }
  if (!isLocalizedText(spec.title)) errors.push(`${prefix} Missing bilingual title.`)
  if (!isLocalizedText(spec.subtitle)) errors.push(`${prefix} Missing bilingual subtitle.`)
  if (!VALID_DIRECTIONS.has(spec.direction)) {
    errors.push(`${prefix} Invalid direction: ${String(spec.direction)}`)
  }
  if (
    !isPlainRecord(spec.canvas) ||
    !isFiniteNumber(spec.canvas.width) ||
    !isFiniteNumber(spec.canvas.padding)
  ) {
    errors.push(`${prefix} Invalid canvas dimensions.`)
  }
  if (!Array.isArray(spec.legend) || spec.legend.length === 0) {
    errors.push(`${prefix} Spec must include a non-empty legend array.`)
  }
  if (!Array.isArray(spec.groups)) errors.push(`${prefix} Missing groups array.`)
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    errors.push(`${prefix} Missing non-empty nodes array.`)
  }
  if (!Array.isArray(spec.edges)) errors.push(`${prefix} Missing edges array.`)
  if (errors.length > 0) return errors

  const nodeIds = new Set()
  for (const node of spec.nodes) {
    if (!isNonEmptyString(node.id)) {
      errors.push(`${prefix} Node missing id.`)
      continue
    }
    if (nodeIds.has(node.id)) {
      errors.push(`${prefix} Duplicate node id: ${node.id}`)
      continue
    }
    nodeIds.add(node.id)
    if (!VALID_ROLES.has(node.role)) {
      errors.push(`${prefix} Node ${node.id} invalid role: ${String(node.role)}`)
    }
    if (!VALID_TONES.has(node.tone)) {
      errors.push(`${prefix} Node ${node.id} invalid tone: ${String(node.tone)}`)
    }
    if (!isLocalizedText(node.title)) {
      errors.push(`${prefix} Node ${node.id} missing bilingual title.`)
    }
    if (!Array.isArray(node.sources) || node.sources.length === 0) {
      errors.push(`${prefix} Node ${node.id} missing verified sources.`)
    } else {
      for (const sourcePath of node.sources) {
        if (!isNonEmptyString(sourcePath) || !existsSync(resolve(ROOT_DIR, sourcePath))) {
          errors.push(`${prefix} Node ${node.id} cites missing source: ${String(sourcePath)}`)
        }
      }
    }
    if (!Array.isArray(node.symbols) || node.symbols.length === 0) {
      errors.push(`${prefix} Node ${node.id} missing symbols.`)
    }
    if (
      !isPlainRecord(node.invariants) ||
      !Array.isArray(node.invariants.en) ||
      !Array.isArray(node.invariants.zh)
    ) {
      errors.push(`${prefix} Node ${node.id} missing bilingual invariants.`)
    }
  }

  for (const edge of spec.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      errors.push(`${prefix} Edge ${String(edge.id)} references missing endpoint.`)
    }
    if (!VALID_SIDES.has(edge.fromSide) || !VALID_SIDES.has(edge.toSide)) {
      errors.push(`${prefix} Edge ${String(edge.id)} invalid anchor side.`)
    }
    if (!VALID_EDGE_STYLES.has(edge.style)) {
      errors.push(`${prefix} Edge ${String(edge.id)} invalid style: ${String(edge.style)}`)
    }
    if (!VALID_TONES.has(edge.tone)) {
      errors.push(`${prefix} Edge ${String(edge.id)} invalid tone: ${String(edge.tone)}`)
    }
  }

  return errors
}

function compileDiagram(spec, index) {
  const height = resolveCanvasHeight(spec)
  const uniqueSources = new Set()
  const nodeMap = new Map()

  for (const node of spec.nodes) {
    nodeMap.set(node.id, node)
    for (const src of node.sources) uniqueSources.add(src)
  }

  const num = spec.id.slice(0, 2)
  const eyebrowBase = DIAGRAM_EYEBROW[spec.diagramType] ?? {
    en: spec.diagramType.toUpperCase(),
    zh: spec.diagramType.toUpperCase()
  }
  const eyebrowText = {
    en: `${eyebrowBase.en} · ${num}`,
    zh: `${eyebrowBase.zh} · ${num}`
  }
  const eyebrowW = {
    en: Math.ceil(measureTextWidth(eyebrowText.en, 10, false, true) + 20),
    zh: Math.ceil(measureTextWidth(eyebrowText.zh, 10, false, true) + 20)
  }

  const legend = spec.legend.map((item) => {
    const tone = item.tone ?? ROLE_DEFAULT_TONE[item.role] ?? 'slate'
    return {
      role: item.role,
      tone,
      label: item.label,
      width: {
        en: Math.ceil(measureTextWidth(item.label.en, 10.5, false, false) + 28),
        zh: Math.ceil(measureTextWidth(item.label.zh, 10.5, false, false) + 28)
      }
    }
  })

  const groups = spec.groups.map((group) => ({
    id: group.id,
    label: group.label,
    badge: group.badge ?? null,
    badgeW: {
      en: group.badge ? Math.ceil(measureTextWidth(group.badge.en, 10, false, true) + 18) : 0,
      zh: group.badge ? Math.ceil(measureTextWidth(group.badge.zh, 10, false, true) + 18) : 0
    },
    tone: group.tone,
    x: group.x,
    y: group.y,
    w: group.w,
    h: group.h,
    dashed: Boolean(group.dashed)
  }))

  const nodes = spec.nodes.map((node) => ({
    id: node.id,
    group: node.group ?? null,
    role: node.role,
    tone: node.tone,
    badge: node.badge ?? null,
    title: node.title,
    subtitle: node.subtitle ?? null,
    code: node.code ?? null,
    sources: node.sources,
    symbols: node.symbols,
    invariants: node.invariants,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h,
    layout: {
      en: layoutNodeText(node, 'en'),
      zh: layoutNodeText(node, 'zh')
    }
  }))

  const edges = spec.edges.map((edge) => {
    const fromNode = nodeMap.get(edge.from)
    const toNode = nodeMap.get(edge.to)
    const points = buildEdgePoints(edge, fromNode, toNode)
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      style: edge.style,
      tone: edge.tone,
      label: edge.label ?? null,
      d: pointsToRoundedPath(points),
      labelRect: {
        en: computeEdgeLabelRect(edge, points, 'en'),
        zh: computeEdgeLabelRect(edge, points, 'zh')
      }
    }
  })

  return {
    id: spec.id,
    index: index + 1,
    num,
    diagramType: spec.diagramType,
    tabLabel: TAB_LABELS[spec.id] ?? spec.title,
    title: spec.title,
    subtitle: spec.subtitle,
    direction: spec.direction,
    canvas: {
      width: spec.canvas.width,
      height,
      padding: spec.canvas.padding
    },
    stats: {
      nodes: spec.nodes.length,
      edges: spec.edges.length,
      groups: spec.groups.length,
      sources: uniqueSources.size
    },
    header: {
      eyebrowText,
      eyebrowW
    },
    legend,
    groups,
    nodes,
    edges
  }
}

function buildThemeCssBlocks() {
  const blocks = []
  for (const theme of Object.values(THEME_TOKENS)) {
    const scheme = theme.id === 'paper' ? 'light' : 'dark'
    const vars = [
      `  color-scheme: ${scheme};`,
      ...Object.entries(theme.chrome).map(([key, val]) => `  ${key}: ${val};`),
      ...Object.entries(theme.diagram).map(([key, val]) => `  ${key}: ${val};`)
    ].join('\n')
    const selector =
      theme.id === 'paper' ? ':root,\n:root[data-theme="paper"]' : `:root[data-theme="${theme.id}"]`
    blocks.push(`${selector} {\n${vars}\n}`)
  }
  return blocks.join('\n\n')
}

function buildStylesheet() {
  return `${buildThemeCssBlocks()}

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--chrome-bg);
  color: var(--chrome-text);
  font-family: Inter, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
}

button,
input {
  font: inherit;
  color: inherit;
}

button:focus-visible,
input:focus-visible,
a:focus-visible,
.svg-node:focus-visible,
.svg-legend-item:focus-visible {
  outline: 2px solid var(--chrome-accent);
  outline-offset: 2px;
}

.app-shell {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
}

/* Top Navigation */
.top-header {
  flex-shrink: 0;
  background: var(--chrome-surface);
  border-bottom: 1px solid var(--chrome-border);
  z-index: 20;
}

.top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 16px;
  border-bottom: 1px solid var(--chrome-border);
  min-height: 50px;
}

.brand-group {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--chrome-accent-soft);
  border: 1px solid var(--chrome-border-strong);
  color: var(--chrome-accent);
  flex-shrink: 0;
}

.brand-meta {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.brand-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.015em;
  white-space: nowrap;
}

.docs-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--chrome-text-secondary);
  background: var(--chrome-bg);
  border: 1px solid var(--chrome-border);
  text-decoration: none;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.docs-link:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
  border-color: var(--chrome-border-strong);
}

.controls-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* Search Box */
.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border);
  border-radius: 8px;
  padding: 0 6px 0 9px;
  height: 32px;
  width: 264px;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.search-wrap:focus-within {
  border-color: var(--chrome-accent);
  box-shadow: 0 0 0 2px var(--chrome-accent-soft);
}

.search-icon {
  color: var(--chrome-text-muted);
  flex-shrink: 0;
  margin-right: 6px;
}

.search-input {
  border: none;
  background: transparent;
  outline: none;
  width: 100%;
  min-width: 0;
  font-size: 12px;
  color: var(--chrome-text);
}

.search-input::placeholder {
  color: var(--chrome-text-muted);
}

.search-meta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.search-count {
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--chrome-accent-soft);
  color: var(--chrome-accent-fg);
  white-space: nowrap;
}

.search-count.is-empty {
  background: var(--tone-rose-badge-bg);
  color: var(--tone-rose-badge-fg);
}

.search-step-btn,
.search-clear-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--chrome-text-secondary);
  cursor: pointer;
  padding: 0;
}

.search-step-btn:hover,
.search-clear-btn:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

.kbd-hint {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  font-weight: 600;
  color: var(--chrome-text-muted);
  background: var(--kbd-bg);
  border: 1px solid var(--kbd-border);
}

/* Segmented Controls */
.segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  background: var(--chrome-bg);
  border: 1px solid var(--chrome-border);
  gap: 2px;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--chrome-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.seg-btn:hover {
  color: var(--chrome-text);
  background: var(--chrome-hover);
}

.seg-btn[aria-pressed="true"] {
  background: var(--chrome-elevated);
  color: var(--chrome-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.theme-swatch {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1.5px solid var(--chrome-border-strong);
  display: inline-block;
  flex-shrink: 0;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  color: var(--chrome-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.icon-btn:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
  border-color: var(--chrome-border-strong);
}

.icon-btn[aria-pressed="true"] {
  background: var(--chrome-accent-soft);
  color: var(--chrome-accent-fg);
  border-color: var(--chrome-accent);
}

/* View Tabs Bar */
.tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 16px;
  min-height: 42px;
}

.tabs-list {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.tabs-list::-webkit-scrollbar {
  display: none;
}

.view-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 11px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--chrome-text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.view-tab:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

.view-tab[aria-selected="true"] {
  background: var(--chrome-accent-soft);
  color: var(--chrome-accent-fg);
  border-color: var(--chrome-accent);
}

.tab-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 4px;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  font-weight: 700;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border);
  color: var(--chrome-text-muted);
}

.view-tab[aria-selected="true"] .tab-key {
  background: var(--chrome-accent);
  border-color: var(--chrome-accent);
  color: var(--chrome-accent-on-solid);
}

:root.is-theme-switching .docs-link,
:root.is-theme-switching .search-wrap,
:root.is-theme-switching .seg-btn,
:root.is-theme-switching .icon-btn,
:root.is-theme-switching .view-tab,
:root.is-theme-switching .tool-btn,
:root.is-theme-switching .legend-btn,
:root.is-theme-switching .neighbor-btn,
:root.is-theme-switching .symbol-chip {
  transition: none;
}

.tabs-stats {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--chrome-text-muted);
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

/* Workspace Layout */
.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
  overflow: hidden;
}

/* Center Stage Canvas */
.canvas-stage {
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
  overflow: hidden;
  background: var(--canvas-stage);
  cursor: grab;
  user-select: none;
  touch-action: none;
}

.canvas-stage.is-panning {
  cursor: grabbing;
}

.canvas-transform {
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  will-change: transform;
}

.canvas-transform.is-animating {
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}

.diagram-frame {
  border-radius: 14px;
  overflow: hidden;
  border: 1px solid var(--chrome-border);
  box-shadow: var(--chrome-shadow);
  background: var(--bg-canvas);
}

.diagram-svg {
  display: block;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
}

.diagram-svg .title {
  font-size: 19px;
  font-weight: 700;
  fill: var(--ink-primary);
  letter-spacing: -0.015em;
}

.diagram-svg .subtitle {
  font-size: 12px;
  font-weight: 400;
  fill: var(--ink-secondary);
}

.diagram-svg .eyebrow {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
}

.diagram-svg .legend-label {
  font-size: 10.5px;
  font-weight: 500;
  fill: var(--ink-secondary);
}

.diagram-svg .group-badge {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.diagram-svg .group-label {
  font-size: 12px;
  font-weight: 600;
  fill: var(--ink-primary);
  paint-order: stroke;
  stroke: var(--bg-canvas);
  stroke-width: 5px;
  stroke-linejoin: round;
}

.diagram-svg .node-badge {
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.diagram-svg .node-title {
  font-size: 12.5px;
  font-weight: 700;
  fill: var(--ink-primary);
}

.diagram-svg .node-subtitle {
  font-size: 10.75px;
  font-weight: 400;
  fill: var(--ink-secondary);
}

.diagram-svg .node-code {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9.75px;
  font-weight: 500;
  fill: var(--ink-primary);
}

.diagram-svg .edge-label {
  font-size: 10px;
  font-weight: 600;
}

.diagram-svg .footer-text {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  fill: var(--ink-muted);
}

/* Interactive SVG States */
.svg-grid-dots {
  opacity: 1;
}

.svg-grid-blueprint {
  opacity: 0;
}

:root[data-theme="blueprint"] .svg-grid-dots {
  opacity: 0;
}

:root[data-theme="blueprint"] .svg-grid-blueprint {
  opacity: 1;
}

.svg-legend-item {
  cursor: pointer;
  transition: opacity 0.16s ease;
}

.svg-legend-item:hover .svg-legend-pill {
  stroke-width: 1.75;
}

.svg-legend-item.is-active .svg-legend-pill {
  stroke-width: 2.2;
}

.svg-group-box,
.svg-group-header {
  transition: opacity 0.18s ease;
}

.svg-node {
  cursor: pointer;
  transition: opacity 0.18s ease;
}

.svg-node .node-card {
  transition: stroke-width 0.15s ease, stroke 0.15s ease, filter 0.15s ease;
}

.svg-node:hover .node-card {
  stroke-width: 2.3;
}

.svg-node .node-ring {
  fill: none;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.16s ease;
}

.svg-node[data-state="selected"] .node-ring {
  opacity: 1;
  stroke: var(--trace-selected);
  stroke-width: 3;
}

.svg-node[data-state="selected"] .node-card {
  stroke: var(--trace-selected);
  stroke-width: 2.2;
}

.svg-node[data-state="upstream"] .node-ring {
  opacity: 0.95;
  stroke: var(--trace-upstream);
  stroke-width: 2.4;
}

.svg-node[data-state="downstream"] .node-ring {
  opacity: 0.95;
  stroke: var(--trace-downstream);
  stroke-width: 2.4;
}

.svg-node[data-state="both"] .node-ring {
  opacity: 0.95;
  stroke: var(--trace-both);
  stroke-width: 2.5;
  stroke-dasharray: 6 3;
}

.svg-node[data-state="legend-match"] .node-ring {
  opacity: 0.85;
  stroke: var(--chrome-accent);
  stroke-width: 2.2;
}

.svg-node[data-search="match"] .node-ring {
  opacity: 1;
  stroke: var(--search-match);
  stroke-width: 2.8;
}

.svg-node[data-search="active-match"] .node-ring {
  opacity: 1;
  stroke: var(--search-match);
  stroke-width: 3.5;
}

.svg-node.is-dimmed,
.svg-edge.is-dimmed,
.svg-edge-label.is-dimmed {
  opacity: 0.22;
}

.svg-edge {
  transition: opacity 0.18s ease;
}

.svg-edge-label {
  transition: opacity 0.18s ease;
}

.svg-edge .edge-path {
  transition: stroke 0.16s ease, stroke-width 0.16s ease;
}

.svg-edge[data-state="upstream"] .edge-path {
  stroke: var(--trace-upstream);
  stroke-width: 2.75;
}

.svg-edge[data-state="downstream"] .edge-path {
  stroke: var(--trace-downstream);
  stroke-width: 2.75;
}

.svg-edge[data-state="both"] .edge-path {
  stroke: var(--trace-both);
  stroke-width: 2.85;
}

:root[data-theme="signal"] .svg-edge[data-state="upstream"] .edge-path,
:root[data-theme="signal"] .svg-edge[data-state="downstream"] .edge-path,
:root[data-theme="signal"] .svg-edge[data-state="both"] .edge-path {
  filter: drop-shadow(0 0 5px currentColor);
}

/* Signal Flow Animation */
@keyframes signal-flow-dash {
  from {
    stroke-dashoffset: 52;
  }
  to {
    stroke-dashoffset: 0;
  }
}

.edge-flow {
  fill: none;
  stroke-width: 2.6;
  stroke-linecap: round;
  stroke-dasharray: 8 18;
  opacity: 0;
  pointer-events: none;
}

.diagram-svg[data-flow="on"] .svg-edge:not(.is-dimmed) .edge-flow {
  opacity: 0.88;
  animation: signal-flow-dash 1.25s linear infinite;
}

.diagram-svg[data-flow="on"] .svg-edge[data-state="upstream"] .edge-flow {
  stroke: var(--trace-upstream);
  stroke-width: 3.1;
}

.diagram-svg[data-flow="on"] .svg-edge[data-state="downstream"] .edge-flow {
  stroke: var(--trace-downstream);
  stroke-width: 3.1;
}

.diagram-svg[data-flow="on"] .svg-edge[data-state="both"] .edge-flow {
  stroke: var(--trace-both);
  stroke-width: 3.1;
}

/* Floating Trace / Filter HUD */
.canvas-hud {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
  max-width: calc(100% - 32px);
  pointer-events: none;
}

.hud-pill {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border-radius: 999px;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border-strong);
  box-shadow: var(--chrome-shadow);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--chrome-text);
}

.hud-count {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.hud-count.is-up {
  background: color-mix(in srgb, var(--trace-upstream) 16%, transparent);
  color: var(--trace-upstream);
}

.hud-count.is-down {
  background: color-mix(in srgb, var(--trace-downstream) 16%, transparent);
  color: var(--trace-downstream);
}

.hud-action {
  border: none;
  background: var(--chrome-bg);
  color: var(--chrome-text-secondary);
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.hud-action:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

/* Bottom-Left Canvas Toolbar */
.canvas-toolbar {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px;
  border-radius: 10px;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border-strong);
  box-shadow: var(--chrome-shadow);
  max-width: calc(100% - 28px);
  flex-wrap: wrap;
}

.tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--chrome-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.13s ease, color 0.13s ease, border-color 0.13s ease;
}

.tool-btn:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

.tool-btn[aria-pressed="true"] {
  background: var(--chrome-accent-soft);
  color: var(--chrome-accent-fg);
  border-color: var(--chrome-accent);
}

.tool-zoom-readout {
  min-width: 48px;
  text-align: center;
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.tool-divider {
  width: 1px;
  height: 18px;
  background: var(--chrome-border);
  margin: 0 2px;
}

/* Right-Hand Archify Inspector Drawer */
.inspector {
  width: 384px;
  flex-shrink: 0;
  background: var(--chrome-surface);
  border-left: 1px solid var(--chrome-border);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  transition: width 0.2s ease, opacity 0.2s ease;
  z-index: 15;
}

.inspector.is-collapsed {
  width: 0;
  border-left: none;
  opacity: 0;
  pointer-events: none;
}

.inspector-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.inspector-backdrop {
  display: none;
}

.ins-eyebrow-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ins-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.ins-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  color: var(--chrome-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.ins-back-btn:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

.ins-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.32;
  letter-spacing: -0.015em;
  color: var(--chrome-text);
}

.ins-subtitle {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.52;
  color: var(--chrome-text-secondary);
}

.ins-code-block {
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--bg-code);
  border: 1px solid var(--chrome-border);
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: var(--chrome-text);
  word-break: break-word;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.stat-card {
  padding: 10px 8px;
  border-radius: 9px;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border);
  text-align: center;
}

.stat-value {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}

.stat-label {
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--chrome-text-muted);
}

.ins-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ins-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ins-section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--chrome-text-muted);
}

.legend-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.legend-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  color: var(--chrome-text);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.13s ease, border-color 0.13s ease;
}

.legend-btn:hover {
  background: var(--chrome-hover);
  border-color: var(--chrome-border-strong);
}

.legend-btn[aria-pressed="true"] {
  border-color: var(--chrome-accent);
  background: var(--chrome-accent-soft);
}

.legend-btn-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.legend-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}

.legend-count {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: var(--chrome-text-muted);
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--chrome-bg);
}

.group-chip-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.group-jump-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  color: var(--chrome-text);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.group-jump-btn:hover {
  background: var(--chrome-hover);
  border-color: var(--chrome-border-strong);
}

.group-jump-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
}

.group-jump-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Trace Summary & Neighbors */
.trace-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 9px;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-border);
}

.trace-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.neighbor-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.neighbor-btn {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.13s ease, background-color 0.13s ease;
}

.neighbor-btn:hover {
  background: var(--chrome-hover);
  border-color: var(--chrome-border-strong);
}

.neighbor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.neighbor-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--chrome-text);
}

.neighbor-edge-tag {
  display: inline-flex;
  align-items: center;
  font-size: 10.5px;
  color: var(--chrome-text-secondary);
}

.transitive-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.mini-node-chip {
  padding: 3px 7px;
  border-radius: 6px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-bg);
  color: var(--chrome-text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.mini-node-chip:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

/* Copyable Symbol Chips & Source Files */
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.symbol-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--chrome-border);
  background: var(--bg-code);
  color: var(--chrome-text);
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  cursor: pointer;
  transition: border-color 0.13s ease, background-color 0.13s ease;
}

.symbol-chip:hover {
  border-color: var(--chrome-accent);
  background: var(--chrome-accent-soft);
}

.source-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.source-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
}

.source-path {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: var(--chrome-text);
  overflow-wrap: anywhere;
}

.copy-mini-btn {
  flex-shrink: 0;
  padding: 3px 7px;
  border-radius: 5px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-bg);
  color: var(--chrome-text-secondary);
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}

.copy-mini-btn:hover {
  background: var(--chrome-hover);
  color: var(--chrome-text);
}

/* Invariants */
.invariant-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.invariant-item {
  position: relative;
  padding: 8px 10px 8px 14px;
  border-radius: 8px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  font-size: 12px;
  line-height: 1.5;
  color: var(--chrome-text);
}

.invariant-item::before {
  content: "";
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--chrome-accent);
}

/* Shortcuts Card */
.shortcut-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.shortcut-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--chrome-border);
  background: var(--chrome-elevated);
  font-size: 11px;
  color: var(--chrome-text-secondary);
}

.empty-note {
  font-size: 11.5px;
  color: var(--chrome-text-muted);
  margin: 0;
}

/* Toast */
.toast {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 60;
  padding: 8px 13px;
  border-radius: 8px;
  background: var(--chrome-elevated);
  border: 1px solid var(--chrome-accent);
  color: var(--chrome-text);
  box-shadow: var(--chrome-shadow);
  font-size: 12px;
  font-weight: 600;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
  transition: opacity 0.16s ease, transform 0.16s ease;
}

.toast.is-visible {
  opacity: 1;
  transform: translateY(0);
}

/* Responsive Narrow Screens */
@media (max-width: 1120px) {
  .search-wrap {
    width: 196px;
  }
  .theme-label-text {
    display: none;
  }
}

@media (max-width: 960px) {
  .top-bar {
    flex-wrap: wrap;
    padding: 8px 12px;
  }
  .tabs-bar {
    padding: 6px 12px;
  }
  .tabs-stats {
    display: none;
  }
  .controls-group {
    width: 100%;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .search-wrap {
    flex: 1;
    min-width: 160px;
  }
  .inspector {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(368px, 90vw);
    box-shadow: var(--chrome-shadow);
  }
  .inspector.is-collapsed {
    transform: translateX(100%);
    width: min(368px, 90vw);
  }
  .inspector-backdrop.is-open {
    display: block;
    position: absolute;
    inset: 0;
    background: rgba(2, 6, 23, 0.35);
    z-index: 14;
  }
}

@media (prefers-reduced-motion: reduce) {
  .canvas-transform.is-animating,
  .inspector,
  .toast {
    transition: none;
  }
  .diagram-svg[data-flow="on"] .svg-edge:not(.is-dimmed) .edge-flow {
    animation-duration: 3.2s;
  }
}`
}

function buildClientScript() {
  return `(() => {
  'use strict'

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const DATA = JSON.parse(document.getElementById('harness-explorer-data').textContent)
  const DIAGRAMS = DATA.diagrams
  const THEMES = DATA.themes
  const FOOTER_COPY = DATA.footerCopy
  const TONES = ['slate', 'indigo', 'teal', 'emerald', 'amber', 'rose', 'violet']
  const HEADER_HEIGHT = 112
  const FOOTER_HEIGHT = 34
  const NODE_PAD_LEFT = 14

  const UI_COPY = {
    en: {
      pageTitle: 'Mico Harness Architecture Explorer',
      brandTitle: 'Mico Harness Explorer',
      docsLabel: 'Architecture Doc',
      docsHref: '../harness-architecture.md',
      searchPlaceholder: 'Search nodes, symbols, paths…',
      inspectorBtn: 'Inspector',
      traceBtn: 'Trace',
      flowBtn: 'Flow',
      fitBtn: 'Fit',
      exportSvg: 'SVG',
      exportPng: 'PNG',
      overviewBack: 'Overview',
      nodesStat: 'Components',
      edgesStat: 'Connections',
      sourcesStat: 'Sources',
      legendHeading: 'Layers & Roles (Click to Filter)',
      groupsHeading: 'Zones & Groups (Click to Focus)',
      shortcutsHeading: 'Keyboard Shortcuts',
      shortcuts: [
        ['1–5', 'Switch diagram'],
        ['/', 'Search nodes'],
        ['T', 'Toggle path trace'],
        ['F', 'Toggle signal flow'],
        ['0', 'Fit canvas'],
        ['Esc', 'Clear focus']
      ],
      upstreamLabel: 'Upstream',
      downstreamLabel: 'Downstream',
      traceOn: 'Trace ON',
      traceOff: 'Trace OFF',
      directUpHeading: 'Upstream (Incoming)',
      directDownHeading: 'Downstream (Outgoing)',
      transitiveUpHeading: 'Transitive Ancestors',
      transitiveDownHeading: 'Transitive Descendants',
      symbolsHeading: 'Exported Symbols & APIs',
      sourcesHeading: 'Verified Source Files',
      invariantsHeading: 'Architectural Invariants',
      noIncoming: 'Entry node — no incoming edges in this view.',
      noOutgoing: 'Terminal node — no outgoing edges in this view.',
      copyBtn: 'Copy',
      copiedToast: (v) => 'Copied: ' + v,
      exportedToast: (v) => 'Exported ' + v,
      exportFailedToast: 'Export failed in this browser context.',
      clearBtn: 'Clear',
      filterPrefix: 'Filter',
      searchOtherPrefix: 'Matches in other views:',
      tabStats: (n, e) => n + ' nodes · ' + e + ' edges',
      zoomResetTitle: 'Reset zoom to 100%',
      unlabeledEdge: 'connects'
    },
    zh: {
      pageTitle: 'Mico Harness 交互式架构浏览器',
      brandTitle: 'Mico Harness 架构浏览器',
      docsLabel: '架构文档',
      docsHref: '../harness-architecture.zh-CN.md',
      searchPlaceholder: '搜索组件、符号或源码路径…',
      inspectorBtn: '检查器',
      traceBtn: '追踪',
      flowBtn: '流光',
      fitBtn: '适配',
      exportSvg: 'SVG',
      exportPng: 'PNG',
      overviewBack: '返回总览',
      nodesStat: '组件数',
      edgesStat: '连线数',
      sourcesStat: '已校验源码',
      legendHeading: '分层与角色图例（点击筛选）',
      groupsHeading: '区域分组（点击定位）',
      shortcutsHeading: '快捷键指南',
      shortcuts: [
        ['1–5', '切换视图'],
        ['/', '搜索节点'],
        ['T', '开关路径追踪'],
        ['F', '开关信号流光'],
        ['0', '自适应缩放'],
        ['Esc', '清除选中']
      ],
      upstreamLabel: '上游',
      downstreamLabel: '下游',
      traceOn: '路径追踪已开',
      traceOff: '路径追踪已关',
      directUpHeading: '直接上游（入边）',
      directDownHeading: '直接下游（出边）',
      transitiveUpHeading: '传递上游节点',
      transitiveDownHeading: '传递下游节点',
      symbolsHeading: '导出符号与 API',
      sourcesHeading: '已校验源码路径',
      invariantsHeading: '核心架构不变量',
      noIncoming: '当前视图中的入口节点（无上游入边）。',
      noOutgoing: '当前视图中的终点节点（无下游出边）。',
      copyBtn: '复制',
      copiedToast: (v) => '已复制：' + v,
      exportedToast: (v) => '已导出 ' + v,
      exportFailedToast: '当前浏览器环境不支持导出。',
      clearBtn: '清除',
      filterPrefix: '筛选',
      searchOtherPrefix: '其他视图中的匹配：',
      tabStats: (n, e) => n + ' 节点 · ' + e + ' 连线',
      zoomResetTitle: '重置缩放到 100%',
      unlabeledEdge: '连接'
    }
  }

  const els = {
    brandTitle: document.getElementById('brand-title'),
    docsLink: document.getElementById('docs-link'),
    searchInput: document.getElementById('search-input'),
    searchCount: document.getElementById('search-count'),
    searchPrev: document.getElementById('search-prev'),
    searchNext: document.getElementById('search-next'),
    searchClear: document.getElementById('search-clear'),
    searchKbd: document.getElementById('search-kbd'),
    themeGroup: document.getElementById('theme-group'),
    langEn: document.getElementById('lang-en'),
    langZh: document.getElementById('lang-zh'),
    inspectorToggle: document.getElementById('inspector-toggle'),
    tabsList: document.getElementById('tabs-list'),
    tabsStats: document.getElementById('tabs-stats'),
    canvasStage: document.getElementById('canvas-stage'),
    canvasTransform: document.getElementById('canvas-transform'),
    diagramFrame: document.getElementById('diagram-frame'),
    canvasHud: document.getElementById('canvas-hud'),
    zoomOut: document.getElementById('zoom-out'),
    zoomReset: document.getElementById('zoom-reset'),
    zoomIn: document.getElementById('zoom-in'),
    zoomFit: document.getElementById('zoom-fit'),
    traceToggle: document.getElementById('trace-toggle'),
    flowToggle: document.getElementById('flow-toggle'),
    exportSvgBtn: document.getElementById('export-svg'),
    exportPngBtn: document.getElementById('export-png'),
    inspector: document.getElementById('inspector'),
    inspectorScroll: document.getElementById('inspector-scroll'),
    inspectorBackdrop: document.getElementById('inspector-backdrop'),
    toast: document.getElementById('toast')
  }

  const state = {
    activeId: DIAGRAMS[0].id,
    lang: 'en',
    theme: 'paper',
    selectedNodeId: null,
    traceEnabled: true,
    flowEnabled: false,
    legendTone: null,
    searchQuery: '',
    searchMatches: [],
    searchIndex: -1,
    inspectorOpen: window.innerWidth > 960,
    view: { x: 0, y: 0, scale: 1, userAdjusted: false }
  }

  let toastTimer = null
  let currentSvgEl = null
  let dragState = null
  let suppressClickOnce = false

  function readStorage(key) {
    try {
      return window.localStorage.getItem(key)
    } catch {
      return null
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, value)
    } catch {
      // Ignore storage failures in restricted file:// contexts.
    }
  }

  function parseHash() {
    const raw = window.location.hash.replace(/^#/, '')
    const params = new URLSearchParams(raw)
    return {
      view: params.get('view'),
      lang: params.get('lang'),
      theme: params.get('theme'),
      node: params.get('node')
    }
  }

  function syncHash() {
    const params = new URLSearchParams()
    params.set('view', state.activeId)
    params.set('lang', state.lang)
    params.set('theme', state.theme)
    if (state.selectedNodeId) params.set('node', state.selectedNodeId)
    const nextHash = '#' + params.toString()
    try {
      window.history.replaceState(null, '', nextHash)
    } catch {
      // Ignore history errors on restricted origins.
    }
  }

  function getActiveDiagram() {
    return DIAGRAMS.find((d) => d.id === state.activeId) || DIAGRAMS[0]
  }

  function escapeXml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  function svgEl(tag, attrs, text) {
    const el = document.createElementNS(SVG_NS, tag)
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== null && v !== undefined) el.setAttribute(k, String(v))
      }
    }
    if (text !== undefined && text !== null) el.textContent = String(text)
    return el
  }

  function htmlEl(tag, className, text) {
    const el = document.createElement(tag)
    if (className) el.className = className
    if (text !== undefined && text !== null) el.textContent = String(text)
    return el
  }

  function showToast(message) {
    els.toast.textContent = message
    els.toast.classList.add('is-visible')
    if (toastTimer) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      els.toast.classList.remove('is-visible')
    }, 1900)
  }

  function copyText(value) {
    const finish = () => showToast(UI_COPY[state.lang].copiedToast(value))
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(finish).catch(() => fallbackCopy(value, finish))
      return
    }
    fallbackCopy(value, finish)
  }

  function fallbackCopy(value, onDone) {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      onDone()
    } catch {
      showToast(UI_COPY[state.lang].exportFailedToast)
    } finally {
      document.body.removeChild(ta)
    }
  }

  function buildAdjacency(diagram) {
    const incoming = new Map()
    const outgoing = new Map()
    const nodeById = new Map()
    for (const node of diagram.nodes) {
      nodeById.set(node.id, node)
      incoming.set(node.id, [])
      outgoing.set(node.id, [])
    }
    for (const edge of diagram.edges) {
      if (outgoing.has(edge.from)) outgoing.get(edge.from).push(edge)
      if (incoming.has(edge.to)) incoming.get(edge.to).push(edge)
    }
    return { incoming, outgoing, nodeById }
  }

  function computeTrace(diagram, rootId) {
    const { incoming, outgoing, nodeById } = buildAdjacency(diagram)
    const upstreamNodes = new Set()
    const downstreamNodes = new Set()
    const upstreamEdges = new Set()
    const downstreamEdges = new Set()

    const upQueue = [rootId]
    const upVisited = new Set([rootId])
    while (upQueue.length > 0) {
      const curr = upQueue.shift()
      for (const edge of incoming.get(curr) || []) {
        upstreamEdges.add(edge.id)
        if (!upVisited.has(edge.from)) {
          upVisited.add(edge.from)
          upstreamNodes.add(edge.from)
          upQueue.push(edge.from)
        }
      }
    }

    const downQueue = [rootId]
    const downVisited = new Set([rootId])
    while (downQueue.length > 0) {
      const curr = downQueue.shift()
      for (const edge of outgoing.get(curr) || []) {
        downstreamEdges.add(edge.id)
        if (!downVisited.has(edge.to)) {
          downVisited.add(edge.to)
          downstreamNodes.add(edge.to)
          downQueue.push(edge.to)
        }
      }
    }

    const directIncoming = incoming.get(rootId) || []
    const directOutgoing = outgoing.get(rootId) || []
    const directInIds = new Set(directIncoming.map((e) => e.from))
    const directOutIds = new Set(directOutgoing.map((e) => e.to))

    const transitiveUpstream = [...upstreamNodes].filter((id) => !directInIds.has(id))
    const transitiveDownstream = [...downstreamNodes].filter((id) => !directOutIds.has(id))

    return {
      nodeById,
      upstreamNodes,
      downstreamNodes,
      upstreamEdges,
      downstreamEdges,
      directIncoming,
      directOutgoing,
      transitiveUpstream,
      transitiveDownstream
    }
  }

  function matchesQuery(node, queryLower) {
    const haystack = [
      node.id,
      node.role,
      node.title.en,
      node.title.zh,
      node.subtitle ? node.subtitle.en : '',
      node.subtitle ? node.subtitle.zh : '',
      node.badge ? node.badge.en : '',
      node.badge ? node.badge.zh : '',
      node.code || '',
      ...node.symbols,
      ...node.sources,
      ...node.invariants.en,
      ...node.invariants.zh
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(queryLower)
  }

  function computeSearchMatches(diagram, query) {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return []
    return diagram.nodes.filter((n) => matchesQuery(n, trimmed)).map((n) => n.id)
  }

  function applyTransform(animate) {
    els.canvasTransform.classList.toggle('is-animating', Boolean(animate))
    els.canvasTransform.style.transform =
      'translate(' +
      state.view.x.toFixed(1) +
      'px, ' +
      state.view.y.toFixed(1) +
      'px) scale(' +
      state.view.scale.toFixed(4) +
      ')'
    els.zoomReset.textContent = Math.round(state.view.scale * 100) + '%'
  }

  function fitToView(animate) {
    const diagram = getActiveDiagram()
    const rect = els.canvasStage.getBoundingClientRect()
    if (rect.width < 10 || rect.height < 10) return
    const padX = 48
    const padTop = 52
    const padBottom = 72
    const availW = Math.max(120, rect.width - padX)
    const availH = Math.max(120, rect.height - padTop - padBottom)
    const rawScale = Math.min(availW / diagram.canvas.width, availH / diagram.canvas.height, 1.25)
    const scale = Math.max(0.25, Math.min(2.5, rawScale))
    const x = (rect.width - diagram.canvas.width * scale) / 2
    const y = padTop + (availH - diagram.canvas.height * scale) / 2
    state.view = { x, y, scale, userAdjusted: false }
    applyTransform(animate)
  }

  function focusRect(box, animate) {
    const rect = els.canvasStage.getBoundingClientRect()
    if (rect.width < 10 || rect.height < 10) return
    const margin = 96
    const scaleX = (rect.width - margin * 2) / Math.max(box.w, 220)
    const scaleY = (rect.height - margin * 2) / Math.max(box.h, 160)
    const targetScale = Math.max(0.45, Math.min(1.45, Math.min(scaleX, scaleY)))
    const cx = box.x + box.w / 2
    const cy = box.y + box.h / 2
    state.view = {
      x: rect.width / 2 - cx * targetScale,
      y: rect.height / 2 - cy * targetScale,
      scale: targetScale,
      userAdjusted: true
    }
    applyTransform(animate)
  }

  function ensureNodeVisible(node) {
    const rect = els.canvasStage.getBoundingClientRect()
    const sx = state.view.x + node.x * state.view.scale
    const sy = state.view.y + node.y * state.view.scale
    const sw = node.w * state.view.scale
    const sh = node.h * state.view.scale
    const pad = 64
    const inBounds =
      sx >= pad &&
      sy >= pad &&
      sx + sw <= rect.width - pad &&
      sy + sh <= rect.height - pad - 40
    if (inBounds) return
    const cx = node.x + node.w / 2
    const cy = node.y + node.h / 2
    state.view.x = rect.width / 2 - cx * state.view.scale
    state.view.y = rect.height / 2 - cy * state.view.scale
    state.view.userAdjusted = true
    applyTransform(true)
  }

  function zoomAt(factor, clientX, clientY) {
    const rect = els.canvasStage.getBoundingClientRect()
    const px = clientX - rect.left
    const py = clientY - rect.top
    const prevScale = state.view.scale
    const nextScale = Math.max(0.25, Math.min(3.0, prevScale * factor))
    if (Math.abs(nextScale - prevScale) < 0.0001) return
    const ratio = nextScale / prevScale
    state.view.x = px - (px - state.view.x) * ratio
    state.view.y = py - (py - state.view.y) * ratio
    state.view.scale = nextScale
    state.view.userAdjusted = true
    applyTransform(false)
  }

  function zoomCentered(factor) {
    const rect = els.canvasStage.getBoundingClientRect()
    zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2)
  }

  function renderTabs() {
    els.tabsList.textContent = ''
    for (const diagram of DIAGRAMS) {
      const btn = htmlEl('button', 'view-tab')
      btn.type = 'button'
      btn.setAttribute('role', 'tab')
      btn.dataset.diagramId = diagram.id
      btn.setAttribute('aria-selected', String(diagram.id === state.activeId))
      const keycap = htmlEl('span', 'tab-key', String(diagram.index))
      const label = htmlEl('span', '', diagram.tabLabel[state.lang])
      btn.append(keycap, label)
      btn.addEventListener('click', () => selectDiagram(diagram.id))
      els.tabsList.appendChild(btn)
    }
    const active = getActiveDiagram()
    els.tabsStats.textContent = UI_COPY[state.lang].tabStats(
      active.stats.nodes,
      active.stats.edges
    )
  }

  function renderThemePills() {
    els.themeGroup.textContent = ''
    for (const theme of Object.values(THEMES)) {
      const btn = htmlEl('button', 'seg-btn')
      btn.type = 'button'
      btn.dataset.themeId = theme.id
      btn.setAttribute('aria-pressed', String(theme.id === state.theme))
      btn.title = theme.label[state.lang]
      const swatch = htmlEl('span', 'theme-swatch')
      swatch.style.background =
        'linear-gradient(135deg, ' + theme.swatch + ' 55%, ' + theme.swatchAccent + ' 55%)'
      const text = htmlEl('span', 'theme-label-text', theme.short[state.lang])
      btn.append(swatch, text)
      btn.addEventListener('click', () => setTheme(theme.id))
      els.themeGroup.appendChild(btn)
    }
  }

  function renderChromeText() {
    const copy = UI_COPY[state.lang]
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en'
    document.title = copy.pageTitle
    els.brandTitle.textContent = copy.brandTitle
    els.docsLink.textContent = copy.docsLabel
    els.docsLink.href = copy.docsHref
    els.searchInput.placeholder = copy.searchPlaceholder
    els.langEn.setAttribute('aria-pressed', String(state.lang === 'en'))
    els.langZh.setAttribute('aria-pressed', String(state.lang === 'zh'))
    els.inspectorToggle.textContent = copy.inspectorBtn
    els.inspectorToggle.setAttribute('aria-pressed', String(state.inspectorOpen))
    els.zoomFit.textContent = copy.fitBtn + ' (0)'
    els.zoomReset.title = copy.zoomResetTitle
    els.traceToggle.textContent = copy.traceBtn + ' (T)'
    els.traceToggle.setAttribute('aria-pressed', String(state.traceEnabled))
    els.flowToggle.textContent = copy.flowBtn + ' (F)'
    els.flowToggle.setAttribute('aria-pressed', String(state.flowEnabled))
    els.exportSvgBtn.textContent = copy.exportSvg
    els.exportPngBtn.textContent = copy.exportPng
    renderThemePills()
    renderTabs()
  }

  function buildInteractiveSvg(diagram, lang) {
    const width = diagram.canvas.width
    const height = diagram.canvas.height
    const pad = diagram.canvas.padding

    const svg = svgEl('svg', {
      class: 'diagram-svg',
      viewBox: '0 0 ' + width + ' ' + height,
      width,
      height,
      'data-diagram-id': diagram.id,
      'data-flow': state.flowEnabled ? 'on' : 'off',
      role: 'img',
      'aria-label': diagram.title[lang]
    })

    const defs = svgEl('defs')
    const dotPattern = svgEl('pattern', {
      id: 'dot-grid',
      width: 20,
      height: 20,
      patternUnits: 'userSpaceOnUse'
    })
    dotPattern.appendChild(svgEl('circle', { cx: 1.5, cy: 1.5, r: 1, fill: 'var(--bg-dot)' }))
    defs.appendChild(dotPattern)

    const bpPattern = svgEl('pattern', {
      id: 'blueprint-grid',
      width: 100,
      height: 100,
      patternUnits: 'userSpaceOnUse'
    })
    const minorGrid = svgEl('path', {
      d: 'M 20 0 L 20 100 M 40 0 L 40 100 M 60 0 L 60 100 M 80 0 L 80 100 M 0 20 L 100 20 M 0 40 L 100 40 M 0 60 L 100 60 M 0 80 L 100 80',
      fill: 'none',
      stroke: 'var(--bg-grid-minor)',
      'stroke-width': 1
    })
    const majorGrid = svgEl('path', {
      d: 'M 100 0 L 0 0 0 100',
      fill: 'none',
      stroke: 'var(--bg-grid-major)',
      'stroke-width': 1.2
    })
    bpPattern.append(minorGrid, majorGrid)
    defs.appendChild(bpPattern)

    const shadow = svgEl('filter', {
      id: 'card-shadow',
      x: '-6%',
      y: '-6%',
      width: '112%',
      height: '118%'
    })
    shadow.appendChild(
      svgEl('feDropShadow', {
        dx: 0,
        dy: 2,
        stdDeviation: 2.5,
        'flood-color': 'var(--card-shadow-color)',
        'flood-opacity': 'var(--card-shadow-opacity)'
      })
    )
    defs.appendChild(shadow)

    for (const tone of TONES) {
      const marker = svgEl('marker', {
        id: 'arrow-' + tone,
        viewBox: '0 0 10 10',
        refX: 8.5,
        refY: 5,
        markerWidth: 7,
        markerHeight: 7,
        orient: 'auto-start-reverse'
      })
      marker.appendChild(
        svgEl('path', { d: 'M 1 1.5 L 9 5 L 1 8.5 z', fill: 'var(--tone-' + tone + '-stroke)' })
      )
      defs.appendChild(marker)
    }

    const traceMarkers = [
      ['arrow-trace-up', 'var(--trace-upstream)'],
      ['arrow-trace-down', 'var(--trace-downstream)'],
      ['arrow-trace-both', 'var(--trace-both)']
    ]
    for (const [id, fill] of traceMarkers) {
      const marker = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: 8.5,
        refY: 5,
        markerWidth: 7,
        markerHeight: 7,
        orient: 'auto-start-reverse'
      })
      marker.appendChild(svgEl('path', { d: 'M 1 1.5 L 9 5 L 1 8.5 z', fill }))
      defs.appendChild(marker)
    }
    svg.appendChild(defs)

    svg.appendChild(svgEl('rect', { width, height, fill: 'var(--bg-canvas)' }))
    svg.appendChild(svgEl('rect', { class: 'svg-grid-dots', width, height, fill: 'url(#dot-grid)' }))
    svg.appendChild(
      svgEl('rect', { class: 'svg-grid-blueprint', width, height, fill: 'url(#blueprint-grid)' })
    )

    // Header
    const headerG = svgEl('g', { id: 'diagram-header' })
    const eyebrowW = diagram.header.eyebrowW[lang]
    headerG.appendChild(
      svgEl('rect', {
        x: pad,
        y: 18,
        width: eyebrowW,
        height: 20,
        rx: 10,
        fill: 'var(--tone-indigo-badge-bg)'
      })
    )
    headerG.appendChild(
      svgEl(
        'text',
        { x: pad + 10, y: 31.5, class: 'eyebrow', fill: 'var(--tone-indigo-badge-fg)' },
        diagram.header.eyebrowText[lang]
      )
    )
    headerG.appendChild(
      svgEl('text', { x: pad + eyebrowW + 12, y: 34, class: 'title' }, diagram.title[lang])
    )
    headerG.appendChild(
      svgEl('text', { x: pad, y: 58, class: 'subtitle' }, diagram.subtitle[lang])
    )

    let lx = pad
    const ly = 74
    for (const item of diagram.legend) {
      const itemW = item.width[lang]
      const lg = svgEl('g', {
        class: 'svg-legend-item',
        'data-legend-tone': item.tone,
        tabindex: 0,
        role: 'button',
        'aria-label': item.label[lang]
      })
      lg.appendChild(
        svgEl('rect', {
          class: 'svg-legend-pill',
          x: lx,
          y: ly,
          width: itemW,
          height: 20,
          rx: 10,
          fill: 'var(--tone-' + item.tone + '-group)',
          stroke: 'var(--tone-' + item.tone + '-border)',
          'stroke-width': 1
        })
      )
      lg.appendChild(
        svgEl('circle', {
          cx: lx + 10,
          cy: ly + 10,
          r: 3.5,
          fill: 'var(--tone-' + item.tone + '-stroke)'
        })
      )
      lg.appendChild(
        svgEl('text', { x: lx + 18, y: ly + 13.5, class: 'legend-label' }, item.label[lang])
      )
      lg.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (suppressClickOnce) return
        toggleLegendTone(item.tone)
      })
      lg.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          toggleLegendTone(item.tone)
        }
      })
      headerG.appendChild(lg)
      lx += itemW + 8
    }

    headerG.appendChild(
      svgEl('line', {
        x1: pad,
        y1: HEADER_HEIGHT - 6,
        x2: width - pad,
        y2: HEADER_HEIGHT - 6,
        stroke: 'var(--hairline)',
        'stroke-width': 1
      })
    )
    svg.appendChild(headerG)

    // Group Boxes
    const groupsG = svgEl('g', { id: 'diagram-groups' })
    for (const group of diagram.groups) {
      groupsG.appendChild(
        svgEl('rect', {
          class: 'svg-group-box',
          'data-group-id': group.id,
          x: group.x,
          y: group.y,
          width: group.w,
          height: group.h,
          rx: 12,
          fill: 'var(--tone-' + group.tone + '-group)',
          'fill-opacity': 0.62,
          stroke: 'var(--tone-' + group.tone + '-border)',
          'stroke-width': 1.35,
          'stroke-dasharray': group.dashed ? '6 4' : null
        })
      )
    }
    svg.appendChild(groupsG)

    // Nodes
    const nodesG = svgEl('g', { id: 'diagram-nodes' })
    for (const node of diagram.nodes) {
      const layout = node.layout[lang]
      const bx = node.x + NODE_PAD_LEFT
      const ng = svgEl('g', {
        class: 'svg-node',
        'data-node-id': node.id,
        'data-role': node.role,
        'data-tone': node.tone,
        tabindex: 0,
        role: 'button',
        'aria-label': node.title[lang]
      })

      ng.appendChild(
        svgEl('rect', {
          class: 'node-ring',
          x: node.x - 4,
          y: node.y - 4,
          width: node.w + 8,
          height: node.h + 8,
          rx: 13
        })
      )
      ng.appendChild(
        svgEl('rect', {
          class: 'node-card',
          x: node.x,
          y: node.y,
          width: node.w,
          height: node.h,
          rx: 10,
          fill: 'var(--bg-card)',
          stroke: 'var(--tone-' + node.tone + '-border)',
          'stroke-width': 1.5,
          filter: 'url(#card-shadow)'
        })
      )
      ng.appendChild(
        svgEl('rect', {
          x: node.x + 1,
          y: node.y + 8,
          width: 3.5,
          height: node.h - 16,
          rx: 1.75,
          fill: 'var(--tone-' + node.tone + '-stroke)'
        })
      )

      if (layout.badgeText.length > 0) {
        const by = node.y + layout.badgeY
        ng.appendChild(
          svgEl('rect', {
            x: bx,
            y: by,
            width: layout.badgeW,
            height: 18,
            rx: 5,
            fill: 'var(--tone-' + node.tone + '-badge-bg)'
          })
        )
        ng.appendChild(
          svgEl(
            'text',
            {
              x: bx + 8,
              y: by + 12.2,
              class: 'node-badge',
              fill: 'var(--tone-' + node.tone + '-badge-fg)'
            },
            layout.badgeText
          )
        )
      }

      for (let i = 0; i < layout.titleLines.length; i += 1) {
        const y = node.y + layout.titleStartY + 12.5 + i * 16.5
        ng.appendChild(
          svgEl('text', { x: bx, y: y.toFixed(1), class: 'node-title' }, layout.titleLines[i])
        )
      }

      for (let i = 0; i < layout.subtitleLines.length; i += 1) {
        const y = node.y + layout.subtitleStartY + 11 + i * 14.5
        ng.appendChild(
          svgEl('text', { x: bx, y: y.toFixed(1), class: 'node-subtitle' }, layout.subtitleLines[i])
        )
      }

      if (layout.codeLines.length > 0) {
        const cy = node.y + layout.codeBoxY
        ng.appendChild(
          svgEl('rect', {
            x: bx,
            y: cy.toFixed(1),
            width: layout.innerWidth,
            height: layout.codeBoxH,
            rx: 5,
            fill: 'var(--bg-code)',
            stroke: 'var(--hairline)',
            'stroke-width': 0.9
          })
        )
        for (let i = 0; i < layout.codeLines.length; i += 1) {
          const lyCode = cy + 12.2 + i * 13
          ng.appendChild(
            svgEl(
              'text',
              { x: bx + 6, y: lyCode.toFixed(1), class: 'node-code' },
              layout.codeLines[i]
            )
          )
        }
      }

      ng.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (suppressClickOnce) return
        selectNode(node.id, false)
      })
      ng.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          selectNode(node.id, false)
        }
      })
      nodesG.appendChild(ng)
    }
    svg.appendChild(nodesG)

    // Edges & Edge Labels
    const edgesG = svgEl('g', { id: 'diagram-edges' })
    const edgeLabelsG = svgEl('g', { id: 'diagram-edge-labels' })

    for (const edge of diagram.edges) {
      const strokeWidth = edge.style === 'gate' ? 2.1 : edge.style === 'dashed' ? 1.55 : 1.75
      const eg = svgEl('g', {
        class: 'svg-edge',
        'data-edge-id': edge.id,
        'data-from': edge.from,
        'data-to': edge.to,
        'data-tone': edge.tone
      })
      eg.appendChild(
        svgEl('path', {
          class: 'edge-path',
          d: edge.d,
          fill: 'none',
          stroke: 'var(--tone-' + edge.tone + '-stroke)',
          'stroke-width': strokeWidth,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'stroke-dasharray': edge.style === 'dashed' ? '5 4' : null,
          'marker-end': 'url(#arrow-' + edge.tone + ')'
        })
      )
      eg.appendChild(
        svgEl('path', {
          class: 'edge-flow',
          d: edge.d,
          stroke: 'var(--tone-' + edge.tone + '-stroke)'
        })
      )
      edgesG.appendChild(eg)

      const labelRect = edge.labelRect[lang]
      if (labelRect) {
        const pillFill =
          edge.style === 'gate' ? 'var(--tone-' + edge.tone + '-badge-bg)' : 'var(--bg-pill)'
        const lg = svgEl('g', {
          class: 'svg-edge-label',
          'data-edge-id': edge.id
        })
        lg.appendChild(
          svgEl('rect', {
            x: labelRect.x,
            y: labelRect.y,
            width: labelRect.w,
            height: labelRect.h,
            rx: 6,
            fill: pillFill,
            stroke: 'var(--tone-' + edge.tone + '-border)',
            'stroke-width': 1
          })
        )
        lg.appendChild(
          svgEl(
            'text',
            {
              x: labelRect.cx,
              y: labelRect.cy + 3.5,
              'text-anchor': 'middle',
              class: 'edge-label',
              fill: 'var(--tone-' + edge.tone + '-badge-fg)'
            },
            labelRect.text
          )
        )
        edgeLabelsG.appendChild(lg)
      }
    }
    svg.appendChild(edgesG)
    svg.appendChild(edgeLabelsG)

    // Group Headers
    const groupHeadersG = svgEl('g', { id: 'diagram-group-headers' })
    for (const group of diagram.groups) {
      const gh = svgEl('g', { class: 'svg-group-header', 'data-group-id': group.id })
      const badgeText = group.badge ? group.badge[lang] : ''
      let labelX = group.x + 14
      if (badgeText.length > 0) {
        const badgeW = group.badgeW[lang]
        gh.appendChild(
          svgEl('rect', {
            x: group.x + 12,
            y: group.y + 10,
            width: badgeW,
            height: 20,
            rx: 6,
            fill: 'var(--tone-' + group.tone + '-badge-bg)'
          })
        )
        gh.appendChild(
          svgEl(
            'text',
            {
              x: group.x + 21,
              y: group.y + 23.5,
              class: 'group-badge',
              fill: 'var(--tone-' + group.tone + '-badge-fg)'
            },
            badgeText
          )
        )
        labelX = group.x + 12 + badgeW + 9
      }
      gh.appendChild(
        svgEl('text', { x: labelX, y: group.y + 24, class: 'group-label' }, group.label[lang])
      )
      groupHeadersG.appendChild(gh)
    }
    svg.appendChild(groupHeadersG)

    // Footer
    const footerG = svgEl('g', { id: 'diagram-footer' })
    const copy = FOOTER_COPY[lang]
    const statsText =
      lang === 'zh'
        ? diagram.stats.nodes +
          ' ' +
          copy.statsPrefix +
          ' · ' +
          diagram.stats.sources +
          ' ' +
          copy.sourcesLabel
        : diagram.stats.nodes +
          ' ' +
          copy.statsPrefix +
          ' · ' +
          diagram.stats.sources +
          ' ' +
          copy.sourcesLabel
    const lineY = height - FOOTER_HEIGHT
    const textY = height - 13
    footerG.appendChild(
      svgEl('line', {
        x1: pad,
        y1: lineY,
        x2: width - pad,
        y2: lineY,
        stroke: 'var(--hairline)',
        'stroke-width': 1
      })
    )
    footerG.appendChild(svgEl('text', { x: pad, y: textY, class: 'footer-text' }, copy.prefix))
    footerG.appendChild(
      svgEl('text', { x: width - pad, y: textY, 'text-anchor': 'end', class: 'footer-text' }, statsText)
    )
    svg.appendChild(footerG)

    return svg
  }

  function renderDiagramSvg() {
    const diagram = getActiveDiagram()
    const svg = buildInteractiveSvg(diagram, state.lang)
    currentSvgEl = svg
    els.diagramFrame.textContent = ''
    els.diagramFrame.appendChild(svg)
    applyVisualStates()
  }

  function applyVisualStates() {
    if (!currentSvgEl) return
    const diagram = getActiveDiagram()
    currentSvgEl.setAttribute('data-flow', state.flowEnabled ? 'on' : 'off')

    const hasSearch = state.searchQuery.trim().length > 0
    const searchSet = new Set(state.searchMatches)
    const activeMatchId =
      state.searchIndex >= 0 && state.searchIndex < state.searchMatches.length
        ? state.searchMatches[state.searchIndex]
        : null

    let trace = null
    if (state.selectedNodeId) {
      trace = computeTrace(diagram, state.selectedNodeId)
    }

    const activeToneNodes = new Set()
    if (state.legendTone) {
      for (const node of diagram.nodes) {
        if (node.tone === state.legendTone) activeToneNodes.add(node.id)
      }
    }

    const useTraceDimming = Boolean(trace && state.traceEnabled)
    const useLegendDimming = Boolean(state.legendTone && !useTraceDimming)
    const useSearchDimming = Boolean(hasSearch && !useTraceDimming && !useLegendDimming)

    for (const el of currentSvgEl.querySelectorAll('.svg-legend-item')) {
      el.classList.toggle('is-active', el.getAttribute('data-legend-tone') === state.legendTone)
    }

    for (const el of currentSvgEl.querySelectorAll('.svg-node')) {
      const id = el.getAttribute('data-node-id')
      el.removeAttribute('data-state')
      el.removeAttribute('data-search')
      el.classList.remove('is-dimmed')

      if (hasSearch && searchSet.has(id)) {
        el.setAttribute('data-search', id === activeMatchId ? 'active-match' : 'match')
      }

      if (trace) {
        if (id === state.selectedNodeId) {
          el.setAttribute('data-state', 'selected')
        } else if (state.traceEnabled) {
          const isUp = trace.upstreamNodes.has(id)
          const isDown = trace.downstreamNodes.has(id)
          if (isUp && isDown) {
            el.setAttribute('data-state', 'both')
          } else if (isUp) {
            el.setAttribute('data-state', 'upstream')
          } else if (isDown) {
            el.setAttribute('data-state', 'downstream')
          } else if (!searchSet.has(id)) {
            el.classList.add('is-dimmed')
          }
        }
      } else if (useLegendDimming) {
        if (activeToneNodes.has(id)) {
          el.setAttribute('data-state', 'legend-match')
        } else {
          el.classList.add('is-dimmed')
        }
      } else if (useSearchDimming) {
        if (!searchSet.has(id)) {
          el.classList.add('is-dimmed')
        }
      }
    }

    for (const el of currentSvgEl.querySelectorAll('.svg-edge')) {
      const id = el.getAttribute('data-edge-id')
      const from = el.getAttribute('data-from')
      const to = el.getAttribute('data-to')
      const tone = el.getAttribute('data-tone')
      const pathEl = el.querySelector('.edge-path')
      el.removeAttribute('data-state')
      el.classList.remove('is-dimmed')
      if (pathEl) pathEl.setAttribute('marker-end', 'url(#arrow-' + tone + ')')

      let dimmed = false
      if (useTraceDimming && trace) {
        const isUp = trace.upstreamEdges.has(id)
        const isDown = trace.downstreamEdges.has(id)
        if (isUp && isDown) {
          el.setAttribute('data-state', 'both')
          if (pathEl) pathEl.setAttribute('marker-end', 'url(#arrow-trace-both)')
        } else if (isUp) {
          el.setAttribute('data-state', 'upstream')
          if (pathEl) pathEl.setAttribute('marker-end', 'url(#arrow-trace-up)')
        } else if (isDown) {
          el.setAttribute('data-state', 'downstream')
          if (pathEl) pathEl.setAttribute('marker-end', 'url(#arrow-trace-down)')
        } else {
          dimmed = true
          el.classList.add('is-dimmed')
        }
      } else if (useLegendDimming) {
        if (!activeToneNodes.has(from) && !activeToneNodes.has(to)) {
          dimmed = true
          el.classList.add('is-dimmed')
        }
      } else if (useSearchDimming) {
        if (!searchSet.has(from) && !searchSet.has(to)) {
          dimmed = true
          el.classList.add('is-dimmed')
        }
      }

      const labelEl = currentSvgEl.querySelector('.svg-edge-label[data-edge-id="' + id + '"]')
      if (labelEl) labelEl.classList.toggle('is-dimmed', dimmed)
    }

    renderHud(diagram, trace)
  }

  function renderHud(diagram, trace) {
    els.canvasHud.textContent = ''
    const copy = UI_COPY[state.lang]

    if (state.selectedNodeId && trace) {
      const node = trace.nodeById.get(state.selectedNodeId)
      if (node) {
        const pill = htmlEl('div', 'hud-pill')
        const title = htmlEl('span', '', node.title[state.lang])
        const upCount = htmlEl(
          'span',
          'hud-count is-up',
          '↑ ' + trace.upstreamNodes.size + ' ' + copy.upstreamLabel
        )
        const downCount = htmlEl(
          'span',
          'hud-count is-down',
          '↓ ' + trace.downstreamNodes.size + ' ' + copy.downstreamLabel
        )
        const clearBtn = htmlEl('button', 'hud-action', copy.clearBtn + ' (Esc)')
        clearBtn.type = 'button'
        clearBtn.addEventListener('click', () => clearSelection())
        pill.append(title, upCount, downCount, clearBtn)
        els.canvasHud.appendChild(pill)
      }
    } else if (state.legendTone) {
      const legendItem = diagram.legend.find((l) => l.tone === state.legendTone)
      if (legendItem) {
        const count = diagram.nodes.filter((n) => n.tone === state.legendTone).length
        const pill = htmlEl('div', 'hud-pill')
        const dot = htmlEl('span', 'legend-dot')
        dot.style.background = 'var(--tone-' + state.legendTone + '-stroke)'
        const label = htmlEl(
          'span',
          '',
          copy.filterPrefix + ': ' + legendItem.label[state.lang] + ' (' + count + ')'
        )
        const clearBtn = htmlEl('button', 'hud-action', copy.clearBtn)
        clearBtn.type = 'button'
        clearBtn.addEventListener('click', () => toggleLegendTone(null))
        pill.append(dot, label, clearBtn)
        els.canvasHud.appendChild(pill)
      }
    }

    const q = state.searchQuery.trim()
    if (q.length > 0 && state.searchMatches.length === 0) {
      const otherHits = []
      for (const other of DIAGRAMS) {
        if (other.id === diagram.id) continue
        const hits = computeSearchMatches(other, q)
        if (hits.length > 0) otherHits.push({ diagram: other, count: hits.length })
      }
      if (otherHits.length > 0) {
        const pill = htmlEl('div', 'hud-pill')
        pill.appendChild(htmlEl('span', '', copy.searchOtherPrefix))
        for (const hit of otherHits) {
          const btn = htmlEl(
            'button',
            'hud-action',
            hit.diagram.num + ' ' + hit.diagram.tabLabel[state.lang] + ' (' + hit.count + ')'
          )
          btn.type = 'button'
          btn.addEventListener('click', () => selectDiagram(hit.diagram.id))
          pill.appendChild(btn)
        }
        els.canvasHud.appendChild(pill)
      }
    }
  }

  function renderSearchUi() {
    const diagram = getActiveDiagram()
    const trimmed = state.searchQuery.trim()
    const hasQuery = trimmed.length > 0
    els.searchKbd.style.display = hasQuery ? 'none' : 'inline-flex'
    els.searchCount.style.display = hasQuery ? 'inline-flex' : 'none'
    els.searchClear.style.display = hasQuery ? 'inline-flex' : 'none'
    const hasMany = state.searchMatches.length > 1
    els.searchPrev.style.display = hasMany ? 'inline-flex' : 'none'
    els.searchNext.style.display = hasMany ? 'inline-flex' : 'none'

    if (hasQuery) {
      const total = state.searchMatches.length
      els.searchCount.classList.toggle('is-empty', total === 0)
      if (total === 0) {
        els.searchCount.textContent = '0/' + diagram.stats.nodes
      } else if (state.searchIndex >= 0) {
        els.searchCount.textContent = state.searchIndex + 1 + '/' + total
      } else {
        els.searchCount.textContent = total + '/' + diagram.stats.nodes
      }
    }
  }

  function renderInspector() {
    const diagram = getActiveDiagram()
    const copy = UI_COPY[state.lang]
    els.inspectorScroll.textContent = ''

    if (!state.selectedNodeId) {
      renderOverviewInspector(diagram, copy)
      return
    }
    const node = diagram.nodes.find((n) => n.id === state.selectedNodeId)
    if (!node) {
      renderOverviewInspector(diagram, copy)
      return
    }
    renderNodeInspector(diagram, node, copy)
  }

  function renderOverviewInspector(diagram, copy) {
    const eyebrowRow = htmlEl('div', 'ins-eyebrow-row')
    const eyebrow = htmlEl('span', 'ins-pill', diagram.header.eyebrowText[state.lang])
    eyebrow.style.background = 'var(--tone-indigo-badge-bg)'
    eyebrow.style.color = 'var(--tone-indigo-badge-fg)'
    eyebrowRow.appendChild(eyebrow)

    const title = htmlEl('h2', 'ins-title', diagram.title[state.lang])
    const subtitle = htmlEl('p', 'ins-subtitle', diagram.subtitle[state.lang])

    const statGrid = htmlEl('div', 'stat-grid')
    const stats = [
      [diagram.stats.nodes, copy.nodesStat],
      [diagram.stats.edges, copy.edgesStat],
      [diagram.stats.sources, copy.sourcesStat]
    ]
    for (const [val, label] of stats) {
      const card = htmlEl('div', 'stat-card')
      card.append(htmlEl('div', 'stat-value', String(val)), htmlEl('div', 'stat-label', label))
      statGrid.appendChild(card)
    }

    // Legend section
    const legendSection = htmlEl('section', 'ins-section')
    legendSection.appendChild(htmlEl('h3', 'ins-section-title', copy.legendHeading))
    const legendList = htmlEl('div', 'legend-list')
    for (const item of diagram.legend) {
      const matchCount = diagram.nodes.filter((n) => n.tone === item.tone).length
      const btn = htmlEl('button', 'legend-btn')
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(state.legendTone === item.tone))
      const left = htmlEl('span', 'legend-btn-left')
      const dot = htmlEl('span', 'legend-dot')
      dot.style.background = 'var(--tone-' + item.tone + '-stroke)'
      left.append(dot, htmlEl('span', '', item.label[state.lang]))
      const count = htmlEl('span', 'legend-count', String(matchCount))
      btn.append(left, count)
      btn.addEventListener('click', () => toggleLegendTone(item.tone))
      legendList.appendChild(btn)
    }
    legendSection.appendChild(legendList)

    // Groups section
    const groupsSection = htmlEl('section', 'ins-section')
    groupsSection.appendChild(htmlEl('h3', 'ins-section-title', copy.groupsHeading))
    const groupList = htmlEl('div', 'group-chip-list')
    for (const group of diagram.groups) {
      const btn = htmlEl('button', 'group-jump-btn')
      btn.type = 'button'
      if (group.badge) {
        const badge = htmlEl('span', 'group-jump-badge', group.badge[state.lang])
        badge.style.background = 'var(--tone-' + group.tone + '-badge-bg)'
        badge.style.color = 'var(--tone-' + group.tone + '-badge-fg)'
        btn.appendChild(badge)
      }
      btn.appendChild(htmlEl('span', 'group-jump-label', group.label[state.lang]))
      btn.addEventListener('click', () => focusRect(group, true))
      groupList.appendChild(btn)
    }
    groupsSection.appendChild(groupList)

    // Keyboard shortcuts section
    const scSection = htmlEl('section', 'ins-section')
    scSection.appendChild(htmlEl('h3', 'ins-section-title', copy.shortcutsHeading))
    const scGrid = htmlEl('div', 'shortcut-grid')
    for (const [key, desc] of copy.shortcuts) {
      const row = htmlEl('div', 'shortcut-row')
      row.append(htmlEl('span', '', desc), htmlEl('span', 'kbd-hint', key))
      scGrid.appendChild(row)
    }
    scSection.appendChild(scGrid)

    els.inspectorScroll.append(eyebrowRow, title, subtitle, statGrid, legendSection, groupsSection, scSection)
  }

  function renderNodeInspector(diagram, node, copy) {
    const trace = computeTrace(diagram, node.id)
    const group = diagram.groups.find((g) => g.id === node.group)

    const topRow = htmlEl('div', 'ins-eyebrow-row')
    const backBtn = htmlEl('button', 'ins-back-btn', '← ' + copy.overviewBack)
    backBtn.type = 'button'
    backBtn.addEventListener('click', () => clearSelection())

    const badgeText = node.badge ? node.badge[state.lang] : node.role.toUpperCase()
    const rolePill = htmlEl('span', 'ins-pill', badgeText)
    rolePill.style.background = 'var(--tone-' + node.tone + '-badge-bg)'
    rolePill.style.color = 'var(--tone-' + node.tone + '-badge-fg)'
    topRow.append(backBtn, rolePill)

    const title = htmlEl('h2', 'ins-title', node.title[state.lang])
    const subtitle = node.subtitle ? htmlEl('p', 'ins-subtitle', node.subtitle[state.lang]) : null

    els.inspectorScroll.append(topRow, title)
    if (subtitle) els.inspectorScroll.appendChild(subtitle)

    if (node.code) {
      els.inspectorScroll.appendChild(htmlEl('div', 'ins-code-block', node.code))
    }

    if (group) {
      const groupRow = htmlEl('div', 'ins-eyebrow-row')
      const groupPill = htmlEl('span', 'ins-pill', group.label[state.lang])
      groupPill.style.background = 'var(--tone-' + group.tone + '-group)'
      groupPill.style.color = 'var(--tone-' + group.tone + '-badge-fg)'
      groupPill.style.border = '1px solid var(--tone-' + group.tone + '-border)'
      groupRow.appendChild(groupPill)
      els.inspectorScroll.appendChild(groupRow)
    }

    // Path Trace Summary
    const traceBar = htmlEl('div', 'trace-summary')
    const tracePills = htmlEl('div', 'trace-pills')
    tracePills.append(
      htmlEl('span', 'hud-count is-up', '↑ ' + trace.upstreamNodes.size + ' ' + copy.upstreamLabel),
      htmlEl(
        'span',
        'hud-count is-down',
        '↓ ' + trace.downstreamNodes.size + ' ' + copy.downstreamLabel
      )
    )
    const toggleBtn = htmlEl(
      'button',
      'hud-action',
      state.traceEnabled ? copy.traceOn : copy.traceOff
    )
    toggleBtn.type = 'button'
    toggleBtn.addEventListener('click', () => toggleTrace())
    traceBar.append(tracePills, toggleBtn)
    els.inspectorScroll.appendChild(traceBar)

    // Exported Symbols
    const symSection = htmlEl('section', 'ins-section')
    symSection.appendChild(htmlEl('h3', 'ins-section-title', copy.symbolsHeading))
    const chipList = htmlEl('div', 'chip-list')
    for (const sym of node.symbols) {
      const chip = htmlEl('button', 'symbol-chip', sym)
      chip.type = 'button'
      chip.title = copy.copyBtn
      chip.addEventListener('click', () => copyText(sym))
      chipList.appendChild(chip)
    }
    symSection.appendChild(chipList)
    els.inspectorScroll.appendChild(symSection)

    // Verified Sources
    const srcSection = htmlEl('section', 'ins-section')
    srcSection.appendChild(htmlEl('h3', 'ins-section-title', copy.sourcesHeading))
    const srcList = htmlEl('div', 'source-list')
    for (const src of node.sources) {
      const row = htmlEl('div', 'source-row')
      const pathSpan = htmlEl('span', 'source-path', src)
      const copyBtn = htmlEl('button', 'copy-mini-btn', copy.copyBtn)
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => copyText(src))
      row.append(pathSpan, copyBtn)
      srcList.appendChild(row)
    }
    srcSection.appendChild(srcList)
    els.inspectorScroll.appendChild(srcSection)

    // Invariants
    const invSection = htmlEl('section', 'ins-section')
    invSection.appendChild(htmlEl('h3', 'ins-section-title', copy.invariantsHeading))
    const invList = htmlEl('ul', 'invariant-list')
    for (const text of node.invariants[state.lang]) {
      invList.appendChild(htmlEl('li', 'invariant-item', text))
    }
    invSection.appendChild(invList)
    els.inspectorScroll.appendChild(invSection)

    // Direct Upstream Neighbors
    const upSection = htmlEl('section', 'ins-section')
    upSection.appendChild(
      htmlEl(
        'h3',
        'ins-section-title',
        copy.directUpHeading + ' (' + trace.directIncoming.length + ')'
      )
    )
    if (trace.directIncoming.length === 0) {
      upSection.appendChild(htmlEl('p', 'empty-note', copy.noIncoming))
    } else {
      const list = htmlEl('div', 'neighbor-list')
      for (const edge of trace.directIncoming) {
        const srcNode = trace.nodeById.get(edge.from)
        if (!srcNode) continue
        const btn = htmlEl('button', 'neighbor-btn')
        btn.type = 'button'
        const head = htmlEl('div', 'neighbor-head')
        head.appendChild(htmlEl('span', 'neighbor-name', '↑ ' + srcNode.title[state.lang]))
        const edgeText = edge.label ? edge.label[state.lang] : copy.unlabeledEdge
        btn.append(head, htmlEl('span', 'neighbor-edge-tag', edgeText))
        btn.addEventListener('click', () => selectNode(srcNode.id, true))
        list.appendChild(btn)
      }
      upSection.appendChild(list)
    }
    if (trace.transitiveUpstream.length > 0) {
      upSection.appendChild(htmlEl('h3', 'ins-section-title', copy.transitiveUpHeading))
      const wrap = htmlEl('div', 'transitive-wrap')
      for (const nid of trace.transitiveUpstream) {
        const n = trace.nodeById.get(nid)
        if (!n) continue
        const chip = htmlEl('button', 'mini-node-chip', n.title[state.lang])
        chip.type = 'button'
        chip.addEventListener('click', () => selectNode(n.id, true))
        wrap.appendChild(chip)
      }
      upSection.appendChild(wrap)
    }
    els.inspectorScroll.appendChild(upSection)

    // Direct Downstream Neighbors
    const downSection = htmlEl('section', 'ins-section')
    downSection.appendChild(
      htmlEl(
        'h3',
        'ins-section-title',
        copy.directDownHeading + ' (' + trace.directOutgoing.length + ')'
      )
    )
    if (trace.directOutgoing.length === 0) {
      downSection.appendChild(htmlEl('p', 'empty-note', copy.noOutgoing))
    } else {
      const list = htmlEl('div', 'neighbor-list')
      for (const edge of trace.directOutgoing) {
        const dstNode = trace.nodeById.get(edge.to)
        if (!dstNode) continue
        const btn = htmlEl('button', 'neighbor-btn')
        btn.type = 'button'
        const head = htmlEl('div', 'neighbor-head')
        head.appendChild(htmlEl('span', 'neighbor-name', '↓ ' + dstNode.title[state.lang]))
        const edgeText = edge.label ? edge.label[state.lang] : copy.unlabeledEdge
        btn.append(head, htmlEl('span', 'neighbor-edge-tag', edgeText))
        btn.addEventListener('click', () => selectNode(dstNode.id, true))
        list.appendChild(btn)
      }
      downSection.appendChild(list)
    }
    if (trace.transitiveDownstream.length > 0) {
      downSection.appendChild(htmlEl('h3', 'ins-section-title', copy.transitiveDownHeading))
      const wrap = htmlEl('div', 'transitive-wrap')
      for (const nid of trace.transitiveDownstream) {
        const n = trace.nodeById.get(nid)
        if (!n) continue
        const chip = htmlEl('button', 'mini-node-chip', n.title[state.lang])
        chip.type = 'button'
        chip.addEventListener('click', () => selectNode(n.id, true))
        wrap.appendChild(chip)
      }
      downSection.appendChild(wrap)
    }
    els.inspectorScroll.appendChild(downSection)
  }

  function updateInspectorDrawer() {
    els.inspector.classList.toggle('is-collapsed', !state.inspectorOpen)
    els.inspectorBackdrop.classList.toggle('is-open', state.inspectorOpen && window.innerWidth <= 960)
    els.inspectorToggle.setAttribute('aria-pressed', String(state.inspectorOpen))
  }

  function selectDiagram(diagramId) {
    if (!DIAGRAMS.some((d) => d.id === diagramId)) return
    state.activeId = diagramId
    state.selectedNodeId = null
    state.legendTone = null
    const diagram = getActiveDiagram()
    state.searchMatches = computeSearchMatches(diagram, state.searchQuery)
    state.searchIndex = state.searchMatches.length > 0 ? 0 : -1
    renderTabs()
    renderDiagramSvg()
    renderSearchUi()
    renderInspector()
    fitToView(false)
    syncHash()
  }

  function selectNode(nodeId, panIntoView) {
    const diagram = getActiveDiagram()
    const node = diagram.nodes.find((n) => n.id === nodeId)
    if (!node) return
    state.selectedNodeId = nodeId
    state.legendTone = null
    if (!state.inspectorOpen && window.innerWidth > 960) {
      state.inspectorOpen = true
      updateInspectorDrawer()
    }
    applyVisualStates()
    renderInspector()
    if (panIntoView) ensureNodeVisible(node)
    syncHash()
  }

  function clearSelection() {
    state.selectedNodeId = null
    state.legendTone = null
    applyVisualStates()
    renderInspector()
    syncHash()
  }

  function toggleLegendTone(tone) {
    state.selectedNodeId = null
    state.legendTone = state.legendTone === tone ? null : tone
    applyVisualStates()
    renderInspector()
    syncHash()
  }

  function toggleTrace() {
    state.traceEnabled = !state.traceEnabled
    els.traceToggle.setAttribute('aria-pressed', String(state.traceEnabled))
    applyVisualStates()
    renderInspector()
  }

  function toggleFlow() {
    state.flowEnabled = !state.flowEnabled
    els.flowToggle.setAttribute('aria-pressed', String(state.flowEnabled))
    applyVisualStates()
  }

  function setLang(lang) {
    if (lang !== 'en' && lang !== 'zh') return
    state.lang = lang
    writeStorage('mico-harness-lang', lang)
    renderChromeText()
    renderDiagramSvg()
    renderSearchUi()
    renderInspector()
    syncHash()
  }

  function setTheme(themeId) {
    if (!THEMES[themeId]) return
    state.theme = themeId
    document.documentElement.classList.add('is-theme-switching')
    document.documentElement.dataset.theme = themeId
    void document.documentElement.offsetHeight
    document.documentElement.classList.remove('is-theme-switching')
    writeStorage('mico-harness-theme', themeId)
    renderThemePills()
    syncHash()
  }

  function updateSearch(query, focusFirst) {
    state.searchQuery = query
    const diagram = getActiveDiagram()
    state.searchMatches = computeSearchMatches(diagram, query)
    state.searchIndex = state.searchMatches.length > 0 ? 0 : -1
    renderSearchUi()
    applyVisualStates()
    if (focusFirst && state.searchIndex >= 0) {
      const target = diagram.nodes.find((n) => n.id === state.searchMatches[state.searchIndex])
      if (target) ensureNodeVisible(target)
    }
  }

  function stepSearch(delta) {
    if (state.searchMatches.length === 0) return
    const total = state.searchMatches.length
    state.searchIndex = (state.searchIndex + delta + total) % total
    const matchId = state.searchMatches[state.searchIndex]
    renderSearchUi()
    selectNode(matchId, true)
  }

  function buildStandaloneSvgString(diagram, lang, themeId) {
    const theme = THEMES[themeId] || THEMES.paper
    const width = diagram.canvas.width
    const height = diagram.canvas.height
    const pad = diagram.canvas.padding
    const themeVars = Object.entries(theme.diagram)
      .map(([k, v]) => '      ' + k + ': ' + v + ';')
      .join('\\n')

    const markerParts = TONES.map(
      (tone) =>
        '    <marker id="arrow-' +
        tone +
        '" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
        '<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--tone-' +
        tone +
        '-stroke)"/></marker>'
    ).join('\\n')

    const bgPattern =
      theme.gridStyle === 'blueprint'
        ? '    <pattern id="bg-grid" width="100" height="100" patternUnits="userSpaceOnUse">' +
          '<path d="M 20 0 L 20 100 M 40 0 L 40 100 M 60 0 L 60 100 M 80 0 L 80 100 M 0 20 L 100 20 M 0 40 L 100 40 M 0 60 L 100 60 M 0 80 L 100 80" fill="none" stroke="var(--bg-grid-minor)" stroke-width="1"/>' +
          '<path d="M 100 0 L 0 0 0 100" fill="none" stroke="var(--bg-grid-major)" stroke-width="1.2"/></pattern>'
        : '    <pattern id="bg-grid" width="20" height="20" patternUnits="userSpaceOnUse">' +
          '<circle cx="1.5" cy="1.5" r="1" fill="var(--bg-dot)"/></pattern>'

    const parts = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
        width +
        ' ' +
        height +
        '" width="' +
        width +
        '" height="' +
        height +
        '">',
      '  <title>' + escapeXml(diagram.title[lang]) + '</title>',
      '  <desc>' + escapeXml(diagram.subtitle[lang]) + '</desc>',
      '  <defs>',
      bgPattern,
      '    <filter id="card-shadow" x="-6%" y="-6%" width="112%" height="118%">',
      '      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="' +
        theme.diagram['--card-shadow-color'] +
        '" flood-opacity="' +
        theme.diagram['--card-shadow-opacity'] +
        '"/>',
      '    </filter>',
      markerParts,
      '  </defs>',
      '  <style>',
      '    svg {',
      themeVars,
      '      font-family: Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;',
      '    }',
      '    .title { font-size: 19px; font-weight: 700; fill: var(--ink-primary); letter-spacing: -0.015em; }',
      '    .subtitle { font-size: 12px; font-weight: 400; fill: var(--ink-secondary); }',
      '    .eyebrow { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; }',
      '    .legend-label { font-size: 10.5px; font-weight: 500; fill: var(--ink-secondary); }',
      '    .group-badge { font-size: 10px; font-weight: 700; letter-spacing: 0.04em; }',
      '    .group-label { font-size: 12px; font-weight: 600; fill: var(--ink-primary); paint-order: stroke; stroke: var(--bg-canvas); stroke-width: 5px; stroke-linejoin: round; }',
      '    .node-badge { font-size: 9.5px; font-weight: 700; letter-spacing: 0.03em; }',
      '    .node-title { font-size: 12.5px; font-weight: 700; fill: var(--ink-primary); }',
      '    .node-subtitle { font-size: 10.75px; font-weight: 400; fill: var(--ink-secondary); }',
      '    .node-code { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.75px; font-weight: 500; fill: var(--ink-primary); }',
      '    .edge-label { font-size: 10px; font-weight: 600; }',
      '    .footer-text { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; fill: var(--ink-muted); }',
      '  </style>',
      '  <rect width="' + width + '" height="' + height + '" fill="var(--bg-canvas)"/>',
      '  <rect width="' + width + '" height="' + height + '" fill="url(#bg-grid)"/>'
    ]

    const eyebrowW = diagram.header.eyebrowW[lang]
    parts.push(
      '  <g id="diagram-header">',
      '    <rect x="' +
        pad +
        '" y="18" width="' +
        eyebrowW +
        '" height="20" rx="10" fill="var(--tone-indigo-badge-bg)"/>',
      '    <text x="' +
        (pad + 10) +
        '" y="31.5" class="eyebrow" fill="var(--tone-indigo-badge-fg)">' +
        escapeXml(diagram.header.eyebrowText[lang]) +
        '</text>',
      '    <text x="' +
        (pad + eyebrowW + 12) +
        '" y="34" class="title">' +
        escapeXml(diagram.title[lang]) +
        '</text>',
      '    <text x="' + pad + '" y="58" class="subtitle">' + escapeXml(diagram.subtitle[lang]) + '</text>'
    )

    let lx = pad
    for (const item of diagram.legend) {
      const w = item.width[lang]
      parts.push(
        '    <rect x="' +
          lx +
          '" y="74" width="' +
          w +
          '" height="20" rx="10" fill="var(--tone-' +
          item.tone +
          '-group)" stroke="var(--tone-' +
          item.tone +
          '-border)" stroke-width="1"/>',
        '    <circle cx="' + (lx + 10) + '" cy="84" r="3.5" fill="var(--tone-' + item.tone + '-stroke)"/>',
        '    <text x="' + (lx + 18) + '" y="87.5" class="legend-label">' + escapeXml(item.label[lang]) + '</text>'
      )
      lx += w + 8
    }
    parts.push(
      '    <line x1="' +
        pad +
        '" y1="' +
        (HEADER_HEIGHT - 6) +
        '" x2="' +
        (width - pad) +
        '" y2="' +
        (HEADER_HEIGHT - 6) +
        '" stroke="var(--hairline)" stroke-width="1"/>',
      '  </g>'
    )

    parts.push('  <g id="diagram-groups">')
    for (const g of diagram.groups) {
      const dash = g.dashed ? ' stroke-dasharray="6 4"' : ''
      parts.push(
        '    <rect x="' +
          g.x +
          '" y="' +
          g.y +
          '" width="' +
          g.w +
          '" height="' +
          g.h +
          '" rx="12" fill="var(--tone-' +
          g.tone +
          '-group)" fill-opacity="0.62" stroke="var(--tone-' +
          g.tone +
          '-border)" stroke-width="1.35"' +
          dash +
          '/>'
      )
    }
    parts.push('  </g>')

    parts.push('  <g id="diagram-nodes">')
    for (const n of diagram.nodes) {
      const layout = n.layout[lang]
      const bx = n.x + NODE_PAD_LEFT
      parts.push(
        '    <g id="' + escapeXml(n.id) + '">',
        '      <rect x="' +
          n.x +
          '" y="' +
          n.y +
          '" width="' +
          n.w +
          '" height="' +
          n.h +
          '" rx="10" fill="var(--bg-card)" stroke="var(--tone-' +
          n.tone +
          '-border)" stroke-width="1.5" filter="url(#card-shadow)"/>',
        '      <rect x="' +
          (n.x + 1) +
          '" y="' +
          (n.y + 8) +
          '" width="3.5" height="' +
          (n.h - 16) +
          '" rx="1.75" fill="var(--tone-' +
          n.tone +
          '-stroke)"/>'
      )
      if (layout.badgeText.length > 0) {
        const by = n.y + layout.badgeY
        parts.push(
          '      <rect x="' +
            bx +
            '" y="' +
            by +
            '" width="' +
            layout.badgeW +
            '" height="18" rx="5" fill="var(--tone-' +
            n.tone +
            '-badge-bg)"/>',
          '      <text x="' +
            (bx + 8) +
            '" y="' +
            (by + 12.2) +
            '" class="node-badge" fill="var(--tone-' +
            n.tone +
            '-badge-fg)">' +
            escapeXml(layout.badgeText) +
            '</text>'
        )
      }
      for (let i = 0; i < layout.titleLines.length; i += 1) {
        const y = (n.y + layout.titleStartY + 12.5 + i * 16.5).toFixed(1)
        parts.push(
          '      <text x="' + bx + '" y="' + y + '" class="node-title">' + escapeXml(layout.titleLines[i]) + '</text>'
        )
      }
      for (let i = 0; i < layout.subtitleLines.length; i += 1) {
        const y = (n.y + layout.subtitleStartY + 11 + i * 14.5).toFixed(1)
        parts.push(
          '      <text x="' +
            bx +
            '" y="' +
            y +
            '" class="node-subtitle">' +
            escapeXml(layout.subtitleLines[i]) +
            '</text>'
        )
      }
      if (layout.codeLines.length > 0) {
        const cy = n.y + layout.codeBoxY
        parts.push(
          '      <rect x="' +
            bx +
            '" y="' +
            cy.toFixed(1) +
            '" width="' +
            layout.innerWidth +
            '" height="' +
            layout.codeBoxH +
            '" rx="5" fill="var(--bg-code)" stroke="var(--hairline)" stroke-width="0.9"/>'
        )
        for (let i = 0; i < layout.codeLines.length; i += 1) {
          const ly = (cy + 12.2 + i * 13).toFixed(1)
          parts.push(
            '      <text x="' +
              (bx + 6) +
              '" y="' +
              ly +
              '" class="node-code">' +
              escapeXml(layout.codeLines[i]) +
              '</text>'
          )
        }
      }
      parts.push('    </g>')
    }
    parts.push('  </g>')

    const edgePaths = ['  <g id="diagram-edges">']
    const edgeLabels = ['  <g id="diagram-edge-labels">']
    for (const e of diagram.edges) {
      const sw = e.style === 'gate' ? '2.1' : e.style === 'dashed' ? '1.55' : '1.75'
      const dash = e.style === 'dashed' ? ' stroke-dasharray="5 4"' : ''
      edgePaths.push(
        '    <path d="' +
          e.d +
          '" fill="none" stroke="var(--tone-' +
          e.tone +
          '-stroke)" stroke-width="' +
          sw +
          '" stroke-linecap="round" stroke-linejoin="round"' +
          dash +
          ' marker-end="url(#arrow-' +
          e.tone +
          ')"/>'
      )
      const lr = e.labelRect[lang]
      if (lr) {
        const pillFill = e.style === 'gate' ? 'var(--tone-' + e.tone + '-badge-bg)' : 'var(--bg-pill)'
        edgeLabels.push(
          '    <rect x="' +
            lr.x +
            '" y="' +
            lr.y +
            '" width="' +
            lr.w +
            '" height="' +
            lr.h +
            '" rx="6" fill="' +
            pillFill +
            '" stroke="var(--tone-' +
            e.tone +
            '-border)" stroke-width="1"/>',
          '    <text x="' +
            lr.cx +
            '" y="' +
            (lr.cy + 3.5) +
            '" text-anchor="middle" class="edge-label" fill="var(--tone-' +
            e.tone +
            '-badge-fg)">' +
            escapeXml(lr.text) +
            '</text>'
        )
      }
    }
    edgePaths.push('  </g>')
    edgeLabels.push('  </g>')
    parts.push(...edgePaths, ...edgeLabels)

    parts.push('  <g id="diagram-group-headers">')
    for (const g of diagram.groups) {
      const badgeText = g.badge ? g.badge[lang] : ''
      let labelX = g.x + 14
      if (badgeText.length > 0) {
        const bw = g.badgeW[lang]
        parts.push(
          '    <rect x="' +
            (g.x + 12) +
            '" y="' +
            (g.y + 10) +
            '" width="' +
            bw +
            '" height="20" rx="6" fill="var(--tone-' +
            g.tone +
            '-badge-bg)"/>',
          '    <text x="' +
            (g.x + 21) +
            '" y="' +
            (g.y + 23.5) +
            '" class="group-badge" fill="var(--tone-' +
            g.tone +
            '-badge-fg)">' +
            escapeXml(badgeText) +
            '</text>'
        )
        labelX = g.x + 12 + bw + 9
      }
      parts.push(
        '    <text x="' + labelX + '" y="' + (g.y + 24) + '" class="group-label">' + escapeXml(g.label[lang]) + '</text>'
      )
    }
    parts.push('  </g>')

    const fCopy = FOOTER_COPY[lang]
    const fStats =
      diagram.stats.nodes + ' ' + fCopy.statsPrefix + ' · ' + diagram.stats.sources + ' ' + fCopy.sourcesLabel
    parts.push(
      '  <g id="diagram-footer">',
      '    <line x1="' +
        pad +
        '" y1="' +
        (height - FOOTER_HEIGHT) +
        '" x2="' +
        (width - pad) +
        '" y2="' +
        (height - FOOTER_HEIGHT) +
        '" stroke="var(--hairline)" stroke-width="1"/>',
      '    <text x="' + pad + '" y="' + (height - 13) + '" class="footer-text">' + escapeXml(fCopy.prefix) + '</text>',
      '    <text x="' +
        (width - pad) +
        '" y="' +
        (height - 13) +
        '" text-anchor="end" class="footer-text">' +
        escapeXml(fStats) +
        '</text>',
      '  </g>',
      '</svg>'
    )
    return parts.join('\\n')
  }

  function triggerDownload(url, filename, shouldRevoke) {
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    if (shouldRevoke) {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }

  function exportSvg() {
    const diagram = getActiveDiagram()
    const svgText = buildStandaloneSvgString(diagram, state.lang, state.theme)
    const filename = diagram.id + '.' + state.lang + '.' + state.theme + '.svg'
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    triggerDownload(url, filename, true)
    showToast(UI_COPY[state.lang].exportedToast(filename))
  }

  function exportPng() {
    const diagram = getActiveDiagram()
    const svgText = buildStandaloneSvgString(diagram, state.lang, state.theme)
    const filename = diagram.id + '.' + state.lang + '.' + state.theme + '.png'
    const dataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText)
    const img = new Image()
    img.onload = () => {
      try {
        const scale = 2
        const canvas = document.createElement('canvas')
        canvas.width = diagram.canvas.width * scale
        canvas.height = diagram.canvas.height * scale
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          showToast(UI_COPY[state.lang].exportFailedToast)
          return
        }
        ctx.scale(scale, scale)
        ctx.drawImage(img, 0, 0)
        if (canvas.toBlob) {
          canvas.toBlob((blob) => {
            if (!blob) {
              showToast(UI_COPY[state.lang].exportFailedToast)
              return
            }
            const url = URL.createObjectURL(blob)
            triggerDownload(url, filename, true)
            showToast(UI_COPY[state.lang].exportedToast(filename))
          }, 'image/png')
        } else {
          triggerDownload(canvas.toDataURL('image/png'), filename, false)
          showToast(UI_COPY[state.lang].exportedToast(filename))
        }
      } catch {
        showToast(UI_COPY[state.lang].exportFailedToast)
      }
    }
    img.onerror = () => showToast(UI_COPY[state.lang].exportFailedToast)
    img.src = dataUrl
  }

  function bindEvents() {
    els.langEn.addEventListener('click', () => setLang('en'))
    els.langZh.addEventListener('click', () => setLang('zh'))
    els.inspectorToggle.addEventListener('click', () => {
      state.inspectorOpen = !state.inspectorOpen
      updateInspectorDrawer()
      if (!state.view.userAdjusted) window.setTimeout(() => fitToView(true), 210)
    })
    els.inspectorBackdrop.addEventListener('click', () => {
      state.inspectorOpen = false
      updateInspectorDrawer()
    })

    els.searchInput.addEventListener('input', (ev) => updateSearch(ev.target.value, true))
    els.searchInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        stepSearch(ev.shiftKey ? -1 : 1)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        if (state.searchQuery.length > 0) {
          els.searchInput.value = ''
          updateSearch('', false)
        }
        els.searchInput.blur()
      }
    })
    els.searchPrev.addEventListener('click', () => stepSearch(-1))
    els.searchNext.addEventListener('click', () => stepSearch(1))
    els.searchClear.addEventListener('click', () => {
      els.searchInput.value = ''
      updateSearch('', false)
      els.searchInput.focus()
    })

    els.zoomOut.addEventListener('click', () => zoomCentered(1 / 1.2))
    els.zoomIn.addEventListener('click', () => zoomCentered(1.2))
    els.zoomReset.addEventListener('click', () => {
      const diagram = getActiveDiagram()
      const rect = els.canvasStage.getBoundingClientRect()
      state.view = {
        x: (rect.width - diagram.canvas.width) / 2,
        y: 36,
        scale: 1,
        userAdjusted: true
      }
      applyTransform(true)
    })
    els.zoomFit.addEventListener('click', () => fitToView(true))
    els.traceToggle.addEventListener('click', () => toggleTrace())
    els.flowToggle.addEventListener('click', () => toggleFlow())
    els.exportSvgBtn.addEventListener('click', () => exportSvg())
    els.exportPngBtn.addEventListener('click', () => exportPng())

    // Canvas wheel zoom
    els.canvasStage.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault()
        const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12
        zoomAt(factor, ev.clientX, ev.clientY)
      },
      { passive: false }
    )

    // Canvas drag pan
    els.canvasStage.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return
      if (ev.target.closest('.canvas-toolbar, .canvas-hud')) return
      dragState = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        originX: state.view.x,
        originY: state.view.y,
        moved: false
      }
    })

    window.addEventListener('pointermove', (ev) => {
      if (!dragState || ev.pointerId !== dragState.pointerId) return
      const dx = ev.clientX - dragState.startX
      const dy = ev.clientY - dragState.startY
      if (!dragState.moved && Math.hypot(dx, dy) > 4) {
        dragState.moved = true
        els.canvasStage.classList.add('is-panning')
      }
      if (dragState.moved) {
        state.view.x = dragState.originX + dx
        state.view.y = dragState.originY + dy
        state.view.userAdjusted = true
        applyTransform(false)
      }
    })

    window.addEventListener('pointerup', (ev) => {
      if (!dragState || ev.pointerId !== dragState.pointerId) return
      if (dragState.moved) {
        suppressClickOnce = true
        window.setTimeout(() => {
          suppressClickOnce = false
        }, 0)
      }
      els.canvasStage.classList.remove('is-panning')
      dragState = null
    })

    els.canvasStage.addEventListener('click', (ev) => {
      if (suppressClickOnce) return
      if (ev.target.closest('.svg-node, .svg-legend-item, .canvas-toolbar, .canvas-hud')) return
      if (state.selectedNodeId || state.legendTone) clearSelection()
    })

    els.canvasStage.addEventListener('dblclick', (ev) => {
      if (ev.target.closest('.svg-node, .svg-legend-item, .canvas-toolbar, .canvas-hud')) return
      fitToView(true)
    })

    window.addEventListener('keydown', (ev) => {
      const target = ev.target
      const inInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      if (inInput) return
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return

      if (ev.key >= '1' && ev.key <= '5') {
        const idx = Number(ev.key) - 1
        if (DIAGRAMS[idx]) {
          ev.preventDefault()
          selectDiagram(DIAGRAMS[idx].id)
        }
        return
      }
      if (ev.key === '/') {
        ev.preventDefault()
        els.searchInput.focus()
        els.searchInput.select()
        return
      }
      if (ev.key === '0') {
        ev.preventDefault()
        fitToView(true)
        return
      }
      if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault()
        zoomCentered(1.2)
        return
      }
      if (ev.key === '-') {
        ev.preventDefault()
        zoomCentered(1 / 1.2)
        return
      }
      if (ev.key === 't' || ev.key === 'T') {
        ev.preventDefault()
        toggleTrace()
        return
      }
      if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault()
        toggleFlow()
        return
      }
      if (ev.key === 'Escape') {
        if (state.searchQuery.length > 0) {
          els.searchInput.value = ''
          updateSearch('', false)
        } else if (state.selectedNodeId || state.legendTone) {
          clearSelection()
        } else if (window.innerWidth <= 960 && state.inspectorOpen) {
          state.inspectorOpen = false
          updateInspectorDrawer()
        }
      }
    })

    window.addEventListener('resize', () => {
      updateInspectorDrawer()
      if (!state.view.userAdjusted) fitToView(false)
    })
  }

  function init() {
    const hash = parseHash()
    const savedLang = readStorage('mico-harness-lang')
    const savedTheme = readStorage('mico-harness-theme')

    if (hash.lang === 'en' || hash.lang === 'zh') {
      state.lang = hash.lang
    } else if (savedLang === 'en' || savedLang === 'zh') {
      state.lang = savedLang
    }

    if (hash.theme && THEMES[hash.theme]) {
      state.theme = hash.theme
    } else if (savedTheme && THEMES[savedTheme]) {
      state.theme = savedTheme
    }

    if (hash.view && DIAGRAMS.some((d) => d.id === hash.view)) {
      state.activeId = hash.view
    }

    const active = getActiveDiagram()
    if (hash.node && active.nodes.some((n) => n.id === hash.node)) {
      state.selectedNodeId = hash.node
    }

    document.documentElement.dataset.theme = state.theme
    renderChromeText()
    updateInspectorDrawer()
    renderDiagramSvg()
    renderSearchUi()
    renderInspector()
    bindEvents()
    window.requestAnimationFrame(() => fitToView(false))
    syncHash()
  }

  init()
})()`
}

function buildExplorerHtml(diagrams) {
  const embeddedThemes = {}
  for (const [id, theme] of Object.entries(THEME_TOKENS)) {
    embeddedThemes[id] = {
      id: theme.id,
      gridStyle: theme.gridStyle,
      swatch: theme.swatch,
      swatchAccent: theme.swatchAccent,
      label: theme.label,
      short: theme.short,
      diagram: theme.diagram
    }
  }

  const payload = {
    diagrams,
    themes: embeddedThemes,
    footerCopy: FOOTER_COPY
  }

  const jsonPayload = serializeEmbeddedJson(payload)

  return `<!DOCTYPE html>
<html lang="en" data-theme="paper">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mico Harness Architecture Explorer</title>
  <style>
${buildStylesheet()}
  </style>
</head>
<body>
  <div class="app-shell">
    <header class="top-header">
      <div class="top-bar">
        <div class="brand-group">
          <span class="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <rect x="2" y="2" width="5" height="5" rx="1.4" stroke="currentColor" stroke-width="1.5"/>
              <rect x="9" y="2" width="5" height="5" rx="1.4" stroke="currentColor" stroke-width="1.5"/>
              <rect x="5.5" y="9" width="5" height="5" rx="1.4" fill="currentColor"/>
              <path d="M4.5 7v2.5h1M11.5 7v2.5h-1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
          </span>
          <div class="brand-meta">
            <h1 id="brand-title" class="brand-title">Mico Harness Explorer</h1>
            <a id="docs-link" class="docs-link" href="../harness-architecture.md">Architecture Doc</a>
          </div>
        </div>

        <div class="controls-group">
          <div class="search-wrap" role="search">
            <svg class="search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="7" cy="7" r="4.8" stroke="currentColor" stroke-width="1.6"/>
              <path d="M10.8 10.8L14 14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
            <input id="search-input" class="search-input" type="text" autocomplete="off" spellcheck="false" aria-label="Search architecture nodes" placeholder="Search nodes, symbols, paths…" />
            <div class="search-meta">
              <span id="search-count" class="search-count" style="display:none"></span>
              <button id="search-prev" class="search-step-btn" type="button" style="display:none" aria-label="Previous match">↑</button>
              <button id="search-next" class="search-step-btn" type="button" style="display:none" aria-label="Next match">↓</button>
              <button id="search-clear" class="search-clear-btn" type="button" style="display:none" aria-label="Clear search">×</button>
              <span id="search-kbd" class="kbd-hint">/</span>
            </div>
          </div>

          <div id="theme-group" class="segmented" role="group" aria-label="Theme preset"></div>

          <div class="segmented" role="group" aria-label="Language">
            <button id="lang-en" class="seg-btn" type="button" aria-pressed="true">EN</button>
            <button id="lang-zh" class="seg-btn" type="button" aria-pressed="false">中文</button>
          </div>

          <button id="inspector-toggle" class="icon-btn" type="button" aria-pressed="true">Inspector</button>
        </div>
      </div>

      <nav class="tabs-bar" aria-label="Architecture views">
        <div id="tabs-list" class="tabs-list" role="tablist"></div>
        <div id="tabs-stats" class="tabs-stats"></div>
      </nav>
    </header>

    <main class="workspace">
      <section id="canvas-stage" class="canvas-stage" aria-label="Interactive architecture diagram">
        <div id="canvas-hud" class="canvas-hud"></div>

        <div id="canvas-transform" class="canvas-transform">
          <div id="diagram-frame" class="diagram-frame"></div>
        </div>

        <div class="canvas-toolbar" role="toolbar" aria-label="Canvas controls">
          <button id="zoom-out" class="tool-btn" type="button" aria-label="Zoom out">−</button>
          <button id="zoom-reset" class="tool-btn tool-zoom-readout" type="button" title="Reset zoom to 100%">100%</button>
          <button id="zoom-in" class="tool-btn" type="button" aria-label="Zoom in">+</button>
          <button id="zoom-fit" class="tool-btn" type="button">Fit (0)</button>
          <span class="tool-divider" aria-hidden="true"></span>
          <button id="trace-toggle" class="tool-btn" type="button" aria-pressed="true">Trace (T)</button>
          <button id="flow-toggle" class="tool-btn" type="button" aria-pressed="false">Flow (F)</button>
          <span class="tool-divider" aria-hidden="true"></span>
          <button id="export-svg" class="tool-btn" type="button">SVG</button>
          <button id="export-png" class="tool-btn" type="button">PNG</button>
        </div>
      </section>

      <div id="inspector-backdrop" class="inspector-backdrop"></div>
      <aside id="inspector" class="inspector" aria-label="Architecture inspector">
        <div id="inspector-scroll" class="inspector-scroll"></div>
      </aside>
    </main>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script id="harness-explorer-data" type="application/json">${jsonPayload}</script>
  <script>
${buildClientScript()}
  </script>
</body>
</html>
`
}

function main() {
  const checkOnly = process.argv.includes('--check')

  if (!existsSync(SPECS_DIR)) {
    process.stderr.write(`Specs directory not found: ${SPECS_DIR}\n`)
    process.exit(1)
  }

  const specFiles = readdirSync(SPECS_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()

  if (specFiles.length === 0) {
    process.stderr.write(`No JSON specs found in ${SPECS_DIR}\n`)
    process.exit(1)
  }

  const allErrors = []
  const compiledDiagrams = []

  for (let idx = 0; idx < specFiles.length; idx += 1) {
    const fileName = specFiles[idx]
    const fullPath = join(SPECS_DIR, fileName)
    let spec
    try {
      spec = JSON.parse(readFileSync(fullPath, 'utf8'))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      allErrors.push(`[${fileName}] Failed to parse JSON: ${detail}`)
      continue
    }

    const errors = validateSpec(spec, fileName)
    if (errors.length > 0) {
      allErrors.push(...errors)
      continue
    }

    compiledDiagrams.push(compileDiagram(spec, idx))
  }

  if (allErrors.length > 0) {
    process.stderr.write(`Explorer build failed with ${allErrors.length} error(s):\n`)
    for (const err of allErrors) {
      process.stderr.write(`  - ${err}\n`)
    }
    process.exit(1)
  }

  const html = buildExplorerHtml(compiledDiagrams)

  if (checkOnly) {
    if (!existsSync(OUTPUT_PATH)) {
      process.stderr.write(
        `Missing generated explorer HTML: ${OUTPUT_PATH}. Run node scripts/docs/build-harness-explorer.mjs to generate.\n`
      )
      process.exit(1)
    }
    const existing = readFileSync(OUTPUT_PATH, 'utf8')
    if (existing !== html) {
      process.stderr.write(
        `Stale generated explorer HTML: ${OUTPUT_PATH}. Run node scripts/docs/build-harness-explorer.mjs to regenerate.\n`
      )
      process.exit(1)
    }
    process.stdout.write(
      `Verified ${OUTPUT_PATH} (${Buffer.byteLength(html, 'utf8')} bytes, ${compiledDiagrams.length} views, ${LOCALES.length} locales).\n`
    )
    return
  }

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true })
  writeFileSync(OUTPUT_PATH, html, 'utf8')
  process.stdout.write(
    `Built ${OUTPUT_PATH} (${Buffer.byteLength(html, 'utf8')} bytes, ${compiledDiagrams.length} views, ${LOCALES.length} locales).\n`
  )
}

main()
