import type { ShellToken } from './types'

type AnsiCQuoteResult = { value: string; nextIndex: number; incomplete: boolean }
type BalancedGroupResult = { content: string; raw: string; nextIndex: number; incomplete: boolean }
type TokenizeShellResult = { tokens: ShellToken[]; incomplete: boolean }

function decodeAnsiCQuoted(source: string, startIndex: number): AnsiCQuoteResult {
  let value = ''
  let index = startIndex
  while (index < source.length) {
    const ch = source[index]
    if (ch === "'") {
      return { value, nextIndex: index + 1, incomplete: false }
    }
    if (ch === '\\' && index + 1 < source.length) {
      const esc = source[index + 1]
      if (esc === 'n') {
        value += '\n'
        index += 2
      } else if (esc === 'r') {
        value += '\r'
        index += 2
      } else if (esc === 't') {
        value += '\t'
        index += 2
      } else if (esc === 'x' && index + 3 < source.length) {
        const hex = source.slice(index + 2, index + 4)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        } else {
          value += esc
          index += 2
        }
      } else {
        value += esc
        index += 2
      }
      continue
    }
    value += ch
    index += 1
  }
  return { value, nextIndex: index, incomplete: true }
}

/** Reads a balanced `(...)` group starting at the opening `(` at `openIndex`. */
function readBalancedParens(source: string, openIndex: number): BalancedGroupResult {
  let depth = 1
  let index = openIndex + 1
  let quote: "'" | '"' | null = null
  while (index < source.length && depth > 0) {
    const ch = source[index]
    if (quote === "'") {
      if (ch === "'") quote = null
      index += 1
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && index + 1 < source.length) {
        index += 2
        continue
      }
      if (ch === '"') quote = null
      index += 1
      continue
    }
    if (ch === '\\' && index + 1 < source.length) {
      index += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      index += 1
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    index += 1
  }
  const incomplete = depth !== 0
  const contentEnd = incomplete ? index : index - 1
  return {
    content: source.slice(openIndex + 1, contentEnd),
    raw: source.slice(openIndex, index),
    nextIndex: index,
    incomplete
  }
}

/** Reads a backtick command substitution starting at the opening `` ` `` at `openIndex`. */
function readBacktickSubstitution(source: string, openIndex: number): BalancedGroupResult {
  let index = openIndex + 1
  let content = ''
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\' && index + 1 < source.length) {
      const next = source[index + 1]
      if (next === '`' || next === '$' || next === '\\') {
        content += next
        index += 2
        continue
      }
    }
    if (ch === '`') {
      return {
        content,
        raw: source.slice(openIndex, index + 1),
        nextIndex: index + 1,
        incomplete: false
      }
    }
    content += ch
    index += 1
  }
  return {
    content,
    raw: source.slice(openIndex, index),
    nextIndex: index,
    incomplete: true
  }
}

function isWordTerminator(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '|' ||
    ch === '&' ||
    ch === ';' ||
    ch === '(' ||
    ch === ')' ||
    ch === '<' ||
    ch === '>'
  )
}

function tokenizeShellCommand(source: string): TokenizeShellResult {
  const tokens: ShellToken[] = []
  let index = 0
  let incomplete = false

  while (index < source.length) {
    const ch = source[index]

    if (ch === ' ' || ch === '\t') {
      index += 1
      continue
    }

    if (ch === '\r' || ch === '\n') {
      tokens.push({ kind: 'operator', value: '\n' })
      index += ch === '\r' && source[index + 1] === '\n' ? 2 : 1
      continue
    }

    if (ch === '#') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }

    // Two-character control operators.
    const two = source.slice(index, index + 2)
    if (two === '&&' || two === '||') {
      tokens.push({ kind: 'operator', value: two })
      index += 2
      continue
    }
    if (two === '|&') {
      tokens.push({ kind: 'operator', value: '|' })
      index += 2
      continue
    }
    if (
      two === '&>' ||
      two === '>&' ||
      two === '<&' ||
      two === '>>' ||
      two === '<>' ||
      two === '>|'
    ) {
      let op = two
      index += 2
      if (op === '&>' && source[index] === '>') {
        op = '&>>'
        index += 1
      }
      if (op === '>&' || op === '<&') {
        const startFd = index
        while (index < source.length && /[0-9-]/.test(source[index])) index += 1
        const inlineTarget = index > startFd ? source.slice(startFd, index) : undefined
        tokens.push(inlineTarget ? { kind: 'redir', op, inlineTarget } : { kind: 'redir', op })
      } else {
        tokens.push({ kind: 'redir', op })
      }
      continue
    }
    if (two === '<<') {
      let op = '<<'
      index += 2
      if (source[index] === '<') {
        op = '<<<'
        index += 1
      } else if (source[index] === '-') {
        op = '<<-'
        index += 1
      }
      tokens.push({ kind: 'redir', op })
      continue
    }

    if (ch === '|' || ch === ';' || ch === '&' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'operator', value: ch })
      index += 1
      continue
    }

    // Process substitution `<(...)` / `>(...)` is parsed as a word with embedded substitution.
    if ((ch === '<' || ch === '>') && source[index + 1] !== '(') {
      tokens.push({ kind: 'redir', op: ch })
      index += 1
      continue
    }

    // Leading numeric fd redirection such as `2>&1` or `2>/dev/null`.
    if (ch >= '0' && ch <= '9') {
      let digitEnd = index
      while (digitEnd < source.length && source[digitEnd] >= '0' && source[digitEnd] <= '9') {
        digitEnd += 1
      }
      const afterDigits = source[digitEnd]
      if ((afterDigits === '>' || afterDigits === '<') && source[digitEnd + 1] !== '(') {
        let opEnd = digitEnd + 1
        const opTwo = source.slice(digitEnd, digitEnd + 2)
        if (
          opTwo === '>>' ||
          opTwo === '>&' ||
          opTwo === '<&' ||
          opTwo === '<>' ||
          opTwo === '>|' ||
          opTwo === '<<'
        ) {
          opEnd = digitEnd + 2
          if (opTwo === '<<' && (source[opEnd] === '<' || source[opEnd] === '-')) {
            opEnd += 1
          }
        }
        const fd = source.slice(index, digitEnd)
        const op = source.slice(digitEnd, opEnd)
        index = opEnd
        if (op === '>&' || op === '<&') {
          const startFd = index
          while (index < source.length && /[0-9-]/.test(source[index])) index += 1
          const inlineTarget = index > startFd ? source.slice(startFd, index) : undefined
          tokens.push(
            inlineTarget ? { kind: 'redir', op, fd, inlineTarget } : { kind: 'redir', op, fd }
          )
        } else {
          tokens.push({ kind: 'redir', op, fd })
        }
        continue
      }
    }

    // Read a complete shell word (concatenating adjacent quoted, escaped, and bare parts).
    const wordStart = index
    let value = ''
    let hasQuotes = false
    let hasExpansion = false
    const substitutions: string[] = []

    while (index < source.length) {
      const current = source[index]
      if ((current === '<' || current === '>') && source[index + 1] === '(') {
        const balanced = readBalancedParens(source, index + 1)
        if (balanced.incomplete) incomplete = true
        hasExpansion = true
        substitutions.push(balanced.content)
        value += `${current}${balanced.raw}`
        index = balanced.nextIndex
        continue
      }
      if (isWordTerminator(current)) break

      if (current === '\\') {
        hasQuotes = true
        if (index + 1 >= source.length) {
          value += '\\'
          index += 1
          break
        }
        if (source[index + 1] === '\n') {
          index += 2
          continue
        }
        value += source[index + 1]
        index += 2
        continue
      }

      if (current === "'") {
        hasQuotes = true
        index += 1
        while (index < source.length && source[index] !== "'") {
          value += source[index]
          index += 1
        }
        if (index >= source.length) {
          incomplete = true
        } else {
          index += 1
        }
        continue
      }

      if (current === '$' && source[index + 1] === "'") {
        hasQuotes = true
        const decoded = decodeAnsiCQuoted(source, index + 2)
        if (decoded.incomplete) incomplete = true
        value += decoded.value
        index = decoded.nextIndex
        continue
      }

      if (current === '"') {
        hasQuotes = true
        index += 1
        while (index < source.length && source[index] !== '"') {
          const inner = source[index]
          if (inner === '\\' && index + 1 < source.length) {
            const next = source[index + 1]
            if (next === '\n') {
              index += 2
              continue
            }
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next
              index += 2
              continue
            }
            value += inner + next
            index += 2
            continue
          }
          if (inner === '$' && source[index + 1] === '(') {
            hasExpansion = true
            if (source[index + 2] === '(') {
              const arith = readBalancedParens(source, index + 1)
              if (arith.incomplete) incomplete = true
              value += `$${arith.raw}`
              index = arith.nextIndex
            } else {
              const subst = readBalancedParens(source, index + 1)
              if (subst.incomplete) incomplete = true
              substitutions.push(subst.content)
              value += `$${subst.raw}`
              index = subst.nextIndex
            }
            continue
          }
          if (inner === '`') {
            hasExpansion = true
            const bt = readBacktickSubstitution(source, index)
            if (bt.incomplete) incomplete = true
            substitutions.push(bt.content)
            value += bt.raw
            index = bt.nextIndex
            continue
          }
          if (
            inner === '$' &&
            index + 1 < source.length &&
            /[A-Za-z_0-9{@*#?$!-]/.test(source[index + 1])
          ) {
            hasExpansion = true
          }
          value += inner
          index += 1
        }
        if (index >= source.length) {
          incomplete = true
        } else {
          index += 1
        }
        continue
      }

      if (current === '$' && source[index + 1] === '(') {
        hasExpansion = true
        if (source[index + 2] === '(') {
          const arith = readBalancedParens(source, index + 1)
          if (arith.incomplete) incomplete = true
          value += `$${arith.raw}`
          index = arith.nextIndex
        } else {
          const subst = readBalancedParens(source, index + 1)
          if (subst.incomplete) incomplete = true
          substitutions.push(subst.content)
          value += `$${subst.raw}`
          index = subst.nextIndex
        }
        continue
      }

      if (current === '`') {
        hasExpansion = true
        const bt = readBacktickSubstitution(source, index)
        if (bt.incomplete) incomplete = true
        substitutions.push(bt.content)
        value += bt.raw
        index = bt.nextIndex
        continue
      }

      if (
        current === '$' &&
        index + 1 < source.length &&
        /[A-Za-z_0-9{@*#?$!-]/.test(source[index + 1])
      ) {
        hasExpansion = true
      }

      value += current
      index += 1
    }

    tokens.push({
      kind: 'word',
      word: {
        raw: source.slice(wordStart, index),
        value,
        hasQuotes,
        hasExpansion,
        substitutions
      }
    })
  }

  return { tokens, incomplete }
}

export {
  readBacktickSubstitution,
  readBalancedParens,
  tokenizeShellCommand,
  type BalancedGroupResult,
  type TokenizeShellResult
}
