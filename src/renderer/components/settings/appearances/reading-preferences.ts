import { PermissionModeSchema, ThinkingSelectionSchema } from '@mico/coding-agent/contracts'
import * as React from 'react'
import * as z from 'zod'
import './reading-preferences.css'

const readingFields = {
  interfaceFont: z.enum(['default', 'system', 'noto']).catch('default'),
  codeFont: z.enum(['jetbrains', 'system', 'menlo', 'consolas']).catch('jetbrains'),
  replyFont: z.enum(['serif', 'sans']).catch('serif'),
  fontSize: z.number().min(13).max(22).multipleOf(0.5).catch(15.5),
  lineHeight: z.enum(['compact', 'normal', 'loose']).catch('normal'),
  density: z.enum(['compact', 'calm', 'comfortable']).catch('calm'),
  width: z.enum(['narrow', 'standard', 'wide', 'full']).catch('standard'),
  lineNumbers: z.boolean().catch(true),
  wrap: z.boolean().catch(false)
}
const chatFields = {
  thinkingDepth: z.union([z.literal('last'), ThinkingSelectionSchema]).catch('last'),
  readAloud: z.boolean().catch(false),
  voice: z.string().max(1024).catch(''),
  rate: z.number().min(0.5).max(2).catch(1),
  markdown: z.boolean().catch(true),
  showTokens: z.boolean().catch(true),
  foldTimeline: z.boolean().catch(true),
  reasoning: z.enum(['collapsed', 'streaming', 'expanded']).catch('collapsed'),
  tools: z.enum(['errors', 'edits', 'all']).catch('errors'),
  sendKey: z.enum(['enter', 'modified']).catch('enter'),
  followUp: z.enum(['queue', 'steer']).catch('queue')
}

const readingSchema = z.object(readingFields)
const chatSchema = z.object(chatFields)
const schema = z.object({
  ...readingFields,
  ...chatFields,
  defaultPermissionMode: PermissionModeSchema.catch('default')
})
type ReadingPreferences = z.infer<typeof schema>
const defaultReading = readingSchema.parse({})
const defaultChat = chatSchema.parse({})
const key = 'mico.reading.v1'
const listeners = new Set<() => void>()

function read(): ReadingPreferences {
  try {
    return schema.parse(JSON.parse(window.localStorage.getItem(key) ?? '{}'))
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
    const next = { ...current, ...patch }
    try {
      window.localStorage.setItem(key, JSON.stringify(next))
    } catch {
      setError('Mico could not save this preference. Check local storage and try again.')
      return
    }
    setError(null)
    current = next
    for (const listener of listeners) listener()
  }
  return { preferences, save, error }
}

const fonts = {
  default: '',
  system: 'system-ui, sans-serif',
  noto: '"Noto Sans SC", system-ui, sans-serif'
}
const codeFonts = {
  jetbrains: '',
  system: 'ui-monospace, monospace',
  menlo: 'Menlo, ui-monospace, monospace',
  consolas: 'Consolas, ui-monospace, monospace'
}
const widths = { narrow: '38rem', standard: '48rem', wide: '64rem', full: '100%' }
const leading = { compact: '1.5', normal: '1.75', loose: '2' }

function useReadingLayout(): ReadingPreferences['density'] {
  const { interfaceFont, codeFont, replyFont, fontSize, lineHeight, width, density } =
    useReadingPreferences()
  React.useLayoutEffect(() => {
    const { style } = document.documentElement
    const values = {
      '--font-family-sans': fonts[interfaceFont],
      '--font-family-mono': codeFonts[codeFont],
      '--chat-column-max-width': widths[width],
      '--chat-reply-size': `${fontSize}px`,
      '--chat-reply-leading': leading[lineHeight],
      '--chat-reply-font': `var(--font-${replyFont})`
    }
    for (const [name, value] of Object.entries(values)) style.setProperty(name, value)
    return () => {
      for (const name of Object.keys(values)) style.removeProperty(name)
    }
  }, [codeFont, interfaceFont, replyFont, fontSize, lineHeight, width])
  return density
}

export { defaultChat, defaultReading, useReadingEditor, useReadingLayout, useReadingPreferences }
