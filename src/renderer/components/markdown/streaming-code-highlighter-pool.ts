import { createHighlighterCore, type HighlighterCore, type ThemedToken } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages } from 'shiki/langs'
import { compactAndCoalesceLines } from './streaming-code-token-lines'

const themeLoaders = {
  'catppuccin-latte': () => import('@shikijs/themes/catppuccin-latte'),
  'catppuccin-mocha': () => import('@shikijs/themes/catppuccin-mocha'),
  dracula: () => import('@shikijs/themes/dracula'),
  'github-dark': () => import('@shikijs/themes/github-dark'),
  'github-light': () => import('@shikijs/themes/github-light'),
  'gruvbox-dark-medium': () => import('@shikijs/themes/gruvbox-dark-medium'),
  'gruvbox-light-medium': () => import('@shikijs/themes/gruvbox-light-medium'),
  'material-theme-lighter': () => import('@shikijs/themes/material-theme-lighter'),
  'material-theme-palenight': () => import('@shikijs/themes/material-theme-palenight'),
  monokai: () => import('@shikijs/themes/monokai'),
  nord: () => import('@shikijs/themes/nord'),
  'one-dark-pro': () => import('@shikijs/themes/one-dark-pro'),
  'rose-pine-dawn': () => import('@shikijs/themes/rose-pine-dawn'),
  'rose-pine-moon': () => import('@shikijs/themes/rose-pine-moon'),
  'solarized-dark': () => import('@shikijs/themes/solarized-dark'),
  'solarized-light': () => import('@shikijs/themes/solarized-light'),
  'tokyo-night': () => import('@shikijs/themes/tokyo-night'),
  'vitesse-dark': () => import('@shikijs/themes/vitesse-dark'),
  'vitesse-light': () => import('@shikijs/themes/vitesse-light')
}

type CodeHighlightThemes = { dark: string; light: string }

type StaticCodeHighlight = {
  isFallback: boolean
  lines: ThemedToken[][]
  rawTail: string
}

const DEFAULT_THEMES: CodeHighlightThemes = { dark: 'github-dark', light: 'github-light' }
const STATIC_HIGHLIGHT_CACHE_MAX_ENTRIES = 128
const STATIC_HIGHLIGHT_CACHE_MAX_CODE_LENGTH = 50_000

const highlighterPool = new Map<string, Promise<HighlighterCore>>()
const resolvedHighlighterPool = new Map<string, HighlighterCore>()
const languageLoadsByHighlighter = new WeakMap<HighlighterCore, Map<string, Promise<void>>>()
const loadedLanguagesByHighlighter = new WeakMap<HighlighterCore, Set<string>>()
const staticHighlightCache = new Map<string, ThemedToken[][]>()

function fnv1a64(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let index = 0; index < input.length; index += 1) {
    const ch = input.charCodeAt(index)
    h1 = Math.imul(h1 ^ (ch & 0xff), 0x01000193)
    h1 = Math.imul(h1 ^ (ch >>> 8), 0x01000193)
    h2 = Math.imul(h2 ^ ch ^ index, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

function getThemesKey(themes: CodeHighlightThemes): string {
  return `${themes.light}\u0000${themes.dark}`
}

function getStaticCacheKey(code: string, language: string, themes: CodeHighlightThemes): string {
  const head = code.length <= 32 ? code : code.slice(0, 32)
  const tail = code.length <= 32 ? '' : code.slice(-32)
  return `${getThemesKey(themes)}\u0000${language}\u0000${code.length}\u0000${fnv1a64(code)}\u0000${head}\u0000${tail}`
}

function getCachedStaticTokens(
  code: string,
  language: string,
  themes: CodeHighlightThemes
): ThemedToken[][] | null {
  if (code.length > STATIC_HIGHLIGHT_CACHE_MAX_CODE_LENGTH) return null
  const key = getStaticCacheKey(code, language, themes)
  const cached = staticHighlightCache.get(key)
  if (!cached) return null

  staticHighlightCache.delete(key)
  staticHighlightCache.set(key, cached)
  return cached
}

function setCachedStaticTokens(
  code: string,
  language: string,
  themes: CodeHighlightThemes,
  lines: ThemedToken[][]
): void {
  if (code.length > STATIC_HIGHLIGHT_CACHE_MAX_CODE_LENGTH) return
  const key = getStaticCacheKey(code, language, themes)
  staticHighlightCache.set(key, lines)
  if (staticHighlightCache.size > STATIC_HIGHLIGHT_CACHE_MAX_ENTRIES) {
    const oldestKey = staticHighlightCache.keys().next().value
    if (oldestKey !== undefined) staticHighlightCache.delete(oldestKey)
  }
}

async function createDefaultHighlighter(themes: CodeHighlightThemes): Promise<HighlighterCore> {
  // SAFETY: theme IDs come from the validated app registry; unknown persisted values are rejected below.
  const lightTheme = themeLoaders[themes.light as keyof typeof themeLoaders]
  // SAFETY: theme IDs come from the validated app registry; unknown persisted values are rejected below.
  const darkTheme = themeLoaders[themes.dark as keyof typeof themeLoaders]
  if (!lightTheme || !darkTheme) throw new Error('Unsupported syntax highlighting theme.')

  return createHighlighterCore({
    // The renderer CSP disallows WASM compilation, so use the browser-safe regex engine.
    engine: createJavaScriptRegexEngine(),
    langs: [],
    themes: [lightTheme(), darkTheme()]
  })
}

async function loadPooledHighlighter(
  key: string,
  themes: CodeHighlightThemes
): Promise<HighlighterCore> {
  try {
    const highlighter = await createDefaultHighlighter(themes)
    resolvedHighlighterPool.set(key, highlighter)
    return highlighter
  } catch (error) {
    highlighterPool.delete(key)
    throw error
  }
}

function getPooledHighlighter(themes: CodeHighlightThemes): Promise<HighlighterCore> {
  const key = getThemesKey(themes)
  const existing = highlighterPool.get(key)
  if (existing) return existing

  const pending = loadPooledHighlighter(key, themes)
  highlighterPool.set(key, pending)
  return pending
}

function isLanguageLoaded(highlighter: HighlighterCore, language: string): boolean {
  const loaded = loadedLanguagesByHighlighter.get(highlighter)
  if (loaded?.has(language)) return true
  if (highlighter.getLoadedLanguages().includes(language)) {
    if (loaded) loaded.add(language)
    else loadedLanguagesByHighlighter.set(highlighter, new Set([language]))
    return true
  }
  return false
}

async function ensureLanguageLoaded(highlighter: HighlighterCore, language: string): Promise<void> {
  if (isLanguageLoaded(highlighter, language)) return

  // SAFETY: the runtime fence value is used only for a lookup; unsupported values are rejected below.
  const languageLoader = bundledLanguages[language as keyof typeof bundledLanguages]
  if (!languageLoader) throw new Error('Unsupported syntax highlighting language.')

  let pendingByLanguage = languageLoadsByHighlighter.get(highlighter)
  if (!pendingByLanguage) {
    pendingByLanguage = new Map()
    languageLoadsByHighlighter.set(highlighter, pendingByLanguage)
  }

  const existing = pendingByLanguage.get(language)
  if (existing) return existing

  const task = (async () => {
    try {
      await highlighter.loadLanguage(languageLoader)
      let loaded = loadedLanguagesByHighlighter.get(highlighter)
      if (!loaded) {
        loaded = new Set()
        loadedLanguagesByHighlighter.set(highlighter, loaded)
      }
      loaded.add(language)
    } finally {
      pendingByLanguage.delete(language)
    }
  })()

  pendingByLanguage.set(language, task)
  return task
}

function cacheStaticTokens({
  code,
  language,
  lines,
  themes = DEFAULT_THEMES
}: {
  code: string
  language?: string
  lines: ThemedToken[][]
  themes?: CodeHighlightThemes
}): void {
  if (!code || !language || lines.length === 0) return
  setCachedStaticTokens(code, language, themes, lines)
}

function tokenizeCode(
  highlighter: HighlighterCore,
  code: string,
  language: string,
  themes: CodeHighlightThemes
): ThemedToken[][] {
  const cached = getCachedStaticTokens(code, language, themes)
  if (cached) return cached

  const lines = compactAndCoalesceLines(
    highlighter.codeToTokens(code, { lang: language, themes }).tokens
  )
  setCachedStaticTokens(code, language, themes, lines)
  return lines
}

function highlightCodeSync({
  code,
  language,
  themes = DEFAULT_THEMES
}: {
  code: string
  language?: string
  themes?: CodeHighlightThemes
}): ThemedToken[][] | null {
  if (!language || !Object.hasOwn(bundledLanguages, language)) return null
  if (!code) return []

  const cached = getCachedStaticTokens(code, language, themes)
  if (cached) return cached

  const highlighter = resolvedHighlighterPool.get(getThemesKey(themes))
  if (!highlighter || !isLanguageLoaded(highlighter, language)) return null

  try {
    return tokenizeCode(highlighter, code, language, themes)
  } catch {
    return null
  }
}

async function highlightCodeStatic({
  code,
  language,
  themes = DEFAULT_THEMES
}: {
  code: string
  language?: string
  themes?: CodeHighlightThemes
}): Promise<StaticCodeHighlight> {
  if (!language || !Object.hasOwn(bundledLanguages, language)) {
    return { isFallback: true, lines: [], rawTail: code }
  }
  if (!code) {
    return { isFallback: false, lines: [], rawTail: '' }
  }

  const syncLines = highlightCodeSync({ code, language, themes })
  if (syncLines) {
    return { isFallback: false, lines: syncLines, rawTail: '' }
  }

  try {
    const highlighter = await getPooledHighlighter(themes)
    await ensureLanguageLoaded(highlighter, language)
    const lines = tokenizeCode(highlighter, code, language, themes)
    return { isFallback: false, lines, rawTail: '' }
  } catch {
    return { isFallback: true, lines: [], rawTail: code }
  }
}

export {
  type CodeHighlightThemes,
  cacheStaticTokens,
  DEFAULT_THEMES,
  ensureLanguageLoaded,
  getCachedStaticTokens,
  getPooledHighlighter,
  highlightCodeStatic,
  highlightCodeSync,
  setCachedStaticTokens,
  tokenizeCode
}
