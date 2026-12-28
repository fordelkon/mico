import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { runContextLive, selectContextScenarios } from './context-live.mjs'

export function planContextMatrix(args, selections) {
  const { models, efforts, protocol, repeats, maxSteps, timeoutMs } = args
  if (!['openai', 'anthropic'].includes(protocol) || !args.scenarios) {
    throw new Error('Specify one --protocol and an explicit --scenarios list for context-matrix.')
  }
  const scenarios = selectContextScenarios(args)
  if (
    !models?.length ||
    new Set(models).size !== models.length ||
    models.some((id) => !id || /\s/.test(id))
  ) {
    throw new Error('Supply distinct, nonempty model IDs with --models.')
  }
  // The Messages adapter maps minimal to low and xhigh to max before negotiation.
  const aliases = protocol === 'anthropic' ? ['minimal', 'xhigh'] : []
  const explicit = selections.filter((value) => !['auto', 'default', ...aliases].includes(value))
  if (
    !efforts?.length ||
    new Set(efforts).size !== efforts.length ||
    efforts.some((e) => !explicit.includes(e))
  ) {
    throw new Error('Choose distinct --efforts from ' + explicit.join(', ') + '.')
  }
  // Reverse every other model's order so the same effort does not always go first.
  const cells = models.flatMap((model, index) =>
    (index % 2 ? [...efforts].reverse() : efforts).map((thinking) => ({ model, thinking }))
  )
  const plannedTrials = cells.length * scenarios.length * repeats * 2
  if (!Number.isSafeInteger(plannedTrials)) throw new Error('Reduce the matrix size or repeats.')
  return { protocol, scenarios, repeats, maxSteps, timeoutMs, plannedTrials, cells }
}

// Compare accepted requests with the corresponding steps. Compaction has its own effort.
function matchesRequests(trial, report) {
  const accepted = trial.attempts.filter(
    ({ status, aborted }) => status >= 200 && status < 300 && aborted !== true
  )
  if (!accepted.length || accepted.length !== trial.steps.length) return false
  return trial.steps.every((step, index) => {
    const request = accepted[index]
    const expected = step.kind === 'compaction' ? step.thinkingEffort : report.thinking
    const sent = request.thinkingType === 'disabled' ? 'none' : request.effort
    return (
      Boolean(expected) &&
      step.thinkingEffort === expected &&
      request.model === report.model &&
      sent === expected
    )
  })
}

const savedCell = z.object({
  mode: z.literal('live'),
  model: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/)
    .refine((id) => !id.includes('://')),
  protocol: z.enum(['openai-compatible', 'anthropic-compatible']),
  thinking: z.string(),
  scenarios: z.array(z.string().refine((id) => id !== 'all')),
  repeats: z.number(),
  maxSteps: z.number(),
  timeoutMs: z.number(),
  trials: z.array(
    z.object({
      scenario: z.string(),
      repeat: z.number().int().positive(),
      arm: z.enum(['control', 'candidate']),
      error: z.string().optional(),
      passed: z.boolean(),
      durationMs: z.number(),
      usage: z.object({ totalTokens: z.number().nullable() }),
      attempts: z.array(
        z.object({
          status: z.number().nullable(),
          aborted: z.boolean().optional(),
          model: z.string().nullish(),
          effort: z.string().nullish(),
          thinkingType: z.string().nullish()
        })
      ),
      steps: z.array(z.object({ kind: z.string(), thinkingEffort: z.string().nullable() }))
    })
  )
})

// A preview always describes new, independent pairs. Never substitute retries for old scores.
export async function planContextRetries(file, selections) {
  const raw = await readFile(file, 'utf8')
  let report
  try {
    report = savedCell.parse(JSON.parse(raw))
  } catch {
    throw new Error('Expected a saved live context matrix cell with a valid model and scenarios.')
  }
  const { model, thinking, scenarios, repeats, maxSteps, timeoutMs } = report
  const protocol = report.protocol.replace('-compatible', '')
  planContextMatrix(
    { protocol, models: [model], efforts: [thinking], scenarios, repeats, maxSteps, timeoutMs },
    selections
  )
  const pairs = []
  summarizeContextCell(report, (scenario, repeat, reason) => {
    // A single-scenario, single-repeat run starts with the control arm.
    const orderChanged = (scenarios.indexOf(scenario) + repeat - 1) % 2 === 1
    pairs.push({
      scenario,
      repeat,
      reason,
      originalFirst: orderChanged ? 'candidate' : 'control',
      retryFirst: 'control',
      orderChanged,
      argv: [
        '--suite',
        'context-matrix',
        '--protocol',
        protocol,
        '--models',
        model,
        '--efforts',
        thinking,
        '--scenarios',
        scenario,
        '--repeats',
        '1',
        '--max-steps',
        String(maxSteps),
        '--timeout-ms',
        String(timeoutMs),
        '--dry-run'
      ]
    })
  })
  return { mode: 'retry-preview', plannedTrials: pairs.length * 2, pairs }
}

export function summarizeContextCell(report, onExcluded) {
  const { trials, scenarios, repeats } = report
  const pairs = Map.groupBy(trials, (trial) => trial.scenario + '/' + trial.repeat)
  let comparablePairs = 0
  let missingPairs = 0
  let errorPairs = 0
  let unverifiedPairs = 0
  let controlPassed = 0
  let candidatePassed = 0
  const complete = []
  for (const scenario of scenarios) {
    const passes = { control: 0, candidate: 0 }
    let matched = 0
    for (let repeat = 1; repeat <= repeats; repeat++) {
      const pair = pairs.get(scenario + '/' + repeat)
      const control = pair?.find((trial) => trial.arm === 'control')
      const candidate = pair?.find((trial) => trial.arm === 'candidate')
      if (pair?.length !== 2 || !control || !candidate) {
        missingPairs++
        onExcluded?.(scenario, repeat, 'missing')
      } else if (control.error || candidate.error) {
        errorPairs++
        onExcluded?.(scenario, repeat, 'error')
      } else if (!pair.every((trial) => matchesRequests(trial, report))) {
        unverifiedPairs++
        onExcluded?.(scenario, repeat, 'unverified')
      } else {
        matched++
        if (control.passed) passes.control++
        if (candidate.passed) passes.candidate++
      }
    }
    comparablePairs += matched
    controlPassed += passes.control
    candidatePassed += passes.candidate
    if (matched === repeats) complete.push(passes)
  }
  // At k = repeats, pass@k and pass^k reduce to any and all successes per task.
  const consistency = (arm) => ({
    passedOnce: complete.filter((p) => p[arm] > 0).length,
    passedAll: complete.filter((p) => p[arm] === repeats).length
  })
  const measured = trials.filter((t) => Number.isFinite(t.usage.totalTokens))
  return {
    plannedPairs: scenarios.length * repeats,
    comparablePairs,
    missingPairs,
    errorPairs,
    unverifiedPairs,
    controlPassed: comparablePairs ? controlPassed : null,
    candidatePassed: comparablePairs ? candidatePassed : null,
    consistency:
      repeats > 1 && complete.length
        ? {
            k: repeats,
            scenarios: complete.length,
            control: consistency('control'),
            candidate: consistency('candidate')
          }
        : null,
    recordedTrials: trials.length,
    requests: trials.reduce((count, t) => count + t.attempts.length, 0),
    durationMs: trials.reduce((sum, t) => sum + t.durationMs, 0),
    measuredTrials: measured.length,
    totalTokens:
      measured.length && measured.length === trials.length
        ? measured.reduce((sum, t) => sum + t.usage.totalTokens, 0)
        : null
  }
}

export async function runContextMatrix(plan, runtime, host, redact) {
  const root = resolve(runtime.args.outDir)
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(resolve(root, 'context-matrix-'))
  const save = (file, data) =>
    writeFile(resolve(dir, file), redact(JSON.stringify(data, null, 2)) + '\n')
  console.log('[matrix]', dir, plan.plannedTrials, 'planned trials')
  await save('plan.json', { ...plan, host })
  const results = []
  for (const [index, cell] of plan.cells.entries()) {
    const { model, thinking } = cell
    console.log('[matrix]', index + 1, model, thinking)
    const report = await runContextLive({
      ...runtime,
      args: { ...runtime.args, scenarios: plan.scenarios, thinkingEffort: thinking },
      model,
      onTrialComplete: (trial) =>
        appendFile(
          resolve(dir, 'trials.jsonl'),
          redact(JSON.stringify({ ...cell, ...trial })) + '\n'
        ),
      provider: (attempts) => runtime.provider(attempts, model)
    })
    const file = 'cell-' + (index + 1) + '.json'
    const summary = summarizeContextCell(report)
    await save(file, { ...report, summary })
    results.push({ ...cell, file, ...summary })
  }
  await save('summary.json', { ...plan, cells: results })
  return results.every((cell) => cell.candidatePassed === cell.plannedPairs)
}
