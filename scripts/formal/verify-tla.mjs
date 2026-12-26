import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { collectModels, controls, runControl } from './model-suite.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const modelRoots = [join(root, 'packages'), join(root, 'src')]
const tlaCli = resolve(root, 'node_modules/tla/dist/cli.js')
const timeoutMs = Number(process.env.TLA_TIMEOUT_MS ?? 300_000)
if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
  throw new Error('TLA_TIMEOUT_MS must be a positive 32-bit integer.')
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

function runTla(model, expectedViolation) {
  return new Promise((resolveRun, rejectRun) => {
    const startedAt = performance.now()
    const stdoutChunks = []
    const stderrChunks = []
    const child = spawn(process.execPath, [tlaCli, '-noGenerateSpecTE', '-cleanup', model], {
      cwd: root,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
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
      if (child.killed) {
        failureReason = `TLA verification timed out after ${timeoutMs}ms`
      } else if (hasWarning) {
        failureReason = 'TLA verification emitted SANY/TLC warnings'
      } else if (expectedViolation) {
        const violation = combined.match(/^Error: Action property (\w+) is violated\.$/mu)
        if (code !== 13 || violation?.[1] !== expectedViolation || completedCleanly)
          failureReason = `Expected an action counterexample for ${expectedViolation}`
      } else if (code !== 0) {
        failureReason = `TLA verification exited with ${signal ? `signal ${signal}` : `code ${code}`}`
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

const models = modelRoots
  .flatMap((dir) => collectModels(dir))
  .sort((left, right) => left.localeCompare(right))
if (models.length === 0) {
  throw new Error('No TLA+ models were found under packages/ or src/.')
}

const jobs = [
  ...models.map((model) => ({ displayPath: relative(root, model), run: () => runTla(model) })),
  ...controls.map((control) => ({
    displayPath: 'negative control ' + control.property,
    run: () => runControl(root, control, runTla)
  }))
]

const requestedConcurrency = Number.parseInt(process.env.TLA_CONCURRENCY ?? '', 10)
const concurrency =
  Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
    ? requestedConcurrency
    : Math.min(4, availableParallelism())

const suiteStartedAt = performance.now()
let nextModel = 0
const failures = []

async function verifyWorker() {
  while (nextModel < jobs.length) {
    const { displayPath, run } = jobs[nextModel++]
    console.log(`START ${displayPath}`)
    try {
      const result = await run()
      if (result.ok) {
        console.log(`PASS ${displayPath} (${result.summary})`)
      } else {
        failures.push(displayPath)
        console.error(`FAIL ${displayPath} (${result.summary}) — ${result.failureReason}`)
      }
      if (!result.ok || verbose) {
        if (result.stdout.trim()) console.log(result.stdout.trimEnd())
        if (result.stderr.trim()) console.error(result.stderr.trimEnd())
      }
    } catch (error) {
      failures.push(displayPath)
      console.error(`FAIL ${displayPath}`, error)
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => verifyWorker()))

const totalSeconds = ((performance.now() - suiteStartedAt) / 1000).toFixed(2)
if (failures.length > 0) {
  console.error(
    `TLA+ verification failed: ${failures.length}/${jobs.length} checks failed in ${totalSeconds}s.\n${failures.join('\n')}`
  )
  process.exitCode = 1
} else {
  console.log(
    `Verified ${models.length} TLA+ models and ${controls.length} negative controls in ${totalSeconds}s.`
  )
}
