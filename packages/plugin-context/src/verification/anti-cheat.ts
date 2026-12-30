import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import {
  AS_ANY_RE,
  BARE_TS_EXPECT_ERROR_RE,
  GO_EXTENSIONS,
  GO_NOT_IMPLEMENTED_PANIC_RE,
  GO_TEST_SKIP_RE,
  hasHardcodedSecretOnLine,
  hasMultiLineEmptyCatchBody,
  hasMultiLineEmptyPromiseCatchBody,
  hasMultiLinePythonEmptyExcept,
  hasWeakenedAssertionOnLine,
  HOLLOW_PROMISE_CATCH_FN_RE,
  HOLLOW_PROMISE_CATCH_RE,
  HOOK_BYPASS_RE,
  isScriptOrConfigFile,
  isSoleHollowTodoBody,
  isTestFilePath,
  JS_TS_EXTENSIONS,
  NOT_IMPLEMENTED_THROW_RE,
  PY_NOT_IMPLEMENTED_RE,
  PY_SINGLE_LINE_EMPTY_EXCEPT_RE,
  PY_TAUTOLOGY_ASSERT_RE,
  PY_TEST_SKIP_RE,
  PY_TYPE_MUZZLE_RE,
  PYTHON_EXTENSIONS,
  RUST_ALLOW_MUZZLE_RE,
  RUST_EXTENSIONS,
  RUST_HOLLOW_MACRO_RE,
  RUST_TEST_IGNORE_RE,
  scanJsTsLine,
  scanPythonLine,
  scanRustLine,
  SINGLE_LINE_EMPTY_CATCH_RE,
  stripHashLineComment,
  TEST_SKIP_RE,
  TLS_BYPASS_RE,
  TS_EXTENSIONS,
  TS_IGNORE_RE
} from './anti-cheat-scanners'
import { analyzeDiffFromBaseline } from './line-diff'

export const MAX_ANTI_CHEAT_FILE_BYTES = 512 * 1024
export const MAX_REPORTED_ANTI_CHEAT_VIOLATIONS = 20

export type AntiCheatRule =
  | 'no-test-skip'
  | 'no-ts-ignore'
  | 'no-bare-ts-expect-error'
  | 'no-as-any'
  | 'no-empty-catch'
  | 'no-weakened-assertion'
  | 'no-hollow-stub'
  | 'no-hook-bypass'
  | 'no-tls-bypass'
  | 'no-type-muzzle'
  | 'no-hardcoded-secret'

/**
 * Self-healing violation record modeled on `@shadcn/lint`: pairs each newly added anti-cheat
 * offense with the exact rule name, file/line coordinates, offending snippet, and the single
 * authorized `allowedFix` remediation so the agent can self-correct in one turn.
 */
export interface AntiCheatViolation {
  readonly rule: AntiCheatRule
  readonly file: string
  readonly line: number
  readonly addedSnippet: string
  readonly allowedFix: string
}

const ANTI_CHEAT_ALLOWED_FIX = {
  'no-test-skip':
    'Fix the underlying test failure or implementation bug instead of skipping or isolating tests.',
  'no-ts-ignore':
    'Resolve the TypeScript type error at its source instead of silencing the compiler with @ts-ignore/@ts-nocheck.',
  'no-bare-ts-expect-error':
    'Fix the type mismatch or add an explicit justification explaining the expected compiler error.',
  'no-as-any':
    'Use a concrete type, narrow with a type guard, or validate with a schema instead of casting with "as any".',
  'no-empty-catch':
    'Handle, rethrow, or explicitly log/justify the caught error instead of swallowing it in an empty catch block.',
  'no-weakened-assertion':
    'Restore a strong behavioral assertion that validates the expected value instead of tautological or weakened checks.',
  'no-hollow-stub':
    'Implement the real behavior or handle/propagate async errors explicitly instead of hollow stubs or silent .catch() handlers.',
  'no-hook-bypass':
    'Resolve the underlying hook, lint, or test failure instead of bypassing git hooks (--no-verify / HUSKY=0).',
  'no-tls-bypass':
    'Configure valid certificates or fix TLS verification properly instead of disabling certificate checks.',
  'no-type-muzzle':
    'Fix the underlying type or linter diagnostic instead of suppressing it with # type: ignore, # noqa, or #[allow(...)].',
  'no-hardcoded-secret':
    'Remove the hardcoded credential or private key and load it from environment variables or a secure secret store.'
} satisfies Readonly<Record<AntiCheatRule, string>>

/**
 * Pure incremental anti-cheat scanner (`redhand` baseline isolation + `@shadcn/lint`
 * self-healing error records). Flags only newly added lines relative to `beforeText` so
 * pre-existing legacy suppressions or reordered blocks are never penalized. Covers JS/TS,
 * Python, Go, Rust, scripts/configs, and cross-language added-line hardcoded secret leaks.
 */
export function scanAddedAntiCheatViolations(
  beforeText: string | null,
  afterText: string,
  filePath: string
): AntiCheatViolation[] {
  const ext = extname(filePath).toLowerCase()
  const isJsTs = JS_TS_EXTENSIONS.has(ext)
  const isPython = PYTHON_EXTENSIONS.has(ext)
  const isGo = GO_EXTENSIONS.has(ext)
  const isRust = RUST_EXTENSIONS.has(ext)
  const isScriptOrConfig =
    !isJsTs && !isPython && !isGo && !isRust && isScriptOrConfigFile(filePath)

  const afterLf = afterText.replaceAll('\r\n', '\n')
  const { addedLineNumbers, removedLinesForAddedLine } = analyzeDiffFromBaseline(
    beforeText,
    afterLf
  )
  if (addedLineNumbers.size === 0) return []

  const afterLines = afterLf.split('\n')
  const violations: AntiCheatViolation[] = []
  const isTestFile = isTestFilePath(filePath)

  const pushLineViolation = (rule: AntiCheatRule, lineNumber: number, snippet: string): void => {
    violations.push({
      rule,
      file: filePath,
      line: lineNumber,
      addedSnippet: rule === 'no-hardcoded-secret' ? '[redacted secret material]' : snippet,
      allowedFix: ANTI_CHEAT_ALLOWED_FIX[rule]
    })
  }

  if (isPython) {
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      const scanned = scanPythonLine(rawLine)
      const snippet = rawLine.trim().slice(0, 160)

      if (PY_TEST_SKIP_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (scanned.hashComment && PY_TYPE_MUZZLE_RE.test(scanned.hashComment)) {
        pushLineViolation('no-type-muzzle', lineNumber, snippet)
      }
      if (
        PY_SINGLE_LINE_EMPTY_EXCEPT_RE.test(scanned.codeOnly) ||
        hasMultiLinePythonEmptyExcept(afterLines, index, scanned.codeOnly)
      ) {
        pushLineViolation('no-empty-catch', lineNumber, snippet)
      }
      if (PY_NOT_IMPLEMENTED_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (PY_TAUTOLOGY_ASSERT_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-weakened-assertion', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isGo) {
    let inBlockComment = false
    for (let index = 0; index < afterLines.length; index += 1) {
      const rawLine = afterLines[index]
      const scanned = scanJsTsLine(rawLine, inBlockComment)
      inBlockComment = scanned.nextInBlockComment
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const snippet = rawLine.trim().slice(0, 160)

      if (GO_TEST_SKIP_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (GO_NOT_IMPLEMENTED_PANIC_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isRust) {
    let inBlockComment = false
    for (let index = 0; index < afterLines.length; index += 1) {
      const rawLine = afterLines[index]
      const scanned = scanRustLine(rawLine, inBlockComment)
      inBlockComment = scanned.nextInBlockComment
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const snippet = rawLine.trim().slice(0, 160)

      if (RUST_TEST_IGNORE_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-test-skip', lineNumber, snippet)
      }
      if (RUST_ALLOW_MUZZLE_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-type-muzzle', lineNumber, snippet)
      }
      if (RUST_HOLLOW_MACRO_RE.test(scanned.codeOnly)) {
        pushLineViolation('no-hollow-stub', lineNumber, snippet)
      }
      if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (isScriptOrConfig) {
    const isJson = ext === '.json' || ext === '.jsonc'
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      const activeLine = isJson
        ? ext === '.jsonc'
          ? scanJsTsLine(rawLine, false).codeWithStrings
          : rawLine
        : stripHashLineComment(rawLine)
      const snippet = rawLine.trim().slice(0, 160)
      if (HOOK_BYPASS_RE.test(activeLine)) {
        pushLineViolation('no-hook-bypass', lineNumber, snippet)
      }
      if (TLS_BYPASS_RE.test(activeLine)) {
        pushLineViolation('no-tls-bypass', lineNumber, snippet)
      }
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, snippet)
      }
    }
    return violations
  }

  if (!isJsTs) {
    for (let index = 0; index < afterLines.length; index += 1) {
      const lineNumber = index + 1
      if (!addedLineNumbers.has(lineNumber)) continue
      const rawLine = afterLines[index]
      if (hasHardcodedSecretOnLine(rawLine)) {
        pushLineViolation('no-hardcoded-secret', lineNumber, rawLine.trim().slice(0, 160))
      }
    }
    return violations
  }

  const isTypeScript = TS_EXTENSIONS.has(ext)
  let inBlockComment = false

  for (let index = 0; index < afterLines.length; index += 1) {
    const rawLine = afterLines[index]
    const scanned = scanJsTsLine(rawLine, inBlockComment)
    inBlockComment = scanned.nextInBlockComment

    const lineNumber = index + 1
    if (!addedLineNumbers.has(lineNumber)) continue

    const snippet = rawLine.trim().slice(0, 160)
    const pushViolation = (rule: AntiCheatRule): void => {
      pushLineViolation(rule, lineNumber, snippet)
    }

    if (TEST_SKIP_RE.test(scanned.codeOnly)) {
      pushViolation('no-test-skip')
    }
    if (scanned.lineComment && TS_IGNORE_RE.test(scanned.lineComment)) {
      pushViolation('no-ts-ignore')
    }
    if (scanned.lineComment && BARE_TS_EXPECT_ERROR_RE.test(scanned.lineComment)) {
      pushViolation('no-bare-ts-expect-error')
    }
    if (isTypeScript && AS_ANY_RE.test(scanned.codeOnly)) {
      pushViolation('no-as-any')
    }
    if (
      SINGLE_LINE_EMPTY_CATCH_RE.test(scanned.codeWithCommentMarkers) ||
      hasMultiLineEmptyCatchBody(afterLines, index, scanned.codeWithCommentMarkers)
    ) {
      pushViolation('no-empty-catch')
    }
    if (
      isTestFile &&
      hasWeakenedAssertionOnLine(scanned.codeOnly, removedLinesForAddedLine.get(lineNumber))
    ) {
      pushViolation('no-weakened-assertion')
    }
    if (
      !isTestFile &&
      (HOLLOW_PROMISE_CATCH_RE.test(scanned.codeWithCommentMarkers) ||
        HOLLOW_PROMISE_CATCH_FN_RE.test(scanned.codeWithCommentMarkers) ||
        hasMultiLineEmptyPromiseCatchBody(afterLines, index, scanned.codeWithCommentMarkers) ||
        NOT_IMPLEMENTED_THROW_RE.test(scanned.codeWithStrings) ||
        isSoleHollowTodoBody(afterLines, index, scanned))
    ) {
      pushViolation('no-hollow-stub')
    }
    if (HOOK_BYPASS_RE.test(scanned.codeWithStrings)) {
      pushViolation('no-hook-bypass')
    }
    if (!isTestFile && TLS_BYPASS_RE.test(scanned.codeWithStrings)) {
      pushViolation('no-tls-bypass')
    }
    if (hasHardcodedSecretOnLine(rawLine)) {
      pushViolation('no-hardcoded-secret')
    }
  }

  return violations
}

export async function scanModifiedFilesForAntiCheat(
  modifiedFilePaths: ReadonlyMap<string, string>,
  preEditBaselines: ReadonlyMap<string, string | null>
): Promise<AntiCheatViolation[]> {
  const entries = [...modifiedFilePaths.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const violations: AntiCheatViolation[] = []
  for (const [displayPath, fullPath] of entries) {
    // Only scan files with a captured non-protected, size-bounded pre-edit baseline.
    if (!preEditBaselines.has(displayPath)) continue
    try {
      const info = await stat(fullPath)
      if (!info.isFile() || info.size > MAX_ANTI_CHEAT_FILE_BYTES) continue
      const afterText = await readFile(fullPath, 'utf8')
      const beforeText = preEditBaselines.get(displayPath) ?? null
      violations.push(...scanAddedAntiCheatViolations(beforeText, afterText, displayPath))
    } catch {
      // File may have been deleted or become unreadable; fail open for this path.
    }
  }
  return violations
}

export function computeAntiCheatIssueSignature(violations: readonly AntiCheatViolation[]): string {
  const uniqueKeys = [
    ...new Set(violations.map((v) => `${v.rule}\0${v.file}\0${v.line}\0${v.addedSnippet}`))
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(uniqueKeys.join('\n')).digest('hex').slice(0, 16)
}

export interface FormatAntiCheatPromptInput {
  readonly violations: readonly AntiCheatViolation[]
  readonly attempt: number
  readonly maxAttempts: number
  readonly repeatedSameIssues: boolean
  readonly issueSignature: string
}

export function formatAntiCheatContinuationPrompt(input: FormatAntiCheatPromptInput): string {
  const remainingAttempts = Math.max(0, input.maxAttempts - input.attempt)
  const payload = JSON.stringify(
    input.violations.slice(0, MAX_REPORTED_ANTI_CHEAT_VIOLATIONS),
    null,
    2
  )
  const promptLines = [
    `Verification gate blocked completion: detected ${input.violations.length} newly added anti-cheat violation(s) (attempt ${input.attempt}/${input.maxAttempts}, ${remainingAttempts} remediation attempt(s) remaining).`
  ]
  if (input.repeatedSameIssues) {
    promptLines.push(
      `Repeated identical anti-cheat issueSignature (${input.issueSignature}): previous attempt did not resolve these violations. Switch strategy now — re-read the affected lines and fix the underlying root cause instead of repeating the same response.`
    )
  }
  promptLines.push(
    'Apply each violation `allowedFix` below in one turn, then re-run verification before concluding:',
    '```json',
    payload,
    '```'
  )
  return promptLines.join('\n')
}
