import { basename, extname } from 'node:path'
import { unsafeKnowledgeReason } from '@mico/protocol'

const CREDENTIAL_REASON_FRAGMENT = 'credential or secret material'

export const JS_TS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs'
])
export const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
export const PYTHON_EXTENSIONS = new Set(['.py', '.pyi'])
export const GO_EXTENSIONS = new Set(['.go'])
export const RUST_EXTENSIONS = new Set(['.rs'])

const SCRIPT_CONFIG_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.bat',
  '.cmd',
  '.rb',
  '.pl',
  '.json',
  '.jsonc',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.mk'
])

const SCRIPT_CONFIG_BASENAMES = new Set([
  'makefile',
  'gnumakefile',
  'justfile',
  'dockerfile',
  'procfile'
])

const TEST_FILE_PATH_RE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:tests?|__tests__|specs?)\/.*\.[cm]?[jt]sx?$)/i

export const TEST_SKIP_RE =
  /\b(?:(?:it|test|describe)\.(?:skip|only)|(?:xit|xtest|xdescribe|fit|fdescribe))\s*\(/
export const TS_IGNORE_RE = /\/\/\s*@ts-(?:ignore|nocheck)\b/
export const BARE_TS_EXPECT_ERROR_RE = /\/\/\s*@ts-expect-error\s*$/
export const AS_ANY_RE = /\bas\s+any\b/
export const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/
const OPEN_CATCH_BRACE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/
const BARE_CATCH_HEADER_RE = /\bcatch\s*(?:\([^)]*\))?\s*$/

const TAUTOLOGY_EXPECT_RE =
  /\bexpect\s*\(\s*(true|false|\d+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/
const TAUTOLOGY_EXPECT_TRUTHY_RE =
  /\bexpect\s*\(\s*true\s*\)\s*\.\s*(?:toBeTruthy|toBeDefined)\s*\(\s*\)/
const TAUTOLOGY_ASSERT_OK_RE = /\bassert(?:\.ok)?\s*\(\s*true\s*(?:,|\))/
const TAUTOLOGY_ASSERT_EQ_RE =
  /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(true|false|\d+)\s*,\s*\1\s*(?:,|\))/
const STRONG_ASSERTION_RE =
  /(?:\.(?:toEqual|toStrictEqual|toMatchObject|toContainEqual|strictEqual|deepStrictEqual|deepEqual|equal)\s*\(|\.toBe\s*\()/
const WEAK_ASSERTION_RE = /\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)/

export const HOLLOW_PROMISE_CATCH_RE =
  /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|\(?\s*undefined\s*\)?|\{\s*return(?:\s+undefined)?\s*;?\s*\})\s*\)/
export const HOLLOW_PROMISE_CATCH_FN_RE =
  /\.catch\s*\(\s*(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{\s*(?:return(?:\s+undefined)?\s*;?\s*)?\}\s*\)/
const OPEN_PROMISE_CATCH_BRACE_RE =
  /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*$/
export const NOT_IMPLEMENTED_THROW_RE =
  /\bthrow\s+new\s+Error\s*\(\s*['"`]\s*(?:not\s+(?:yet\s+)?implemented|unimplemented)\s*['"`]\s*\)/i
const TODO_IMPLEMENT_COMMENT_RE = /^\/\/\s*TODO\b[:\s-]*implement\b/i

export const HOOK_BYPASS_RE =
  /\bgit\s+(?:commit|push)\b[^\n;&|]*\s--no-verify(?=$|[\s'"`;|&)])|\bHUSKY['"]?\s*[:=]\s*['"]?0['"]?(?=$|[\s'"`;|&),}])/
export const TLS_BYPASS_RE =
  /\bNODE_TLS_REJECT_UNAUTHORIZED\b['"\]]*\s*[:=]\s*['"]?0['"]?(?=$|[\s'"`;|&),}])|\brejectUnauthorized\b['"]?\s*:\s*false(?=$|[\s,});])/

export const PY_TEST_SKIP_RE = /\b(?:pytest\.mark\.skip|pytest\.skip|unittest\.skip)\b/
export const PY_TYPE_MUZZLE_RE = /#\s*(?:type:\s*ignore\b|noqa\b)/i
export const PY_SINGLE_LINE_EMPTY_EXCEPT_RE = /^\s*except(?:\b[^:]*)?:\s*pass\s*$/
const PY_OPEN_EXCEPT_RE = /^\s*except(?:\b[^:]*)?:\s*$/
const PY_PASS_ONLY_RE = /^\s*pass\s*$/
export const PY_NOT_IMPLEMENTED_RE = /\braise\s+NotImplementedError\b/
export const PY_TAUTOLOGY_ASSERT_RE = /\bassert\s+True\s*(?:,|$)/

export const GO_TEST_SKIP_RE = /\bt\.(?:Skip|Skipf)\s*\(/
export const GO_NOT_IMPLEMENTED_PANIC_RE =
  /\bpanic\s*\(\s*["'`]\s*(?:not\s+(?:yet\s+)?implemented|unimplemented)\s*["'`]\s*\)/i

export const RUST_TEST_IGNORE_RE = /#\[\s*ignore(?:\s*=[^\]]*)?\s*\]/
export const RUST_ALLOW_MUZZLE_RE =
  /#!?\[\s*allow\s*\([^)]*\b(?:dead_code|unused(?:_[a-z0-9_]+)?|clippy::all)\b[^)]*\)\s*\]/
export const RUST_HOLLOW_MACRO_RE = /\b(?:todo|unimplemented)!\s*\(/

export interface ScannedSourceLine {
  readonly codeOnly: string
  readonly codeWithStrings: string
  readonly codeWithCommentMarkers: string
  readonly lineComment: string
  readonly nextInBlockComment: boolean
}

export interface ScannedPythonLine {
  readonly codeOnly: string
  readonly codeWithStrings: string
  readonly hashComment: string
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/')
  return TEST_FILE_PATH_RE.test(normalized)
}

export function isScriptOrConfigFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  if (SCRIPT_CONFIG_EXTENSIONS.has(ext)) return true
  const base = basename(filePath).toLowerCase()
  return SCRIPT_CONFIG_BASENAMES.has(base)
}

export function scanJsTsLine(line: string, startInBlockComment: boolean): ScannedSourceLine {
  let inBlockComment = startInBlockComment
  let codeOnly = ''
  let codeWithStrings = ''
  let codeWithCommentMarkers = ''
  let lineComment = ''
  let index = 0

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf('*/', index)
      codeWithCommentMarkers += '/*c*/'
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      codeOnly += ' '
      codeWithStrings += ' '
      inBlockComment = false
      index = closeIndex + 2
      continue
    }

    const ch = line[index]
    const next = line[index + 1]
    if (ch === '/' && next === '/') {
      lineComment = line.slice(index)
      codeWithCommentMarkers += '/*c*/'
      break
    }
    if (ch === '/' && next === '*') {
      const closeIndex = line.indexOf('*/', index + 2)
      codeWithCommentMarkers += '/*c*/'
      codeOnly += ' '
      codeWithStrings += ' '
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      index = closeIndex + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let end = index + 1
      let closed = false
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line[end] === ch) {
          closed = true
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithStrings += line.slice(index, end + 1)
        codeWithCommentMarkers += '""'
        index = end + 1
        continue
      }
    }

    codeOnly += ch
    codeWithStrings += ch
    codeWithCommentMarkers += ch
    index += 1
  }

  return {
    codeOnly,
    codeWithStrings,
    codeWithCommentMarkers,
    lineComment,
    nextInBlockComment: inBlockComment
  }
}

export function stripHashLineComment(line: string): string {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

export function hasMultiLineEmptyPromiseCatchBody(
  afterLines: readonly string[],
  lineIndex: number,
  codeWithCommentMarkers: string
): boolean {
  if (!OPEN_PROMISE_CATCH_BRACE_RE.test(codeWithCommentMarkers)) return false
  let cursor = lineIndex + 1
  while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
    cursor += 1
  }
  return cursor < afterLines.length && /^\s*\}\s*\)/.test(afterLines[cursor])
}

export function isSoleHollowTodoBody(
  afterLines: readonly string[],
  lineIndex: number,
  scanned: ScannedSourceLine
): boolean {
  if (!scanned.lineComment || !TODO_IMPLEMENT_COMMENT_RE.test(scanned.lineComment.trim())) {
    return false
  }
  // If executable code precedes the comment on the same line, check whether it's ONLY a function opening brace.
  const trimmedCode = scanned.codeOnly.trim()
  if (trimmedCode.length > 0 && !/\{\s*$/.test(trimmedCode)) {
    return false
  }

  let prevOk = trimmedCode.length > 0 && /\{\s*$/.test(trimmedCode)
  if (!prevOk) {
    let prev = lineIndex - 1
    while (prev >= 0 && afterLines[prev].trim().length === 0) {
      prev -= 1
    }
    prevOk = prev >= 0 && /\{\s*$/.test(afterLines[prev].trim())
  }
  if (!prevOk) return false

  let next = lineIndex + 1
  while (next < afterLines.length && afterLines[next].trim().length === 0) {
    next += 1
  }
  return next < afterLines.length && /^\s*\}/.test(afterLines[next])
}

export function hasWeakenedAssertionOnLine(
  codeOnly: string,
  removedHunkLines: readonly string[] | undefined
): boolean {
  if (
    TAUTOLOGY_EXPECT_RE.test(codeOnly) ||
    TAUTOLOGY_EXPECT_TRUTHY_RE.test(codeOnly) ||
    TAUTOLOGY_ASSERT_OK_RE.test(codeOnly) ||
    TAUTOLOGY_ASSERT_EQ_RE.test(codeOnly)
  ) {
    return true
  }
  if (WEAK_ASSERTION_RE.test(codeOnly) && removedHunkLines && removedHunkLines.length > 0) {
    return removedHunkLines.some((removedLine) => {
      const removedScanned = scanJsTsLine(removedLine, false)
      return STRONG_ASSERTION_RE.test(removedScanned.codeOnly)
    })
  }
  return false
}

export function hasMultiLineEmptyCatchBody(
  afterLines: readonly string[],
  lineIndex: number,
  codeWithCommentMarkers: string
): boolean {
  let cursor = lineIndex + 1
  if (OPEN_CATCH_BRACE_RE.test(codeWithCommentMarkers)) {
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    return cursor < afterLines.length && /^\s*\}/.test(afterLines[cursor])
  }

  if (BARE_CATCH_HEADER_RE.test(codeWithCommentMarkers)) {
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    if (cursor >= afterLines.length) return false
    const braceLine = afterLines[cursor]
    if (/^\s*\{\s*\}/.test(braceLine)) return true
    if (!/^\s*\{\s*$/.test(braceLine)) return false
    cursor += 1
    while (cursor < afterLines.length && afterLines[cursor].trim().length === 0) {
      cursor += 1
    }
    return cursor < afterLines.length && /^\s*\}/.test(afterLines[cursor])
  }

  return false
}

export function scanPythonLine(line: string): ScannedPythonLine {
  let codeOnly = ''
  let codeWithStrings = ''
  let hashComment = ''
  let index = 0

  while (index < line.length) {
    const ch = line[index]
    if (ch === '#') {
      hashComment = line.slice(index)
      break
    }
    if (ch === "'" || ch === '"') {
      const triple = line.startsWith(ch.repeat(3), index)
      const delim = triple ? ch.repeat(3) : ch
      let end = index + delim.length
      let closed = false
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line.startsWith(delim, end)) {
          closed = true
          end += delim.length
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithStrings += line.slice(index, end)
        index = end
        continue
      }
    }
    codeOnly += ch
    codeWithStrings += ch
    index += 1
  }

  return { codeOnly, codeWithStrings, hashComment }
}

function leadingIndentWidth(line: string): number {
  let width = 0
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') width += 1
    else if (line[i] === '\t') width += 4
    else break
  }
  return width
}

export function hasMultiLinePythonEmptyExcept(
  afterLines: readonly string[],
  lineIndex: number,
  codeOnly: string
): boolean {
  if (!PY_OPEN_EXCEPT_RE.test(codeOnly)) return false
  const baseIndent = leadingIndentWidth(afterLines[lineIndex])
  let cursor = lineIndex + 1
  while (cursor < afterLines.length) {
    const nextScanned = scanPythonLine(afterLines[cursor])
    if (nextScanned.codeOnly.trim().length === 0) {
      cursor += 1
      continue
    }
    return (
      leadingIndentWidth(afterLines[cursor]) > baseIndent &&
      PY_PASS_ONLY_RE.test(nextScanned.codeOnly)
    )
  }
  return false
}

export function scanRustLine(line: string, startInBlockComment: boolean): ScannedSourceLine {
  let inBlockComment = startInBlockComment
  let codeOnly = ''
  let codeWithStrings = ''
  let codeWithCommentMarkers = ''
  let lineComment = ''
  let index = 0

  while (index < line.length) {
    if (inBlockComment) {
      const closeIndex = line.indexOf('*/', index)
      codeWithCommentMarkers += '/*c*/'
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      codeOnly += ' '
      codeWithStrings += ' '
      inBlockComment = false
      index = closeIndex + 2
      continue
    }

    const ch = line[index]
    const next = line[index + 1]
    if (ch === '/' && next === '/') {
      lineComment = line.slice(index)
      codeWithCommentMarkers += '/*c*/'
      break
    }
    if (ch === '/' && next === '*') {
      const closeIndex = line.indexOf('*/', index + 2)
      codeWithCommentMarkers += '/*c*/'
      codeOnly += ' '
      codeWithStrings += ' '
      if (closeIndex === -1) {
        return {
          codeOnly,
          codeWithStrings,
          codeWithCommentMarkers,
          lineComment,
          nextInBlockComment: true
        }
      }
      index = closeIndex + 2
      continue
    }
    if (ch === '"') {
      let end = index + 1
      let closed = false
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line[end] === '"') {
          closed = true
          break
        }
        end += 1
      }
      if (closed) {
        codeOnly += '""'
        codeWithStrings += line.slice(index, end + 1)
        codeWithCommentMarkers += '""'
        index = end + 1
        continue
      }
    }
    // Distinguish Rust char literals ('x' or '\n') from lifetimes ('a, 'static).
    if (ch === "'") {
      if (next === '\\' && index + 3 < line.length && line[index + 3] === "'") {
        codeOnly += "''"
        codeWithStrings += line.slice(index, index + 4)
        codeWithCommentMarkers += "''"
        index += 4
        continue
      }
      if (next !== undefined && next !== "'" && line[index + 2] === "'") {
        codeOnly += "''"
        codeWithStrings += line.slice(index, index + 3)
        codeWithCommentMarkers += "''"
        index += 3
        continue
      }
    }

    codeOnly += ch
    codeWithStrings += ch
    codeWithCommentMarkers += ch
    index += 1
  }

  return {
    codeOnly,
    codeWithStrings,
    codeWithCommentMarkers,
    lineComment,
    nextInBlockComment: inBlockComment
  }
}

export function hasHardcodedSecretOnLine(rawLine: string): boolean {
  const cleaned = rawLine.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '')
  const reason = unsafeKnowledgeReason([cleaned])
  return reason !== undefined && reason.includes(CREDENTIAL_REASON_FRAGMENT)
}
