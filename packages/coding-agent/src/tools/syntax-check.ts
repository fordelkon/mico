import { execFile } from 'node:child_process'
import { extname } from 'node:path'

const SYNTAX_CHECK_TIMEOUT_MS = 1_500
const MAX_SYNTAX_ERROR_CHARS = 500
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])

function truncateDiagnostic(text: string): string {
  const cleaned = text.trim()
  if (cleaned.length <= MAX_SYNTAX_ERROR_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_SYNTAX_ERROR_CHARS - 16).trimEnd()}\n[...truncated]`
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

/**
 * Runs a fast, fail-open post-write syntax diagnostic for JSON and JS/MJS/CJS files so
 * syntax errors surface inside the same Write/Edit tool result instead of burning a full
 * Bash + LLM turn. Never throws or rolls back the written file.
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
  if (JS_EXTENSIONS.has(ext)) {
    return checkNodeSyntax(filePath, signal)
  }
  return null
}

export { checkWrittenFileSyntax }
