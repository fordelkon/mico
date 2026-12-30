import type { BeforeToolCallContext } from '@mico/coding-agent/primitives'
import type { McpToolAnnotations } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import {
  ActiveToolController,
  buildMcpGateNotice,
  type McpToolAnnotationLookup
} from './active-tools'

const SERVER_ID = '11111111-1111-4111-8111-111111111111'

function makeToolCallContext(
  toolName: string,
  input: BeforeToolCallContext['input'] = {}
): BeforeToolCallContext {
  return {
    toolCallId: `call-${toolName}`,
    toolName,
    input,
    cwd: '/workspace/repo',
    signal: new AbortController().signal
  }
}

describe('ActiveToolController', () => {
  it('user narrows active tools mid-session when prompt caching is active, then prefix stays identical and disabled tools block', async () => {
    const controller = new ActiveToolController()
    controller.syncAvailableTools(['Read', 'Edit', 'Bash'], 'short')
    expect(controller.getActiveTools()).toEqual(['Read', 'Edit', 'Bash'])
    expect(controller.hasAnyExecutionGate()).toBe(false)

    // Before first step, setActiveTools updates the prefix directly with no execution gate.
    controller.setActiveTools(['Read', 'Edit', 'Bash'])
    expect(controller.getPrefixToolNames()).toEqual(['Read', 'Edit', 'Bash'])
    expect(controller.prepareStep()).toEqual({ notice: null, allDisabled: false })

    // Mid-session narrowing preserves Token-0 prefix and blocks disabled tools dynamically.
    controller.setActiveTools(['Read'])
    expect(controller.getPrefixToolNames()).toEqual(['Read', 'Edit', 'Bash'])
    expect(controller.getActiveTools()).toEqual(['Read'])
    expect(controller.hasAnyExecutionGate()).toBe(true)

    const narrowedStep = controller.prepareStep()
    expect(narrowedStep.allDisabled).toBe(false)
    expect(narrowedStep.notice).toContain('currently active tools are Read')

    const allowedRead = await controller.evaluateBeforeToolCall(makeToolCallContext('Read'))
    expect(allowedRead).toBeUndefined()

    const blockedEdit = await controller.evaluateBeforeToolCall(makeToolCallContext('Edit'))
    expect(blockedEdit).toEqual({
      action: 'block',
      reason: 'Tool "Edit" is currently disabled. Currently active tools: Read.'
    })

    // Disabling all tools surfaces allDisabled=true and an empty-tools notice.
    controller.setActiveTools([])
    const emptyStep = controller.prepareStep()
    expect(emptyStep.allDisabled).toBe(true)
    expect(emptyStep.notice).toContain('no tools are currently enabled')
    const blockedWhenEmpty = await controller.evaluateBeforeToolCall(makeToolCallContext('Read'))
    expect(blockedWhenEmpty).toEqual({
      action: 'block',
      reason: 'Tool "Read" is currently disabled. No tools are currently active.'
    })

    // Restoring all prefix tools clears the active-tool gate while keeping the prefix intact.
    controller.setActiveTools(['Read', 'Edit', 'Bash'])
    expect(controller.hasAnyExecutionGate()).toBe(false)
    expect(controller.getPrefixToolNames()).toEqual(['Read', 'Edit', 'Bash'])
  })

  it('user forces prefix rebuild or disables caching when updating active tools, then prefix updates without gating', () => {
    const controller = new ActiveToolController()
    controller.syncAvailableTools(['Read', 'Edit', 'Bash'], 'short')
    controller.setActiveTools(['Read', 'Edit'])
    controller.prepareStep()

    // Explicit rebuildPrefix updates prefixToolNames immediately.
    controller.setActiveTools(['Read'], { rebuildPrefix: true })
    expect(controller.getPrefixToolNames()).toEqual(['Read'])
    expect(controller.hasAnyExecutionGate()).toBe(false)
    expect(controller.prepareStep().notice).toBeNull()

    // Adding an unseen tool not in the current prefix forces a prefix rebuild.
    controller.setActiveTools(['Read', 'Bash'])
    expect(controller.getPrefixToolNames()).toEqual(['Read', 'Bash'])
    expect(controller.hasAnyExecutionGate()).toBe(false)

    // cacheRetention === 'none' rebuilds prefix on narrowing too.
    controller.setActiveTools(['Read'], undefined, 'none')
    expect(controller.getPrefixToolNames()).toEqual(['Read'])
    expect(controller.hasAnyExecutionGate()).toBe(false)
  })

  it('user queries active tools when available tools sync to empty, then synced registry overrides preview', () => {
    const controller = new ActiveToolController()
    expect(controller.getActiveTools(() => ['Read', 'Write'])).toEqual(['Read', 'Write'])

    controller.syncAvailableTools([])
    expect(controller.getActiveTools(() => ['Read', 'Write'])).toEqual([])
  })

  it('user sets an MCP annotation gate when entering plan or review phase, then write, destructive, and unannotated tools block fail-closed', async () => {
    const annotationsByTool = new Map<string, McpToolAnnotations>([
      [
        'get_issue',
        {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        }
      ],
      [
        'add_label',
        {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        }
      ],
      [
        'delete_repo',
        {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true
        }
      ]
    ])
    const fallbackLookup: McpToolAnnotationLookup = (serverId, toolName) =>
      serverId === SERVER_ID ? annotationsByTool.get(toolName) : undefined

    const controller = new ActiveToolController()
    controller.syncAvailableTools(['Read', 'CallMcpTool'], 'short')
    controller.prepareStep()

    // Plan phase: readOnlyOnly allows get_issue, blocks add_label & unannotated mystery_action.
    controller.setMcpAnnotationGate({ readOnlyOnly: true, phase: 'plan' })
    expect(controller.getMcpAnnotationGate()).toEqual({ readOnlyOnly: true, phase: 'plan' })
    expect(controller.hasAnyExecutionGate()).toBe(true)

    const planStep = controller.prepareStep()
    expect(planStep.notice).toContain('(plan phase): only read-only MCP tools are permitted.')

    expect(
      await controller.evaluateBeforeToolCall(
        makeToolCallContext('CallMcpTool', {
          serverId: SERVER_ID,
          tool: 'get_issue',
          arguments: {}
        }),
        fallbackLookup
      )
    ).toBeUndefined()

    const blockedWrite = await controller.evaluateBeforeToolCall(
      makeToolCallContext('CallMcpTool', {
        serverId: SERVER_ID,
        tool: 'add_label',
        arguments: {}
      }),
      fallbackLookup
    )
    expect(blockedWrite).toMatchObject({
      action: 'block',
      reason: expect.stringContaining('plan')
    })
    expect(blockedWrite).toMatchObject({
      action: 'block',
      reason: expect.stringContaining('readOnlyHint: true')
    })

    const blockedUnannotated = await controller.evaluateBeforeToolCall(
      makeToolCallContext('CallMcpTool', {
        serverId: SERVER_ID,
        tool: 'mystery_action',
        arguments: {}
      }),
      fallbackLookup
    )
    expect(blockedUnannotated?.action).toBe('block')

    // Non-MCP tools are unaffected by MCP annotation gates.
    expect(
      await controller.evaluateBeforeToolCall(makeToolCallContext('Read'), fallbackLookup)
    ).toBeUndefined()

    // Review phase with explicit lookup override: excludeDestructive allows add_label, blocks delete_repo.
    const explicitLookup: McpToolAnnotationLookup = (_serverId, toolName) =>
      toolName === 'mystery_action'
        ? {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
          }
        : undefined
    controller.setMcpAnnotationGate({ excludeDestructive: true, phase: 'review' }, explicitLookup)
    expect(controller.prepareStep().notice).toContain(
      '(review phase): destructive MCP tools are disabled.'
    )

    expect(
      await controller.evaluateBeforeToolCall(
        makeToolCallContext('CallMcpTool', {
          serverId: SERVER_ID,
          tool: 'add_label',
          arguments: {}
        }),
        fallbackLookup
      )
    ).toBeUndefined()
    expect(
      await controller.evaluateBeforeToolCall(
        makeToolCallContext('CallMcpTool', {
          serverId: SERVER_ID,
          tool: 'mystery_action',
          arguments: {}
        }),
        fallbackLookup
      )
    ).toBeUndefined()

    const blockedDestructive = await controller.evaluateBeforeToolCall(
      makeToolCallContext('CallMcpTool', {
        serverId: SERVER_ID,
        tool: 'delete_repo',
        arguments: {}
      }),
      fallbackLookup
    )
    expect(blockedDestructive).toMatchObject({
      action: 'block',
      reason: expect.stringContaining('destructiveHint: true')
    })

    // Lifting the gate emits a cleared notice once and permits delete_repo again.
    controller.setMcpAnnotationGate(null)
    expect(controller.getMcpAnnotationGate()).toBeNull()
    expect(controller.prepareStep().notice).toBe(buildMcpGateNotice(null))
    controller.setMcpAnnotationGate(null)
    expect(controller.prepareStep().notice).toBeNull()

    expect(
      await controller.evaluateBeforeToolCall(
        makeToolCallContext('CallMcpTool', {
          serverId: SERVER_ID,
          tool: 'delete_repo',
          arguments: {}
        }),
        fallbackLookup
      )
    ).toBeUndefined()
  })

  it('user sets a custom toolCallPredicate when gating a phase and resets, then dynamic gating applies and clears cleanly', async () => {
    const controller = new ActiveToolController()
    controller.syncAvailableTools(['Read', 'Bash'], 'short')
    controller.prepareStep()

    controller.setToolCallPredicate(
      (ctx) =>
        ctx.toolName === 'Bash'
          ? { action: 'block', reason: 'Bash is disabled during dry-run phase.' }
          : { action: 'allow' },
      '  [Phase predicate active: Bash disabled.]  '
    )
    expect(controller.hasAnyExecutionGate()).toBe(true)
    expect(controller.prepareStep().notice).toBe('[Phase predicate active: Bash disabled.]')

    expect(await controller.evaluateBeforeToolCall(makeToolCallContext('Bash'))).toEqual({
      action: 'block',
      reason: 'Bash is disabled during dry-run phase.'
    })
    expect(await controller.evaluateBeforeToolCall(makeToolCallContext('Read'))).toBeUndefined()

    controller.reset()
    expect(controller.hasAnyExecutionGate()).toBe(false)
    expect(controller.getMcpAnnotationGate()).toBeNull()
    expect(await controller.evaluateBeforeToolCall(makeToolCallContext('Bash'))).toBeUndefined()
  })
})
