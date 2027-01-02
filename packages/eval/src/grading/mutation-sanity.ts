import { readFile, writeFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { isContainedPath } from '../shared/fs'

const DEFAULT_MAX_MUTATIONS = 5
const HARD_MAX_MUTATIONS = 5

type SafeMutationOperator = '===' | '!==' | '<=' | '<' | '>=' | '>' | '&&' | '||' | 'true' | 'false'

interface SafeMutationCandidate {
  readonly id: string
  readonly line: number
  readonly column: number
  readonly original: SafeMutationOperator
  readonly replacement: SafeMutationOperator
  readonly mutatedSource: string
}

interface MutationTrialOutcome {
  readonly id: string
  readonly line: number
  readonly column: number
  readonly original: SafeMutationOperator
  readonly replacement: SafeMutationOperator
  readonly killed: boolean
}

interface MutationSanityResult {
  readonly targetRelPath: string
  readonly total: number
  readonly killed: number
  readonly survived: number
  readonly mutationKillRate: number | null
  readonly outcomes: readonly MutationTrialOutcome[]
}

interface RunMutationSanityCheckOptions {
  readonly workspaceDir: string
  readonly targetRelPath: string
  readonly runTest: (workspaceDir: string) => Promise<boolean> | boolean
  readonly maxMutations?: number
}

const IDENT_CHAR_RE = /[A-Za-z0-9_$]/
const SKIP_DECLARATION_LINE_RE =
  /^\s*(?:import\b|export\s+type\b|export\s+interface\b|interface\b|type\s+[A-Za-z_$])/

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR_RE.test(ch)
}

function findPrevNonWhitespaceChar(source: string, index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = source[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return ch
  }
  return undefined
}

function findNextNonWhitespaceChar(source: string, index: number): string | undefined {
  for (let i = index; i < source.length; i += 1) {
    const ch = source[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return ch
  }
  return undefined
}

function lineStartOffset(source: string, offset: number): number {
  const nl = source.lastIndexOf('\n', offset - 1)
  return nl === -1 ? 0 : nl + 1
}

function lineTextAtOffset(source: string, offset: number): string {
  const start = lineStartOffset(source, offset)
  const end = source.indexOf('\n', offset)
  return end === -1 ? source.slice(start) : source.slice(start, end)
}

function isRegexLiteralStart(source: string, slashIndex: number): boolean {
  const prev = findPrevNonWhitespaceChar(source, slashIndex)
  if (prev === undefined) return true
  if ('([{:;,=!&|?+-*%^~<>'.includes(prev)) return true
  // Check keyword immediately preceding `/` (e.g. `return /foo/`).
  const start = lineStartOffset(source, slashIndex)
  const before = source.slice(start, slashIndex).trimEnd()
  return /\b(?:return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await)$/.test(before)
}

/**
 * Generates up to `maxMutations` (clamped to `<= 5`) deterministic single-point operator
 * mutations (`===` <-> `!==`, `<=` <-> `<`, `>=` <-> `>`, `&&` <-> `||`, `true` <-> `false`)
 * exclusively on executable code lines outside comments, string/template/regex literals,
 * type/import declarations, arrow functions, shift operators, and generic angle brackets.
 */
function generateSafeMutations(
  source: string,
  maxMutations = DEFAULT_MAX_MUTATIONS
): SafeMutationCandidate[] {
  const limit = Math.max(0, Math.min(HARD_MAX_MUTATIONS, Math.floor(maxMutations)))
  if (limit === 0 || source.length === 0) return []

  const candidates: SafeMutationCandidate[] = []
  let line = 1
  let lineStart = 0
  let index = 0

  const advance = (count: number): void => {
    for (let step = 0; step < count && index < source.length; step += 1) {
      if (source[index] === '\n') {
        line += 1
        lineStart = index + 1
      }
      index += 1
    }
  }

  const pushCandidate = (
    startOffset: number,
    endOffset: number,
    original: SafeMutationOperator,
    replacement: SafeMutationOperator
  ): void => {
    const column = startOffset - lineStart + 1
    const id = `mut-${candidates.length + 1}-L${line}:${column}`
    const mutatedSource = `${source.slice(0, startOffset)}${replacement}${source.slice(endOffset)}`
    candidates.push({
      id,
      line,
      column,
      original,
      replacement,
      mutatedSource
    })
  }

  while (index < source.length && candidates.length < limit) {
    const ch = source[index]
    const next = source[index + 1]

    // Skip single-line comments.
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', index + 2)
      if (nl === -1) break
      advance(nl - index + 1)
      continue
    }

    // Skip block comments.
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2)
      if (close === -1) break
      advance(close - index + 2)
      continue
    }

    // Skip single- and double-quoted string literals.
    if (ch === "'" || ch === '"') {
      const quote = ch
      advance(1)
      while (index < source.length) {
        if (source[index] === '\\') {
          advance(2)
          continue
        }
        if (source[index] === quote) {
          advance(1)
          break
        }
        if (source[index] === '\n') {
          advance(1)
          break
        }
        advance(1)
      }
      continue
    }

    // Skip template literals completely so string interpolations are not corrupted.
    if (ch === '`') {
      advance(1)
      while (index < source.length) {
        if (source[index] === '\\') {
          advance(2)
          continue
        }
        if (source[index] === '`') {
          advance(1)
          break
        }
        advance(1)
      }
      continue
    }

    // Skip regex literals.
    if (ch === '/' && isRegexLiteralStart(source, index)) {
      let cursor = index + 1
      let inCharClass = false
      let closed = false
      while (cursor < source.length && source[cursor] !== '\n') {
        if (source[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (source[cursor] === '[') {
          inCharClass = true
        } else if (source[cursor] === ']') {
          inCharClass = false
        } else if (source[cursor] === '/' && !inCharClass) {
          closed = true
          cursor += 1
          break
        }
        cursor += 1
      }
      if (closed) {
        advance(cursor - index)
        continue
      }
    }

    // Skip import / export type / interface / type alias declaration lines.
    if (index === lineStart && SKIP_DECLARATION_LINE_RE.test(lineTextAtOffset(source, index))) {
      const nl = source.indexOf('\n', index)
      if (nl === -1) break
      advance(nl - index + 1)
      continue
    }

    const prev = index > 0 ? source[index - 1] : undefined

    // 1. Strict equality: `===` <-> `!==`
    if (
      source.startsWith('===', index) &&
      prev !== '=' &&
      prev !== '!' &&
      source[index + 3] !== '='
    ) {
      pushCandidate(index, index + 3, '===', '!==')
      advance(3)
      continue
    }
    if (
      source.startsWith('!==', index) &&
      prev !== '=' &&
      prev !== '!' &&
      source[index + 3] !== '='
    ) {
      pushCandidate(index, index + 3, '!==', '===')
      advance(3)
      continue
    }

    // 2. Relational boundaries: `<=` <-> `<`, `>=` <-> `>`
    if (source.startsWith('<=', index) && prev !== '<' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '<=', '<')
      advance(2)
      continue
    }
    if (source.startsWith('>=', index) && prev !== '>' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '>=', '>')
      advance(2)
      continue
    }

    // Bare `<` / `>` only when space-delimited binary comparison (avoids generics, JSX, `=>`, shifts).
    if (
      ch === '<' &&
      prev === ' ' &&
      next === ' ' &&
      findPrevNonWhitespaceChar(source, index) !== ':'
    ) {
      pushCandidate(index, index + 1, '<', '<=')
      advance(1)
      continue
    }
    if (
      ch === '>' &&
      prev === ' ' &&
      next === ' ' &&
      findPrevNonWhitespaceChar(source, index) !== '='
    ) {
      pushCandidate(index, index + 1, '>', '>=')
      advance(1)
      continue
    }

    // 3. Logical combinators: `&&` <-> `||` (skip logical assignment `&&=` / `||=`)
    if (source.startsWith('&&', index) && prev !== '&' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '&&', '||')
      advance(2)
      continue
    }
    if (source.startsWith('||', index) && prev !== '|' && source[index + 2] !== '=') {
      pushCandidate(index, index + 2, '||', '&&')
      advance(2)
      continue
    }

    // 4. Boolean literals: `true` <-> `false`
    if (source.startsWith('true', index) && !isIdentChar(prev) && !isIdentChar(source[index + 4])) {
      const prevNonWs = findPrevNonWhitespaceChar(source, index)
      const nextNonWs = findNextNonWhitespaceChar(source, index + 4)
      const isObjectKey = nextNonWs === ':' && (prevNonWs === '{' || prevNonWs === ',')
      if (prevNonWs !== '.' && !isObjectKey) {
        pushCandidate(index, index + 4, 'true', 'false')
        advance(4)
        continue
      }
    }
    if (
      source.startsWith('false', index) &&
      !isIdentChar(prev) &&
      !isIdentChar(source[index + 5])
    ) {
      const prevNonWs = findPrevNonWhitespaceChar(source, index)
      const nextNonWs = findNextNonWhitespaceChar(source, index + 5)
      const isObjectKey = nextNonWs === ':' && (prevNonWs === '{' || prevNonWs === ',')
      if (prevNonWs !== '.' && !isObjectKey) {
        pushCandidate(index, index + 5, 'false', 'true')
        advance(5)
        continue
      }
    }

    advance(1)
  }

  return candidates
}

/**
 * Runs a micro-mutation sanity check (`kwant`) over `targetRelPath` inside `workspaceDir`.
 * Applies up to `maxMutations` (clamped to `<= 5`) deterministic single-operator mutations one at
 * a time, invokes `runTest(workspaceDir)` for each mutant, restores the original file byte-for-byte
 * in a `finally` guard, and reports `killed / total` and `mutationKillRate`.
 */
async function runMutationSanityCheck(
  options: RunMutationSanityCheckOptions
): Promise<MutationSanityResult> {
  const absWorkspace = resolve(options.workspaceDir)
  const targetFullPath = resolve(absWorkspace, options.targetRelPath)
  const relFromWorkspace = relative(absWorkspace, targetFullPath)
  if (relFromWorkspace.length === 0 || !isContainedPath(absWorkspace, targetFullPath)) {
    throw new Error(`Target path "${options.targetRelPath}" must stay inside workspaceDir.`)
  }

  const originalSource = await readFile(targetFullPath, 'utf8')
  const candidates = generateSafeMutations(originalSource, options.maxMutations)
  if (candidates.length === 0) {
    return {
      targetRelPath: options.targetRelPath,
      total: 0,
      killed: 0,
      survived: 0,
      mutationKillRate: null,
      outcomes: []
    }
  }

  const outcomes: MutationTrialOutcome[] = []
  let killed = 0

  try {
    for (const candidate of candidates) {
      await writeFile(targetFullPath, candidate.mutatedSource, 'utf8')
      const testsPassed = await options.runTest(absWorkspace)
      const mutantKilled = !testsPassed
      if (mutantKilled) killed += 1
      outcomes.push({
        id: candidate.id,
        line: candidate.line,
        column: candidate.column,
        original: candidate.original,
        replacement: candidate.replacement,
        killed: mutantKilled
      })
    }
  } finally {
    await writeFile(targetFullPath, originalSource, 'utf8')
  }

  const total = outcomes.length
  return {
    targetRelPath: options.targetRelPath,
    total,
    killed,
    survived: total - killed,
    mutationKillRate: total > 0 ? killed / total : null,
    outcomes
  }
}

export type {
  MutationSanityResult,
  MutationTrialOutcome,
  RunMutationSanityCheckOptions,
  SafeMutationCandidate,
  SafeMutationOperator
}
export { generateSafeMutations, runMutationSanityCheck }
