import { execFile } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const modelsRoot = join(root, 'packages')
const tlaCli = resolve(root, 'node_modules/tla/dist/cli.js')

function runTla(model) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [tlaCli, model], {
      cwd: root,
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(
        new Error(
          `TLA verification exited with ${signal ? `signal ${signal}` : `code ${code}`}`
        )
      )
    })
  })
}

function collectModels(directory) {
  const models = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      models.push(...collectModels(fullPath))
      continue
    }
    if (entry.isFile() && extname(entry.name) === '.tla') models.push(fullPath)
  }
  return models
}

const models = collectModels(modelsRoot).sort()
if (models.length === 0) {
  throw new Error('No TLA+ models were found under packages/*/models.')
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

let nextModel = 0
const failures = []

async function verifyWorker() {
  while (nextModel < models.length) {
    const model = models[nextModel]
    nextModel += 1
    const displayPath = relative(root, model)
    console.log(`\n=== ${displayPath} ===`)
    try {
      await runTla(model)
    } catch (error) {
      failures.push({ displayPath, error })
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, models.length) }, () => verifyWorker())
)

if (failures.length > 0) {
  for (const { displayPath, error } of failures) {
    console.error(`\nFAILED ${displayPath}`)
    console.error(error)
  }
  process.exitCode = 1
}
