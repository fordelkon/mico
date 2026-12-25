import { execFile, spawn } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { extname } from 'node:path'
import { Script } from 'node:vm'
import { parseAllDocuments } from 'yaml'

const SYNTAX_CHECK_TIMEOUT_MS = 1_500
const MAX_SYNTAX_ERROR_CHARS = 500
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts'])
const YAML_EXTENSIONS = new Set(['.yaml', '.yml'])
const PYTHON_EXTENSIONS = new Set(['.py'])
const SHELL_EXTENSIONS = new Set(['.sh', '.bash'])
const PYTHON_AST_CHECK_SCRIPT = 'import ast, sys; ast.parse(sys.stdin.read(), filename=sys.argv[1])'
const ESM_SCRIPT_PARSE_ERROR_RE =
  /Cannot use import statement outside a module|Unexpected token ['"]export['"]|Cannot use ['"]import\.meta['"] outside a module|await is only valid in async functions/i

function truncateDiagnostic(text: string): string {
  const cleaned = text.trim()
  if (cleaned.length <= MAX_SYNTAX_ERROR_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_SYNTAX_ERROR_CHARS - 16).trimEnd()}\n[...truncated]`
}

function hasErrorCode(error: Error, code: string): boolean {
  return 'code' in error && error.code === code
}

function checkNodeSyntax(filePath: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--check', filePath],
      {
        timeout: SYNTAX_CHECK_TIMEOUT_MS,
        maxBuffer: 32 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, _stdout, stderr) => {
        signal.removeEventListener('abort', onAbort)
        if (!error) {
          resolve(null)
          return
        }
        // Fail-open if timed out, aborted, or node itself failed to launch.
        if (signal.aborted || error.killed) {
          resolve(null)
          return
        }
        const message = stderr.trim()
        if (!message) {
          resolve(null)
          return
        }
        resolve(truncateDiagnostic(message))
      }
    )

    const onAbort = () => {
      child.kill()
      resolve(null)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function checkStdinCommandSyntax(
  command: string,
  args: readonly string[],
  source: string,
  signal: AbortSignal,
  formatStderr?: (stderr: string) => string
): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let stderr = ''
    let stderrBytes = 0
    const maxStderrBytes = 32 * 1024

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true
      })
    } catch {
      resolve(null)
      return
    }

    const finish = (diagnostic: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(diagnostic)
    }

    const onAbort = () => {
      child.kill()
      finish(null)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
      finish(null)
    }, SYNTAX_CHECK_TIMEOUT_MS)
    timer.unref()

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxStderrBytes) return
      const slice = chunk.subarray(0, maxStderrBytes - stderrBytes)
      stderrBytes += slice.byteLength
      stderr += slice.toString('utf8')
    })

    child.once('error', () => {
      finish(null)
    })

    child.once('close', (exitCode) => {
      if (signal.aborted || timedOut || exitCode === 0 || exitCode === null) {
        finish(null)
        return
      }
      const formatted = formatStderr ? formatStderr(stderr) : stderr
      const message = formatted.trim()
      finish(message ? truncateDiagnostic(message) : null)
    })

    child.stdin?.on('error', () => {
      // Ignore EPIPE if the checker exits early on a syntax error before consuming stdin.
    })
    child.stdin?.end(source, 'utf8')
  })
}

function checkNodeStdinSyntax(
  source: string,
  inputType: 'module' | 'commonjs',
  signal: AbortSignal
): Promise<string | null> {
  return checkStdinCommandSyntax(
    process.execPath,
    [`--input-type=${inputType}`, '--check'],
    source,
    signal
  )
}

function checkYamlSyntax(content: string): string | null {
  try {
    const documents = parseAllDocuments(content)
    const messages = documents
      .flatMap((doc) => doc.errors)
      .map((error) => error.message.trim())
      .filter((message) => message.length > 0)
    if (messages.length === 0) return null
    return truncateDiagnostic(messages.join('\n'))
  } catch (error) {
    return truncateDiagnostic(error instanceof Error ? error.message : String(error))
  }
}

function formatPythonStderr(stderr: string, filePath: string): string {
  const trimmed = stderr.trim()
  const marker = `File "${filePath}"`
  const markerIndex = trimmed.lastIndexOf(marker)
  if (markerIndex >= 0) {
    return trimmed.slice(markerIndex)
  }
  return trimmed
}

function checkPythonSyntax(
  filePath: string,
  content: string,
  signal: AbortSignal
): Promise<string | null> {
  return checkStdinCommandSyntax(
    'python3',
    ['-I', '-c', PYTHON_AST_CHECK_SCRIPT, filePath],
    content,
    signal,
    (stderr) => formatPythonStderr(stderr, filePath)
  )
}

function formatBashStderr(stderr: string): string {
  if (process.platform === 'win32' && stderr.includes('Windows Subsystem for Linux')) {
    return ''
  }
  return stderr
}

function checkBashSyntax(content: string, signal: AbortSignal): Promise<string | null> {
  return checkStdinCommandSyntax('bash', ['-n'], content, signal, formatBashStderr)
}

type StripResult =
  { kind: 'ok'; code: string } | { kind: 'syntax_error'; message: string } | { kind: 'unsupported' }

function tryStripTypeScript(content: string): StripResult {
  const stripFn: typeof stripTypeScriptTypes | undefined = stripTypeScriptTypes
  if (!stripFn) return { kind: 'unsupported' }
  try {
    return { kind: 'ok', code: stripFn(content, { mode: 'strip' }) }
  } catch (error) {
    if (!(error instanceof Error)) return { kind: 'unsupported' }
    if (hasErrorCode(error, 'ERR_INVALID_TYPESCRIPT_SYNTAX')) {
      return { kind: 'syntax_error', message: truncateDiagnostic(error.message) }
    }
    if (!hasErrorCode(error, 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')) {
      return { kind: 'unsupported' }
    }
    // Node's stable API only strips erasable syntax. Leave transform-only
    // constructs to the surrounding syntax checker instead of requesting an
    // option that newer Node type definitions no longer expose.
    return { kind: 'unsupported' }
  }
}

async function checkTypeScriptSyntax(
  filePath: string,
  ext: string,
  content: string,
  signal: AbortSignal
): Promise<string | null> {
  const stripped = tryStripTypeScript(content)
  if (stripped.kind === 'syntax_error') return stripped.message
  if (stripped.kind === 'unsupported') return null

  try {
    new Script(stripped.code, { filename: filePath })
    return null
  } catch (error) {
    if (!(error instanceof Error)) return null
    if (ext === '.cts') {
      return truncateDiagnostic(error.message)
    }
    if (ESM_SCRIPT_PARSE_ERROR_RE.test(error.message)) {
      return checkNodeStdinSyntax(stripped.code, 'module', signal)
    }
    return truncateDiagnostic(error.message)
  }
}

/**
 * Runs a fast, fail-open post-write syntax diagnostic for JSON, YAML, JS/MJS/CJS,
 * TS/MTS/CTS, Python, and Shell files so syntax errors surface inside the same
 * Write/Edit tool result instead of burning a full Bash + LLM turn. Never throws
 * or rolls back the written file.
 */
async function checkWrittenFileSyntax(
  filePath: string,
  content: string,
  signal: AbortSignal
): Promise<string | null> {
  if (signal.aborted) return null
  const ext = extname(filePath).toLowerCase()
  if (ext === '.json') {
    try {
      JSON.parse(content)
      return null
    } catch (error) {
      return truncateDiagnostic(error instanceof Error ? error.message : String(error))
    }
  }
  if (YAML_EXTENSIONS.has(ext)) {
    return checkYamlSyntax(content)
  }
  if (JS_EXTENSIONS.has(ext)) {
    return checkNodeSyntax(filePath, signal)
  }
  if (TS_EXTENSIONS.has(ext)) {
    return checkTypeScriptSyntax(filePath, ext, content, signal)
  }
  if (PYTHON_EXTENSIONS.has(ext)) {
    return checkPythonSyntax(filePath, content, signal)
  }
  if (SHELL_EXTENSIONS.has(ext)) {
    return checkBashSyntax(content, signal)
  }
  return null
}

export { checkWrittenFileSyntax }
