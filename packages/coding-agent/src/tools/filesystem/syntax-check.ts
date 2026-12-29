import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import * as vmModule from 'node:vm'
import { Script } from 'node:vm'
import { parseAllDocuments } from 'yaml'
import { scrubbedParentEnv } from '../operations/process'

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
const ILLEGAL_RETURN_ERROR_RE = /Illegal return statement/i
const MODULE_OR_RETURN_HINT_RE = /\b(?:import|export|await|return|with)\b|<!--|-->/
const ESM_GRAMMAR_HINT_RE = /\b(?:import|export|await)\b|<!--|-->/

let cachedBashChecker: { key: string; executable: string | undefined } | undefined

function stripHashbangPreservingLines(source: string): string {
  if (!source.startsWith('#!')) return source
  const newlineIdx = source.indexOf('\n')
  return newlineIdx === -1 ? '' : `//${source.slice(2, newlineIdx)}${source.slice(newlineIdx)}`
}

function formatScriptSyntaxError(error: Error): string {
  const prefix = error.name && !error.message.startsWith(error.name) ? `${error.name}: ` : ''
  return truncateDiagnostic(`${prefix}${error.message}`)
}

function parseCommonJsInProcess(source: string, filePath: string): string | null {
  const body = stripHashbangPreservingLines(source)
  try {
    new Script(`(function (exports, require, module, __filename, __dirname) { ${body}\n});`, {
      filename: filePath
    })
    return null
  } catch (error) {
    return error instanceof Error ? formatScriptSyntaxError(error) : null
  }
}

type VmEsmParseResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'error'; readonly message: string }

function tryParseEsmViaVmModule(source: string, filePath: string): VmEsmParseResult {
  if (!('SourceTextModule' in vmModule)) return { kind: 'unsupported' }
  const SourceTextModuleCtor = vmModule.SourceTextModule
  if (!SourceTextModuleCtor) return { kind: 'unsupported' }
  try {
    new SourceTextModuleCtor(source, { identifier: filePath })
    return { kind: 'ok' }
  } catch (error) {
    if (!(error instanceof Error)) return { kind: 'unsupported' }
    if (hasErrorCode(error, 'ERR_VM_MODULE_NOT_SUPPORTED')) return { kind: 'unsupported' }
    return { kind: 'error', message: formatScriptSyntaxError(error) }
  }
}

async function checkEsmSourceSyntax(
  source: string,
  filePath: string,
  signal: AbortSignal
): Promise<string | null> {
  const vmResult = tryParseEsmViaVmModule(source, filePath)
  if (vmResult.kind === 'ok') return null
  if (vmResult.kind === 'error') return vmResult.message

  const body = stripHashbangPreservingLines(source)
  if (!ESM_GRAMMAR_HINT_RE.test(body)) {
    try {
      new Script(`"use strict";${body}`, { filename: filePath })
      return null
    } catch (error) {
      return error instanceof Error ? formatScriptSyntaxError(error) : null
    }
  }
  return checkNodeStdinSyntax(source, 'module', signal)
}

async function checkJavaScriptSyntax(
  filePath: string,
  ext: string,
  content: string,
  signal: AbortSignal
): Promise<string | null> {
  if (signal.aborted) return null
  const source =
    content.length > 0 ? content : await readFile(resolvePath(filePath), 'utf8').catch(() => null)
  if (signal.aborted) return null
  if (source === null) return checkNodeSyntax(filePath, signal)

  if (ext === '.cjs') {
    return parseCommonJsInProcess(source, filePath)
  }
  if (ext === '.mjs') {
    return checkEsmSourceSyntax(source, filePath, signal)
  }

  // `.js` depends on nearest package.json `"type"` only for module/top-level-return/sloppy constructs.
  const body = stripHashbangPreservingLines(source)
  if (!MODULE_OR_RETURN_HINT_RE.test(body)) {
    try {
      new Script(`"use strict";${body}`, { filename: filePath })
      return null
    } catch {
      // Fall through to sloppy parse / node --check in case a sloppy-only construct is valid CJS.
    }
  }
  try {
    new Script(body, { filename: filePath })
  } catch (error) {
    if (
      error instanceof Error &&
      !ESM_SCRIPT_PARSE_ERROR_RE.test(error.message) &&
      !ILLEGAL_RETURN_ERROR_RE.test(error.message)
    ) {
      return formatScriptSyntaxError(error)
    }
  }
  return checkNodeSyntax(filePath, signal)
}

function truncateDiagnostic(text: string): string {
  const cleaned = text.trim()
  if (cleaned.length <= MAX_SYNTAX_ERROR_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_SYNTAX_ERROR_CHARS - 16).trimEnd()}\n[...truncated]`
}

function hasErrorCode(error: Error, code: string): boolean {
  return 'code' in error && error.code === code
}

function checkerEnvironment(command: string): NodeJS.ProcessEnv {
  const env = scrubbedParentEnv()
  // Syntax checks must not load ambient scripts, even before the parser starts.
  for (const key of Object.keys(env)) {
    if (/^(?:NODE_OPTIONS|BASH_ENV|ENV|SHELLOPTS|BASHOPTS)$/i.test(key)) delete env[key]
  }
  if (command === process.execPath && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  env.LC_ALL = 'C'
  return env
}

function checkNodeSyntax(filePath: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--check', resolvePath(filePath)],
      {
        env: checkerEnvironment(process.execPath),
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
        env: checkerEnvironment(command),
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

function findBashChecker(): string | undefined {
  if (process.platform !== 'win32') return 'bash'
  const envKey = [
    process.env.ProgramFiles ?? '',
    process.env['ProgramFiles(x86)'] ?? '',
    process.env.LOCALAPPDATA ?? '',
    process.env.PATH ?? process.env.Path ?? ''
  ].join('\0')
  if (cachedBashChecker?.key === envKey) {
    return cachedBashChecker.executable
  }
  // The WindowsApps alias and System32 bash.exe start WSL, not a local parser.
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
  if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, 'Programs'))
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    const candidate = join(root, 'Git', 'bin', 'bash.exe')
    if (existsSync(candidate)) {
      cachedBashChecker = { key: envKey, executable: candidate }
      return candidate
    }
  }
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!isAbsolute(dir) || /[\\/](?:WindowsApps|System32|SysWOW64)[\\/]?$/i.test(dir)) continue
    const candidate = join(dir, 'bash.exe')
    if (existsSync(candidate)) {
      cachedBashChecker = { key: envKey, executable: candidate }
      return candidate
    }
  }
  cachedBashChecker = { key: envKey, executable: undefined }
  return undefined
}

function checkBashSyntax(content: string, signal: AbortSignal): Promise<string | null> {
  const bash = findBashChecker()
  if (!bash) return Promise.resolve(null)
  return checkStdinCommandSyntax(bash, ['--noprofile', '--norc', '-n', '-s'], content, signal)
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

  if (ext === '.cts') {
    return parseCommonJsInProcess(stripped.code, filePath)
  }

  const body = stripHashbangPreservingLines(stripped.code)
  if (!ESM_GRAMMAR_HINT_RE.test(body)) {
    try {
      new Script(`"use strict";${body}`, { filename: filePath })
      return null
    } catch (error) {
      return error instanceof Error ? formatScriptSyntaxError(error) : null
    }
  }

  try {
    new Script(body, { filename: filePath })
    return null
  } catch (error) {
    if (!(error instanceof Error)) return null
    if (ESM_SCRIPT_PARSE_ERROR_RE.test(error.message)) {
      return checkEsmSourceSyntax(stripped.code, filePath, signal)
    }
    return formatScriptSyntaxError(error)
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
    return checkJavaScriptSyntax(filePath, ext, content, signal)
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
