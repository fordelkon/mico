import type { TerminalEvent, TerminalSessionStatus } from '@shared/ipc/schemas/terminal'

const MAX_TERMINALS_PER_PROJECT = 8
const MAX_TOTAL_TERMINALS = 16
const DEFAULT_TERMINAL_COLS = 100
const DEFAULT_TERMINAL_ROWS = 30
const MIN_TERMINAL_COLS = 2
const MAX_TERMINAL_COLS = 400
const MIN_TERMINAL_ROWS = 1
const MAX_TERMINAL_ROWS = 200
const OUTPUT_FLUSH_INTERVAL_MS = 16
const OUTPUT_FLUSH_MAX_CHARS = 16_384
const PROCESS_KILL_ESCALATION_MS = 1_500

type TerminalProcessSpawnInput = {
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly env: NodeJS.ProcessEnv
  readonly platform: NodeJS.Platform
  readonly shell?: string
}

type TerminalProcessHandle = {
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
  onData: (listener: (chunk: string) => void) => () => void
  onExit: (listener: (exitCode: number | null) => void) => () => void
}

type TerminalProcessFactory = (input: TerminalProcessSpawnInput) => TerminalProcessHandle

type TerminalEventListener = (event: TerminalEvent) => void

type CreateTerminalSessionInput = {
  readonly projectId: string
  readonly cwd: string
  readonly name?: string
  readonly cols?: number
  readonly rows?: number
}

type WorkspaceTerminalManagerOptions = {
  readonly processFactory?: TerminalProcessFactory
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly shell?: string
  readonly now?: () => number
  readonly createId?: () => string
  readonly flushIntervalMs?: number
  readonly flushMaxChars?: number
  readonly maxScrollbackChars?: number
  readonly maxPerProject?: number
  readonly maxTotal?: number
}

type TerminalSessionRecord = {
  readonly id: string
  readonly projectId: string
  readonly cwd: string
  readonly name: string
  readonly createdAt: number
  cols: number
  rows: number
  status: TerminalSessionStatus
  exitCode: number | null
  scrollback: string
  pendingOutput: string
  flushTimer: ReturnType<typeof setTimeout> | null
  process: TerminalProcessHandle
  unsubscribeData: () => void
  unsubscribeExit: () => void
  generation: number
}

export type {
  CreateTerminalSessionInput,
  TerminalEventListener,
  TerminalProcessFactory,
  TerminalProcessHandle,
  TerminalProcessSpawnInput,
  TerminalSessionRecord,
  WorkspaceTerminalManagerOptions
}
export {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  PROCESS_KILL_ESCALATION_MS
}
