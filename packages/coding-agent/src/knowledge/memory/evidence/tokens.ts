import { createHash } from 'node:crypto'

const CANONICAL_SYMBOL_PLACEHOLDER = '__SYM__'

interface NormalizedTokenOptions {
  ext: string
  symbolName: string
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

/**
 * Lexes source code into comment- and whitespace-normalized tokens while
 * keeping string literals verbatim so formatting/comment edits normalize
 * identically while literal or logic edits produce different token streams.
 */
function extractNormalizedTokens(source: string, options: NormalizedTokenOptions): string[] {
  const { ext, symbolName } = options
  const lowerExt = ext.toLowerCase()
  const isPython = lowerExt === '.py'
  const isRust = lowerExt === '.rs'
  const tokens: string[] = []
  let i = 0
  const len = source.length

  while (i < len) {
    const ch = source[i]
    const next = i + 1 < len ? source[i + 1] : ''

    if (isWhitespace(ch)) {
      i += 1
      continue
    }

    // Line comments: // ... (and # ... for Python)
    if (!isPython && ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      continue
    }
    if (isPython && ch === '#') {
      i += 1
      while (i < len && source[i] !== '\n') i += 1
      continue
    }

    // Block comments: /* ... */ (supporting nested block comments in Rust)
    if (!isPython && ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (isRust && source[i] === '/' && i + 1 < len && source[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      continue
    }

    // Python triple-quoted strings preserved verbatim.
    if (isPython && (ch === '"' || ch === "'") && source.slice(i, i + 3) === ch.repeat(3)) {
      const quote = ch.repeat(3)
      const start = i
      i += 3
      while (i < len) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source.slice(i, i + 3) === quote) {
          i += 3
          break
        }
        i += 1
      }
      tokens.push(source.slice(start, i))
      continue
    }

    // String & template literals preserved verbatim so literal edits always register as changed.
    if (ch === '"' || ch === "'" || ch === '`') {
      if (isRust && ch === "'" && next !== '\\' && !(i + 2 < len && source[i + 2] === "'")) {
        // Rust lifetime token (e.g. 'a)
        const start = i
        i += 1
        while (i < len && isIdentPart(source[i])) i += 1
        tokens.push(source.slice(start, i))
        continue
      }
      const quote = ch
      const start = i
      i += 1
      while (i < len) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      tokens.push(source.slice(start, i))
      continue
    }

    // Identifiers (canonicalize symbol's own name so pure renames match).
    if (isIdentStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source[i])) i += 1
      const ident = source.slice(start, i)
      tokens.push(ident === symbolName ? CANONICAL_SYMBOL_PLACEHOLDER : ident)
      continue
    }

    // Numeric literals
    if (isDigit(ch)) {
      const start = i
      i += 1
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1
      tokens.push(source.slice(start, i))
      continue
    }

    // Multi-character operators (===, !==, ..., =>, <=, >=, ==, !=, &&, ||, ??, ::, ->, ?.)
    const three = source.slice(i, i + 3)
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push(three)
      i += 3
      continue
    }
    const two = source.slice(i, i + 2)
    if (
      two === '=>' ||
      two === '<=' ||
      two === '>=' ||
      two === '==' ||
      two === '!=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '::' ||
      two === '->' ||
      two === '?.'
    ) {
      tokens.push(two)
      i += 2
      continue
    }

    // Single punctuation/operator
    tokens.push(ch)
    i += 1
  }

  return tokens
}

/**
 * Computes the SHA-256 digest of comment- and whitespace-normalized code tokens.
 * Formatting and comment edits preserve the identical digest.
 */
function computeNormalizedTokenSha(source: string, options: NormalizedTokenOptions): string {
  const normalized = extractNormalizedTokens(source, options).join('\u001F')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export { computeNormalizedTokenSha }
