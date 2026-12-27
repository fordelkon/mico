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
  /** Optional container ref used to defer settled syntax highlighting until near viewport. */
  viewportRef?: React.RefObject<HTMLElement | null>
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

type StaticHighlightTask = {
  cancelled: boolean
  run: () => void
}

const PLAIN_TEXT_LANGUAGES = new Set(['plaintext', 'text', 'txt'])
const MAX_STATIC_HIGHLIGHTS_PER_FRAME = 2
const STATIC_HIGHLIGHT_FRAME_BUDGET_MS = 6
const VIEWPORT_HIGHLIGHT_ROOT_MARGIN = '400px 0px'

let loadedHighlightRuntime: LoadedHighlightRuntime | null = null
let highlightRuntimePromise: Promise<LoadedHighlightRuntime> | null = null

const pendingStaticTasks: StaticHighlightTask[] = []
let staticQueueFrameId: number | null = null

const viewportCallbacks = new WeakMap<Element, () => void>()
let sharedViewportObserver: IntersectionObserver | null = null

function getSharedViewportObserver(): IntersectionObserver | null {
  if (sharedViewportObserver) return sharedViewportObserver
  const ObserverCtor = globalThis.IntersectionObserver
  if (!ObserverCtor) return null
  sharedViewportObserver = new ObserverCtor(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const callback = viewportCallbacks.get(entry.target)
        viewportCallbacks.delete(entry.target)
        sharedViewportObserver?.unobserve(entry.target)
        callback?.()
      }
    },
    { rootMargin: VIEWPORT_HIGHLIGHT_ROOT_MARGIN, threshold: 0 }
  )
  return sharedViewportObserver
}

function observeNearViewport(element: HTMLElement, onEnter: () => void): () => void {
  const observer = getSharedViewportObserver()
  if (!observer) {
    onEnter()
    return () => undefined
  }
  viewportCallbacks.set(element, onEnter)
  observer.observe(element)
  return () => {
    viewportCallbacks.delete(element)
    observer.unobserve(element)
  }
}

function flushStaticHighlightQueue(): void {
  staticQueueFrameId = null
  let executed = 0
  const startedAt = performance.now()

  while (pendingStaticTasks.length > 0 && executed < MAX_STATIC_HIGHLIGHTS_PER_FRAME) {
    const task = pendingStaticTasks.shift()
    if (!task || task.cancelled) continue
    task.run()
    executed += 1
    if (performance.now() - startedAt >= STATIC_HIGHLIGHT_FRAME_BUDGET_MS) break
  }

  while (pendingStaticTasks.length > 0 && pendingStaticTasks[0]?.cancelled) {
    pendingStaticTasks.shift()
  }

  if (pendingStaticTasks.length > 0) {
    scheduleStaticHighlightFlush()
  }
}

function scheduleStaticHighlightFlush(): void {
  if (staticQueueFrameId !== null) return
  if (globalThis.requestAnimationFrame) {
    staticQueueFrameId = globalThis.requestAnimationFrame(flushStaticHighlightQueue)
  } else {
    staticQueueFrameId = 1
    queueMicrotask(flushStaticHighlightQueue)
  }
}

function enqueueStaticHighlight(run: () => void): () => void {
  const task: StaticHighlightTask = { cancelled: false, run }
  pendingStaticTasks.push(task)
  scheduleStaticHighlightFlush()
  return () => {
    task.cancelled = true
  }
}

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
  language,
  viewportRef
}: StreamingCodeHighlightOptions): StreamingCodeHighlightState {
  const { theme } = useAppearance()
  const themes = theme.shikiThemes
  const themesKey = `${themes.light}:${themes.dark}`
  const [state, setState] = React.useState<InternalHighlightState>(() =>
    rawCodeState(code, themesKey, language)
  )
  const shouldGateViewport =
    viewportRef !== undefined && !isStreaming && Boolean(globalThis.IntersectionObserver)
  const [hasEnteredViewport, setHasEnteredViewport] = React.useState(() => !shouldGateViewport)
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

  // O(1) exact cache hit lookup only — never run uncached Shiki tokenization during React render.
  const cachedTokenLines = React.useMemo(() => {
    if (isStreaming || hasExactState || !canHighlight || !highlightableLanguage) return null
    const runtime = getLoadedHighlightRuntime()
    if (!runtime || !isSupportedLanguage(runtime.bundledLanguages, highlightableLanguage)) {
      return null
    }
    return runtime.highlighter.getCachedStaticTokens(code, highlightableLanguage, themes)
  }, [canHighlight, code, hasExactState, highlightableLanguage, isStreaming, themes])

  const isNearViewport = hasEnteredViewport || !shouldGateViewport

  React.useEffect(() => {
    if (!shouldGateViewport || hasEnteredViewport || !canHighlight || cachedTokenLines !== null) {
      return
    }
    const element = viewportRef?.current
    if (!element) {
      setHasEnteredViewport(true)
      return
    }
    return observeNearViewport(element, () => setHasEnteredViewport(true))
  }, [cachedTokenLines, canHighlight, hasEnteredViewport, shouldGateViewport, viewportRef])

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

        if (cachedTokenLines !== null) {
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

        if (!isNearViewport) return

        const generation = ++generationRef.current
        return enqueueStaticHighlight(() => {
          if (generation !== generationRef.current) return
          void runtime.highlighter
            .highlightCodeStatic({ code, language: highlightableLanguage, themes })
            .then((highlight) => {
              if (generation !== generationRef.current) return
              publishHighlight(highlight)
            })
        })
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

    if (!isStreaming && !isNearViewport) return

    const generation = ++generationRef.current
    let cancelQueued: (() => void) | undefined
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

          const existingCached = loaded.highlighter.getCachedStaticTokens(
            code,
            highlightableLanguage,
            themes
          )
          if (existingCached) {
            publishHighlight({ isFallback: false, lines: existingCached, rawTail: '' })
            return
          }

          cancelQueued = enqueueStaticHighlight(() => {
            if (generation !== generationRef.current) return
            void loaded.highlighter
              .highlightCodeStatic({ code, language: highlightableLanguage, themes })
              .then((highlight) => {
                if (generation !== generationRef.current) return
                publishHighlight(highlight)
              })
          })
          return
        }

        const stableCode = loaded.highlighter.splitStableCode(code, isStreaming).stable
        startStreamingSession(loaded, generation, stableCode)
      })
      .catch(() => undefined)

    return () => {
      cancelQueued?.()
    }
  }, [
    cachedTokenLines,
    canHighlight,
    code,
    hasExactState,
    highlightableLanguage,
    isNearViewport,
    isStreaming,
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

  if (cachedTokenLines !== null) {
    return {
      isFallback: false,
      source: { code, language },
      tokenLines: cachedTokenLines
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
