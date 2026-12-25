import '@xterm/xterm/css/xterm.css'
import { Alert, Button, EnsureTooltipProvider, IconTooltipButton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  TERMINAL_SCROLLBACK_MAX_CHARS,
  type TerminalAttachResponse,
  type TerminalListResponse,
  type TerminalSessionSummary
} from '@shared/ipc/schemas/terminal'
import { FitAddon } from '@xterm/addon-fit'
import { type ITheme, Terminal } from '@xterm/xterm'
import {
  CircleAlertIcon,
  EraserIcon,
  ExternalLinkIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

const DEFAULT_TERMINAL_COLS = 100
const DEFAULT_TERMINAL_ROWS = 30
const MIN_TERMINAL_COLS = 2
const MAX_TERMINAL_COLS = 400
const MIN_TERMINAL_ROWS = 1
const MAX_TERMINAL_ROWS = 200
const ESTIMATED_CELL_WIDTH_PX = 7.5
const ESTIMATED_CELL_HEIGHT_PX = 17
const DEFAULT_MONO_FONT = 'ui-monospace, monospace'
const RGB_OR_HEX_PATTERN =
  /^(?:#[\da-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|\d?\.\d+))?\s*\))$/i

const EMPTY_SESSIONS: readonly TerminalSessionSummary[] = []

interface TerminalTabProps {
  readonly projectId: string | null
  readonly active: boolean
  readonly onOpenExternalTerminal?: () => void
  readonly externalTerminalLabel?: string
  readonly onRunningCountChange?: (count: number) => void
}

type TerminalConnectionState = 'connected' | 'connecting' | 'exited'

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

interface ScopedTerminalSessionsState {
  readonly projectId: string | null
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly sessions: readonly TerminalSessionSummary[]
  readonly activeSessionId: string | null
  readonly closedAll: boolean
  readonly error: string | null
}

interface ScopedActionError {
  readonly projectId: string | null
  readonly message: string
}

interface InFlightListRequest {
  readonly projectId: string
  readonly promise: Promise<TerminalListResponse>
}

interface InFlightCreateRequest {
  readonly projectId: string
  readonly promise: Promise<TerminalAttachResponse>
}

interface TerminalViewportPaneProps {
  readonly sessionId: string
  readonly sessionName: string
  readonly visible: boolean
  readonly onMountRuntime: (sessionId: string, container: HTMLDivElement) => () => void
}

interface ConnectionStatusMeta {
  readonly label: string
  readonly dotClass: string
}

const CONNECTION_STATUS_META = {
  connected: { label: 'Connected', dotClass: 'bg-success' },
  connecting: { label: 'Connecting...', dotClass: 'bg-warning' },
  exited: { label: 'Exited', dotClass: 'bg-destructive' }
} as const satisfies Record<TerminalConnectionState, ConnectionStatusMeta>

const IDLE_SESSIONS_STATE: ScopedTerminalSessionsState = {
  projectId: null,
  status: 'idle',
  sessions: EMPTY_SESSIONS,
  activeSessionId: null,
  closedAll: false,
  error: null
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

function readErrorMessage(error: Error | null | undefined, fallback: string): string {
  const trimmed = error?.message.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

function readTerminalFontFamily(): string {
  try {
    const raw = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue('--font-family-mono')
      .trim()
    return raw.length > 0 ? raw : DEFAULT_MONO_FONT
  } catch {
    return DEFAULT_MONO_FONT
  }
}

interface ParsedRgbColor {
  readonly r: number
  readonly g: number
  readonly b: number
}

function parseRgbOrHexColor(value: string | undefined): ParsedRgbColor | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16)
      const g = Number.parseInt(hex[1] + hex[1], 16)
      const b = Number.parseInt(hex[2] + hex[2], 16)
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? { r, g, b } : null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? { r, g, b } : null
    }
    return null
  }
  const match = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(trimmed)
  if (!match) return null
  return {
    r: Math.min(255, Number.parseInt(match[1], 10)),
    g: Math.min(255, Number.parseInt(match[2], 10)),
    b: Math.min(255, Number.parseInt(match[3], 10))
  }
}

function mixCssColors(
  colorA: string | undefined,
  colorB: string | undefined,
  weightA: number
): string | undefined {
  const a = parseRgbOrHexColor(colorA)
  const b = parseRgbOrHexColor(colorB)
  if (!a) return colorB
  if (!b) return colorA
  const wA = Math.max(0, Math.min(1, weightA))
  const wB = 1 - wA
  const r = Math.round(a.r * wA + b.r * wB)
  const g = Math.round(a.g * wA + b.g * wB)
  const bl = Math.round(a.b * wA + b.b * wB)
  return `rgb(${r}, ${g}, ${bl})`
}

function readXtermTheme(): ITheme {
  const root = document.documentElement
  const rootStyle = window.getComputedStyle(root)
  const isDark = root.classList.contains('dark')
  const probe = document.createElement('span')
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  root.appendChild(probe)

  let ctx: CanvasRenderingContext2D | null | undefined

  const getCanvasContext = (): CanvasRenderingContext2D | null => {
    if (ctx !== undefined) return ctx
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      ctx = canvas.getContext('2d', { willReadFrequently: true })
    } catch {
      ctx = null
    }
    return ctx
  }

  const resolveColorExpr = (expr: string, fallbackToken?: string): string | undefined => {
    probe.style.color = ''
    probe.style.color = expr
    const computed = window.getComputedStyle(probe).color.trim()
    if (computed && RGB_OR_HEX_PATTERN.test(computed)) {
      return computed
    }
    if (computed && !computed.startsWith('var(') && !computed.startsWith('color-mix(')) {
      const canvasCtx = getCanvasContext()
      if (canvasCtx) {
        try {
          canvasCtx.clearRect(0, 0, 1, 1)
          canvasCtx.fillStyle = computed
          canvasCtx.fillRect(0, 0, 1, 1)
          const [r, g, b, a] = canvasCtx.getImageData(0, 0, 1, 1).data
          if (a === 255) return `rgb(${r}, ${g}, ${b})`
          if (a === 0) return `rgba(${r}, ${g}, ${b}, 0)`
          return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
        } catch {
          // Fall through to raw CSS custom property value.
        }
      }
    }
    if (fallbackToken) {
      const raw = rootStyle.getPropertyValue(fallbackToken).trim()
      return raw && RGB_OR_HEX_PATTERN.test(raw) ? raw : undefined
    }
    return undefined
  }

  const resolve = (...tokenNames: readonly string[]): string | undefined => {
    for (const tokenName of tokenNames) {
      const resolved = resolveColorExpr(`var(${tokenName})`, tokenName)
      if (resolved) return resolved
    }
    return undefined
  }

  try {
    const background =
      resolve('--surface-code-body', '--surface-secondary', '--background') ?? 'transparent'
    const foreground = resolve('--foreground', '--text-primary')
    const cursor = resolve('--brand', '--foreground')
    const cursorAccent = resolve('--surface-code-body', '--background')
    const selectionBackground = resolve('--surface-active', '--border-default')
    const textSecondary = resolve('--text-secondary')
    const textTertiary = resolve('--text-tertiary')
    const textInverse = resolve('--text-inverse')
    const surfacePrimary = resolve('--surface-primary')
    const surfaceTertiary = resolve('--surface-tertiary')

    const destructive = resolve('--destructive', '--danger')
    const tomato = resolve('--ll-tomato', '--destructive', '--danger')
    const success = resolve('--success')
    const grass = resolve('--ll-grass', '--success')
    const warning = resolve('--warning')
    const tangerine = resolve('--ll-tangerine', '--warning')
    const lemon = resolve('--ll-lemon', '--ll-tangerine', '--warning')
    const sky = resolve('--ll-sky', '--brand')
    const brand = resolve('--brand')
    const grape = resolve('--ll-grape', '--ll-bubblegum')
    const bubblegum = resolve('--ll-bubblegum', '--ll-grape')
    const teal = resolve('--ll-teal')

    const fallbackMagenta = grape ?? mixCssColors(brand, destructive, 0.5) ?? destructive ?? brand
    const fallbackBrightMagenta =
      bubblegum && bubblegum !== fallbackMagenta
        ? bubblegum
        : (mixCssColors(fallbackMagenta, isDark ? foreground : surfacePrimary, 0.72) ??
          fallbackMagenta)
    const fallbackCyan = teal ?? mixCssColors(success, sky ?? brand, 0.5) ?? success

    if (isDark) {
      const black = textInverse ?? surfaceTertiary ?? background
      const brightBlack = textTertiary ?? mixCssColors(foreground, black, 0.55)
      const white = textSecondary ?? mixCssColors(foreground, black, 0.78)
      const brightWhite = foreground ?? surfacePrimary

      const red = tomato ?? destructive
      const brightRed =
        destructive && destructive !== red ? destructive : mixCssColors(red, foreground, 0.78)
      const green = grass ?? success
      const brightGreen = mixCssColors(green, foreground, 0.78)
      const yellow = tangerine ?? warning
      const brightYellow =
        lemon && lemon !== yellow ? lemon : mixCssColors(yellow, foreground, 0.78)
      const blue = sky ?? brand
      const brightBlue = mixCssColors(blue, foreground, 0.78)
      const magenta = fallbackMagenta
      const brightMagenta = fallbackBrightMagenta
      const cyan = fallbackCyan
      const brightCyan = mixCssColors(cyan, foreground, 0.78)

      return {
        background,
        foreground,
        cursor,
        cursorAccent,
        selectionBackground,
        black,
        red,
        green,
        yellow,
        blue,
        magenta,
        cyan,
        white,
        brightBlack,
        brightRed,
        brightGreen,
        brightYellow,
        brightBlue,
        brightMagenta,
        brightCyan,
        brightWhite
      }
    }

    // Light paper surface: deep legible ink for normal ANSI, vibrant Looseleaf crayon accents for bright ANSI.
    const black = foreground ?? textSecondary
    const brightBlack = textTertiary ?? mixCssColors(black, surfacePrimary, 0.58)
    const brightWhite = textInverse ?? surfacePrimary
    const white = mixCssColors(textTertiary ?? textSecondary, brightWhite, 0.52) ?? textSecondary

    const red = destructive ?? mixCssColors(tomato, black, 0.72)
    const brightRed = tomato && tomato !== red ? tomato : mixCssColors(red, brightWhite, 0.78)
    const green = success ?? mixCssColors(grass, black, 0.72)
    const brightGreen = grass && grass !== green ? grass : mixCssColors(green, brightWhite, 0.78)
    const yellow = warning ?? mixCssColors(tangerine, black, 0.72)
    const brightYellow =
      tangerine && tangerine !== yellow ? tangerine : mixCssColors(yellow, brightWhite, 0.78)
    const blue = mixCssColors(sky ?? brand, black, 0.68) ?? sky ?? brand
    const brightBlue = sky ?? brand
    const magenta = mixCssColors(fallbackMagenta, black, 0.72) ?? fallbackMagenta
    const brightMagenta = fallbackBrightMagenta
    const cyan = mixCssColors(fallbackCyan, black, 0.7) ?? fallbackCyan
    const brightCyan = fallbackCyan

    return {
      background,
      foreground,
      cursor,
      cursorAccent,
      selectionBackground,
      black,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white,
      brightBlack,
      brightRed,
      brightGreen,
      brightYellow,
      brightBlue,
      brightMagenta,
      brightCyan,
      brightWhite
    }
  } finally {
    probe.remove()
  }
}

function upsertSession(
  sessions: readonly TerminalSessionSummary[],
  next: TerminalSessionSummary
): readonly TerminalSessionSummary[] {
  const existingIndex = sessions.findIndex((item) => item.id === next.id)
  if (existingIndex === -1) {
    return [...sessions, next]
  }
  return sessions.map((item, index) => (index === existingIndex ? next : item))
}

const TerminalViewportPane = React.memo(function TerminalViewportPane({
  sessionId,
  sessionName,
  visible,
  onMountRuntime
}: TerminalViewportPaneProps): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const container = containerRef.current
    if (!container) return
    return onMountRuntime(sessionId, container)
  }, [onMountRuntime, sessionId])

  return (
    <div
      ref={containerRef}
      aria-label={`${sessionName} output`}
      className={visible ? 'workspace-terminal-pane h-full w-full overflow-hidden' : 'hidden'}
      role="region"
    />
  )
})

function TerminalTab({
  projectId,
  active,
  onOpenExternalTerminal,
  externalTerminalLabel,
  onRunningCountChange
}: TerminalTabProps): React.JSX.Element {
  const [sessionState, setSessionState] =
    React.useState<ScopedTerminalSessionsState>(IDLE_SESSIONS_STATE)
  const [manualCreating, setManualCreating] = React.useState(false)
  const [restartingSessionId, setRestartingSessionId] = React.useState<string | null>(null)
  const [actionErrorState, setActionErrorState] = React.useState<ScopedActionError | null>(null)
  const [reloadNonce, setReloadNonce] = React.useState(0)

  const viewportHostRef = React.useRef<HTMLDivElement | null>(null)
  const runtimesRef = React.useRef<Map<string, TerminalSessionRuntime>>(new Map())
  const inFlightListRef = React.useRef<InFlightListRequest | null>(null)
  const inFlightCreateRef = React.useRef<InFlightCreateRequest | null>(null)
  const inFlightAttachRef = React.useRef<Map<string, Promise<TerminalAttachResponse>>>(new Map())
  const listRequestIdRef = React.useRef(0)
  const activeRef = React.useRef(active)
  const activeSessionIdRef = React.useRef<string | null>(null)

  const isCurrentProject = sessionState.projectId === projectId
  const sessions = isCurrentProject ? sessionState.sessions : EMPTY_SESSIONS
  const listStatus = !projectId ? 'idle' : isCurrentProject ? sessionState.status : 'loading'
  const activeSessionId = isCurrentProject ? sessionState.activeSessionId : null
  const activeSession = React.useMemo(
    () => sessions.find((item) => item.id === activeSessionId) ?? sessions[0] ?? null,
    [activeSessionId, sessions]
  )
  const resolvedActiveSessionId = activeSession?.id ?? null
  const closedAll = isCurrentProject ? sessionState.closedAll : false
  const loadError = isCurrentProject ? sessionState.error : null
  const actionError =
    actionErrorState && actionErrorState.projectId === projectId ? actionErrorState.message : null
  const combinedError = loadError ?? actionError

  const isAutoCreating = Boolean(
    active &&
      projectId &&
      listStatus === 'ready' &&
      sessions.length === 0 &&
      !closedAll &&
      !manualCreating &&
      !combinedError &&
      Boolean(window.api?.terminal?.create)
  )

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
    const resizeApi = window.api?.terminal?.resize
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
  }, [])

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
        const writeApi = window.api?.terminal?.write
        if (writeApi) {
          void writeApi({ sessionId, data }).catch(() => undefined)
        }
      })

      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true
        const isMac = window.api?.windowControls?.platform === 'darwin'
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

  // Subscribe once to main-process PTY output and exit events.
  React.useEffect(() => {
    const onEventApi = window.api?.terminal?.onEvent
    if (!onEventApi) return
    return onEventApi((event) => {
      if (event.type === 'data') {
        writeToRuntime(event.sessionId, event.data)
        return
      }
      const exitNotice = `\r\n\x1b[90mTerminal process exited${event.exitCode !== null ? ` (code ${event.exitCode})` : ''}.\x1b[0m\r\n`
      writeToRuntime(event.sessionId, exitNotice)
      setSessionState((current) => {
        const index = current.sessions.findIndex((item) => item.id === event.sessionId)
        if (index === -1) return current
        const nextSessions = current.sessions.map((item) =>
          item.id === event.sessionId
            ? { ...item, status: 'exited' as const, exitCode: event.exitCode }
            : item
        )
        return { ...current, sessions: nextSessions }
      })
    })
  }, [writeToRuntime])

  // Load workspace terminal sessions whenever the bound project changes or the user retries.
  React.useEffect(() => {
    if (!projectId) return
    const listApi = window.api?.terminal?.list
    if (!listApi) return

    const requestId = listRequestIdRef.current + 1
    listRequestIdRef.current = requestId
    let cancelled = false

    let requestPromise: Promise<TerminalListResponse>
    if (inFlightListRef.current?.projectId === projectId) {
      requestPromise = inFlightListRef.current.promise
    } else {
      requestPromise = listApi(projectId)
      inFlightListRef.current = { projectId, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightListRef.current?.promise === requestPromise) {
          inFlightListRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (response) => {
        if (cancelled || listRequestIdRef.current !== requestId) return
        setSessionState((current) => {
          const retainedActiveId =
            current.projectId === projectId &&
            current.activeSessionId &&
            response.sessions.some((item) => item.id === current.activeSessionId)
              ? current.activeSessionId
              : (response.sessions[0]?.id ?? null)
          return {
            projectId,
            status: 'ready',
            sessions: response.sessions,
            activeSessionId: retainedActiveId,
            closedAll:
              response.sessions.length > 0
                ? false
                : current.projectId === projectId
                  ? current.closedAll
                  : false,
            error: null
          }
        })
      },
      (error) => {
        if (cancelled || listRequestIdRef.current !== requestId) return
        setSessionState({
          projectId,
          status: 'error',
          sessions: EMPTY_SESSIONS,
          activeSessionId: null,
          closedAll: false,
          error: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not load workspace terminals.'
          )
        })
      }
    )

    return () => {
      cancelled = true
    }
  }, [projectId, reloadNonce])

  // Auto-create the first workspace terminal on initial visit when none exist yet.
  React.useEffect(() => {
    if (!isAutoCreating || !projectId) return
    const createApi = window.api?.terminal?.create
    if (!createApi) return

    let cancelled = false
    let requestPromise: Promise<TerminalAttachResponse>
    if (inFlightCreateRef.current?.projectId === projectId) {
      requestPromise = inFlightCreateRef.current.promise
    } else {
      const { cols, rows } = estimateInitialDimensions()
      requestPromise = createApi({ projectId, cols, rows })
      inFlightCreateRef.current = { projectId, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightCreateRef.current?.promise === requestPromise) {
          inFlightCreateRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (response) => {
        if (cancelled) return
        const runtime = getOrCreateRuntime(response.session.id)
        runtime.attached = true
        if (response.scrollback.length > 0) {
          resetRuntime(response.session.id, response.scrollback)
        }
        setActionErrorState(null)
        setSessionState((current) => {
          if (current.projectId !== projectId) return current
          const nextSessions = upsertSession(current.sessions, response.session)
          return {
            ...current,
            status: 'ready',
            sessions: nextSessions,
            activeSessionId: response.session.id,
            closedAll: false,
            error: null
          }
        })
      },
      (error) => {
        if (cancelled) return
        setActionErrorState({
          projectId,
          message: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not start a workspace terminal.'
          )
        })
      }
    )

    return () => {
      cancelled = true
    }
  }, [estimateInitialDimensions, getOrCreateRuntime, isAutoCreating, projectId, resetRuntime])

  // Attach and replay buffered scrollback once per existing session when selected.
  React.useEffect(() => {
    if (!active || !projectId || !resolvedActiveSessionId) return
    const runtime = getOrCreateRuntime(resolvedActiveSessionId)
    if (runtime.attached) return

    const attachApi = window.api?.terminal?.attach
    if (!attachApi) {
      runtime.attached = true
      return
    }

    let cancelled = false
    let requestPromise = inFlightAttachRef.current.get(resolvedActiveSessionId)
    if (!requestPromise) {
      requestPromise = attachApi(resolvedActiveSessionId)
      inFlightAttachRef.current.set(resolvedActiveSessionId, requestPromise)
      const clearInFlight = (): void => {
        if (inFlightAttachRef.current.get(resolvedActiveSessionId) === requestPromise) {
          inFlightAttachRef.current.delete(resolvedActiveSessionId)
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (response) => {
        if (cancelled) return
        const targetRuntime = getOrCreateRuntime(response.session.id)
        targetRuntime.attached = true
        if (response.scrollback.length > 0) {
          resetRuntime(response.session.id, response.scrollback)
        }
        setSessionState((current) => {
          if (current.projectId !== projectId) return current
          return {
            ...current,
            sessions: upsertSession(current.sessions, response.session)
          }
        })
      },
      () => {
        // Keep the session list calm if attach races with process teardown.
      }
    )

    return () => {
      cancelled = true
    }
  }, [active, getOrCreateRuntime, projectId, resetRuntime, resolvedActiveSessionId])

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

  // Report live connected session count to the parent dock and top-right strip.
  const runningCount = React.useMemo(
    () => (projectId ? sessions.filter((item) => item.status === 'connected').length : 0),
    [projectId, sessions]
  )

  React.useEffect(() => {
    if (!projectId) {
      onRunningCountChange?.(0)
      return
    }
    if (listStatus === 'ready') {
      onRunningCountChange?.(runningCount)
    }
  }, [listStatus, onRunningCountChange, projectId, runningCount])

  const handleCreateSession = React.useCallback(async (): Promise<void> => {
    if (!projectId || manualCreating) return
    const createApi = window.api?.terminal?.create
    if (!createApi) return

    setManualCreating(true)
    setActionErrorState(null)

    try {
      const { cols, rows } = estimateInitialDimensions()
      const response = await createApi({ projectId, cols, rows })
      const runtime = getOrCreateRuntime(response.session.id)
      runtime.attached = true
      if (response.scrollback.length > 0) {
        resetRuntime(response.session.id, response.scrollback)
      }
      setSessionState((current) => {
        const baseSessions = current.projectId === projectId ? current.sessions : EMPTY_SESSIONS
        return {
          projectId,
          status: 'ready',
          sessions: upsertSession(baseSessions, response.session),
          activeSessionId: response.session.id,
          closedAll: false,
          error: null
        }
      })
    } catch (error) {
      setActionErrorState({
        projectId,
        message: readErrorMessage(
          error instanceof Error ? error : null,
          'Could not start a workspace terminal.'
        )
      })
    } finally {
      setManualCreating(false)
    }
  }, [estimateInitialDimensions, getOrCreateRuntime, manualCreating, projectId, resetRuntime])

  const handleSelectSession = React.useCallback(
    (sessionId: string): void => {
      if (!projectId) return
      setSessionState((current) =>
        current.projectId === projectId ? { ...current, activeSessionId: sessionId } : current
      )
    },
    [projectId]
  )

  const handleKillSession = React.useCallback(
    async (sessionId: string): Promise<void> => {
      if (!projectId) return
      const killApi = window.api?.terminal?.kill
      setActionErrorState(null)
      try {
        if (killApi) {
          await killApi(sessionId)
        }
      } catch (error) {
        setActionErrorState({
          projectId,
          message: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not close this terminal session.'
          )
        })
        return
      }

      runtimesRef.current.delete(sessionId)
      setSessionState((current) => {
        if (current.projectId !== projectId) return current
        const removedIndex = current.sessions.findIndex((item) => item.id === sessionId)
        const remaining = current.sessions.filter((item) => item.id !== sessionId)
        let nextActiveId = current.activeSessionId
        if (current.activeSessionId === sessionId) {
          const fallbackIndex = Math.max(0, Math.min(removedIndex, remaining.length - 1))
          nextActiveId = remaining[fallbackIndex]?.id ?? null
        }
        return {
          ...current,
          sessions: remaining,
          activeSessionId: nextActiveId,
          closedAll: remaining.length === 0
        }
      })
    },
    [projectId]
  )

  const handleRestartActiveSession = React.useCallback(async (): Promise<void> => {
    if (!projectId || !resolvedActiveSessionId || restartingSessionId) return
    const restartApi = window.api?.terminal?.restart
    if (!restartApi) return

    const targetId = resolvedActiveSessionId
    setRestartingSessionId(targetId)
    setActionErrorState(null)

    try {
      const response = await restartApi(targetId)
      const runtime = getOrCreateRuntime(response.session.id)
      runtime.attached = true
      resetRuntime(response.session.id, response.scrollback)
      setSessionState((current) => {
        if (current.projectId !== projectId) return current
        return {
          ...current,
          sessions: upsertSession(current.sessions, response.session)
        }
      })
      fitAndResizeRuntime(runtime)
      try {
        runtime.term?.focus()
      } catch {
        // Ignore focus errors in headless environments.
      }
    } catch (error) {
      setActionErrorState({
        projectId,
        message: readErrorMessage(
          error instanceof Error ? error : null,
          'Could not restart this terminal session.'
        )
      })
    } finally {
      setRestartingSessionId((current) => (current === targetId ? null : current))
    }
  }, [
    fitAndResizeRuntime,
    getOrCreateRuntime,
    projectId,
    resetRuntime,
    resolvedActiveSessionId,
    restartingSessionId
  ])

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

  const handleContainerKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (!active || !resolvedActiveSessionId || event.defaultPrevented) return
      const isMac = window.api?.windowControls?.platform === 'darwin'
      const isClearShortcut = isMac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
      if (isClearShortcut && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        event.stopPropagation()
        handleClearActiveSession()
      }
    },
    [active, handleClearActiveSession, resolvedActiveSessionId]
  )

  const handleRetry = React.useCallback((): void => {
    setActionErrorState(null)
    if (loadError) {
      if (projectId) {
        setSessionState((current) =>
          current.projectId === projectId ? { ...current, closedAll: false } : current
        )
      }
      setReloadNonce((nonce) => nonce + 1)
      return
    }
    void handleCreateSession()
  }, [handleCreateSession, loadError, projectId])

  if (!projectId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">
        <TerminalIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
        <p className="text-xs font-medium text-text-secondary">No workspace bound</p>
        <p className="max-w-56 text-[11px] leading-relaxed text-text-tertiary">
          Bind a workspace to open an in-app terminal.
        </p>
      </div>
    )
  }

  const connectionState: TerminalConnectionState | null =
    isAutoCreating || manualCreating
      ? 'connecting'
      : activeSession
        ? restartingSessionId === activeSession.id
          ? 'connecting'
          : activeSession.status
        : null
  const statusMeta = connectionState ? CONNECTION_STATUS_META[connectionState] : null
  const isMac = window.api?.windowControls?.platform === 'darwin'
  const clearShortcutHint = isMac ? '⌘K' : 'Ctrl+Shift+K'
  const externalButtonLabel = externalTerminalLabel
    ? `Open in ${externalTerminalLabel}`
    : 'Open external terminal'

  return (
    <EnsureTooltipProvider delayDuration={400} skipDelayDuration={200}>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        onKeyDown={handleContainerKeyDown}
      >
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {sessions.map((session) => {
              const isSelected = session.id === resolvedActiveSessionId
              return (
                <div
                  key={session.id}
                  className={cn(
                    'group/term-tab inline-flex h-6 max-w-32 shrink-0 items-center rounded-md text-[11px] transition-colors duration-150 motion-reduce:transition-none',
                    isSelected
                      ? 'bg-surface-active font-medium text-text-primary'
                      : 'text-text-tertiary hover:bg-surface-hover hover:text-text-primary'
                  )}
                >
                  <button
                    aria-current={isSelected ? 'true' : undefined}
                    className="inline-flex h-full min-w-0 cursor-pointer items-center truncate rounded-l-md pr-1 pl-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                    type="button"
                    onClick={() => handleSelectSession(session.id)}
                  >
                    <span className="truncate">{session.name}</span>
                  </button>
                  <button
                    aria-label={`Close ${session.name}`}
                    className={cn(
                      'mr-1 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs text-text-tertiary transition-opacity duration-150 hover:bg-surface-hover hover:text-text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
                      isSelected
                        ? 'opacity-80 hover:opacity-100'
                        : 'opacity-0 group-hover/term-tab:opacity-100'
                    )}
                    type="button"
                    onClick={() => void handleKillSession(session.id)}
                  >
                    <XIcon aria-hidden="true" className="size-2.5" />
                  </button>
                </div>
              )
            })}

            <IconTooltipButton
              className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={manualCreating || isAutoCreating}
              icon={<PlusIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="New terminal"
              size="icon-xs"
              tooltip="New terminal"
              tooltipSide="bottom"
              type="button"
              onClick={() => void handleCreateSession()}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {statusMeta && (
              <span
                className="inline-flex items-center gap-1.5 text-[11px] text-text-tertiary"
                role="status"
              >
                <span
                  aria-hidden="true"
                  className={cn('size-1.5 shrink-0 rounded-full', statusMeta.dotClass)}
                />
                <span>{statusMeta.label}</span>
              </span>
            )}

            {activeSession && (
              <IconTooltipButton
                className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                icon={<EraserIcon aria-hidden="true" className="size-3" />}
                ink={false}
                label="Clear terminal"
                size="icon-xs"
                tooltip={`Clear terminal (${clearShortcutHint})`}
                tooltipSide="bottom"
                type="button"
                onClick={handleClearActiveSession}
              />
            )}

            {activeSession && (
              <IconTooltipButton
                className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={restartingSessionId === activeSession.id}
                icon={
                  <RefreshCwIcon
                    aria-hidden="true"
                    className={cn(
                      'size-3',
                      restartingSessionId === activeSession.id &&
                        'animate-spin motion-reduce:animate-none'
                    )}
                  />
                }
                ink={false}
                label="Restart terminal"
                size="icon-xs"
                tooltip="Restart terminal"
                tooltipSide="bottom"
                type="button"
                onClick={() => void handleRestartActiveSession()}
              />
            )}

            {onOpenExternalTerminal && (
              <IconTooltipButton
                className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                icon={<ExternalLinkIcon aria-hidden="true" className="size-3" />}
                ink={false}
                label={externalButtonLabel}
                size="icon-xs"
                tooltip={externalButtonLabel}
                tooltipSide="bottom"
                type="button"
                onClick={onOpenExternalTerminal}
              />
            )}
          </div>
        </div>

        {combinedError && (
          <div className="shrink-0 px-2.5 pt-2">
            <Alert
              className="flex items-center gap-2 rounded-lg py-1.5 pr-2 pl-2.5 text-xs"
              ink={false}
              seed="terminal-error"
              variant="destructive"
            >
              <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <p className="min-w-0 flex-1 leading-snug">{combinedError}</p>
              <Button ink={false} size="xs" type="button" variant="outline" onClick={handleRetry}>
                Retry
              </Button>
            </Alert>
          </div>
        )}

        <div
          ref={viewportHostRef}
          className="workspace-terminal-canvas relative flex min-h-0 flex-1 flex-col overflow-hidden bg-code-body"
        >
          {sessions.length > 0 ? (
            <div className="min-h-0 flex-1 overflow-hidden px-3 py-2.5">
              {sessions.map((session) => (
                <TerminalViewportPane
                  key={session.id}
                  sessionId={session.id}
                  sessionName={session.name}
                  visible={session.id === resolvedActiveSessionId}
                  onMountRuntime={handleMountRuntime}
                />
              ))}
            </div>
          ) : listStatus === 'ready' && !isAutoCreating && !combinedError ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-center">
              <TerminalIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
              <p className="text-xs font-medium text-text-secondary">No active terminal</p>
              <Button
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={() => void handleCreateSession()}
              >
                Create terminal
              </Button>
            </div>
          ) : null}
        </div>

        {activeSession && activeSession.status === 'exited' && (
          <div
            aria-label="Exited terminal actions"
            className="flex shrink-0 items-center justify-between gap-2 border-t border-border-hairline bg-surface-well/65 px-3 py-1.5 text-xs"
            role="region"
          >
            <span className="min-w-0 truncate text-[11px] text-text-secondary tabular-nums">
              {activeSession.exitCode !== null
                ? `Process exited (code ${activeSession.exitCode})`
                : 'Process exited'}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                disabled={restartingSessionId === activeSession.id}
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={() => void handleRestartActiveSession()}
              >
                Restart
              </Button>
              <Button
                ink={false}
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => void handleKillSession(activeSession.id)}
              >
                Close
              </Button>
            </div>
          </div>
        )}
      </div>
    </EnsureTooltipProvider>
  )
}

export type { TerminalTabProps }
export { readXtermTheme, TerminalTab }
