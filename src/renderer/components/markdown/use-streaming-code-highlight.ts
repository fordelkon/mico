import * as React from 'react'
import type { ThemedToken } from 'shiki/core'
import { bundledLanguages } from 'shiki/langs'

import { useAppearance } from '../appearance-provider'

import {
  createStreamingCodeHighlighter,
  highlightCodeStatic,
  highlightCodeSync,
  splitStableCode,
  type StreamingCodeHighlight,
  type StreamingCodeHighlighter
} from './streaming-code-highlighter'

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

function isSupportedLanguage(language: string): boolean {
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
  const supported = Boolean(language && isSupportedLanguage(language))
  const hasExactState =
    !state.isFallback &&
    state.source.code === code &&
    state.source.language === language &&
    state.themesKey === themesKey &&
    state.tokenLines !== null

  const syncTokenLines = React.useMemo(() => {
    if (isStreaming || hasExactState || !supported || !language) return null
    return highlightCodeSync({ code, language, themes })
  }, [code, hasExactState, isStreaming, language, supported, themes])

  const publishHighlight = React.useEffectEvent((highlight: StreamingCodeHighlight) => {
    setState({
      isFallback: highlight.isFallback,
      source: { code, language },
      themesKey,
      tokenLines: highlight.isFallback ? null : highlight.lines
    })
  })

  React.useEffect(() => {
    if (!language || !supported) {
      generationRef.current += 1
      const previousSession = sessionRef.current
      sessionRef.current = null
      void previousSession?.highlighter.dispose()
      return
    }

    // Settled blocks use the direct codeToTokens fast-path instead of spinning up TransformStreams.
    if (!isStreaming) {
      const previousSession = sessionRef.current
      if (previousSession) {
        sessionRef.current = null
        void previousSession.highlighter.dispose()
      }

      if (hasExactState || syncTokenLines !== null) {
        generationRef.current += 1
        return
      }

      const generation = ++generationRef.current
      void highlightCodeStatic({ code, language, themes }).then((highlight) => {
        if (generation !== generationRef.current) return
        publishHighlight(highlight)
      })
      return
    }

    const stableCode = splitStableCode(code, isStreaming).stable
    const currentSession = sessionRef.current
    const needsNewSession =
      !currentSession ||
      currentSession.language !== language ||
      !code.startsWith(currentSession.code) ||
      currentSession.themesKey !== themesKey

    if (needsNewSession) {
      const generation = ++generationRef.current
      const previousSession = sessionRef.current
      if (!stableCode) {
        sessionRef.current = null
        void previousSession?.highlighter.dispose()
        return
      }

      const highlighter = createStreamingCodeHighlighter({
        onTokens: (highlight) => {
          if (generation !== generationRef.current) return

          publishHighlight(highlight)
        },
        themes
      })
      const session = { code, highlighter, isStreaming, language, stableCode, themesKey }
      sessionRef.current = session
      void previousSession?.highlighter.dispose()

      void highlighter.update({ code, isStreaming, language })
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

    void currentSession.highlighter.update({ code, isStreaming, language })
  }, [code, hasExactState, isStreaming, language, supported, syncTokenLines, themes, themesKey])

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
