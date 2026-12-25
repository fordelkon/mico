import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { useAppearance } from '../appearance-provider'

import type { StreamingCodeHighlight, StreamingCodeHighlighter } from './streaming-code-highlighter'

type StreamingCodeHighlighterModule = typeof import('./streaming-code-highlighter')
type ShikiLangsModule = typeof import('shiki/langs')

type LoadedHighlightRuntime = {
  bundledLanguages: ShikiLangsModule['bundledLanguages']
  highlighter: StreamingCodeHighlighterModule
}

type StreamingCodeHighlightOptions = {
  code: string
  isStreaming: boolean
  language?: string
}

type StreamingCodeHighlightState = {
  isFallback: boolean
  source: { code: string; language?: string }
  tokenLines: ThemedToken[][] | null
}

type InternalHighlightState = StreamingCodeHighlightState & {
  themesKey: string
}

type StreamingCodeHighlightSession = {
  code: string
  highlighter: StreamingCodeHighlighter
  isStreaming: boolean
  language: string
  stableCode: string
  themesKey: string
}

const PLAIN_TEXT_LANGUAGES = new Set(['plaintext', 'text', 'txt'])

let loadedHighlightRuntime: LoadedHighlightRuntime | null = null
let highlightRuntimePromise: Promise<LoadedHighlightRuntime> | null = null

function getLoadedHighlightRuntime(): LoadedHighlightRuntime | null {
  return loadedHighlightRuntime
}

function loadHighlightRuntime(): Promise<LoadedHighlightRuntime> {
  if (loadedHighlightRuntime) return Promise.resolve(loadedHighlightRuntime)
  if (!highlightRuntimePromise) {
    highlightRuntimePromise = Promise.all([
      import('./streaming-code-highlighter'),
      import('shiki/langs')
    ])
      .then(([highlighter, langs]) => {
        const runtime: LoadedHighlightRuntime = {
          bundledLanguages: langs.bundledLanguages,
          highlighter
        }
        loadedHighlightRuntime = runtime
        return runtime
      })
      .catch((error) => {
        highlightRuntimePromise = null
        throw error
      })
  }
  return highlightRuntimePromise
}

const rawCodeState = (
  code: string,
  themesKey: string,
  language?: string
): InternalHighlightState => ({
  isFallback: true,
  source: { code, language },
  themesKey,
  tokenLines: null
})

function isSupportedLanguage(
  bundledLanguages: ShikiLangsModule['bundledLanguages'],
  language: string
): boolean {
  return Object.hasOwn(bundledLanguages, language)
}

function useStreamingCodeHighlight({
  code,
  isStreaming,
  language
}: StreamingCodeHighlightOptions): StreamingCodeHighlightState {
  const { theme } = useAppearance()
  const themes = theme.shikiThemes
  const themesKey = `${themes.light}:${themes.dark}`
  const [state, setState] = React.useState<InternalHighlightState>(() =>
    rawCodeState(code, themesKey, language)
  )
  const generationRef = React.useRef(0)
  const sessionRef = React.useRef<StreamingCodeHighlightSession | null>(null)
  const highlightableLanguage =
    language && !PLAIN_TEXT_LANGUAGES.has(language) ? language : undefined
  // While streaming an opening fence before the first code byte arrives (`code === ''`),
  // the info string can still be mid-token (`j` -> `js` -> `json`), so defer grammar loads.
  const canHighlight = Boolean(highlightableLanguage) && code.length > 0
  const hasExactState =
    !state.isFallback &&
    state.source.code === code &&
    state.source.language === language &&
    state.themesKey === themesKey &&
    state.tokenLines !== null

  const syncTokenLines = React.useMemo(() => {
    if (isStreaming || hasExactState || !canHighlight || !highlightableLanguage) return null
    const runtime = getLoadedHighlightRuntime()
    if (!runtime || !isSupportedLanguage(runtime.bundledLanguages, highlightableLanguage)) {
      return null
    }
    return runtime.highlighter.highlightCodeSync({
      code,
      language: highlightableLanguage,
      themes
    })
  }, [canHighlight, code, hasExactState, highlightableLanguage, isStreaming, themes])

  const getExactTokenLines = React.useEffectEvent((): ThemedToken[][] | null =>
    hasExactState ? state.tokenLines : null
  )

  const publishHighlight = React.useEffectEvent((highlight: StreamingCodeHighlight) => {
    setState({
      isFallback: highlight.isFallback,
      source: { code, language },
      themesKey,
      tokenLines: highlight.isFallback ? null : highlight.lines
    })
  })

  React.useEffect(() => {
    const clearSession = (): void => {
      const previousSession = sessionRef.current
      sessionRef.current = null
      void previousSession?.highlighter.dispose()
    }

    if (!canHighlight || !highlightableLanguage) {
      generationRef.current += 1
      clearSession()
      return
    }

    const startStreamingSession = (
      runtime: LoadedHighlightRuntime,
      generation: number,
      stableCode: string
    ): void => {
      const previousSession = sessionRef.current
      if (!stableCode) {
        sessionRef.current = null
        void previousSession?.highlighter.dispose()
        return
      }

      const highlighter = runtime.highlighter.createStreamingCodeHighlighter({
        onTokens: (highlight) => {
          if (generation !== generationRef.current) return

          publishHighlight(highlight)
        },
        themes
      })
      const session: StreamingCodeHighlightSession = {
        code,
        highlighter,
        isStreaming,
        language: highlightableLanguage,
        stableCode,
        themesKey
      }
      sessionRef.current = session
      void previousSession?.highlighter.dispose()

      void highlighter.update({ code, isStreaming, language: highlightableLanguage })
    }

    const runtime = getLoadedHighlightRuntime()
    if (runtime) {
      if (!isSupportedLanguage(runtime.bundledLanguages, highlightableLanguage)) {
        generationRef.current += 1
        clearSession()
        return
      }

      // Settled handoff: preserve already-highlighted streaming lines in the static cache
      // before disposing the session so completion never flashes unstyled text.
      if (!isStreaming) {
        const exactTokenLines = getExactTokenLines()
        if (exactTokenLines) {
          runtime.highlighter.cacheStaticTokens({
            code,
            language: highlightableLanguage,
            lines: exactTokenLines,
            themes
          })
          generationRef.current += 1
          clearSession()
          return
        }

        if (syncTokenLines !== null) {
          generationRef.current += 1
          clearSession()
          return
        }

        const currentSession = sessionRef.current
        if (
          currentSession &&
          currentSession.language === highlightableLanguage &&
          currentSession.themesKey === themesKey &&
          code.startsWith(currentSession.code)
        ) {
          const generation = ++generationRef.current
          currentSession.code = code
          currentSession.isStreaming = false
          currentSession.stableCode = code
          void currentSession.highlighter
            .update({ code, isStreaming: false, language: highlightableLanguage })
            .then((highlight) => {
              if (generation !== generationRef.current) return
              if (!highlight.isFallback) {
                runtime.highlighter.cacheStaticTokens({
                  code,
                  language: highlightableLanguage,
                  lines: highlight.lines,
                  themes
                })
              }
              publishHighlight(highlight)
              if (sessionRef.current === currentSession) clearSession()
            })
          return
        }

        clearSession()

        const generation = ++generationRef.current
        void runtime.highlighter
          .highlightCodeStatic({ code, language: highlightableLanguage, themes })
          .then((highlight) => {
            if (generation !== generationRef.current) return
            publishHighlight(highlight)
          })
        return
      }

      const stableCode = runtime.highlighter.splitStableCode(code, isStreaming).stable
      const currentSession = sessionRef.current
      const needsNewSession =
        !currentSession ||
        currentSession.language !== highlightableLanguage ||
        !code.startsWith(currentSession.code) ||
        currentSession.themesKey !== themesKey

      if (needsNewSession) {
        startStreamingSession(runtime, ++generationRef.current, stableCode)
        return
      }

      if (currentSession.stableCode === stableCode && currentSession.isStreaming === isStreaming) {
        // The raw tail renders from current props; publishing it would add a React update per token.
        currentSession.code = code
        return
      }

      currentSession.code = code
      currentSession.isStreaming = isStreaming
      currentSession.stableCode = stableCode

      void currentSession.highlighter.update({ code, isStreaming, language: highlightableLanguage })
      return
    }

    const generation = ++generationRef.current
    void loadHighlightRuntime()
      .then((loaded) => {
        if (generation !== generationRef.current) return

        if (!isSupportedLanguage(loaded.bundledLanguages, highlightableLanguage)) {
          clearSession()
          return
        }

        if (!isStreaming) {
          clearSession()
          if (hasExactState) return

          void loaded.highlighter
            .highlightCodeStatic({ code, language: highlightableLanguage, themes })
            .then((highlight) => {
              if (generation !== generationRef.current) return
              publishHighlight(highlight)
            })
          return
        }

        const stableCode = loaded.highlighter.splitStableCode(code, isStreaming).stable
        startStreamingSession(loaded, generation, stableCode)
      })
      .catch(() => undefined)
  }, [
    canHighlight,
    code,
    hasExactState,
    highlightableLanguage,
    isStreaming,
    syncTokenLines,
    themes,
    themesKey
  ])

  React.useEffect(
    () => () => {
      generationRef.current += 1
      const session = sessionRef.current
      sessionRef.current = null
      void session?.highlighter.dispose()
    },
    []
  )

  if (syncTokenLines !== null) {
    return {
      isFallback: false,
      source: { code, language },
      tokenLines: syncTokenLines
    }
  }

  if (state.themesKey !== themesKey) {
    return { isFallback: true, source: { code, language }, tokenLines: null }
  }

  return {
    isFallback: state.isFallback,
    source: state.source,
    tokenLines: state.tokenLines
  }
}

export { useStreamingCodeHighlight }
