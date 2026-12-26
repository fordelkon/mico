import { stripTypeScriptTypes } from 'node:module'
import * as z from 'zod'

const WRAPPER_PREFIX = 'async function __micoMain() {\n'
const WRAPPER_SUFFIX = '\n}'

const StripErrorSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional()
})

type StripCodeModeTypeScriptResult =
  | {
      readonly ok: true
      /** Line-aligned JavaScript body stripped of TypeScript type annotations. */
      readonly jsCode: string
      /** Complete stripped `async function __micoMain() { ... }` declaration. */
      readonly wrappedJsCode: string
    }
  | {
      readonly ok: false
      readonly error: string
      readonly errorKind: 'validation'
      readonly errorCode?: string
    }

function formatStripError(rawError: Error | undefined, code: string | undefined): string {
  const rawMessage = rawError?.message?.trim() || 'Invalid TypeScript syntax.'
  if (code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
    return (
      `Unsupported TypeScript syntax in Code Mode (${rawMessage}). ` +
      'Code Mode strips type annotations without runtime emit: replace `enum` with `as const` objects, ' +
      'replace `namespace` with plain objects/functions, and declare class fields explicitly instead of constructor parameter properties.'
    )
  }
  return `Invalid TypeScript/JavaScript syntax in Code Mode: ${rawMessage}`
}

/**
 * Strips TypeScript type annotations from a Code Mode script body using Node's built-in
 * `stripTypeScriptTypes(..., { mode: 'strip' })` with zero external dependencies.
 * Preserves exact 1:1 line numbering so QuickJS runtime stack traces align with source lines,
 * and rejects runtime-emit TS syntax (`enum`, `namespace`, parameter properties) with an
 * actionable `validation` error.
 */
function stripCodeModeTypeScript(code: string): StripCodeModeTypeScriptResult {
  const normalized = code.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const wrapped = `${WRAPPER_PREFIX}${normalized}${WRAPPER_SUFFIX}`
  try {
    const stripped = stripTypeScriptTypes(wrapped, { mode: 'strip' })
    if (!stripped.startsWith(WRAPPER_PREFIX) || !stripped.endsWith(WRAPPER_SUFFIX)) {
      return {
        ok: false,
        error:
          'Invalid TypeScript/JavaScript syntax in Code Mode: script broke out of function wrapper.',
        errorKind: 'validation'
      }
    }
    const jsCode = stripped.slice(WRAPPER_PREFIX.length, stripped.length - WRAPPER_SUFFIX.length)
    return {
      ok: true,
      jsCode,
      wrappedJsCode: stripped
    }
  } catch (error) {
    const parsed = StripErrorSchema.safeParse(error)
    const errorCode = parsed.success ? parsed.data.code : undefined
    const errObj = error instanceof Error ? error : undefined
    const result: StripCodeModeTypeScriptResult = {
      ok: false,
      error: formatStripError(errObj, errorCode),
      errorKind: 'validation'
    }
    if (errorCode !== undefined) {
      return { ...result, errorCode }
    }
    return result
  }
}

export { stripCodeModeTypeScript, type StripCodeModeTypeScriptResult }
