import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestHarness } from '../testing'
import { createAgentSession } from '../presets/create-agent-session'
import { createMcpTools, type McpTool } from './mcp-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'

const SERVER_ID = '11111111-1111-4111-8111-111111111111'

describe('active-tools MCP annotation gating and predicates', () => {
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
    const testSession = await createTestHarness({
      responses: [fauxResponse([fauxToolCall('CallMcpTool', input, 'add')]), fauxResponse('Done.')],
      policy: {
        approval: async () => approved
      },
      tools: {
        customTools: createMcpTools([tool]).map((registered) => ({
          ...registered,
          maxHistoryOutputBytes: 128
        }))
      }
    })
    try {
      const result = await testSession.prompt('Request a label and follow my procedure for denial.')
      const message = testSession.provider
        .getState()
        .requests[1]?.messages.find((m) => m.role === 'tool')
      return {
        errorKind: result.toolTraces[0]?.errorKind,
        output: message?.role === 'tool' ? message.parts[0]?.output : undefined
      }
    } finally {
      await testSession.cleanup()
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

    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse('Baseline ready.'),
        fauxResponse([
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'get_issue', arguments: {} },
            'c-read'
          ),
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'add_label', arguments: {} },
            'c-write'
          ),
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'mystery_action', arguments: {} },
            'c-unannotated'
          )
        ]),
        fauxResponse('Plan phase handled.'),
        fauxResponse([
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'add_label', arguments: {} },
            'c-label'
          ),
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'delete_repo', arguments: {} },
            'c-delete'
          )
        ]),
        fauxResponse('Review phase handled.'),
        fauxResponse([
          fauxToolCall(
            'CallMcpTool',
            { serverId: SERVER_ID, tool: 'delete_repo', arguments: {} },
            'c-delete-ok'
          )
        ]),
        fauxResponse('Lifted gate handled.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      tools: {
        profile: 'full',
        mcp: {
          snapshot: () => [
            readTool.tool,
            safeWriteTool.tool,
            destructiveTool.tool,
            unannotatedTool.tool
          ]
        }
      },
      context: {
        cacheRetention: 'short'
      },
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      await session.prompt('Warm up.')
      const initialReq = provider.getState().requests[0]
      const initialToolsJson = JSON.stringify(initialReq?.tools)
      const initialSystem = JSON.stringify(initialReq?.messages[0])

      // Enter 'plan' phase: readOnlyOnly allows get_issue and blocks write, destructive, and unannotated tools.
      session.tools.setMcpAnnotationGate({ readOnlyOnly: true, phase: 'plan' })
      const planTurn = await session.prompt('Run plan checks.')
      const planReq = provider.getState().requests[1]
      expect(JSON.stringify(planReq?.tools)).toBe(initialToolsJson)
      expect(JSON.stringify(planReq?.messages[0])).toBe(initialSystem)
      expect(JSON.stringify(planReq?.messages)).toContain('plan phase')
      expect(JSON.stringify(planReq?.messages)).toContain('only read-only MCP tools')

      expect(planTurn.toolTraces[0]?.isError).toBe(false)
      expect(planTurn.toolTraces[1]?.isError).toBe(true)
      expect(planTurn.toolTraces[1]?.errorKind).toBe('blocked')
      expect(planTurn.toolTraces[1]?.output).toContain('plan')
      expect(planTurn.toolTraces[1]?.output).toContain('readOnlyHint: true')
      expect(planTurn.toolTraces[2]?.isError).toBe(true)
      expect(planTurn.toolTraces[2]?.errorKind).toBe('blocked')
      expect(readTool.callSpy).toHaveBeenCalledTimes(1)
      expect(safeWriteTool.callSpy).not.toHaveBeenCalled()
      expect(unannotatedTool.callSpy).not.toHaveBeenCalled()

      // Switch to 'review' phase: excludeDestructive allows add_label but blocks delete_repo.
      session.tools.setMcpAnnotationGate({ excludeDestructive: true, phase: 'review' })
      const reviewTurn = await session.prompt('Run review actions.')
      const reviewReq = provider.getState().requests[3]
      expect(JSON.stringify(reviewReq?.tools)).toBe(initialToolsJson)
      expect(JSON.stringify(reviewReq?.messages[0])).toBe(initialSystem)

      expect(reviewTurn.toolTraces[0]?.isError).toBe(false)
      expect(reviewTurn.toolTraces[1]?.isError).toBe(true)
      expect(reviewTurn.toolTraces[1]?.errorKind).toBe('blocked')
      expect(reviewTurn.toolTraces[1]?.output).toContain('destructiveHint: true')
      expect(safeWriteTool.callSpy).toHaveBeenCalledTimes(1)
      expect(destructiveTool.callSpy).not.toHaveBeenCalled()

      // Clear gate: destructive tool is permitted again while Token-0 stays unchanged.
      session.tools.setMcpAnnotationGate(null)
      const liftedTurn = await session.prompt('Clean up repo.')
      const liftedReq = provider.getState().requests[5]
      expect(JSON.stringify(liftedReq?.tools)).toBe(initialToolsJson)
      expect(JSON.stringify(liftedReq?.messages)).toContain('MCP tool gate cleared')
      expect(liftedTurn.toolTraces[0]?.isError).toBe(false)
      expect(destructiveTool.callSpy).toHaveBeenCalledTimes(1)
    } finally {
      await session.dispose()
    }
  })

  it('user sets a custom toolCallPredicate when gating a phase and resets, then dynamic gating applies and clears without mutating Token-0', async () => {
    const cwd = await createTemporaryWorkspace('mico-active-predicate-')
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse('Ready.'),
        fauxResponse([fauxToolCall('Bash', { command: 'echo hi' }, 'b1')]),
        fauxResponse('Blocked in dry-run.'),
        fauxResponse([fauxToolCall('Bash', { command: 'echo hi' }, 'b2')]),
        fauxResponse('Allowed after reset.')
      ]
    })

    const session = await createAgentSession({
      provider,
      cwd,
      tools: {
        profile: 'minimal'
      },
      context: {
        cacheRetention: 'short'
      },
      policy: {
        approval: 'auto-approve'
      }
    })

    try {
      await session.prompt('Warm up.')
      const beforeReq = provider.getState().requests[0]

      session.tools.setPredicate(
        (ctx) =>
          ctx.toolName === 'Bash'
            ? { action: 'block', reason: 'Bash is disabled during dry-run phase.' }
            : { action: 'allow' },
        '[Phase predicate active: Bash disabled.]'
      )

      const blockedTurn = await session.prompt('Run bash.')
      const gatedReq = provider.getState().requests[1]
      expect(JSON.stringify(gatedReq?.tools)).toBe(JSON.stringify(beforeReq?.tools))
      expect(JSON.stringify(gatedReq?.messages[0])).toBe(JSON.stringify(beforeReq?.messages[0]))
      expect(JSON.stringify(gatedReq?.messages)).toContain(
        '[Phase predicate active: Bash disabled.]'
      )
      expect(blockedTurn.toolTraces[0]?.isError).toBe(true)
      expect(blockedTurn.toolTraces[0]?.errorKind).toBe('blocked')
      expect(blockedTurn.toolTraces[0]?.output).toContain('Bash is disabled during dry-run phase.')

      session.reset()
      expect(session.tools.getMcpAnnotationGate()).toBeNull()
      const afterReset = await session.prompt('Run bash after reset.')
      expect(afterReset.toolTraces[0]?.isError).toBe(false)
      expect(afterReset.toolTraces[0]?.output.trim()).toBe('hi')
    } finally {
      await session.dispose()
    }
  })
})
