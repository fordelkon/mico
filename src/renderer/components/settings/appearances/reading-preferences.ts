import { PermissionModeSchema, ThinkingSelectionSchema } from '@mico/coding-agent/contracts'
import type { LegacyPreferencesMigration } from '@shared/ipc/schemas/preferences'
import * as React from 'react'
import * as z from 'zod'
import './reading-preferences.css'

const strictReadingFields = {
  interfaceFont: z.enum(['default', 'system', 'noto']),
  codeFont: z.enum(['jetbrains', 'system', 'menlo', 'consolas']),
  replyFont: z.enum(['serif', 'sans']),
  fontSize: z.number().min(13).max(22).multipleOf(0.5),
  lineHeight: z.enum(['compact', 'normal', 'loose']),
  density: z.enum(['compact', 'calm', 'comfortable']),
  width: z.enum(['narrow', 'standard', 'wide', 'full']),
  lineNumbers: z.boolean(),
  wrap: z.boolean()
}

const strictChatFields = {
  readAloud: z.boolean(),
  voice: z.string().max(1024),
  rate: z.number().min(0.5).max(2),
  markdown: z.boolean(),
  foldTimeline: z.boolean(),
  reasoning: z.enum(['collapsed', 'streaming', 'expanded']),
  tools: z.enum(['errors', 'edits', 'all']),
  sendKey: z.enum(['enter', 'modified']),
  followUp: z.enum(['queue', 'steer'])
}

const readingFields = {
  interfaceFont: strictReadingFields.interfaceFont.catch('default'),
  codeFont: strictReadingFields.codeFont.catch('jetbrains'),
  replyFont: strictReadingFields.replyFont.catch('serif'),
  fontSize: strictReadingFields.fontSize.catch(15.5),
  lineHeight: strictReadingFields.lineHeight.catch('normal'),
  density: strictReadingFields.density.catch('calm'),
  width: strictReadingFields.width.catch('standard'),
  lineNumbers: strictReadingFields.lineNumbers.catch(true),
  wrap: strictReadingFields.wrap.catch(false)
}
const chatFields = {
  readAloud: strictChatFields.readAloud.catch(false),
  voice: strictChatFields.voice.catch(''),
  rate: strictChatFields.rate.catch(1),
  markdown: strictChatFields.markdown.catch(true),
  foldTimeline: strictChatFields.foldTimeline.catch(true),
  reasoning: strictChatFields.reasoning.catch('collapsed'),
  tools: strictChatFields.tools.catch('errors'),
  sendKey: strictChatFields.sendKey.catch('enter'),
  followUp: strictChatFields.followUp.catch('queue')
}

const readingSchema = z.object(readingFields)
const chatSchema = z.object(chatFields)
const schema = z.object({ ...readingFields, ...chatFields })
const strictSchema = z.strictObject({ ...strictReadingFields, ...strictChatFields })

type ReadingPreferences = z.infer<typeof schema>
const defaultReading = readingSchema.parse({})
const defaultChat = chatSchema.parse({})
const STORAGE_KEY = 'mico.reading.v1'
const listeners = new Set<() => void>()

function read(): ReadingPreferences {
  try {
    return schema.parse(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}'))
  } catch {
    return schema.parse({})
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
    const parsed = strictSchema.safeParse({ ...current, ...patch })
    if (!parsed.success) {
      setError('Invalid display preference value. Check the setting and try again.')
      return
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed.data))
    } catch {
      setError('Mico could not save this preference. Check local storage and try again.')
      return
    }
    setError(null)
    current = parsed.data
    for (const listener of listeners) listener()
  }
  return { preferences, save, error }
}

const LegacyDepthSchema = z.union([z.literal('last'), ThinkingSelectionSchema])

interface LegacyReadingHostMigration {
  hasLegacyKeys: boolean
  payload: LegacyPreferencesMigration
}

/** Reads legacy host-authoritative keys from raw localStorage without applying defaults. */
function readLegacyReadingHostMigration(): LegacyReadingHostMigration {
  try {
    const rawText = window.localStorage.getItem(STORAGE_KEY)
    if (!rawText) return { hasLegacyKeys: false, payload: {} }
    const raw = z.record(z.string(), z.json()).safeParse(JSON.parse(rawText))
    if (!raw.success) return { hasLegacyKeys: false, payload: {} }
    const hasPerm = Object.hasOwn(raw.data, 'defaultPermissionMode')
    const hasDepth = Object.hasOwn(raw.data, 'thinkingDepth')
    if (!hasPerm && !hasDepth) return { hasLegacyKeys: false, payload: {} }
    const payload: LegacyPreferencesMigration = {}
    if (hasPerm) {
      const parsedPerm = PermissionModeSchema.safeParse(raw.data.defaultPermissionMode)
      if (parsedPerm.success) payload.defaultPermissionMode = parsedPerm.data
    }
    if (hasDepth) {
      const parsedDepth = LegacyDepthSchema.safeParse(raw.data.thinkingDepth)
      if (parsedDepth.success) payload.thinkingDepth = parsedDepth.data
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
    const next = schema.parse(JSON.parse(rawText))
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
