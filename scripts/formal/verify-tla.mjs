import { spawn } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const modelRoots = [join(root, 'packages'), join(root, 'src')]
const tlaCli = resolve(root, 'node_modules/tla/dist/cli.js')
const skippedDirs = new Set(['node_modules', 'dist', 'out'])
const verbose = process.env.TLA_VERBOSE === '1'

const STATES_PATTERN = /([\d,]+)\s+states generated,\s*([\d,]+)\s+distinct states found/u
const DEPTH_PATTERN = /depth of the complete state graph search is\s+(\d+)/u
const WARNING_PATTERN = /^\s*(?:(?:tlc|sany|semantic)\s+)?warnings?\s*:/imu
const COMPLETED_PATTERN = /Model checking completed\.\s*No error has been found\./u

function normalizeOutput(text) {
  return text.replace(/\r\n?/gu, '\n')
}

function summarizeTlcOutput(output, elapsedMs) {
  const parts = []
  const statesMatch = STATES_PATTERN.exec(output)
  if (statesMatch) {
    parts.push(`${statesMatch[2]} distinct / ${statesMatch[1]} generated`)
  }
  const depthMatch = DEPTH_PATTERN.exec(output)
  if (depthMatch) {
    parts.push(`depth ${depthMatch[1]}`)
  }
  parts.push(`${Math.round(elapsedMs)}ms`)
  return parts.join(', ')
}

function runTla(model) {
  return new Promise((resolveRun, rejectRun) => {
    const startedAt = performance.now()
    const stdoutChunks = []
    const stderrChunks = []
    const child = spawn(process.execPath, [tlaCli, '-noGenerateSpecTE', '-cleanup', model], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk)
    })
    child.once('error', rejectRun)
    child.once('close', (code, signal) => {
      const elapsedMs = performance.now() - startedAt
      const stdout = normalizeOutput(Buffer.concat(stdoutChunks).toString('utf8'))
      const stderr = normalizeOutput(Buffer.concat(stderrChunks).toString('utf8'))
      const combined = `${stdout}\n${stderr}`
      const hasWarning = WARNING_PATTERN.test(combined)
      const completedCleanly = COMPLETED_PATTERN.test(combined)

      let failureReason = null
      if (code !== 0) {
        failureReason = `TLA verification exited with ${signal ? `signal ${signal}` : `code ${code}`}`
      } else if (hasWarning) {
        failureReason = 'TLA verification emitted SANY/TLC warnings'
      } else if (!completedCleanly) {
        failureReason = 'TLA verification exited 0 without reporting clean completion'
      }

      resolveRun({
        ok: failureReason === null,
        failureReason,
        elapsedMs,
        stdout,
        stderr,
        summary: summarizeTlcOutput(combined, elapsedMs)
      })
    })
  })
}

function collectModels(directory) {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return []
  }
  const models = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skippedDirs.has(entry.name)) continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      models.push(...collectModels(fullPath))
      continue
    }
    if (entry.isFile() && extname(entry.name) === '.tla') models.push(fullPath)
  }
  return models
}

const models = modelRoots
  .flatMap((dir) => collectModels(dir))
  .sort((left, right) => left.localeCompare(right))
if (models.length === 0) {
  throw new Error('No TLA+ models were found under packages/ or src/.')
}

for (const model of models) {
  const config = model.replace(/\.tla$/u, '.cfg')
  if (!statSync(config, { throwIfNoEntry: false })) {
    throw new Error(
      `Missing TLA+ configuration for ${relative(root, model)}: ${relative(root, config)}`
    )
  }
}

const requestedConcurrency = Number.parseInt(process.env.TLA_CONCURRENCY ?? '', 10)
const concurrency =
  Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
    ? requestedConcurrency
    : Math.min(4, availableParallelism())

const suiteStartedAt = performance.now()
let nextModel = 0
const results = Array.from({ length: models.length })

async function verifyWorker() {
  while (nextModel < models.length) {
    const index = nextModel
    nextModel += 1
    const model = models[index]
    const displayPath = relative(root, model)
    try {
      const outcome = await runTla(model)
      results[index] = { displayPath, ...outcome }
    } catch (error) {
      results[index] = {
        displayPath,
        ok: false,
        failureReason: error instanceof Error ? error.message : String(error),
        elapsedMs: 0,
        stdout: '',
        stderr: error instanceof Error ? (error.stack ?? error.message) : String(error),
        summary: 'spawn error'
      }
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, models.length) }, () => verifyWorker())
)

const failures = []
for (const result of results) {
  if (result.ok) {
    console.log(`PASS ${result.displayPath} (${result.summary})`)
    if (verbose) {
      if (result.stdout.trim()) console.log(result.stdout.trimEnd())
      if (result.stderr.trim()) console.error(result.stderr.trimEnd())
    }
  } else {
    console.error(`FAIL ${result.displayPath} (${result.summary}) — ${result.failureReason}`)
    failures.push(result)
  }
}

const totalSeconds = ((performance.now() - suiteStartedAt) / 1000).toFixed(2)

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`\n=== FAILURE ${failure.displayPath}: ${failure.failureReason} ===`)
    if (failure.stdout.trim()) {
      console.error('--- stdout ---')
      console.error(failure.stdout.trimEnd())
    }
    if (failure.stderr.trim()) {
      console.error('--- stderr ---')
      console.error(failure.stderr.trimEnd())
    }
  }
  console.error(
    `\nTLA+ verification failed: ${failures.length}/${results.length} models failed in ${totalSeconds}s.`
  )
  process.exitCode = 1
} else {
  console.log(`\nVerified ${results.length} TLA+ models in ${totalSeconds}s.`)
}
