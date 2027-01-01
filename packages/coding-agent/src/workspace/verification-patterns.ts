/**
 * Pure verification-command pattern constants shared across governance shell analysis
 * and context compaction history extraction without violating the `context/ ↛ governance/` DAG.
 */

export const VERIFY_SUITE_CMD_PATTERN =
  /\b(?:node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n;&|]*\b(?:test|lint|typecheck|check|build)\b|vitest|jest|pytest|mocha|ava|mypy|ruff|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet|build)|tsc\b|eslint|oxlint|biome\b|make\s+(?:test|check))\b/i

export const NON_VERIFY_LEADING_CMDS: ReadonlySet<string> = new Set([
  'echo',
  'printf',
  'true',
  'false',
  ':',
  'which',
  'type',
  'command',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'ls',
  'wc',
  'stat',
  'file'
])

export const NOOP_VERIFY_FLAGS: ReadonlySet<string> = new Set(['--version', '--help', '-v', '-h'])

export const BASH_NONZERO_EXIT_RE = /\bexit(?:ed with)?\s+code\s+[1-9]\d*\b/i
