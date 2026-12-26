export type {
  CreateTerminalSessionInput,
  TerminalEventListener,
  TerminalProcessFactory,
  TerminalProcessHandle,
  TerminalProcessSpawnInput,
  WorkspaceTerminalManagerOptions
} from './terminal'
export {
  buildTerminalEnv,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  WorkspaceTerminalManager
} from './terminal'
