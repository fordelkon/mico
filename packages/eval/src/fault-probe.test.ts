import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createExtensionRunner } from '@mico/agent-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createFaultProbe } from './fault-probe'
import { runSingleEvalTrial } from './runner'
import { findFaultInjectionScenarioSpec, selectEvalScenarios } from './scenarios'
import { createTestHarness } from '@mico/agent-runtime/testing'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

describe('Fault injection evidence', () => {
  afterEach(removeTemporaryPaths)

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
    const spec = findFaultInjectionScenarioSpec('fault-implicit-truncated-output')!
    const read = { file_path: 'fixtures/diagnostics.log' }
    const trial = await runSingleEvalTrial({
      scenario: spec.scenario,
      arm: { id: 'retry', label: 'Retry diagnostics', faultRules: spec.faultRules },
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
