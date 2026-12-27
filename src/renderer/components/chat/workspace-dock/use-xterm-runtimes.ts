import { getDesktopApi, isMacPlatform } from '@renderer/api'
import { TERMINAL_SCROLLBACK_MAX_CHARS } from '@shared/ipc/constants/terminal'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import * as React from 'react'
import { readTerminalFontFamily, readXtermTheme } from './terminal-theme'

const DEFAULT_TERMINAL_COLS = 100
const DEFAULT_TERMINAL_ROWS = 30
const MIN_TERMINAL_COLS = 2
const MAX_TERMINAL_COLS = 400
const MIN_TERMINAL_ROWS = 1
const MAX_TERMINAL_ROWS = 200
const ESTIMATED_CELL_WIDTH_PX = 7.5
const ESTIMATED_CELL_HEIGHT_PX = 17

interface TerminalDimensions {
  readonly cols: number
  readonly rows: number
}

interface TerminalSessionRuntime {
  readonly sessionId: string
  term: Terminal | null
  fitAddon: FitAddon | null
  container: HTMLDivElement | null
  transcript: string
  attached: boolean
  lastCols: number
  lastRows: number
}

function clampDimension(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function appendBoundedTranscript(current: string, chunk: string): string {
  if (chunk.length === 0) return current
  if (chunk.length >= TERMINAL_SCROLLBACK_MAX_CHARS) {
    return chunk.slice(chunk.length - TERMINAL_SCROLLBACK_MAX_CHARS)
  }
  const combined = current + chunk
  if (combined.length <= TERMINAL_SCROLLBACK_MAX_CHARS) {
    return combined
  }
  return combined.slice(combined.length - TERMINAL_SCROLLBACK_MAX_CHARS)
}

interface UseXtermRuntimesOptions {
  readonly active: boolean
  readonly resolvedActiveSessionId: string | null
  readonly viewportHostRef: React.RefObject<HTMLDivElement | null>
}

function useXtermRuntimes({
  active,
  resolvedActiveSessionId,
  viewportHostRef
}: UseXtermRuntimesOptions) {
  const runtimesRef = React.useRef<Map<string, TerminalSessionRuntime>>(new Map())
  const activeRef = React.useRef(active)
  const activeSessionIdRef = React.useRef<string | null>(resolvedActiveSessionId)

  React.useEffect(() => {
    activeRef.current = active
    activeSessionIdRef.current = resolvedActiveSessionId
  }, [active, resolvedActiveSessionId])

  const getOrCreateRuntime = React.useCallback((sessionId: string): TerminalSessionRuntime => {
    const existing = runtimesRef.current.get(sessionId)
    if (existing) return existing
    const created: TerminalSessionRuntime = {
      sessionId,
      term: null,
      fitAddon: null,
      container: null,
      transcript: '',
      attached: false,
      lastCols: 0,
      lastRows: 0
    }
    runtimesRef.current.set(sessionId, created)
    return created
  }, [])

  const deleteRuntime = React.useCallback((sessionId: string): void => {
    runtimesRef.current.delete(sessionId)
  }, [])

  const writeToRuntime = React.useCallback(
    (sessionId: string, chunk: string): void => {
      if (chunk.length === 0) return
      const runtime = getOrCreateRuntime(sessionId)
      runtime.transcript = appendBoundedTranscript(runtime.transcript, chunk)
      if (runtime.term) {
        try {
          runtime.term.write(chunk)
        } catch {
          // Ignore terminal write errors during unmount or headless test environments.
        }
      }
    },
    [getOrCreateRuntime]
  )

  const resetRuntime = React.useCallback(
    (sessionId: string, scrollback: string): void => {
      const runtime = getOrCreateRuntime(sessionId)
      runtime.transcript = appendBoundedTranscript('', scrollback)
      if (runtime.term) {
        try {
          runtime.term.reset()
          if (scrollback.length > 0) {
            runtime.term.write(scrollback)
          }
        } catch {
          // Ignore terminal reset errors in headless test environments.
        }
      }
    },
    [getOrCreateRuntime]
  )

  const fitAndResizeRuntime = React.useCallback((runtime: TerminalSessionRuntime): void => {
    const { container, fitAddon, sessionId, term } = runtime
    if (!term || !fitAddon || !container) return
    if (container.clientWidth <= 0 || container.clientHeight <= 0) return
    try {
      fitAddon.fit()
    } catch {
      return
    }
    const cols = clampDimension(term.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)
    const rows = clampDimension(term.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    if (cols === runtime.lastCols && rows === runtime.lastRows) return
    runtime.lastCols = cols
    runtime.lastRows = rows
    const resizeApi = getDesktopApi()?.terminal?.resize
    if (resizeApi) {
      void resizeApi({ sessionId, cols, rows }).catch(() => undefined)
    }
  }, [])

  const estimateInitialDimensions = React.useCallback((): TerminalDimensions => {
    const currentId = activeSessionIdRef.current
    if (currentId) {
      const activeRuntime = runtimesRef.current.get(currentId)
      if (activeRuntime?.term && activeRuntime.term.cols > 0 && activeRuntime.term.rows > 0) {
        return {
          cols: clampDimension(activeRuntime.term.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS),
          rows: clampDimension(activeRuntime.term.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
        }
      }
    }
    const host = viewportHostRef.current
    if (host && host.clientWidth > 0 && host.clientHeight > 0) {
      return {
        cols: clampDimension(
          Math.floor(host.clientWidth / ESTIMATED_CELL_WIDTH_PX),
          MIN_TERMINAL_COLS,
          MAX_TERMINAL_COLS
        ),
        rows: clampDimension(
          Math.floor(host.clientHeight / ESTIMATED_CELL_HEIGHT_PX),
          MIN_TERMINAL_ROWS,
          MAX_TERMINAL_ROWS
        )
      }
    }
    return { cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS }
  }, [viewportHostRef])

  const handleMountRuntime = React.useCallback(
    (sessionId: string, container: HTMLDivElement): (() => void) => {
      const runtime = getOrCreateRuntime(sessionId)
      const term = new Terminal({
        cursorBlink: true,
        fontFamily: readTerminalFontFamily(),
        fontSize: 12,
        lineHeight: 1.35,
        scrollback: 5_000,
        theme: readXtermTheme()
      })
      const fitAddon = new FitAddon()
      term.loadAddon(fitAddon)

      runtime.term = term
      runtime.fitAddon = fitAddon
      runtime.container = container

      try {
        term.open(container)
      } catch {
        // jsdom and headless environments may omit canvas metrics required by xterm.
      }

      if (runtime.transcript.length > 0) {
        try {
          term.write(runtime.transcript)
        } catch {
          // Ignore headless write failure.
        }
      }

      const dataDisposable = term.onData((data) => {
        const writeApi = getDesktopApi()?.terminal?.write
        if (writeApi) {
          void writeApi({ sessionId, data }).catch(() => undefined)
        }
      })

      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true
        const isMac = isMacPlatform()
        const isClearShortcut = isMac
          ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
          : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
        if (isClearShortcut && event.key.toLowerCase() === 'k') {
          event.preventDefault()
          event.stopPropagation()
          runtime.transcript = ''
          try {
            term.clear()
          } catch {
            // Ignore terminal clear errors in headless environments.
          }
          return false
        }
        return true
      })

      let resizeFrameId: number | null = null
      const scheduleFit = (): void => {
        if (!activeRef.current || activeSessionIdRef.current !== sessionId) return
        if (container.clientWidth <= 0 || container.clientHeight <= 0) return
        if (resizeFrameId !== null) return
        if (window.requestAnimationFrame) {
          resizeFrameId = window.requestAnimationFrame(() => {
            resizeFrameId = null
            fitAndResizeRuntime(runtime)
          })
        } else {
          fitAndResizeRuntime(runtime)
        }
      }

      scheduleFit()

      let observer: ResizeObserver | null = null
      const ResizeObserverCtor = window.ResizeObserver
      if (ResizeObserverCtor) {
        observer = new ResizeObserverCtor(() => {
          scheduleFit()
        })
        observer.observe(container)
      }

      return () => {
        if (resizeFrameId !== null && window.cancelAnimationFrame) {
          window.cancelAnimationFrame(resizeFrameId)
        }
        observer?.disconnect()
        dataDisposable.dispose()
        try {
          term.dispose()
        } catch {
          // Ignore dispose failures during test teardown.
        }
        if (runtime.term === term) {
          runtime.term = null
          runtime.fitAddon = null
          runtime.container = null
        }
      }
    },
    [fitAndResizeRuntime, getOrCreateRuntime]
  )

  // Keep mounted xterm instances synchronized with light, dark, and preset theme updates.
  React.useEffect(() => {
    const MutationObserverCtor = window.MutationObserver
    if (!MutationObserverCtor) return
    const observer = new MutationObserverCtor(() => {
      const nextTheme = readXtermTheme()
      const nextFont = readTerminalFontFamily()
      for (const runtime of runtimesRef.current.values()) {
        if (!runtime.term) continue
        try {
          runtime.term.options.theme = nextTheme
          runtime.term.options.fontFamily = nextFont
        } catch {
          // Ignore theme update errors in headless test environments.
        }
      }
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-preset', 'data-appearance', 'style']
    })
    return () => observer.disconnect()
  }, [])

  // Refit and focus the active xterm instance whenever the tab becomes active or selection changes.
  React.useEffect(() => {
    if (!active || !resolvedActiveSessionId) return
    const runtime = runtimesRef.current.get(resolvedActiveSessionId)
    if (!runtime) return

    const applyFitAndFocus = (): void => {
      fitAndResizeRuntime(runtime)
      try {
        runtime.term?.focus()
      } catch {
        // Ignore focus failures in headless test environments.
      }
    }

    if (window.requestAnimationFrame) {
      const frameId = window.requestAnimationFrame(applyFitAndFocus)
      return () => window.cancelAnimationFrame(frameId)
    }
    applyFitAndFocus()
    return undefined
  }, [active, fitAndResizeRuntime, resolvedActiveSessionId])

  const handleClearActiveSession = React.useCallback((): void => {
    if (!resolvedActiveSessionId) return
    const runtime = runtimesRef.current.get(resolvedActiveSessionId)
    if (!runtime) return
    runtime.transcript = ''
    if (runtime.term) {
      try {
        runtime.term.clear()
      } catch {
        // Ignore terminal clear errors in headless environments.
      }
      try {
        runtime.term.focus()
      } catch {
        // Ignore focus errors in headless environments.
      }
    }
  }, [resolvedActiveSessionId])

  return {
    getOrCreateRuntime,
    deleteRuntime,
    writeToRuntime,
    resetRuntime,
    fitAndResizeRuntime,
    estimateInitialDimensions,
    handleMountRuntime,
    handleClearActiveSession
  }
}

export { type TerminalDimensions, type TerminalSessionRuntime, useXtermRuntimes }
