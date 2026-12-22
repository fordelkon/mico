import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

// Strict real verification commands — intentionally excludes bare `node -e` probes so ad-hoc
// snippets never clear Edit-Voids-Verdicts without running an actual test/lint/build command.
const VERIFY_SUITE_CMD_PATTERN =
  /\b(?:node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n;&|]*\b(?:test|lint|typecheck|check|build)\b|vitest|jest|pytest|mocha|ava|mypy|ruff|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet|build)|tsc\b|eslint|oxlint|make\s+(?:test|check))\b/i

const NON_VERIFY_LEADING_CMD_RE =
  /^(?:echo|printf|true|false|:|which|type|command|cat|head|tail|grep|rg|ls|wc|stat|file|#)\b/i
const NOOP_VERIFY_FLAG_RE = /(?:^|\s)(?:--version|--help|-v|-h)(?=$|\s)/
const NODE_INLINE_EVAL_FLAG_RE = /(?:^|\s)(?:-e|--eval|-p|--print|-c|--check)(?=$|\s|=)/
const DIRECT_NODE_TEST_FILE_RE =
  /^node(?:\s+(?:--[a-z0-9-]+(?:=\S+)?|-[a-df-oq-z]+))*\s+["']?[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?["']?(?=$|\s)/i

export const BashCommandInputSchema = z.object({
  command: z.string().min(1)
})

/** A successful command can clear pending edits only if its exit status is meaningful. */
export function isVerificationInput(input: JsonObject): boolean {
  const parsed = BashCommandInputSchema.safeParse(input)
  return (
    parsed.success &&
    isVerificationSuiteCommand(parsed.data.command) &&
    !hasMaskedExitCode(parsed.data.command)
  )
}

function stripQuotedStrings(command: string): string {
  return command.replace(/'[^']*'/g, ' ').replace(/"(?:\\.|[^"\\])*"/g, ' ')
}

/**
 * Checks whether a shell command masks exit codes via unguarded pipes (`|` without pipefail),
 * `set +e` / `set +o errexit`, or explicit success swallowing (`|| true`, `; true`, `|| :`,
 * `; :`, `|| echo`, `; echo`, `; exit 0`, etc.).
 */
export function hasMaskedExitCode(command: string): boolean {
  const stripped = stripQuotedStrings(command)
  if (/(?:^|[;&|(\s\n])set\s+(?:\+e|\+o\s+errexit)(?=$|[\s;&|)\n])/.test(stripped)) {
    return true
  }
  if (
    /(?:\|\||;|\n)\s*(?:true\b|:(?=$|[\s;&|)\n])|(?:echo|printf)\b|exit(?:\s+0)?(?=$|[\s;&|)\n]))/.test(
      stripped
    )
  ) {
    return true
  }
  const hasPipe = /(?:^|[^|])\|(?:[^|]|$)/.test(stripped)
  if (hasPipe && !/\bpipefail\b/.test(stripped)) return true
  return false
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current)
      current = ''
      i += 1
      continue
    }
    if (ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current) segments.push(current)
  return segments
}

/**
 * Checks whether a shell command runs an actual verification suite rather than a no-op
 * (`--version`, `-v`, `--help`, `-h`) or quoted text (`echo "pnpm test"`, `printf "node --test"`).
 */
export function isVerificationSuiteCommand(command: string): boolean {
  const rawSegments = splitShellSegments(command)
  for (const rawSegment of rawSegments) {
    const trimmedRaw = rawSegment
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]*)\s+)+/, '')
      .trim()
    const strippedSegment = stripQuotedStrings(rawSegment)
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)+/, '')
      .trim()
    if (!strippedSegment) continue
    if (NON_VERIFY_LEADING_CMD_RE.test(strippedSegment)) continue
    if (NOOP_VERIFY_FLAG_RE.test(strippedSegment)) continue
    if (VERIFY_SUITE_CMD_PATTERN.test(strippedSegment)) return true
    if (
      !NODE_INLINE_EVAL_FLAG_RE.test(strippedSegment) &&
      DIRECT_NODE_TEST_FILE_RE.test(trimmedRaw)
    ) {
      return true
    }
  }
  return false
}
