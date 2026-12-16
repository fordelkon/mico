import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SPECS_DIR = join(ROOT_DIR, 'docs/diagrams/harness/specs')
const OUTPUT_DIR = join(ROOT_DIR, 'docs/diagrams/harness')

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

const FOOTER_COPY = {
  en: {
    prefix: 'Mico Harness Architecture · Grounded in refactor/harness-foundation',
    stats: (nodes, sources) => `${nodes} components · ${sources} verified source files`
  },
  zh: {
    prefix: 'Mico Harness 架构图谱 · 基于 refactor/harness-foundation 源码实证生成',
    stats: (nodes, sources) => `${nodes} 个组件 · ${sources} 处已校验源码路径`
  }
}

const HEADER_HEIGHT = 112
const FOOTER_HEIGHT = 34
const GROUP_HEADER_CLEARANCE = 40
const GROUP_INNER_MARGIN = 10
const MIN_NODE_CLEARANCE = 10
const NODE_PAD_LEFT = 14
const NODE_PAD_RIGHT = 12
const NODE_PAD_Y = 10
const CORNER_RADIUS = 10

const CJK_CHAR_RE =
  /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F「」『』【】（）《》，。、：；！？—]/
const NARROW_ASCII_RE = /[iljtfr1.,:;|'!\s]/
const WIDE_ASCII_RE = /[WM@%&]/
const UPPER_ASCII_RE = /[A-Z]/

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

function isBoolean(value) {
  return value === true || value === false
}

function isLocalizedText(value) {
  return isPlainRecord(value) && isNonEmptyString(value.en) && isNonEmptyString(value.zh)
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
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
  cursorY += codeBoxH

  const totalNeededHeight = cursorY + NODE_PAD_Y
  return {
    innerWidth,
    codeInnerWidth,
    badgeText,
    badgeY,
    titleLines,
    titleStartY,
    subtitleLines,
    subtitleStartY,
    codeLines,
    codeBoxY,
    codeBoxH,
    totalNeededHeight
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

function rectsOverlap(a, b, clearance = 0) {
  return (
    a.x < b.x + b.w + clearance &&
    a.x + a.w + clearance > b.x &&
    a.y < b.y + b.h + clearance &&
    a.y + a.h + clearance > b.y
  )
}

function segmentIntersectsRect(a, b, rect) {
  let t0 = 0
  let t1 = 1
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const checks = [
    [-dx, a[0] - rect.x],
    [dx, rect.x + rect.w - a[0]],
    [-dy, a[1] - rect.y],
    [dy, rect.y + rect.h - a[1]]
  ]
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false
    } else {
      const r = q / p
      if (p < 0) {
        if (r > t1) return false
        if (r > t0) t0 = r
      } else {
        if (r < t0) return false
        if (r < t1) t1 = r
      }
    }
  }
  return t1 >= t0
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

function validateSpec(spec, filePath) {
  const errors = []
  const prefix = `[${spec?.id ?? filePath}]`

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
  } else {
    for (const item of spec.legend) {
      if (!isPlainRecord(item) || !VALID_ROLES.has(item.role) || !isLocalizedText(item.label)) {
        errors.push(`${prefix} Invalid legend item.`)
      }
    }
  }
  if (!Array.isArray(spec.groups)) errors.push(`${prefix} Missing groups array.`)
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    errors.push(`${prefix} Missing non-empty nodes array.`)
  }
  if (!Array.isArray(spec.edges)) errors.push(`${prefix} Missing edges array.`)

  if (errors.length > 0) return errors

  const canvasWidth = spec.canvas.width
  const canvasHeight = resolveCanvasHeight(spec)
  const canvasPadding = spec.canvas.padding
  const maxHeaderWidth = canvasWidth - canvasPadding * 2

  for (const lang of LOCALES) {
    const diagramNum = spec.id.slice(0, 2)
    const eyebrowBase = DIAGRAM_EYEBROW[spec.diagramType]?.[lang] ?? spec.diagramType.toUpperCase()
    const eyebrowW = Math.ceil(
      measureTextWidth(`${eyebrowBase} · ${diagramNum}`, 10, false, true) + 20
    )
    const titleW = measureTextWidth(spec.title[lang], 19, false, true)
    if (eyebrowW + 12 + titleW > maxHeaderWidth) {
      errors.push(`${prefix} Header title (${lang}) overflows canvas width.`)
    }
    const subtitleW = measureTextWidth(spec.subtitle[lang], 12, false, false)
    if (subtitleW > maxHeaderWidth) {
      errors.push(`${prefix} Header subtitle (${lang}) overflows canvas width.`)
    }
    let legendWidth = 0
    for (const item of spec.legend) {
      legendWidth += Math.ceil(measureTextWidth(item.label[lang], 10.5, false, false) + 28) + 8
    }
    if (legendWidth - 8 > maxHeaderWidth) {
      errors.push(`${prefix} Header legend (${lang}) overflows canvas width.`)
    }
  }

  const groupMap = new Map()
  for (const group of spec.groups) {
    if (!isNonEmptyString(group.id)) {
      errors.push(`${prefix} Group missing id.`)
      continue
    }
    if (groupMap.has(group.id)) {
      errors.push(`${prefix} Duplicate group id: ${group.id}`)
      continue
    }
    if (!isLocalizedText(group.label)) {
      errors.push(`${prefix} Group ${group.id} missing bilingual label.`)
    }
    if (group.badge !== undefined && !isLocalizedText(group.badge)) {
      errors.push(`${prefix} Group ${group.id} has invalid bilingual badge.`)
    }
    if (!VALID_TONES.has(group.tone)) {
      errors.push(`${prefix} Group ${group.id} has invalid tone: ${String(group.tone)}`)
    }
    if (group.dashed !== undefined && !isBoolean(group.dashed)) {
      errors.push(`${prefix} Group ${group.id} dashed must be boolean.`)
    }
    if (
      !isFiniteNumber(group.x) ||
      !isFiniteNumber(group.y) ||
      !isFiniteNumber(group.w) ||
      !isFiniteNumber(group.h)
    ) {
      errors.push(`${prefix} Group ${group.id} has invalid geometry.`)
      continue
    }
    if (
      group.x < canvasPadding - 1 ||
      group.x + group.w > canvasWidth - canvasPadding + 1 ||
      group.y < HEADER_HEIGHT + 4 ||
      group.y + group.h > canvasHeight - FOOTER_HEIGHT - 8
    ) {
      errors.push(
        `${prefix} Group ${group.id} (${group.x},${group.y},${group.w}x${group.h}) overflows canvas (${canvasWidth}x${canvasHeight}).`
      )
    }
    for (const lang of LOCALES) {
      const badgeW = group.badge
        ? Math.ceil(measureTextWidth(group.badge[lang], 10, false, true) + 18) + 9
        : 0
      const labelW = measureTextWidth(group.label[lang], 12, false, true)
      if (14 + badgeW + labelW > group.w - 10) {
        errors.push(`${prefix} Group ${group.id} header (${lang}) overflows group width.`)
      }
    }
    groupMap.set(group.id, group)
  }

  for (let i = 0; i < spec.groups.length; i += 1) {
    for (let j = i + 1; j < spec.groups.length; j += 1) {
      const a = spec.groups[i]
      const b = spec.groups[j]
      if (rectsOverlap(a, b, 0)) {
        errors.push(`${prefix} Groups ${a.id} and ${b.id} overlap.`)
      }
    }
  }

  const nodeMap = new Map()
  const verifiedSources = new Set()

  for (const node of spec.nodes) {
    if (!isNonEmptyString(node.id)) {
      errors.push(`${prefix} Node missing id.`)
      continue
    }
    if (nodeMap.has(node.id)) {
      errors.push(`${prefix} Duplicate node id: ${node.id}`)
      continue
    }
    if (!VALID_ROLES.has(node.role)) {
      errors.push(`${prefix} Node ${node.id} invalid role: ${String(node.role)}`)
    }
    if (!VALID_TONES.has(node.tone)) {
      errors.push(`${prefix} Node ${node.id} invalid tone: ${String(node.tone)}`)
    }
    if (node.badge !== undefined && !isLocalizedText(node.badge)) {
      errors.push(`${prefix} Node ${node.id} invalid badge.`)
    }
    if (!isLocalizedText(node.title)) {
      errors.push(`${prefix} Node ${node.id} missing bilingual title.`)
    }
    if (node.subtitle !== undefined && !isLocalizedText(node.subtitle)) {
      errors.push(`${prefix} Node ${node.id} invalid bilingual subtitle.`)
    }
    if (node.code !== undefined && !isNonEmptyString(node.code)) {
      errors.push(`${prefix} Node ${node.id} invalid code string.`)
    }
    if (!Array.isArray(node.sources) || node.sources.length === 0) {
      errors.push(`${prefix} Node ${node.id} must cite at least one verified source path.`)
    } else {
      for (const sourcePath of node.sources) {
        if (!isNonEmptyString(sourcePath)) {
          errors.push(`${prefix} Node ${node.id} has empty source path.`)
          continue
        }
        const absolute = resolve(ROOT_DIR, sourcePath)
        if (!existsSync(absolute)) {
          errors.push(`${prefix} Node ${node.id} cites missing source path: ${sourcePath}`)
        } else {
          verifiedSources.add(sourcePath)
        }
      }
    }
    if (!Array.isArray(node.symbols) || node.symbols.length === 0) {
      errors.push(`${prefix} Node ${node.id} must declare symbols.`)
    }
    if (
      !isPlainRecord(node.invariants) ||
      !Array.isArray(node.invariants.en) ||
      node.invariants.en.length === 0 ||
      !Array.isArray(node.invariants.zh) ||
      node.invariants.zh.length === 0
    ) {
      errors.push(`${prefix} Node ${node.id} missing bilingual invariants array.`)
    }
    if (
      !isFiniteNumber(node.x) ||
      !isFiniteNumber(node.y) ||
      !isFiniteNumber(node.w) ||
      !isFiniteNumber(node.h)
    ) {
      errors.push(`${prefix} Node ${node.id} invalid geometry.`)
      continue
    }
    if (
      node.x < canvasPadding - 1 ||
      node.x + node.w > canvasWidth - canvasPadding + 1 ||
      node.y < HEADER_HEIGHT + 4 ||
      node.y + node.h > canvasHeight - FOOTER_HEIGHT - 8
    ) {
      errors.push(
        `${prefix} Node ${node.id} (${node.x},${node.y},${node.w}x${node.h}) overflows canvas.`
      )
    }

    if (node.group !== undefined && node.group !== null) {
      const group = groupMap.get(node.group)
      if (!group) {
        errors.push(`${prefix} Node ${node.id} references unknown group ${String(node.group)}.`)
      } else {
        const minX = group.x + GROUP_INNER_MARGIN
        const maxX = group.x + group.w - GROUP_INNER_MARGIN
        const minY = group.y + GROUP_HEADER_CLEARANCE
        const maxY = group.y + group.h - GROUP_INNER_MARGIN
        if (node.x < minX || node.x + node.w > maxX || node.y < minY || node.y + node.h > maxY) {
          errors.push(
            `${prefix} Node ${node.id} does not fit inside group ${group.id} (node: [${node.x},${node.y}]..[${node.x + node.w},${node.y + node.h}], group inner: [${minX},${minY}]..[${maxX},${maxY}]).`
          )
        }
      }
    }

    for (const lang of LOCALES) {
      const layout = layoutNodeText(node, lang)
      if (layout.totalNeededHeight > node.h) {
        errors.push(
          `${prefix} Node ${node.id} (${lang}) text height ${Math.ceil(layout.totalNeededHeight)}px exceeds node.h ${node.h}px.`
        )
      }
      for (const line of layout.titleLines) {
        const w = measureTextWidth(line, 12.5, false, true)
        if (w > layout.innerWidth + 1) {
          errors.push(
            `${prefix} Node ${node.id} (${lang}) title line overflows (${Math.ceil(w)}px > ${layout.innerWidth}px): "${line}"`
          )
        }
      }
      for (const line of layout.subtitleLines) {
        const w = measureTextWidth(line, 10.75, false)
        if (w > layout.innerWidth + 1) {
          errors.push(
            `${prefix} Node ${node.id} (${lang}) subtitle line overflows (${Math.ceil(w)}px > ${layout.innerWidth}px): "${line}"`
          )
        }
      }
      for (const line of layout.codeLines) {
        const w = measureTextWidth(line, 9.75, true)
        if (w > layout.codeInnerWidth + 1) {
          errors.push(
            `${prefix} Node ${node.id} (${lang}) code line overflows (${Math.ceil(w)}px > ${layout.codeInnerWidth}px): "${line}"`
          )
        }
      }
    }

    nodeMap.set(node.id, node)
  }

  for (let i = 0; i < spec.nodes.length; i += 1) {
    for (let j = i + 1; j < spec.nodes.length; j += 1) {
      const a = spec.nodes[i]
      const b = spec.nodes[j]
      if (rectsOverlap(a, b, MIN_NODE_CLEARANCE - 0.1)) {
        errors.push(
          `${prefix} Nodes ${a.id} and ${b.id} overlap or violate ${MIN_NODE_CLEARANCE}px clearance.`
        )
      }
    }
  }

  const edgeIds = new Set()
  const labelRectsByLang = { en: [], zh: [] }

  for (const edge of spec.edges) {
    if (!isNonEmptyString(edge.id)) {
      errors.push(`${prefix} Edge missing id.`)
      continue
    }
    if (edgeIds.has(edge.id)) {
      errors.push(`${prefix} Duplicate edge id: ${edge.id}`)
      continue
    }
    edgeIds.add(edge.id)

    const fromNode = nodeMap.get(edge.from)
    const toNode = nodeMap.get(edge.to)
    if (!fromNode) errors.push(`${prefix} Edge ${edge.id} references unknown from: ${edge.from}`)
    if (!toNode) errors.push(`${prefix} Edge ${edge.id} references unknown to: ${edge.to}`)
    if (!VALID_SIDES.has(edge.fromSide)) {
      errors.push(`${prefix} Edge ${edge.id} invalid fromSide: ${String(edge.fromSide)}`)
    }
    if (!VALID_SIDES.has(edge.toSide)) {
      errors.push(`${prefix} Edge ${edge.id} invalid toSide: ${String(edge.toSide)}`)
    }
    if (!VALID_EDGE_STYLES.has(edge.style)) {
      errors.push(`${prefix} Edge ${edge.id} invalid style: ${String(edge.style)}`)
    }
    if (!VALID_TONES.has(edge.tone)) {
      errors.push(`${prefix} Edge ${edge.id} invalid tone: ${String(edge.tone)}`)
    }
    if (edge.label !== undefined && !isLocalizedText(edge.label)) {
      errors.push(`${prefix} Edge ${edge.id} invalid bilingual label.`)
    }
    if (!fromNode || !toNode) continue

    if (edge.waypoints !== undefined) {
      if (!Array.isArray(edge.waypoints)) {
        errors.push(`${prefix} Edge ${edge.id} waypoints must be an array.`)
        continue
      }
      for (const pt of edge.waypoints) {
        if (
          !Array.isArray(pt) ||
          pt.length !== 2 ||
          !isFiniteNumber(pt[0]) ||
          !isFiniteNumber(pt[1])
        ) {
          errors.push(`${prefix} Edge ${edge.id} has malformed waypoint.`)
          continue
        }
        if (
          pt[0] < 8 ||
          pt[0] > canvasWidth - 8 ||
          pt[1] < HEADER_HEIGHT ||
          pt[1] > canvasHeight - FOOTER_HEIGHT
        ) {
          errors.push(
            `${prefix} Edge ${edge.id} waypoint (${pt[0]},${pt[1]}) is outside canvas bounds.`
          )
        }
      }
    }

    const points = buildEdgePoints(edge, fromNode, toNode)
    for (let i = 0; i < points.length - 1; i += 1) {
      const segA = points[i]
      const segB = points[i + 1]
      for (const node of spec.nodes) {
        if (node.id === edge.from || node.id === edge.to) continue
        if (segmentIntersectsRect(segA, segB, node)) {
          errors.push(
            `${prefix} Edge ${edge.id} segment (${segA[0]},${segA[1]})->(${segB[0]},${segB[1]}) crosses node ${node.id}.`
          )
        }
      }
    }
    for (const lang of LOCALES) {
      const labelRect = computeEdgeLabelRect(edge, points, lang)
      if (!labelRect) continue
      if (
        labelRect.x < 8 ||
        labelRect.x + labelRect.w > canvasWidth - 8 ||
        labelRect.y < HEADER_HEIGHT ||
        labelRect.y + labelRect.h > canvasHeight - FOOTER_HEIGHT
      ) {
        errors.push(`${prefix} Edge ${edge.id} (${lang}) label pill escapes canvas bounds.`)
      }
      for (const node of spec.nodes) {
        if (rectsOverlap(labelRect, node, 1)) {
          errors.push(
            `${prefix} Edge ${edge.id} (${lang}) label "${labelRect.text}" overlaps node ${node.id}.`
          )
        }
      }
      for (const other of labelRectsByLang[lang]) {
        if (rectsOverlap(labelRect, other.rect, 2)) {
          errors.push(
            `${prefix} Edge ${edge.id} (${lang}) label overlaps edge ${other.edgeId} label.`
          )
        }
      }
      labelRectsByLang[lang].push({ edgeId: edge.id, rect: labelRect })
    }
  }

  return errors
}

function buildStyleBlock() {
  return `<style>
    svg {
      --bg-canvas: #FAF9F6;
      --bg-dot: #E4E1DA;
      --bg-card: #FFFFFF;
      --bg-code: #F4F3EE;
      --bg-pill: #FAF9F6;
      --ink-primary: #18181B;
      --ink-secondary: #52525B;
      --ink-muted: #71717A;
      --hairline: #E4E1DA;

      --tone-slate-stroke: #64748B;
      --tone-slate-border: #CBD5E1;
      --tone-slate-group: #F1F5F9;
      --tone-slate-badge-bg: #E2E8F0;
      --tone-slate-badge-fg: #334155;

      --tone-indigo-stroke: #4338CA;
      --tone-indigo-border: #A5B4FC;
      --tone-indigo-group: #EEF2FF;
      --tone-indigo-badge-bg: #E0E7FF;
      --tone-indigo-badge-fg: #3730A3;

      --tone-teal-stroke: #0F766E;
      --tone-teal-border: #5EEAD4;
      --tone-teal-group: #F0FDFA;
      --tone-teal-badge-bg: #CCFBF1;
      --tone-teal-badge-fg: #115E59;

      --tone-emerald-stroke: #047857;
      --tone-emerald-border: #6EE7B7;
      --tone-emerald-group: #ECFDF5;
      --tone-emerald-badge-bg: #D1FAE5;
      --tone-emerald-badge-fg: #065F46;

      --tone-amber-stroke: #B45309;
      --tone-amber-border: #FCD34D;
      --tone-amber-group: #FFFBEB;
      --tone-amber-badge-bg: #FEF3C7;
      --tone-amber-badge-fg: #92400E;

      --tone-rose-stroke: #BE123C;
      --tone-rose-border: #FDA4AF;
      --tone-rose-group: #FFF1F2;
      --tone-rose-badge-bg: #FFE4E6;
      --tone-rose-badge-fg: #9F1239;

      --tone-violet-stroke: #6D28D9;
      --tone-violet-border: #C4B5FD;
      --tone-violet-group: #F5F3FF;
      --tone-violet-badge-bg: #EDE9FE;
      --tone-violet-badge-fg: #5B21B6;

      font-family: Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      svg {
        --bg-canvas: #0F172A;
        --bg-dot: #1E293B;
        --bg-card: #1E293B;
        --bg-code: #0F172A;
        --bg-pill: #0F172A;
        --ink-primary: #F1F5F9;
        --ink-secondary: #94A3B8;
        --ink-muted: #64748B;
        --hairline: #334155;

        --tone-slate-stroke: #94A3B8;
        --tone-slate-border: #475569;
        --tone-slate-group: #1E293B;
        --tone-slate-badge-bg: #334155;
        --tone-slate-badge-fg: #E2E8F0;

        --tone-indigo-stroke: #818CF8;
        --tone-indigo-border: #4F46E5;
        --tone-indigo-group: #1E1B4B;
        --tone-indigo-badge-bg: #312E81;
        --tone-indigo-badge-fg: #C7D2FE;

        --tone-teal-stroke: #2DD4BF;
        --tone-teal-border: #0D9488;
        --tone-teal-group: #042F2E;
        --tone-teal-badge-bg: #115E59;
        --tone-teal-badge-fg: #99F6E4;

        --tone-emerald-stroke: #34D399;
        --tone-emerald-border: #059669;
        --tone-emerald-group: #022C22;
        --tone-emerald-badge-bg: #065F46;
        --tone-emerald-badge-fg: #A7F3D0;

        --tone-amber-stroke: #FBBF24;
        --tone-amber-border: #D97706;
        --tone-amber-group: #451A03;
        --tone-amber-badge-bg: #78350F;
        --tone-amber-badge-fg: #FDE68A;

        --tone-rose-stroke: #FB7185;
        --tone-rose-border: #E11D48;
        --tone-rose-group: #4C0519;
        --tone-rose-badge-bg: #881337;
        --tone-rose-badge-fg: #FECDD3;

        --tone-violet-stroke: #A78BFA;
        --tone-violet-border: #7C3AED;
        --tone-violet-group: #2E1065;
        --tone-violet-badge-bg: #4C1D95;
        --tone-violet-badge-fg: #DDD6FE;
      }
    }
    .title { font-size: 19px; font-weight: 700; fill: var(--ink-primary); letter-spacing: -0.015em; }
    .subtitle { font-size: 12px; font-weight: 400; fill: var(--ink-secondary); }
    .eyebrow { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; }
    .legend-label { font-size: 10.5px; font-weight: 500; fill: var(--ink-secondary); }
    .group-badge { font-size: 10px; font-weight: 700; letter-spacing: 0.04em; }
    .group-label { font-size: 12px; font-weight: 600; fill: var(--ink-primary); paint-order: stroke; stroke: var(--bg-canvas); stroke-width: 5px; stroke-linejoin: round; }
    .node-badge { font-size: 9.5px; font-weight: 700; letter-spacing: 0.03em; }
    .node-title { font-size: 12.5px; font-weight: 700; fill: var(--ink-primary); }
    .node-subtitle { font-size: 10.75px; font-weight: 400; fill: var(--ink-secondary); }
    .node-code { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.75px; font-weight: 500; fill: var(--ink-primary); }
    .edge-label { font-size: 10px; font-weight: 600; }
    .footer-text { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; fill: var(--ink-muted); }
  </style>`
}

function renderMarkers() {
  const parts = []
  for (const tone of VALID_TONES) {
    parts.push(
      `    <marker id="arrow-${tone}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--tone-${tone}-stroke)"/>`,
      '    </marker>'
    )
  }
  return parts.join('\n')
}

function renderHeader(spec, lang, width) {
  const pad = spec.canvas.padding
  const diagramNum = spec.id.slice(0, 2)
  const eyebrowBase = DIAGRAM_EYEBROW[spec.diagramType]?.[lang] ?? spec.diagramType.toUpperCase()
  const eyebrowText = `${eyebrowBase} · ${diagramNum}`
  const eyebrowW = Math.ceil(measureTextWidth(eyebrowText, 10, false, true) + 20)

  const lines = [
    '  <g id="diagram-header">',
    `    <rect x="${pad}" y="18" width="${eyebrowW}" height="20" rx="10" fill="var(--tone-indigo-badge-bg)"/>`,
    `    <text x="${pad + 10}" y="31.5" class="eyebrow" fill="var(--tone-indigo-badge-fg)">${escapeXml(eyebrowText)}</text>`,
    `    <text x="${pad + eyebrowW + 12}" y="34" class="title">${escapeXml(spec.title[lang])}</text>`,
    `    <text x="${pad}" y="58" class="subtitle">${escapeXml(spec.subtitle[lang])}</text>`
  ]

  let lx = pad
  const ly = 74
  for (const item of spec.legend) {
    const tone = item.tone ?? ROLE_DEFAULT_TONE[item.role] ?? 'slate'
    const labelText = item.label[lang]
    const itemW = Math.ceil(measureTextWidth(labelText, 10.5, false, false) + 28)
    lines.push(
      `    <rect x="${lx}" y="${ly}" width="${itemW}" height="20" rx="10" fill="var(--tone-${tone}-group)" stroke="var(--tone-${tone}-border)" stroke-width="1"/>`,
      `    <circle cx="${lx + 10}" cy="${ly + 10}" r="3.5" fill="var(--tone-${tone}-stroke)"/>`,
      `    <text x="${lx + 18}" y="${ly + 13.5}" class="legend-label">${escapeXml(labelText)}</text>`
    )
    lx += itemW + 8
  }

  lines.push(
    `    <line x1="${pad}" y1="${HEADER_HEIGHT - 6}" x2="${width - pad}" y2="${HEADER_HEIGHT - 6}" stroke="var(--hairline)" stroke-width="1"/>`,
    '  </g>'
  )
  return lines.join('\n')
}

function renderGroupBoxes(spec) {
  const lines = ['  <g id="diagram-groups">']
  for (const group of spec.groups) {
    const dashAttr = group.dashed ? ' stroke-dasharray="6 4"' : ''
    lines.push(
      `    <rect id="${escapeXml(group.id)}" x="${group.x}" y="${group.y}" width="${group.w}" height="${group.h}" rx="12" fill="var(--tone-${group.tone}-group)" fill-opacity="0.62" stroke="var(--tone-${group.tone}-border)" stroke-width="1.35"${dashAttr}/>`
    )
  }
  lines.push('  </g>')
  return lines.join('\n')
}

function renderGroupHeaders(spec, lang) {
  const lines = ['  <g id="diagram-group-headers">']
  for (const group of spec.groups) {
    const badgeText = group.badge ? group.badge[lang] : ''
    const badgeW =
      badgeText.length > 0 ? Math.ceil(measureTextWidth(badgeText, 10, false, true) + 18) : 0
    lines.push(`    <g id="${escapeXml(group.id)}-header">`)
    let labelX = group.x + 14
    if (badgeText.length > 0) {
      lines.push(
        `      <rect x="${group.x + 12}" y="${group.y + 10}" width="${badgeW}" height="20" rx="6" fill="var(--tone-${group.tone}-badge-bg)"/>`,
        `      <text x="${group.x + 21}" y="${group.y + 23.5}" class="group-badge" fill="var(--tone-${group.tone}-badge-fg)">${escapeXml(badgeText)}</text>`
      )
      labelX = group.x + 12 + badgeW + 9
    }
    lines.push(
      `      <text x="${labelX}" y="${group.y + 24}" class="group-label">${escapeXml(group.label[lang])}</text>`,
      '    </g>'
    )
  }
  lines.push('  </g>')
  return lines.join('\n')
}

function renderNodes(spec, lang) {
  const lines = ['  <g id="diagram-nodes">']
  for (const node of spec.nodes) {
    const layout = layoutNodeText(node, lang)
    const bx = node.x + NODE_PAD_LEFT
    const tx = node.x + NODE_PAD_LEFT
    lines.push(
      `    <g id="${escapeXml(node.id)}">`,
      `      <rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="10" fill="var(--bg-card)" stroke="var(--tone-${node.tone}-border)" stroke-width="1.5" filter="url(#card-shadow)"/>`,
      `      <rect x="${node.x + 1}" y="${node.y + 8}" width="3.5" height="${node.h - 16}" rx="1.75" fill="var(--tone-${node.tone}-stroke)"/>`
    )

    if (layout.badgeText.length > 0) {
      const bw = Math.min(
        layout.innerWidth,
        Math.ceil(measureTextWidth(layout.badgeText, 9.8, false, true) + 16)
      )
      const by = node.y + layout.badgeY
      lines.push(
        `      <rect x="${bx}" y="${by}" width="${bw}" height="18" rx="5" fill="var(--tone-${node.tone}-badge-bg)"/>`,
        `      <text x="${bx + 8}" y="${by + 12.2}" class="node-badge" fill="var(--tone-${node.tone}-badge-fg)">${escapeXml(layout.badgeText)}</text>`
      )
    }

    for (let i = 0; i < layout.titleLines.length; i += 1) {
      const y = node.y + layout.titleStartY + 12.5 + i * 16.5
      lines.push(
        `      <text x="${tx}" y="${y.toFixed(1)}" class="node-title">${escapeXml(layout.titleLines[i])}</text>`
      )
    }

    for (let i = 0; i < layout.subtitleLines.length; i += 1) {
      const y = node.y + layout.subtitleStartY + 11 + i * 14.5
      lines.push(
        `      <text x="${tx}" y="${y.toFixed(1)}" class="node-subtitle">${escapeXml(layout.subtitleLines[i])}</text>`
      )
    }

    if (layout.codeLines.length > 0) {
      const cy = node.y + layout.codeBoxY
      lines.push(
        `      <rect x="${bx}" y="${cy.toFixed(1)}" width="${layout.innerWidth}" height="${layout.codeBoxH}" rx="5" fill="var(--bg-code)" stroke="var(--hairline)" stroke-width="0.9"/>`
      )
      for (let i = 0; i < layout.codeLines.length; i += 1) {
        const ly = cy + 12.2 + i * 13
        lines.push(
          `      <text x="${bx + 6}" y="${ly.toFixed(1)}" class="node-code">${escapeXml(layout.codeLines[i])}</text>`
        )
      }
    }

    lines.push('    </g>')
  }
  lines.push('  </g>')
  return lines.join('\n')
}

function renderEdges(spec, lang) {
  const nodeMap = new Map(spec.nodes.map((node) => [node.id, node]))
  const pathLines = ['  <g id="diagram-edges">']
  const labelLines = ['  <g id="diagram-edge-labels">']

  for (const edge of spec.edges) {
    const fromNode = nodeMap.get(edge.from)
    const toNode = nodeMap.get(edge.to)
    if (!fromNode || !toNode) continue

    const points = buildEdgePoints(edge, fromNode, toNode)
    const d = pointsToRoundedPath(points)
    const strokeWidth = edge.style === 'gate' ? '2.1' : edge.style === 'dashed' ? '1.55' : '1.75'
    const dashAttr = edge.style === 'dashed' ? ' stroke-dasharray="5 4"' : ''

    pathLines.push(
      `    <path id="${escapeXml(edge.id)}" d="${d}" fill="none" stroke="var(--tone-${edge.tone}-stroke)" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dashAttr} marker-end="url(#arrow-${edge.tone})"/>`
    )

    const labelRect = computeEdgeLabelRect(edge, points, lang)
    if (labelRect) {
      const pillFill =
        edge.style === 'gate' ? `var(--tone-${edge.tone}-badge-bg)` : 'var(--bg-pill)'
      const pillStroke = `var(--tone-${edge.tone}-border)`
      const pillTextFill = `var(--tone-${edge.tone}-badge-fg)`
      labelLines.push(
        `    <g id="${escapeXml(edge.id)}-label">`,
        `      <rect x="${labelRect.x}" y="${labelRect.y}" width="${labelRect.w}" height="${labelRect.h}" rx="6" fill="${pillFill}" stroke="${pillStroke}" stroke-width="1"/>`,
        `      <text x="${labelRect.cx}" y="${labelRect.cy + 3.5}" text-anchor="middle" class="edge-label" fill="${pillTextFill}">${escapeXml(labelRect.text)}</text>`,
        '    </g>'
      )
    }
  }

  pathLines.push('  </g>')
  labelLines.push('  </g>')
  return `${pathLines.join('\n')}\n${labelLines.join('\n')}`
}

function renderFooter(spec, lang, width, height) {
  const pad = spec.canvas.padding
  const uniqueSources = new Set()
  for (const node of spec.nodes) {
    for (const src of node.sources) uniqueSources.add(src)
  }
  const copy = FOOTER_COPY[lang]
  const lineY = height - FOOTER_HEIGHT
  const textY = height - 13
  return [
    '  <g id="diagram-footer">',
    `    <line x1="${pad}" y1="${lineY}" x2="${width - pad}" y2="${lineY}" stroke="var(--hairline)" stroke-width="1"/>`,
    `    <text x="${pad}" y="${textY}" class="footer-text">${escapeXml(copy.prefix)}</text>`,
    `    <text x="${width - pad}" y="${textY}" text-anchor="end" class="footer-text">${escapeXml(copy.stats(spec.nodes.length, uniqueSources.size))}</text>`,
    '  </g>'
  ].join('\n')
}

function renderSvg(spec, lang) {
  const width = spec.canvas.width
  const height = resolveCanvasHeight(spec)
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title-${escapeXml(spec.id)} desc-${escapeXml(spec.id)}">`,
    `  <title id="title-${escapeXml(spec.id)}">${escapeXml(spec.title[lang])}</title>`,
    `  <desc id="desc-${escapeXml(spec.id)}">${escapeXml(spec.subtitle[lang])}</desc>`,
    '  <defs>',
    '    <pattern id="dot-grid" width="20" height="20" patternUnits="userSpaceOnUse">',
    '      <circle cx="1.5" cy="1.5" r="1" fill="var(--bg-dot)"/>',
    '    </pattern>',
    '    <filter id="card-shadow" x="-6%" y="-6%" width="112%" height="118%">',
    '      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#0F172A" flood-opacity="0.06"/>',
    '    </filter>',
    renderMarkers(),
    '  </defs>',
    `  ${buildStyleBlock()}`,
    `  <rect width="${width}" height="${height}" fill="var(--bg-canvas)"/>`,
    `  <rect width="${width}" height="${height}" fill="url(#dot-grid)"/>`,
    renderHeader(spec, lang, width),
    renderGroupBoxes(spec),
    renderNodes(spec, lang),
    renderEdges(spec, lang),
    renderGroupHeaders(spec, lang),
    renderFooter(spec, lang, width, height),
    '</svg>',
    ''
  ].join('\n')
}

function outputPathFor(specId, lang) {
  const suffix = lang === 'en' ? '.svg' : '.zh-CN.svg'
  return join(OUTPUT_DIR, `${specId}${suffix}`)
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

  if (!checkOnly) {
    mkdirSync(OUTPUT_DIR, { recursive: true })
  }

  const allErrors = []
  const summaryRows = []

  for (const fileName of specFiles) {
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

    const width = spec.canvas.width
    const height = resolveCanvasHeight(spec)
    const uniqueSources = new Set()
    for (const node of spec.nodes) {
      for (const src of node.sources) uniqueSources.add(src)
    }

    for (const lang of LOCALES) {
      const svg = renderSvg(spec, lang)
      const targetPath = outputPathFor(spec.id, lang)
      if (checkOnly) {
        if (!existsSync(targetPath)) {
          allErrors.push(`[${spec.id}] Missing generated SVG (${lang}): ${targetPath}`)
        } else {
          const existing = readFileSync(targetPath, 'utf8')
          if (existing !== svg) {
            allErrors.push(
              `[${spec.id}] Stale generated SVG (${lang}): ${targetPath}. Run node scripts/docs/render-harness-diagrams.mjs to regenerate.`
            )
          }
        }
      } else {
        writeFileSync(targetPath, svg, 'utf8')
      }
    }

    summaryRows.push(
      `PASS ${spec.id} (${width}x${height}) · ${spec.nodes.length} nodes · ${spec.edges.length} edges · ${uniqueSources.size} sources · 2 locales`
    )
  }

  if (allErrors.length > 0) {
    process.stderr.write(`Diagram validation failed with ${allErrors.length} error(s):\n`)
    for (const err of allErrors) {
      process.stderr.write(`  - ${err}\n`)
    }
    process.exit(1)
  }

  for (const row of summaryRows) {
    process.stdout.write(`${row}\n`)
  }
  const totalSvgs = summaryRows.length * LOCALES.length
  const modeLabel = checkOnly ? 'Verified' : 'Rendered'
  process.stdout.write(
    `${modeLabel} ${totalSvgs} SVGs across ${summaryRows.length} specs with 0 geometry errors and 0 missing sources.\n`
  )
}

main()
