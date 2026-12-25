import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ExtensionRunner } from '../extensions/runner'
import { createMcpTools, type McpTool } from '../tools/mcp-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { createHarnessTools } from './active-tools'
import { createTestHarness } from './test'

const SERVER_ID = '11111111-1111-4111-8111-111111111111'

describe('harness active-tools MCP annotation gating', () => {
  afterEach(() => removeTemporaryPaths())

  function makeMcpTool(
    name: string,
    annotations?: McpTool['annotations'],
    callSpy = vi.fn<McpTool['call']>(async () => `ran:${name}`)
  ) {
    const tool: McpTool = {
      serverId: SERVER_ID,
      serverName: 'github',
      target: 'https://mcp.example.com',
      name,
      description: `Tool ${name}`,
      inputSchema: { type: 'object', properties: {} },
      call: callSpy
    }
    if (annotations !== undefined) {
      return { tool: { ...tool, annotations }, callSpy }
    }
    return { tool, callSpy }
  }

  async function runMcpAttempt(tool: McpTool, approved: boolean) {
    const input = { serverId: SERVER_ID, tool: tool.name, arguments: {} }
    const harness = await createTestHarness({
      approval: async () => approved,
      customTools: createMcpTools([tool]).map((registered) => ({
        ...registered,
        maxHistoryOutputBytes: 128
      })),
      responses: [fauxResponse([fauxToolCall('CallMcpTool', input, 'add')]), fauxResponse('Done.')]
    })
    try {
      const result = await harness.prompt('Request a label and follow my procedure for denial.')
      const message = harness.provider
        .getState()
        .requests[1]?.messages.find((m) => m.role === 'tool')
      return {
        errorKind: result.toolTraces[0]?.errorKind,
        output: message?.role === 'tool' ? message.parts[0]?.output : undefined
      }
    } finally {
      await harness.cleanup()
    }
  }

  it('user declines an MCP request when history is tight, then the model sees how to report the denial without retrying', async () => {
    const { tool, callSpy } = makeMcpTool('add_label')
    const { errorKind, output } = await runMcpAttempt(tool, false)
    expect(callSpy).not.toHaveBeenCalled()
    expect(errorKind).toBe('denied')
    expect(output).toMatch(/reply exactly.*user.*chosen procedure/i)
    expect(output).toMatch(/report denial/i)
    expect(output).toMatch(/not (?:run|executed).*do not (?:retry|repeat)/i)
  })

  it('user approves an MCP call when the server rejects it, then the model must check for partial effects', async () => {
    const { tool, callSpy } = makeMcpTool('add_label')
    callSpy.mockRejectedValueOnce(new Error('Permission denied'))
    const { errorKind, output } = await runMcpAttempt(tool, true)
    expect(callSpy).toHaveBeenCalledOnce()
    expect(errorKind).toBe('execution')
    expect(output).toMatch(/check for partial effects/i)
    expect(output).not.toMatch(/not run|reply exactly/i)
  })

  it('user sets an MCP annotation gate when entering plan or review phase, then write and destructive tools block while Token-0 stays identical', async () => {
    const cwd = await createTemporaryWorkspace('mico-active-mcp-gate-')
    const readTool = makeMcpTool('get_issue', {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    })
    const safeWriteTool = makeMcpTool('add_label', {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    })
    const destructiveTool = makeMcpTool('delete_repo', {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })
    const unannotatedTool = makeMcpTool('mystery_action')

    const harnessTools = createHarnessTools(
      {
        provider: createFauxChatProvider({ responses: [] }),
        cwd,
        toolProfile: 'full',
        cacheRetention: 'short'
      },
      {
        mcpTools: [readTool.tool, safeWriteTool.tool, destructiveTool.tool, unannotatedTool.tool]
      },
      { id: 'sess-gate', extensions: ExtensionRunner.empty() }
    )

    const initialStep = harnessTools.prepareStep()
    const initialToolsJson = JSON.stringify(initialStep.definitions)
    const initialPrompt = initialStep.systemPrompt
    const signal = new AbortController().signal

    // Enter 'plan' phase: readOnlyOnly allows get_issue and blocks write, destructive, and unannotated tools.
    harnessTools.setMcpAnnotationGate({ readOnlyOnly: true, phase: 'plan' })
    const planStep = harnessTools.prepareStep()
    expect(JSON.stringify(planStep.definitions)).toBe(initialToolsJson)
    expect(planStep.systemPrompt).toBe(initialPrompt)
    expect(planStep.notice).toContain('plan phase')
    expect(planStep.notice).toContain('only read-only MCP tools')

    const planExecutions = await harnessTools.execution.executeBatch({
      calls: [
        {
          toolCallId: 'c-read',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'get_issue', arguments: {} }
        },
        {
          toolCallId: 'c-write',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'add_label', arguments: {} }
        },
        {
          toolCallId: 'c-unannotated',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'mystery_action', arguments: {} }
        }
      ],
      signal
    })

    expect(planExecutions[0]?.result.isError).toBe(false)
    expect(planExecutions[1]?.result.isError).toBe(true)
    expect(planExecutions[1]?.trace.errorKind).toBe('blocked')
    expect(planExecutions[1]?.result.output).toContain('plan')
    expect(planExecutions[1]?.result.output).toContain('readOnlyHint: true')
    expect(planExecutions[2]?.result.isError).toBe(true)
    expect(planExecutions[2]?.trace.errorKind).toBe('blocked')
    expect(readTool.callSpy).toHaveBeenCalledTimes(1)
    expect(safeWriteTool.callSpy).not.toHaveBeenCalled()
    expect(unannotatedTool.callSpy).not.toHaveBeenCalled()

    // Switch to 'review' phase: excludeDestructive allows add_label but blocks delete_repo and unannotated tools.
    harnessTools.setMcpAnnotationGate({ excludeDestructive: true, phase: 'review' })
    const reviewStep = harnessTools.prepareStep()
    expect(JSON.stringify(reviewStep.definitions)).toBe(initialToolsJson)
    expect(reviewStep.systemPrompt).toBe(initialPrompt)

    const reviewExecutions = await harnessTools.execution.executeBatch({
      calls: [
        {
          toolCallId: 'c-label',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'add_label', arguments: {} }
        },
        {
          toolCallId: 'c-delete',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'delete_repo', arguments: {} }
        }
      ],
      signal
    })

    expect(reviewExecutions[0]?.result.isError).toBe(false)
    expect(reviewExecutions[1]?.result.isError).toBe(true)
    expect(reviewExecutions[1]?.trace.errorKind).toBe('blocked')
    expect(reviewExecutions[1]?.result.output).toContain('destructiveHint: true')
    expect(safeWriteTool.callSpy).toHaveBeenCalledTimes(1)
    expect(destructiveTool.callSpy).not.toHaveBeenCalled()

    // Clear gate: destructive tool is permitted again while Token-0 stays unchanged.
    harnessTools.setMcpAnnotationGate(null)
    const liftedStep = harnessTools.prepareStep()
    expect(JSON.stringify(liftedStep.definitions)).toBe(initialToolsJson)
    expect(liftedStep.notice).toContain('MCP tool gate cleared')

    const liftedExec = await harnessTools.execution.executeBatch({
      calls: [
        {
          toolCallId: 'c-delete-ok',
          toolName: 'CallMcpTool',
          input: { serverId: SERVER_ID, tool: 'delete_repo', arguments: {} }
        }
      ],
      signal
    })
    expect(liftedExec[0]?.result.isError).toBe(false)
    expect(destructiveTool.callSpy).toHaveBeenCalledTimes(1)
  })

  it('user sets a custom toolCallPredicate when gating a phase and resets, then dynamic gating applies and clears without mutating Token-0', async () => {
    const cwd = await createTemporaryWorkspace('mico-active-predicate-')
    const harnessTools = createHarnessTools(
      {
        provider: createFauxChatProvider({ responses: [] }),
        cwd,
        toolProfile: 'minimal',
        cacheRetention: 'short'
      },
      {},
      { id: 'sess-pred', extensions: ExtensionRunner.empty() }
    )

    const before = harnessTools.prepareStep()
    const signal = new AbortController().signal

    harnessTools.setToolCallPredicate(
      (ctx) =>
        ctx.toolName === 'Bash'
          ? { action: 'block', reason: 'Bash is disabled during dry-run phase.' }
          : { action: 'allow' },
      '[Phase predicate active: Bash disabled.]'
    )

    const gatedStep = harnessTools.prepareStep()
    expect(JSON.stringify(gatedStep.definitions)).toBe(JSON.stringify(before.definitions))
    expect(gatedStep.systemPrompt).toBe(before.systemPrompt)
    expect(gatedStep.notice).toBe('[Phase predicate active: Bash disabled.]')

    const blocked = await harnessTools.execution.executeBatch({
      calls: [{ toolCallId: 'b1', toolName: 'Bash', input: { command: 'echo hi' } }],
      signal
    })
    expect(blocked[0]?.result.isError).toBe(true)
    expect(blocked[0]?.trace.errorKind).toBe('blocked')
    expect(blocked[0]?.result.output).toContain('Bash is disabled during dry-run phase.')

    harnessTools.reset()
    expect(harnessTools.getMcpAnnotationGate()).toBeNull()
    const afterReset = await harnessTools.execution.executeBatch({
      calls: [{ toolCallId: 'b2', toolName: 'Bash', input: { command: 'echo hi' } }],
      signal
    })
    expect(afterReset[0]?.result.isError).toBe(false)
    expect(afterReset[0]?.result.output.trim()).toBe('hi')
  })
})
