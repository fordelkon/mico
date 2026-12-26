export { WorkspaceTerminalManager } from './manager'
export { buildTerminalEnv } from './shell-env'
export {
  type CreateTerminalSessionInput,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  type TerminalEventListener,
  type TerminalProcessFactory,
  type TerminalProcessHandle,
  type TerminalProcessSpawnInput,
  type WorkspaceTerminalManagerOptions
} from './types'
