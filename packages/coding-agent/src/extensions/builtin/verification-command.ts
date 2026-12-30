import type { JsonObject } from '@mico/ai-providers'
import * as z from 'zod'

import { analyzeShellCommand } from '../../governance/shell'

export const BashCommandInputSchema = z.object({
  command: z.string().min(1)
})

/** Checks whether a shell command is statically read-only via the AST shell analyzer. */
export function isReadOnlyVerificationCommand(command: string): boolean {
  return analyzeShellCommand(command).isReadOnly
}

/** A successful command can clear pending edits only if its exit status is meaningful. */
export function isVerificationInput(input: JsonObject): boolean {
  const parsed = BashCommandInputSchema.safeParse(input)
  if (!parsed.success) return false
  const analyzed = analyzeShellCommand(parsed.data.command)
  return analyzed.isVerificationSuite && !analyzed.hasMaskedExitCode
}

/**
 * Checks whether a shell command masks exit codes via unguarded pipes (`|` without pipefail),
 * `set +e` / `set +o errexit`, or explicit success swallowing (`|| true`, `; true`, `|| :`,
 * `; :`, `|| echo`, `; echo`, `; exit 0`, etc.).
 */
export function hasMaskedExitCode(command: string): boolean {
  return analyzeShellCommand(command).hasMaskedExitCode
}

/**
 * Checks whether a shell command runs an actual verification suite rather than a no-op
 * (`--version`, `-v`, `--help`, `-h`) or quoted text (`echo "pnpm test"`, `printf "node --test"`).
 */
export function isVerificationSuiteCommand(command: string): boolean {
  return analyzeShellCommand(command).isVerificationSuite
}
