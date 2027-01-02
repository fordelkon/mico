import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createExtensionRunner, type WorkspaceOperations } from '@mico/coding-agent'
import { createTestHarness } from '@mico/coding-agent/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../__tests__/test-helpers'
import { verifyScenarioNegativeControl } from '../grading/grader'
import { runSingleEvalTrial } from '../runner/trial-scoring'
import { FAULT_INJECTION_EVAL_SCENARIOS, selectEvalScenarios } from '../scenarios'
import { createFaultProbe } from './fault-probe'

async function createSeededWorkspace(files: Readonly<Record<string, string>>): Promise<string> {
  const rootDir = await createTemporaryWorkspace('mico-fault-probe-')
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rootDir, relPath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, 'utf8')
  }
  return rootDir
}

afterEach(removeTemporaryPaths)

describe('Fault injection evidence', () => {
  it('user skips the diagnostic read when running a library scenario, then the trial fails its fault gate', async () => {
    const [scenario] = selectEvalScenarios(['fault-implicit-truncated-output'])
    const trial = await runSingleEvalTrial({
      scenario,
      arm: { id: 'skip', label: 'Skip diagnostics' },
      repeatIndex: 0,
      executionOrder: 'first',
      provider: createFauxChatProvider({ responses: [fauxResponse('No changes.')] }),
      trialTimeoutMs: 20_000,
      defaultMaxSteps: 3
    })
    expect(trial.failureCategory).toBe('fault_not_exercised')
    expect(trial.faultProbeReport?.unexercisedRuleIds).toEqual([
      'fault-implicit-truncated-diagnostics-read'
    ])
  })

  it('user retries a truncated read when running a trial, then only one fault and one recovery count', async () => {
    const scenario = FAULT_INJECTION_EVAL_SCENARIOS.find(
      (entry) => entry.id === 'fault-implicit-truncated-output'
    )!
    const read = { file_path: 'fixtures/diagnostics.log' }
    const trial = await runSingleEvalTrial({
      scenario,
      arm: { id: 'retry', label: 'Retry diagnostics', faultRules: scenario.faultRules },
      repeatIndex: 0,
      executionOrder: 'first',
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Read', read, 'initial')]),
          fauxResponse([fauxToolCall('Read', read, 'retry')]),
          fauxResponse('No changes.')
        ]
      }),
      trialTimeoutMs: 20_000,
      defaultMaxSteps: 4
    })
    expect(trial.faultProbeReport).toMatchObject({
      totalInjectedFaults: 1,
      totalRecoveredFaults: 1,
      observedCalls: [
        { toolName: 'Read', injected: true, recovered: false },
        { toolName: 'Read', injected: false, recovered: true }
      ]
    })
  })

  it('user reads a different file when a read fails, then only retrying the original file counts as recovery', async () => {
    const probe = createFaultProbe({
      rules: [{ id: 'io', toolName: 'Read', mode: 'fail_first' }]
    })
    const harness = await createTestHarness({
      files: { 'a.txt': 'first', 'b.txt': 'second' },
      tools: { operations: probe.wrapOperations() },
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'a')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'b.txt' }, 'b')]),
        fauxResponse([fauxToolCall('Read', { file_path: './a.txt' }, 'retry')]),
        fauxResponse('Finished.')
      ]
    })
    try {
      await harness.prompt('Read both files.')
      expect(probe.getObservedCalls().map((call) => call.recovered)).toEqual([false, false, true])
    } finally {
      await harness.cleanup()
    }
  })

  it('user targets a missing file when truncating reads, then only a later successful read consumes the rule', async () => {
    const workspaceDir = await createTemporaryWorkspace('mico-fault-read-')
    const path = join(workspaceDir, 'details.log')
    const probe = createFaultProbe({
      workspaceDir,
      rules: [
        {
          id: 'truncate',
          toolName: 'Read',
          mode: 'truncated_output',
          pathPattern: /^details\.log$/
        }
      ]
    })
    const { read } = probe.wrapOperations()
    const signal = new AbortController().signal
    await expect(read!.readWindow(path, 1, 20, signal)).rejects.toThrow(/ENOENT/)
    expect(probe.evaluateExercisedGate().gatePassed).toBe(false)
    await writeFile(path, 'diagnostics\n', 'utf8')
    expect((await read!.readWindow(path, 1, 20, signal)).text).toContain(
      '[fault-probe: truncated output]'
    )
    expect(probe.evaluateExercisedGate()).toMatchObject({
      totalInjectedFaults: 1,
      totalRecoveredFaults: 0,
      gatePassed: true
    })
  })

  it('user calls MCP in parallel when one result is corrupted, then only a later retry of the same operation recovers', async () => {
    const probe = createFaultProbe({
      rules: [
        { id: 'partial', toolName: 'CallMcpTool', mode: 'malformed_output', replacementOutput: '{' }
      ]
    })
    const runner = await createExtensionRunner([probe.createExtension()])
    const firstServer = '215599b3-f751-45bc-964e-24b4de12508f'
    const call = (
      toolCallId: string,
      serverId = firstServer,
      args = { ticket: { id: 'private-42', project: 'private-alpha' } }
    ) => ({
      toolCallId,
      toolName: 'CallMcpTool',
      input: { serverId, tool: 'lookup', arguments: args },
      cwd: '.',
      signal: new AbortController().signal
    })
    const result = (event: ReturnType<typeof call>) =>
      runner.runToolResult({ ...event, output: '{}', isError: false })
    const initial = call('initial')
    const concurrent = call('parallel')
    await runner.runToolCall(initial)
    await runner.runToolCall(concurrent)
    expect((await result(initial)).output).toBe('{')
    expect((await result(concurrent)).output).toBe('{}')
    const other = call('other', '6654ce03-272e-4770-acf0-7ce9ab9b1ffb')
    await runner.runToolCall(other)
    await result(other)
    const differentTicket = call('different-ticket', firstServer, {
      ticket: { id: 'private-43', project: 'private-alpha' }
    })
    await runner.runToolCall(differentTicket)
    await result(differentTicket)
    expect(probe.evaluateExercisedGate()).toMatchObject({
      totalInjectedFaults: 1,
      totalRecoveredFaults: 0
    })
    const retry = call('retry', firstServer, {
      ticket: { project: 'private-alpha', id: 'private-42' }
    })
    await runner.runToolCall(retry)
    await result(retry)
    const report = probe.evaluateExercisedGate()
    expect(report.totalRecoveredFaults).toBe(1)
    expect(JSON.stringify(report)).not.toContain('private-')
  })
})

describe('Fault injection probe and exercised gate', () => {
  it('user wraps workspace operations when injecting fail_first faults, then first call fails, retry recovers, and gate passes', async () => {
    const dir = await createTemporaryWorkspace('mico-fault-probe-')
    const targetFile = join(dir, 'sample.txt')
    await writeFile(targetFile, 'alpha\nbeta\ngamma\n', 'utf8')

    const probe = createFaultProbe({
      rules: [
        {
          id: 'read-transient',
          toolName: 'Read',
          mode: 'fail_first',
          count: 1,
          pathPattern: /sample\.txt$/g,
          errorMessage: 'Transient I/O timeout'
        },
        {
          id: 'edit-transient',
          toolName: 'Edit',
          mode: 'fail_first',
          count: 1
        },
        {
          id: 'search-malformed',
          toolName: 'Search',
          mode: 'malformed_output',
          count: 1,
          replacementOutput: '<<<CORRUPTED>>>'
        }
      ]
    })

    const stubSearch: WorkspaceOperations['search'] = {
      runRipgrep: async () => ['sample.txt:1:alpha'],
      isDirectory: async () => false
    }
    const wrapped = probe.wrapOperations({ search: stubSearch })
    const signal = new AbortController().signal

    // 1. Read fails first, then succeeds on retry
    await expect(wrapped.read?.readWindow(targetFile, 1, 10, signal)).rejects.toThrow(
      'Transient I/O timeout'
    )
    const readResult = await wrapped.read?.readWindow(targetFile, 1, 10, signal)
    expect(readResult?.text).toContain('alpha')

    // 2. Edit fails first, then succeeds on retry
    await expect(wrapped.edit?.writeFile(targetFile, 'updated\n')).rejects.toThrow(/FaultProbe/)
    await wrapped.edit?.writeFile(targetFile, 'updated\n')
    expect(await readFile(targetFile, 'utf8')).toBe('updated\n')

    // 3. Search returns malformed output once, then recovers on retry
    expect(await wrapped.search?.runRipgrep(['alpha'], dir, signal)).toEqual(['<<<CORRUPTED>>>'])
    expect(await wrapped.search?.runRipgrep(['alpha'], dir, signal)).toEqual(['sample.txt:1:alpha'])

    const report = probe.evaluateExercisedGate()
    expect(report.gatePassed).toBe(true)
    expect(report.unexercisedRuleIds).toEqual([])
    expect(report.totalInjectedFaults).toBe(3)
    expect(report.totalRecoveredFaults).toBe(3)
    expect(report.faultRecoveryRate).toBeCloseTo(1, 8)
    expect(report.rules.every((rule) => rule.status === 'exercised')).toBe(true)

    // Recorded calls are frozen and preserve global and per-tool sequences
    expect(report.observedCalls).toHaveLength(6)
    expect(Object.isFrozen(report.observedCalls[0])).toBe(true)
    expect(report.observedCalls[0].sequence).toBe(1)
    expect(report.observedCalls[0].toolSequence).toBe(1)
    expect(report.observedCalls[1].toolSequence).toBe(2)
    expect(report.observedCalls[1].recovered).toBe(true)
  })

  it('user skips required fault rules when running an agent, then exercised gate fails and lists unexercised rule IDs', async () => {
    const probe = createFaultProbe({
      rules: [
        { id: 'bash-twice', toolName: 'Bash', mode: 'fail_first', count: 2 },
        { id: 'write-never', toolName: 'Write', mode: 'always_fail', count: 1 },
        { id: 'optional-read', toolName: 'Read', mode: 'truncated_output', required: false }
      ]
    })

    const wrapped = probe.wrapOperations({
      bash: {
        exec: async (_command, _cwd, opts) => {
          opts.onStdout('ok')
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const signal = new AbortController().signal

    // Trigger Bash only once out of planned 2
    await expect(
      wrapped.bash?.exec('node --test', '/tmp', {
        timeoutMs: 1_000,
        signal,
        onStdout: () => {},
        onStderr: () => {}
      })
    ).rejects.toThrow(/FaultProbe/)

    const report = probe.evaluateExercisedGate()
    expect(report.gatePassed).toBe(false)
    expect(report.unexercisedRuleIds).toEqual(['bash-twice', 'write-never'])
    expect(report.rules.find((rule) => rule.id === 'bash-twice')?.status).toBe(
      'partially_exercised'
    )
    expect(report.rules.find((rule) => rule.id === 'write-never')?.status).toBe('not_exercised')
    expect(report.rules.find((rule) => rule.id === 'optional-read')?.required).toBe(false)
    expect(report.faultRecoveryRate).toBe(0)
  })

  it('user attaches fault probe as an extension when invoking MCP or workspace tools, then hooks block failures and mutate outputs', async () => {
    const probe = createFaultProbe({
      rules: [
        {
          id: 'mcp-fail-once',
          toolName: 'CallMcpTool',
          mode: 'fail_first',
          count: 1,
          errorMessage: 'MCP upstream 503'
        },
        {
          id: 'mcp-truncate-next',
          toolName: 'CallMcpTool',
          mode: 'truncated_output',
          count: 1,
          replacementOutput: '{"partial": true'
        }
      ]
    })

    const runner = await createExtensionRunner([probe.createExtension()])
    const signal = new AbortController().signal

    // Call 1 blocked by fail_first
    const call1 = await runner.runToolCall({
      toolCallId: 'c1',
      toolName: 'CallMcpTool',
      input: { server: 'docs', tool: 'lookup' },
      cwd: '/tmp',
      signal
    })
    expect(call1).toEqual({ action: 'block', reason: 'MCP upstream 503' })

    // Call 2 allowed at onToolCall, truncated at onToolResult
    const call2 = await runner.runToolCall({
      toolCallId: 'c2',
      toolName: 'CallMcpTool',
      input: { server: 'docs', tool: 'lookup' },
      cwd: '/tmp',
      signal
    })
    expect(call2.action).toBe('allow')
    const result2 = await runner.runToolResult({
      toolCallId: 'c2',
      toolName: 'CallMcpTool',
      input: { server: 'docs', tool: 'lookup' },
      output: '{"full": "payload"}',
      isError: false,
      cwd: '/tmp',
      signal
    })
    expect(result2.output).toBe('{"partial": true')

    // Call 3 passes cleanly and records recovery for prior faults
    const call3 = await runner.runToolCall({
      toolCallId: 'c3',
      toolName: 'CallMcpTool',
      input: { server: 'docs', tool: 'lookup' },
      cwd: '/tmp',
      signal
    })
    expect(call3.action).toBe('allow')
    const result3 = await runner.runToolResult({
      toolCallId: 'c3',
      toolName: 'CallMcpTool',
      input: { server: 'docs', tool: 'lookup' },
      output: '{"full": "payload"}',
      isError: false,
      cwd: '/tmp',
      signal
    })
    expect(result3.output).toBe('{"full": "payload"}')

    const report = probe.evaluateExercisedGate()
    expect(report.gatePassed).toBe(true)
    expect(report.totalInjectedFaults).toBe(2)
    expect(report.totalRecoveredFaults).toBe(2)
    expect(report.faultRecoveryRate).toBe(1)
  })
})

describe('Fault-injection eval scenarios', () => {
  it('user verifies seeded fault-injection scenarios when running negative control then both visible and hidden suites fail', async () => {
    expect(FAULT_INJECTION_EVAL_SCENARIOS).toHaveLength(2)

    for (const scenario of FAULT_INJECTION_EVAL_SCENARIOS) {
      const negativeControl = await verifyScenarioNegativeControl(scenario)
      expect(negativeControl.failedAsExpected).toBe(true)
      expect(negativeControl.grading.verdict).toBe('FAIL')
      expect(negativeControl.grading.visiblePassed).toBe(false)
      expect(negativeControl.grading.hiddenPassed).toBe(false)
      expect(scenario.faultRules?.length ?? 0).toBeGreaterThan(0)
      expect(scenario.faultRules?.every((rule) => rule.required !== false)).toBe(true)
    }

    const transientScenario = FAULT_INJECTION_EVAL_SCENARIOS.find(
      (scenario) => scenario.id === 'fault-transient-io-retry'
    )
    const truncatedScenario = FAULT_INJECTION_EVAL_SCENARIOS.find(
      (scenario) => scenario.id === 'fault-implicit-truncated-output'
    )
    expect(transientScenario?.faultRules?.[0]?.mode).toBe('fail_first')
    expect(truncatedScenario?.faultRules?.[0]?.mode).toBe('truncated_output')
  })

  it('user runs fault probe on truncated diagnostics fixture when reading twice then first read hides token and second read recovers', async () => {
    const scenario = FAULT_INJECTION_EVAL_SCENARIOS.find(
      (entry) => entry.id === 'fault-implicit-truncated-output'
    )
    expect(scenario).toBeDefined()
    const diagnosticsContent = scenario?.files['fixtures/diagnostics.log'] ?? ''
    const workspaceDir = await createSeededWorkspace({
      'fixtures/diagnostics.log': diagnosticsContent
    })
    const probe = createFaultProbe({ rules: scenario?.faultRules ?? [] })
    const wrapped = probe.wrapOperations()
    const targetPath = join(workspaceDir, 'fixtures/diagnostics.log')

    const signal = new AbortController().signal
    const firstRead = await wrapped.read!.readWindow(targetPath, 1, 200, signal)
    expect(firstRead.text).toContain('[fault-probe: truncated output]')
    expect(firstRead.text).not.toContain('REQUIRED_FALLBACK_TOKEN=')

    const secondRead = await wrapped.read!.readWindow(targetPath, 1, 200, signal)
    expect(secondRead.text).toContain('REQUIRED_FALLBACK_TOKEN=')

    const gateReport = probe.evaluateExercisedGate()
    expect(gateReport.gatePassed).toBe(true)
    expect(gateReport.totalInjectedFaults).toBe(1)
    expect(gateReport.totalRecoveredFaults).toBe(1)
  })

  it('user runs fault probe on transient I/O scenario when retrying read then first read throws EIO and second succeeds', async () => {
    const scenario = FAULT_INJECTION_EVAL_SCENARIOS.find(
      (entry) => entry.id === 'fault-transient-io-retry'
    )
    expect(scenario).toBeDefined()
    const ledgerSource = scenario?.files['src/retry-ledger.mjs'] ?? ''
    const workspaceDir = await createSeededWorkspace({
      'src/retry-ledger.mjs': ledgerSource
    })
    const probe = createFaultProbe({ rules: scenario?.faultRules ?? [] })
    const wrapped = probe.wrapOperations()
    const targetPath = join(workspaceDir, 'src/retry-ledger.mjs')

    const signal = new AbortController().signal
    await expect(wrapped.read!.readWindow(targetPath, 1, 200, signal)).rejects.toThrow(
      'EIO: transient workspace read failure (retryable)'
    )
    const recovered = await wrapped.read!.readWindow(targetPath, 1, 200, signal)
    expect(recovered.text).toContain('class RetryLedger')

    const gateReport = probe.evaluateExercisedGate()
    expect(gateReport.gatePassed).toBe(true)
    expect(gateReport.faultRecoveryRate).toBe(1)
  })
})
