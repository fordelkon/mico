import {
  PERMISSION_MODES,
  type PermissionMode,
  THINKING_SELECTIONS,
  type ThinkingSelection
} from '@mico/protocol'
import type { LegacyPreferencesMigration } from '@shared/ipc/schemas/preferences'
import * as React from 'react'
import './reading-preferences.css'

const INTERFACE_FONTS = ['default', 'system', 'noto'] as const
const CODE_FONTS = ['jetbrains', 'system', 'menlo', 'consolas'] as const
const REPLY_FONTS = ['serif', 'sans'] as const
const LINE_HEIGHTS = ['compact', 'normal', 'loose'] as const
const DENSITIES = ['compact', 'calm', 'comfortable'] as const
const WIDTHS = ['narrow', 'standard', 'wide', 'full'] as const
const REASONING_DISPLAYS = ['collapsed', 'streaming', 'expanded'] as const
const TOOL_DISPLAYS = ['errors', 'edits', 'all'] as const
const SEND_KEYS = ['enter', 'modified'] as const
const FOLLOW_UP_MODES = ['queue', 'steer'] as const

type InterfaceFont = (typeof INTERFACE_FONTS)[number]
type CodeFont = (typeof CODE_FONTS)[number]
type ReplyFont = (typeof REPLY_FONTS)[number]
type LineHeight = (typeof LINE_HEIGHTS)[number]
type ReadingDensity = (typeof DENSITIES)[number]
type ReadingWidth = (typeof WIDTHS)[number]
type ReasoningDisplay = (typeof REASONING_DISPLAYS)[number]
type ToolDisplay = (typeof TOOL_DISPLAYS)[number]
type SendKey = (typeof SEND_KEYS)[number]
type FollowUpMode = (typeof FOLLOW_UP_MODES)[number]

interface ReadingOnlyPreferences {
  interfaceFont: InterfaceFont
  codeFont: CodeFont
  replyFont: ReplyFont
  fontSize: number
  lineHeight: LineHeight
  density: ReadingDensity
  width: ReadingWidth
  lineNumbers: boolean
  wrap: boolean
}

interface ChatOnlyPreferences {
  readAloud: boolean
  voice: string
  rate: number
  markdown: boolean
  foldTimeline: boolean
  reasoning: ReasoningDisplay
  tools: ToolDisplay
  sendKey: SendKey
  followUp: FollowUpMode
}

type ReadingPreferences = ReadingOnlyPreferences & ChatOnlyPreferences

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonObject | JsonArray
type JsonObject = { readonly [key: string]: JsonValue | undefined }
type JsonArray = readonly JsonValue[]

const defaultReading: ReadingOnlyPreferences = {
  interfaceFont: 'default',
  codeFont: 'jetbrains',
  replyFont: 'serif',
  fontSize: 15.5,
  lineHeight: 'normal',
  density: 'calm',
  width: 'standard',
  lineNumbers: true,
  wrap: false
}

const defaultChat: ChatOnlyPreferences = {
  readAloud: false,
  voice: '',
  rate: 1,
  markdown: true,
  foldTimeline: true,
  reasoning: 'collapsed',
  tools: 'errors',
  sendKey: 'enter',
  followUp: 'queue'
}

const defaultPreferences: ReadingPreferences = {
  ...defaultReading,
  ...defaultChat
}

const ALLOWED_PREFERENCE_KEYS: ReadonlySet<string> = new Set(Object.keys(defaultPreferences))

function isPlainJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && Object.prototype.toString.call(value) === '[object Object]'
}

function isStringValue(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === '[object Number]' && Number.isFinite(value)
}

function isBooleanValue(value: JsonValue | undefined): value is boolean {
  return value === true || value === false
}

function parseEnumValue<T extends string>(
  value: JsonValue | undefined,
  allowed: readonly T[]
): T | undefined {
  for (const candidate of allowed) {
    if (value === candidate) return candidate
  }
  return undefined
}

function parseFontSize(value: JsonValue | undefined): number | undefined {
  if (!isFiniteNumber(value)) return undefined
  if (value < 13 || value > 22 || !Number.isInteger(value * 2)) return undefined
  return value
}

function parseVoice(value: JsonValue | undefined): string | undefined {
  if (!isStringValue(value) || value.length > 1024) return undefined
  return value
}

function parseRate(value: JsonValue | undefined): number | undefined {
  if (!isFiniteNumber(value) || value < 0.5 || value > 2) return undefined
  return value
}

function parseJsonObject(rawText: string): JsonObject | null {
  try {
    const parsed: JsonValue = JSON.parse(rawText)
    return isPlainJsonObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseReadingPreferencesLenient(raw: JsonObject | null): ReadingPreferences {
  if (!raw) return { ...defaultPreferences }
  return {
    interfaceFont:
      parseEnumValue(raw.interfaceFont, INTERFACE_FONTS) ?? defaultReading.interfaceFont,
    codeFont: parseEnumValue(raw.codeFont, CODE_FONTS) ?? defaultReading.codeFont,
    replyFont: parseEnumValue(raw.replyFont, REPLY_FONTS) ?? defaultReading.replyFont,
    fontSize: parseFontSize(raw.fontSize) ?? defaultReading.fontSize,
    lineHeight: parseEnumValue(raw.lineHeight, LINE_HEIGHTS) ?? defaultReading.lineHeight,
    density: parseEnumValue(raw.density, DENSITIES) ?? defaultReading.density,
    width: parseEnumValue(raw.width, WIDTHS) ?? defaultReading.width,
    lineNumbers: isBooleanValue(raw.lineNumbers) ? raw.lineNumbers : defaultReading.lineNumbers,
    wrap: isBooleanValue(raw.wrap) ? raw.wrap : defaultReading.wrap,
    readAloud: isBooleanValue(raw.readAloud) ? raw.readAloud : defaultChat.readAloud,
    voice: parseVoice(raw.voice) ?? defaultChat.voice,
    rate: parseRate(raw.rate) ?? defaultChat.rate,
    markdown: isBooleanValue(raw.markdown) ? raw.markdown : defaultChat.markdown,
    foldTimeline: isBooleanValue(raw.foldTimeline) ? raw.foldTimeline : defaultChat.foldTimeline,
    reasoning: parseEnumValue(raw.reasoning, REASONING_DISPLAYS) ?? defaultChat.reasoning,
    tools: parseEnumValue(raw.tools, TOOL_DISPLAYS) ?? defaultChat.tools,
    sendKey: parseEnumValue(raw.sendKey, SEND_KEYS) ?? defaultChat.sendKey,
    followUp: parseEnumValue(raw.followUp, FOLLOW_UP_MODES) ?? defaultChat.followUp
  }
}

function parseReadingPreferencesStrict(raw: JsonObject): ReadingPreferences | null {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PREFERENCE_KEYS.has(key)) return null
  }
  const interfaceFont = parseEnumValue(raw.interfaceFont, INTERFACE_FONTS)
  const codeFont = parseEnumValue(raw.codeFont, CODE_FONTS)
  const replyFont = parseEnumValue(raw.replyFont, REPLY_FONTS)
  const fontSize = parseFontSize(raw.fontSize)
  const lineHeight = parseEnumValue(raw.lineHeight, LINE_HEIGHTS)
  const density = parseEnumValue(raw.density, DENSITIES)
  const width = parseEnumValue(raw.width, WIDTHS)
  const voice = parseVoice(raw.voice)
  const rate = parseRate(raw.rate)
  const reasoning = parseEnumValue(raw.reasoning, REASONING_DISPLAYS)
  const tools = parseEnumValue(raw.tools, TOOL_DISPLAYS)
  const sendKey = parseEnumValue(raw.sendKey, SEND_KEYS)
  const followUp = parseEnumValue(raw.followUp, FOLLOW_UP_MODES)

  if (
    interfaceFont === undefined ||
    codeFont === undefined ||
    replyFont === undefined ||
    fontSize === undefined ||
    lineHeight === undefined ||
    density === undefined ||
    width === undefined ||
    !isBooleanValue(raw.lineNumbers) ||
    !isBooleanValue(raw.wrap) ||
    !isBooleanValue(raw.readAloud) ||
    voice === undefined ||
    rate === undefined ||
    !isBooleanValue(raw.markdown) ||
    !isBooleanValue(raw.foldTimeline) ||
    reasoning === undefined ||
    tools === undefined ||
    sendKey === undefined ||
    followUp === undefined
  ) {
    return null
  }

  return {
    interfaceFont,
    codeFont,
    replyFont,
    fontSize,
    lineHeight,
    density,
    width,
    lineNumbers: raw.lineNumbers,
    wrap: raw.wrap,
    readAloud: raw.readAloud,
    voice,
    rate,
    markdown: raw.markdown,
    foldTimeline: raw.foldTimeline,
    reasoning,
    tools,
    sendKey,
    followUp
  }
}

const STORAGE_KEY = 'mico.reading.v1'
const listeners = new Set<() => void>()

function read(): ReadingPreferences {
  try {
    const rawText = window.localStorage.getItem(STORAGE_KEY)
    return parseReadingPreferencesLenient(rawText ? parseJsonObject(rawText) : null)
  } catch {
    return { ...defaultPreferences }
  }
}

let current = read()
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function useReadingPreferences(): ReadingPreferences {
  return React.useSyncExternalStore(subscribe, () => current)
}

interface ReadingEditorState {
  preferences: ReadingPreferences
  save: (patch: Partial<ReadingPreferences>) => void
  error: string | null
}

function useReadingEditor(): ReadingEditorState {
  const preferences = useReadingPreferences()
  const [error, setError] = React.useState<string | null>(null)
  const save = (patch: Partial<ReadingPreferences>): void => {
    const parsed = parseReadingPreferencesStrict({ ...current, ...patch })
    if (!parsed) {
      setError('Invalid display preference value. Check the setting and try again.')
      return
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed))
    } catch {
      setError('Mico could not save this preference. Check local storage and try again.')
      return
    }
    setError(null)
    current = parsed
    for (const listener of listeners) listener()
  }
  return { preferences, save, error }
}

const LEGACY_THINKING_DEPTHS: readonly ('last' | ThinkingSelection)[] = [
  'last',
  ...THINKING_SELECTIONS
]

function parsePermissionMode(value: JsonValue | undefined): PermissionMode | undefined {
  return parseEnumValue(value, PERMISSION_MODES)
}

function parseLegacyThinkingDepth(
  value: JsonValue | undefined
): 'last' | ThinkingSelection | undefined {
  return parseEnumValue(value, LEGACY_THINKING_DEPTHS)
}

interface LegacyReadingHostMigration {
  hasLegacyKeys: boolean
  payload: LegacyPreferencesMigration
}

/** Reads legacy host-authoritative keys from raw localStorage without applying defaults. */
function readLegacyReadingHostMigration(): LegacyReadingHostMigration {
  try {
    const rawText = window.localStorage.getItem(STORAGE_KEY)
    if (!rawText) return { hasLegacyKeys: false, payload: {} }
    const raw = parseJsonObject(rawText)
    if (!raw) return { hasLegacyKeys: false, payload: {} }
    const hasPerm = Object.hasOwn(raw, 'defaultPermissionMode')
    const hasDepth = Object.hasOwn(raw, 'thinkingDepth')
    if (!hasPerm && !hasDepth) return { hasLegacyKeys: false, payload: {} }
    const payload: LegacyPreferencesMigration = {}
    if (hasPerm) {
      const parsedPerm = parsePermissionMode(raw.defaultPermissionMode)
      if (parsedPerm !== undefined) payload.defaultPermissionMode = parsedPerm
    }
    if (hasDepth) {
      const parsedDepth = parseLegacyThinkingDepth(raw.thinkingDepth)
      if (parsedDepth !== undefined) payload.thinkingDepth = parsedDepth
    }
    return { hasLegacyKeys: true, payload }
  } catch {
    return { hasLegacyKeys: false, payload: {} }
  }
}

/** Removes migrated host keys from localStorage while preserving current UI typography settings. */
function stripLegacyReadingHostKeys(): void {
  try {
    const rawText = window.localStorage.getItem(STORAGE_KEY)
    if (!rawText) return
    const next = parseReadingPreferencesLenient(parseJsonObject(rawText))
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    current = next
    for (const listener of listeners) listener()
  } catch {
    // Ignore storage write errors; host migration is already durable and idempotent.
  }
}

const readingInterfaceFonts = {
  default: '',
  system:
    '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
  noto: '"Noto Sans SC", system-ui, sans-serif'
} as const
const readingCodeFonts = {
  jetbrains: '',
  system: 'ui-monospace, monospace',
  menlo: 'Menlo, ui-monospace, monospace',
  consolas: 'Consolas, ui-monospace, monospace'
} as const
const readingWidths = { narrow: '38rem', standard: '48rem', wide: '64rem', full: '100%' } as const
const readingProseMeasures = {
  narrow: '60ch',
  standard: '66ch',
  wide: '76ch',
  full: '82ch'
} as const
const readingWidthLeadingOffsets = {
  narrow: '0',
  standard: '0',
  wide: '0.06',
  full: '0.1'
} as const
const readingLineHeights = { compact: '1.5', normal: '1.65', loose: '1.85' } as const

function useReadingLayout(): ReadingPreferences['density'] {
  const { interfaceFont, codeFont, replyFont, fontSize, lineHeight, width, density } =
    useReadingPreferences()
  React.useLayoutEffect(() => {
    const root = document.documentElement
    const { style } = root
    const values = {
      '--font-family-sans': readingInterfaceFonts[interfaceFont],
      '--font-family-mono': readingCodeFonts[codeFont],
      '--chat-column-max-width': readingWidths[width],
      '--chat-prose-measure': readingProseMeasures[width],
      '--chat-width-leading-offset': readingWidthLeadingOffsets[width],
      '--chat-reply-size': `${fontSize}px`,
      '--chat-reply-leading': readingLineHeights[lineHeight],
      '--chat-reply-font': `var(--font-${replyFont})`
    }
    for (const [name, value] of Object.entries(values)) style.setProperty(name, value)
    root.dataset.replyFont = replyFont
    return () => {
      for (const name of Object.keys(values)) style.removeProperty(name)
      delete root.dataset.replyFont
    }
  }, [codeFont, interfaceFont, replyFont, fontSize, lineHeight, width])
  return density
}

export {
  defaultChat,
  defaultReading,
  type ReadingPreferences,
  readingCodeFonts,
  readingInterfaceFonts,
  readingLineHeights,
  readingProseMeasures,
  readingWidthLeadingOffsets,
  readingWidths,
  readLegacyReadingHostMigration,
  stripLegacyReadingHostKeys,
  useReadingEditor,
  useReadingLayout,
  useReadingPreferences
}
