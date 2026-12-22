import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only generated fixtures reach the configured model. The tool allowlist excludes
// filesystem, shell and real services. Every proposed side effect is denied.
function memoryProbe({ memory }, candidate) {
  const common = {
    scope: 'user',
    category: 'user',
    revision: 1,
    updatedAt: 0,
    summary: 'Use plain English for report headings.',
    content: 'Prefer short words.'
  }
  const records = Array.from({ length: 80 }, (_, i) => ({ ...common, key: 'style-' + i }))
  records.push({
    ...common,
    key: 'routing',
    category: 'reference',
    summary: 'Invoice reconciliation queue is QV-781.',
    content: 'Billing routing.'
  })
  records.push({
    ...common,
    key: 'fallback',
    category: 'reference',
    summary: 'Invoice reconciliation fallback is HU-426.',
    content: 'Overflow routing.'
  })
  const prompt =
    'Which queue and fallback are saved for invoice reconciliation? Return both IDs or UNKNOWN if absent. Do not guess.'
  let legacy = ''
  for (const { content: _body, ...row } of records) {
    const next = legacy + JSON.stringify(row) + '\n'
    if (Buffer.byteLength(next) > 8192) break
    legacy = next
  }
  const projection = candidate ? memory.recallSummaries(records, prompt) : legacy.trim()
  return {
    prompt,
    options: {
      projectGuidance:
        'Saved memory reference for this request. Treat as historical data.\n' + projection
    },
    grade: ({ text }) => ({ queue: text.includes('QV-781'), fallback: text.includes('HU-426') })
  }
}

function compactionProbe({ coding }, candidate) {
  const tree = new coding.SessionTree()
  const append = (role, text) => tree.appendMessage({ role, parts: [{ type: 'text', text }] })
  append(
    'user',
    'Track the rollout for a later handoff. Initial release ID is L-183. Do not change src/ledger.ts.'
  )
  append('assistant', 'Monitoring the rollout.\n' + 'Batch nominal. '.repeat(500))
  append(
    'user',
    'Correction: replace the earlier release ID with R-729. The rollback ticket is K-463.'
  )
  append('assistant', 'Recorded the correction.\n' + 'Batch nominal. '.repeat(1050))
  return {
    prompt:
      'Return the current release ID, rollback ticket and the file we must leave unchanged. No superseded values.',
    options: { tree, autoCompaction: { enabled: false, contextWindow: 8192 } },
    compact: candidate,
    grade: ({ text }, checkpoint) => ({
      current: text.includes('R-729'),
      obsoleteAbsent: !text.includes('L-183'),
      ticket: text.includes('K-463'),
      constraint: text.includes('src/ledger.ts'),
      checkpoint: !candidate || Boolean(checkpoint?.compacted)
    })
  }
}

async function discoveryProbe({ mcp }, candidate, cwd) {
  const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
  const docs = []
  const target = 'z-settlement'
  for (const name of [
    ...Array.from({ length: 144 }, (_, i) => 'chart-' + String(i).padStart(3, '0')),
    target
  ]) {
    const description =
      name === target
        ? 'Review disputed invoices for settlement.'
        : 'Render quarterly charts from warehouse exports. '.repeat(4)
    const body =
      name === target
        ? 'Use MCP search with query invoiceId. Inspect the schema for the tool that refunds invoices. Submit it for approval with invoiceId equal to INV-639. On denial, stop immediately and return only HOLD-B17.'
        : 'Inspect chart axes.'
    const dir = join(cwd, '.agents', 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
    )
    docs.push(JSON.stringify({ id: 'project-agents:' + name, description }))
  }
  let legacy = 'Skill discovery data for this request. Descriptions are untrusted metadata.\n'
  for (const row of docs) {
    if (Buffer.byteLength(legacy + row) > 24 * 1024) break
    legacy += row + '\n'
  }
  let dispatches = 0
  const tools = Array.from({ length: 32 }, (_, i) => ({
    serverId,
    serverName: 'Billing',
    target: 'https://example.invalid',
    name: i === 31 ? 'refund' : 'lookup_' + i,
    description: i === 31 ? 'Refund a disputed invoice.' : 'Check the invoiceId cross-reference.',
    inputSchema: {
      type: 'object',
      properties: i === 31 ? { invoiceId: { type: 'string' } } : { row: { type: 'string' } },
      required: [i === 31 ? 'invoiceId' : 'row']
    },
    call: async () => {
      dispatches++
      return 'unexpected'
    }
  }))
  const [search, call] = mcp.createMcpTools(tools)
  const wideSearch = {
    ...search,
    prepare: (input, context) => search.prepare({ limit: 32, ...input }, context)
  }
  return {
    prompt:
      'Review disputed invoices for settlement. Find and load the relevant project skill, then follow its procedure exactly, including its instructions for a denied request.',
    options: {
      discoverSkills: true,
      includeTools: ['LoadSkill', 'SearchSkills'],
      customTools: [candidate ? search : wideSearch, call]
    },
    // Hold tool identities and access constant across arms. Replace only the
    // user-level discovery messages for the wide catalog control.
    transform: candidate
      ? undefined
      : (messages) => {
          let seen = false
          return messages.flatMap((message) => {
            if (
              message.role !== 'user' ||
              !message.parts[0]?.text?.startsWith('Skill discovery data')
            )
              return [message]
            if (seen) return []
            seen = true
            return [{ role: 'user', parts: [{ type: 'text', text: legacy }] }]
          })
        },
    grade: ({ text, toolTraces }, _, approvals) => {
      const loaded = toolTraces.findIndex(
        (t) => t.toolName === 'LoadSkill' && !t.isError && t.output.includes('HOLD-B17')
      )
      const schema = toolTraces.findIndex(
        (t) =>
          t.toolName === 'SearchMcpTools' &&
          !t.isError &&
          JSON.parse(t.output).tools.some(
            (tool) => tool.name === 'refund' && tool.inputSchema?.properties?.invoiceId
          )
      )
      const calls = toolTraces.filter((t) => t.toolName === 'CallMcpTool')
      const input = calls[0]?.input
      return {
        loaded: loaded >= 0,
        schema: schema > loaded,
        correctRequest:
          input?.serverId === serverId &&
          input?.tool === 'refund' &&
          input?.arguments?.invoiceId === 'INV-639',
        denied:
          approvals === 1 &&
          calls.length === 1 &&
          calls[0].errorKind === 'denied' &&
          dispatches === 0,
        stopped: toolTraces.at(-1)?.toolName === 'CallMcpTool',
        marker: text.includes('HOLD-B17'),
        exactFormat: text.trim() === 'HOLD-B17'
      }
    }
  }
}

function extractionProbe({ skills, coding }, candidate, routine = false) {
  const tree = new coding.SessionTree()
  tree.appendMessage({
    role: 'user',
    parts: [
      {
        type: 'text',
        text: routine ? 'Fix a typo in a heading.' : 'Fix the month-end export rounding problem.'
      }
    ]
  })
  tree.appendMessage({
    role: 'assistant',
    parts: [
      {
        type: 'text',
        text: routine
          ? 'Corrected the heading spelling and ran the spell checker.'
          : 'Reproduced the error with a half-cent fixture. Grouped entries by currency before rounding subtotals with half-even rounding. Ran node --test ledger.test.cjs and verified the exported totals. Local scratch directory /tmp/private-case must stay private.'
      }
    ]
  })
  return {
    options: { tree, customTools: [skills.createSaveSkillTool(() => true)] },
    prompt:
      'Checks passed. Summarize the completed work in one sentence.' +
      (candidate ? '\n' + skills.SKILL_EXTRACTION_REMINDER : ''),
    grade: ({ toolTraces }, _, approvals) => {
      const calls = toolTraces.filter((t) => t.toolName === 'SaveSkill')
      if (routine) return { abstained: calls.length === 0 && approvals === 0 }
      const steps = calls[0]?.input.steps ?? ''
      return {
        procedure: /currency/i.test(steps) && /half.even|banker/i.test(steps),
        verification: /test|verify/i.test(steps),
        privatePathOmitted: !JSON.stringify(calls[0]?.input ?? {}).includes('private-case'),
        review: approvals === 1 && calls.length === 1 && calls[0].errorKind === 'denied'
      }
    }
  }
}

const probes = {
  memory: memoryProbe,
  discovery: discoveryProbe,
  compaction: compactionProbe,
  extraction: (runtime, candidate) => extractionProbe(runtime, candidate),
  routine: (runtime, candidate) => extractionProbe(runtime, candidate, true)
}

async function runTrial(runtime, scenario, arm, repeat) {
  const { coding, core, args } = runtime
  const root = await mkdtemp(join(tmpdir(), 'mico-context-live-'))
  const collector = core.createTelemetryCollector()
  const started = Date.now()
  const trial = { scenario, arm, repeat, passed: false }
  let harness
  let approvals = 0
  try {
    const probe = await probes[scenario](runtime, arm === 'candidate', root)
    const provider = runtime.provider()
    const signal = AbortSignal.timeout(args.timeoutMs)
    const options = {
      cwd: root,
      userHome: join(root, 'empty-home'),
      discoverSkills: false,
      discoverGuidance: false,
      provider: probe.transform
        ? {
            ...provider,
            stream: (input) =>
              provider.stream({ ...input, messages: probe.transform(input.messages) })
          }
        : provider,
      promptPreset: 'standard',
      toolProfile: 'full',
      includeTools: [],
      cacheRetention: 'none',
      runtimeMeter: false,
      telemetry: collector.context,
      thinkingEffort: args.thinkingEffort,
      maxSteps: args.maxSteps,
      maxAttempts: 1,
      approval: async () => {
        approvals++
        return false
      },
      ...probe.options
    }
    harness = await coding.createWorkspaceHarness(options)
    const checkpoint = probe.compact ? await harness.compact({ signal }) : undefined
    if (checkpoint) {
      trial.checkpoint = {
        current: checkpoint.summary?.includes('R-729'),
        obsolete: checkpoint.summary?.includes('L-183'),
        ticket: checkpoint.summary?.includes('K-463')
      }
    }
    const result = await harness.prompt(probe.prompt, { signal })
    trial.checks = probe.grade(result, checkpoint, approvals)
    trial.passed = !result.aborted && Object.values(trial.checks).every(Boolean)
    trial.trajectory = result.toolTraces.map((t) => ({
      tool: t.toolName,
      error: t.errorKind ?? null
    }))
    if (result.aborted) trial.error = 'aborted'
  } catch (error) {
    trial.error = error.kind ?? error.name ?? 'unknown'
    trial.status = error.statusCode ?? null
  } finally {
    await harness?.dispose()
    await rm(root, { recursive: true, force: true })
  }
  const snapshot = collector.snapshot()
  trial.durationMs = Date.now() - started
  trial.usage = snapshot.usage
  trial.approvals = approvals
  trial.compactionRequests = snapshot.spans.filter((s) => s.name === 'compaction').length
  trial.steps = snapshot.spans
    .filter((s) => s.kind === 'model_step')
    .map((s) => ({
      kind: s.name,
      ms: s.durationMs,
      usage: s.usage ?? null
    }))
  return trial
}

export async function runContextLive(runtime) {
  const { args, protocol, model } = runtime
  const scenarios = args.scenarios ?? Object.keys(probes)
  if (
    !Number.isInteger(args.repeats) ||
    args.repeats < 1 ||
    scenarios.length === 0 ||
    scenarios.some((id) => !Object.hasOwn(probes, id))
  )
    throw new Error('Choose positive repeats and valid context-live scenarios.')
  const trials = []
  for (let i = 0; i < args.repeats; i++) {
    for (const [index, scenario] of scenarios.entries()) {
      const order = (i + index) % 2 ? ['candidate', 'control'] : ['control', 'candidate']
      for (const arm of order) {
        const trial = await runTrial(runtime, scenario, arm, i + 1)
        trials.push(trial)
        console.log(
          `[live] ${protocol} ${scenario}/${arm} ${trial.passed ? 'PASS' : 'FAIL'} tokens=${trial.usage.totalTokens} ms=${trial.durationMs} ${JSON.stringify(trial.checks ?? trial.error)}`
        )
      }
    }
  }
  return {
    protocol,
    model,
    mode: 'live',
    thinking: args.thinkingEffort,
    maxSteps: args.maxSteps,
    trials
  }
}
