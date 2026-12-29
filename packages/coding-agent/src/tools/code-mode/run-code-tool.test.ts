import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolOutputDelta } from '@mico/agent-core'
import type { JsonValue } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import type { CodeModeExecutionEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { TurnObservations } from '../../context/observations'
import type { CodeModeStoreMutation, CodeModeStorePort } from '../../ports/code-mode'
import type { AgentOrchestrationPort } from '../../ports/subagent-orchestrator'
import { createWorkspaceTools } from '../../runtime/workspace-tools'
import { createBashTool } from '../bash-tool'
import { registerTool } from '../contract'
import { createNestedToolCallRunner } from '../execution/nested-runner'
import { createReadTool } from '../filesystem/read-tool'
import { createWriteTool } from '../filesystem/write-tool'
import { buildMcpCodeModeDescriptors, createMcpTools, type McpTool } from '../mcp-tools'
import { ToolRegistry } from '../registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { createEditPlanTools } from './edit-plan-tools'
import { createRunCodeTool } from './run-code-tool'

function createStore(initial: Record<string, JsonValue> = {}): CodeModeStorePort & {
  readonly batches: CodeModeStoreMutation[][]
} {
  const map = new Map<string, JsonValue>(Object.entries(initial))
  const batches: CodeModeStoreMutation[][] = []
  return {
    batches,
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value)
    },
    delete: (key) => map.delete(key),
    keys: (prefix) => {
      const sorted = [...map.keys()].sort((a, b) => a.localeCompare(b))
      return prefix !== undefined ? sorted.filter((k) => k.startsWith(prefix)) : sorted
    },
    snapshot: () => Object.fromEntries(map.entries()),
    applyBatch: (mutations) => {
      batches.push([...mutations])
      for (const mutation of mutations) {
        if (mutation.op === 'set') map.set(mutation.key, mutation.value)
        else map.delete(mutation.key)
      }
    }
  }
}

function buildRunnerFromRegistry(registry: ToolRegistry, mcpTools: readonly McpTool[] = []) {
  const mcpDescriptors = buildMcpCodeModeDescriptors(mcpTools)

  return createNestedToolCallRunner({
    dispatch: {
      listDescriptors: () => [...registry.codeModeDescriptors, ...mcpDescriptors],
      isConcurrencySafe: (toolName, input) => registry.isConcurrencySafe({ toolName, input }),
      async preflight(call, signal) {
        const res = await registry.preflight(call, signal)
        if (res.status === 'allow') {
          return { status: 'allow', decision: res.decision }
        }
        if (res.status === 'block') {
          return { status: 'block', reason: res.reason, errorKind: res.errorKind }
        }
        return {
          status: 'needs_approval',
          reason: res.reason,
          toolName: res.snapshot.toolName,
          input: res.snapshot.input,
          request: res.request
        }
      },
      execute: (call, signal, onOutputDelta, preApproved) =>
        registry.execute(call, signal, onOutputDelta, undefined, { preApproved })
    }
  })
}

function createAgentPort(
  list: AgentOrchestrationPort['list'] = async () => []
): AgentOrchestrationPort {
  return {
    spawn: vi.fn<AgentOrchestrationPort['spawn']>(),
    send: vi.fn<AgentOrchestrationPort['send']>(),
    wait: vi.fn<AgentOrchestrationPort['wait']>(),
    stop: vi.fn<AgentOrchestrationPort['stop']>(),
    list,
    promoteToBackground: vi.fn<AgentOrchestrationPort['promoteToBackground']>(),
    inspectWorktreeDiff: vi.fn<AgentOrchestrationPort['inspectWorktreeDiff']>(),
    mergeWorktree: vi.fn<AgentOrchestrationPort['mergeWorktree']>(),
    discardWorktree: vi.fn<AgentOrchestrationPort['discardWorktree']>(),
    drain: vi.fn<AgentOrchestrationPort['drain']>()
  }
}

describe('RunCode unified Code Mode tool', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user filters workers when listing a batch in Code Mode, then only matching identities and states appear', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-list-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Discovery report'), fauxResponse('Verification report')]
    })
    const registry = createWorkspaceTools(cwd, { subagents: { provider } })
    const result = await registry.execute(
      {
        toolCallId: 'list',
        toolName: 'RunCode',
        input: {
          code: `
          const { runs } = await agents.spawn({ agents: [
            { task: 'Find the entry point' },
            { role: 'verifier', task: 'Review the tests' }
          ] })
          const { runId, workerId } = runs[1]
          return {
            runId, workerId,
            completed: await agents.list({ role: 'verifier', state: 'completed' }),
            running: await agents.list({ state: 'running' })
          }
        `
        }
      },
      new AbortController().signal
    )
    expect(result.result.isError).toBe(false)
    const { runId, workerId, completed, running } = JSON.parse(result.result.output)
    expect(running).toEqual([])
    expect(completed).toEqual([{ runId, workerId, role: 'verifier', state: 'completed' }])
  })

  it('user requests a batch when using Code Mode, then the SDK covers spawning and waiting for any result', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-batch-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First'), fauxResponse('Second')]
    })
    const registry = createWorkspaceTools(cwd, {
      codeMode: { loadout: 'code-only' },
      subagents: { provider },
      excludeTools: ['StopAgent']
    })
    const result = await registry.execute(
      {
        toolCallId: 'batch',
        toolName: 'RunCode',
        input: {
          code: `
          const declarations = (await api()).split('declare namespace agents {')[1]
          const { runs } = await agents.spawn({ agents: [
            { task: 'Check first', contextMode: 'fresh' },
            { role: 'verifier', task: 'Check second' }
          ], runInBackground: true })
          const runIds = runs.map(run => run.runId)
          const first = await agents.wait({ runIds, mode: 'any' })
          const all = await agents.wait({ runIds })
          return { declarations, first: first.completed.length, reports: all.completed.map(r => r.summary).sort() }
        `
        }
      },
      new AbortController().signal
    )
    expect(result.result.isError).toBe(false)
    const { declarations, first, reports } = JSON.parse(result.result.output)
    expect(declarations).toContain('agents:')
    expect(declarations).toContain('runInBackground?')
    expect(declarations).toContain('contextMode?')
    expect(declarations).toContain('mode?: "all" | "any"')
    expect(declarations).not.toContain('function stop(')
    expect(first).toBeGreaterThan(0)
    expect(reports).toEqual(['First', 'Second'])
    expect(result.trace.details).toMatchObject({ mutatedWorkspace: false })
  })

  it('user resumes an assignment when using Code Mode, then the bridge preserves identity and rejects stale instructions', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-resume-')
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First'), fauxResponse('Second'), fauxResponse('Rechecked')]
    })
    const registry = createWorkspaceTools(cwd, {
      codeMode: { loadout: 'code-only' },
      subagents: { provider, managedDelegation: true, coordination: true }
    })
    const result = await registry.execute(
      {
        toolCallId: 'resume',
        toolName: 'RunCode',
        input: {
          code: `
            const spawn = await describe('agents.spawn')
            const fields = Object.keys(spawn.inputSchema.properties.agents.items.properties)
            const { runs } = await agents.spawn({ agents: [
              { key: 'source', task: 'Inspect the contract.' },
              { key: 'tests', shareFrom: ['source'], task: 'Check coverage.' }
            ] })
            const { runId, assignmentId, key } = runs[1]
            const next = await agents.send({
              runId, assignmentId, intent: 'resume', message: 'Check the regression.', wait: true
            })
            const waited = await agents.wait({ runIds: [runId] })
            const listed = (await agents.list()).find(run => run.runId === runId)
            try {
              await agents.send({ runId, assignmentId, intent: 'resume', message: 'Stale work.' })
            } catch (error) {
              return { key, assignmentId, fields, next, waited: waited.completed[0].assignmentId,
                listed: listed.assignmentId, error: String(error) }
            }
          `
        }
      },
      new AbortController().signal
    )
    expect(result.result.isError).toBe(false)
    const { key, assignmentId, fields, next, waited, listed, error } = JSON.parse(
      result.result.output
    )
    expect(fields).toEqual(expect.arrayContaining(['key', 'shareFrom']))
    expect(key).toBe('tests')
    expect(assignmentId).toEqual(expect.any(String))
    expect(next).toMatchObject({
      assignmentId: expect.any(String),
      delivery: 'resumed',
      summary: 'Rechecked'
    })
    expect(next.assignmentId).not.toBe(assignmentId)
    expect(waited).toBe(next.assignmentId)
    expect(listed).toBe(next.assignmentId)
    expect(error).toMatch(/assignment has changed/i)
    expect(provider.getState().callCount).toBe(3)
  })

  it.each([
    { policy: 'legacy', coordination: false },
    { policy: 'restricted', coordination: true },
    { policy: 'foreground', coordination: true, foregroundOnly: true },
    { policy: 'reviewed', coordination: true, onAfterDelegate: () => undefined }
  ])(
    'user inspects agent tools when running a $policy session, then every SDK view hides live coordination',
    async ({ policy, ...limits }) => {
      const cwd = await createTemporaryWorkspace('mico-code-agent-discovery-')
      const restricted = policy === 'restricted'
      const registry = createWorkspaceTools(cwd, {
        codeMode: { loadout: 'code-only' },
        excludeTools: restricted ? ['SendAgent'] : [],
        subagents: { coordinator: createAgentPort(), managedDelegation: true, ...limits }
      })
      const result = await registry.execute(
        {
          toolCallId: 'discovery',
          toolName: 'RunCode',
          input: {
            code: `
            const disabled = /shareFrom|followUp|"inform"|MessageParent/
            const methods = await describe('agents')
            return {
              spawn: methods.methods.some(({ name }) => name === 'agents.spawn'),
              send: methods.methods.some(({ name }) => name === 'agents.send'),
              full: disabled.test(await api()),
              namespace: disabled.test(await api('agents')),
              details: disabled.test(JSON.stringify(await describe(['agents.spawn', 'agents.send']))),
              search: disabled.test(JSON.stringify(await searchTools('', { namespace: 'agents' })))
            }
          `
          }
        },
        new AbortController().signal
      )
      expect(result.result.isError).toBe(false)
      expect(JSON.parse(result.result.output)).toEqual({
        spawn: true,
        send: !restricted,
        full: false,
        namespace: false,
        details: false,
        search: false
      })
    }
  )

  it.each(['array', 'quoted array'])(
    'user mixes workers when batching with %s, then the run is marked as mutating',
    async (encoding) => {
      const cwd = await createTemporaryWorkspace('mico-code-agent-write-')
      const coordinator = createAgentPort()
      coordinator.spawnOperation = () => ({
        kind: 'delegate-writable',
        role: 'coder',
        ownedPaths: ['src/a.ts']
      })
      coordinator.spawn = async (input) => ({
        runs: (input.agents ?? []).map((spec, i) => ({
          role: spec.role ?? 'explorer',
          runId: 'r' + i,
          workerId: 'w' + i,
          state: 'completed',
          status: 'settled',
          delegationDepth: 1
        }))
      })
      const registry = createWorkspaceTools(cwd, {
        subagents: { coordinator },
        requestApproval: async () => true
      })
      const agents = [{ task: 'Review' }, { role: 'coder', task: 'Edit', ownedPaths: ['src/a.ts'] }]
      const batch = encoding === 'array' ? agents : JSON.stringify(agents)
      const result = await registry.execute(
        {
          toolName: 'RunCode',
          toolCallId: 'write-batch',
          input: {
            code: `return (await agents.spawn({ agents: ${JSON.stringify(batch)} })).runs.length`
          }
        },
        new AbortController().signal
      )
      expect(result.result.output).toBe('2')
      expect(result.trace.details).toMatchObject({ mutatedWorkspace: true })
    }
  )

  it('user spawns a custom role when isolationMode is shared-workspace inside RunCode, then mutatedWorkspace is true', async () => {
    const cwd = await createTemporaryWorkspace('mico-code-agent-shared-ws-')
    const coordinator = createAgentPort()
    coordinator.spawnOperation = () => ({
      kind: 'delegate-writable',
      role: 'custom-editor',
      ownedPaths: []
    })
    coordinator.spawn = async () => ({
      runs: [
        {
          role: 'custom-editor',
          runId: 'r0',
          workerId: 'w0',
          state: 'completed',
          status: 'settled',
          delegationDepth: 1
        }
      ]
    })
    const registry = createWorkspaceTools(cwd, {
      subagents: { coordinator },
      requestApproval: async () => true
    })
    const result = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'shared-ws-spawn',
        input: {
          code: "return (await agents.spawn({ role: 'custom-editor', task: 'Edit', isolationMode: 'shared-workspace' })).runs.length"
        }
      },
      new AbortController().signal
    )
    expect(result.result.isError).toBe(false)
    expect(result.result.output).toBe('1')
    expect(result.trace.details).toMatchObject({ mutatedWorkspace: true })
  })

  it('user runs RunCode with Bash, store, agents, and spill when invoking TypeScript, then metrics and events emit', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-')
    await writeFile(join(cwd, 'data.txt'), 'line-1\nline-2\nline-3\n', 'utf8')

    const bigStdout = 'X'.repeat(300 * 1024)
    const bashTool = createBashTool({
      operations: {
        async exec(_command, _cwd, opts) {
          opts.onStdout(bigStdout)
          return { exitCode: 0, timedOut: false }
        }
      }
    })
    const [planTool, applyTool] = createEditPlanTools()
    const innerRegistry = new ToolRegistry(
      cwd,
      [
        registerTool(createReadTool()),
        registerTool(createWriteTool()),
        registerTool(bashTool),
        registerTool(planTool),
        registerTool(applyTool)
      ],
      {
        approvalMode: 'auto',
        autoAllowSafeCommands: true
      }
    )

    const store = createStore()
    const events: CodeModeExecutionEvent[] = []
    const spilledPayloads: string[] = []
    const listAgents = vi.fn<AgentOrchestrationPort['list']>().mockResolvedValue([])
    const agentsPort = createAgentPort(listAgents)

    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry),
      store,
      agents: agentsPort,
      onCodeModeEvent: (event) => events.push(event),
      onSpillObservation: (full) => {
        spilledPayloads.push(full)
        return { handle: 'abcdef0123456789abcdef01' }
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])
    const signal = new AbortController().signal

    // 1. Runtime-emit TS enum fails fast with validation error before spawning a Worker.
    const badTs = await outerRegistry.execute(
      {
        toolCallId: 'rc-bad',
        toolName: 'RunCode',
        input: { code: 'enum E { A = 1 }\nreturn E.A;' }
      },
      signal
    )
    expect(badTs.result.isError).toBe(true)
    expect(badTs.trace.errorKind).toBe('validation')
    expect(badTs.result.output).toContain('as const')

    // 2. Successful TS execution inspects 300 KiB Bash structuredContent locally and returns a tiny summary.
    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-ok',
        toolName: 'RunCode',
        input: {
          code: `
            const file = await tools.read({ file_path: 'data.txt' });
            const sh = await tools.bash({ command: 'echo big' });
            const runningAgents = await agents.list();
            await store.set('lastLen', sh.stdout.length);
            const docs = await api();
            return {
              lines: file.linesReturned,
              stdoutLen: sh.stdout.length,
              agentCount: runningAgents.length,
              hasApi: docs.includes('declare namespace tools')
            };
          `
        }
      },
      signal
    )

    expect(exec.result.isError).toBe(false)
    expect(store.get('lastLen')).toBe(300 * 1024)
    expect(store.batches).toHaveLength(1)
    expect(listAgents).toHaveBeenCalledOnce()
    expect(exec.structuredContent).toMatchObject({
      value: {
        lines: 3,
        stdoutLen: 300 * 1024,
        agentCount: 0,
        hasApi: true
      },
      metrics: {
        returnedBytes: expect.any(Number),
        innerRawBytes: expect.any(Number),
        estimatedTokensSaved: expect.any(Number)
      }
    })
    const details = z
      .object({
        innerRawBytes: z.number(),
        returnedBytes: z.number(),
        estimatedTokensSaved: z.number()
      })
      .parse(exec.trace.details)
    expect(details.innerRawBytes).toBeGreaterThan(300 * 1024)
    expect(details.returnedBytes).toBeLessThan(512)
    expect(details.estimatedTokensSaved).toBeGreaterThan(50_000)
    expect(events.some((event) => event.type === 'epoch_start')).toBe(true)
    expect(events.some((event) => event.type === 'inner_call')).toBe(true)
    expect(events.some((event) => event.type === 'completed')).toBe(true)

    // 3. Large return value > 16 KiB triggers CAS spill with ReadToolResult handle.
    const spilled = await outerRegistry.execute(
      {
        toolCallId: 'rc-spill',
        toolName: 'RunCode',
        input: { code: 'return "Z".repeat(24 * 1024);' }
      },
      signal
    )
    expect(spilled.result.isError).toBe(false)
    expect(spilled.result.output).toContain('ReadToolResult(handle="abcdef0123456789abcdef01")')
    expect(Buffer.byteLength(spilled.result.output, 'utf8')).toBeLessThanOrEqual(16 * 1024)
    expect(spilledPayloads).toHaveLength(1)
  })

  it('user returns a large JSON array when running code, then samples and the full result survive', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-json-')
    const observations = new TurnObservations()
    const tool = createRunCodeTool({
      runner: buildRunnerFromRegistry(new ToolRegistry(cwd, [])),
      onSpillObservation: (text) => ({ handle: observations.storeExternal(text) })
    })
    const registry = new ToolRegistry(cwd, [registerTool(tool)])
    const execution = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'array',
        input: {
          code: 'return Array.from({length: 500}, (_, id) => ({id, note: "界".repeat(50)}));'
        }
      },
      new AbortController().signal
    )
    expect(execution.result.isError).toBe(false)
    const output = execution.result.output
    const preview = JSON.parse(output)
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(16 * 1024)
    expect(preview.truncated).toBe(true)
    expect(preview.preview[0].id).toBe(0)
    expect(preview.preview.at(-1).id).toBe(499)
    expect(output).toContain('omitted')
    expect(preview.hint).toContain('ReadToolResult')
    const stored = observations.get(preview.handle) ?? ''
    expect(preview.originalBytes).toBe(Buffer.byteLength(stored))
    const full = JSON.parse(stored)
    expect(full).toHaveLength(500)
    expect(full[250]).toEqual({ id: 250, note: '界'.repeat(50) })
    expect(execution.structuredContent).toMatchObject({ value: full, spillHandle: preview.handle })
  })

  it('user returns a large object when storage is unavailable, then JSON explains omitted content', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-preview-')
    const tool = createRunCodeTool({ runner: buildRunnerFromRegistry(new ToolRegistry(cwd, [])) })
    const registry = new ToolRegistry(cwd, [registerTool(tool)])
    const { result } = await registry.execute(
      {
        toolName: 'RunCode',
        toolCallId: 'record',
        input: {
          code: `return {
            ok: false, empty: {}, note: "🟢".repeat(8000),
            ["x".repeat(20000)]: "large key", tail: 0
          };`
        }
      },
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
    const preview = JSON.parse(result.output)
    expect(preview).toMatchObject({
      truncated: true,
      preview: { ok: false, empty: {}, tail: 0 },
      hint: expect.stringContaining('omitted')
    })
    expect(preview.preview.note).toMatch(/^🟢+…$/u)
    expect(preview).not.toHaveProperty('handle')
    expect(result.output).not.toContain('ReadToolResult')
  })

  it('user mixes JSON with console output or hints when running code, then text survives in storage', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-mixed-')
    const observations = new TurnObservations()
    const tool = createRunCodeTool({
      runner: buildRunnerFromRegistry(new ToolRegistry(cwd, [])),
      drainCollectedHints: (id) => (id === 'hint' ? ['Check the log.'] : []),
      onSpillObservation: (text) => ({ handle: observations.storeExternal(text) })
    })
    const registry = new ToolRegistry(cwd, [registerTool(tool)])
    for (const id of ['console', 'hint']) {
      const prefix = id === 'console' ? 'console.log("Summary");' : ''
      const { result, trace } = await registry.execute(
        {
          toolName: 'RunCode',
          toolCallId: id,
          input: { code: prefix + 'return { message: "界".repeat(6000) };' }
        },
        new AbortController().signal
      )
      const { spillHandle } = z.object({ spillHandle: z.string() }).parse(trace.details)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
      expect(result.output).toContain(`ReadToolResult(handle="${spillHandle}")`)
      expect(observations.get(spillHandle)).toContain(id === 'hint' ? 'Check the log.' : 'Summary')
    }
  })

  it('user mixes private and external reads when running code, then later MCP calls require consent across runs', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-ifc-')
    await writeFile(join(cwd, 'notes.txt'), 'private project note', 'utf8')

    const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
    const mcpCalls: number[] = []
    const getIssueTool: McpTool = {
      serverId,
      serverName: 'github',
      target: 'https://api.github.example/mcp',
      name: 'get_issue',
      description: 'Fetch issue details.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      async call(args) {
        const id = Number(args.id)
        mcpCalls.push(id)
        return JSON.stringify({ id, title: `Issue #${id}` })
      }
    }

    const innerRegistry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), ...createMcpTools([getIssueTool])],
      {
        approvalMode: 'ask',
        requestApproval: async () => true
      }
    )

    const approvalReasons: string[] = []
    let taint = { privateDataRead: false, untrustedExternalIngested: false }
    let approve = true
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry, [getIssueTool]),
      getInitialTaint: () => taint,
      onTaintObserved: (observed) => {
        taint = observed
      },
      requestStepApproval: async (req) => {
        approvalReasons.push(req.step.reason ?? '')
        return approve
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])

    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-mcp-loop',
        toolName: 'RunCode',
        input: {
          code: `
            const local = await tools.read({ file_path: 'notes.txt' });
            const first = await mcp.github.get_issue({ id: 1 });
            const second = await mcp.github.get_issue({ id: 2 });
            return { local: local.content, first: first.data, second: second.data };
          `
        }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    expect(mcpCalls).toEqual([1, 2])
    expect(approvalReasons).toHaveLength(2)
    expect(approvalReasons[0]).not.toMatch(/IFC sink guard/i)
    expect(approvalReasons[1]).toMatch(/IFC sink guard/i)
    expect(exec.structuredContent).toMatchObject({
      value: {
        local: 'private project note',
        first: { id: 1, title: 'Issue #1' },
        second: { id: 2, title: 'Issue #2' }
      }
    })

    approve = false
    const denied = await outerRegistry.execute(
      {
        toolCallId: 'rc-mcp-next',
        toolName: 'RunCode',
        input: { code: 'return await mcp.github.get_issue({ id: 3 })' }
      },
      new AbortController().signal
    )
    expect(denied.trace.errorKind).toBe('denied')
    expect(approvalReasons[2]).toMatch(/IFC sink guard/i)
    expect(mcpCalls).toEqual([1, 2])
  })

  it('user denies a second write when replay includes a failed read, then the trace identifies both outcomes and retains the first edit', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-denied-')
    const events: CodeModeExecutionEvent[] = []
    const approvals: string[] = []
    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'ask',
      codeMode: { onCodeModeEvent: (event) => events.push(event) },
      requestApproval: async (request) => {
        approvals.push(request.toolCallId)
        return approvals.length === 1
      }
    })
    const execution = await registry.execute(
      {
        toolCallId: 'rc-deny',
        toolName: 'RunCode',
        input: {
          code: `
            try { await tools.read({ file_path: 'missing.txt' }) } catch {}
            await tools.write({ file_path: 'first.txt', content: 'approved' })
            await tools.write({ file_path: 'second.txt', content: 'denied' })
          `
        }
      },
      new AbortController().signal
    )
    expect(execution.trace.errorKind).toBe('denied')
    expect(await readFile(join(cwd, 'first.txt'), 'utf8')).toBe('approved')
    await expect(readFile(join(cwd, 'second.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    const calls = events.flatMap((event) => (event.type === 'inner_call' ? [event.call] : []))
    expect(calls.at(-1)).toMatchObject({ toolCallId: approvals[1], status: 'denied', seq: 3 })
    expect(calls.find((call) => call.replayed)).toMatchObject({ status: 'failed', seq: 1 })
  })

  it('user cancels when a write awaits approval, then the interrupted run closes before cancellation propagates', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-interrupted-')
    const events: CodeModeExecutionEvent[] = []
    const controller = new AbortController()
    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'ask',
      codeMode: { onCodeModeEvent: (event) => events.push(event) },
      requestApproval: async () => {
        controller.abort()
        return false
      }
    })
    await expect(
      registry.execute(
        {
          toolCallId: 'rc-cancel',
          toolName: 'RunCode',
          input: { code: "await tools.write({ file_path: 'out.txt', content: 'cancelled' })" }
        },
        controller.signal
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(events.at(-1)).toMatchObject({ type: 'completed', phase: 'interrupted' })
    await expect(readFile(join(cwd, 'out.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('user edits Write input when RunCode pauses for approval, then modified file writes and store commits atomically', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-modify-')
    const store = createStore()
    const innerRegistry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), registerTool(createWriteTool())],
      { approvalMode: 'ask' }
    )
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry),
      store,
      requestStepApproval: async () => {
        expect(store.get('checkpoint')).toBeUndefined()
        return {
          approved: true,
          modifiedInput: { file_path: 'out.txt', content: 'approved-content' }
        }
      }
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])

    const updates: ToolOutputDelta[] = []
    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-mod',
        toolName: 'RunCode',
        input: {
          code: `
            await store.set('checkpoint', 'written');
            const w = await tools.write({ file_path: 'out.txt', content: 'original-content' });
            return w.path;
          `
        }
      },
      new AbortController().signal,
      (delta) => updates.push(delta)
    )

    expect(exec.result.isError).toBe(false)
    expect(updates.map((delta) => delta.nestedCall?.phase)).toEqual([
      'paused_approval',
      'start',
      'end'
    ])
    expect(updates[0].nestedCall?.toolCallId).toMatch(/^cm:/)
    for (const update of updates) {
      expect(update).toMatchObject({
        toolCallId: 'rc-mod',
        toolName: 'RunCode',
        parentToolCallId: 'rc-mod',
        delta: '',
        nestedCall: { toolName: 'Write', toolCallId: updates[0].nestedCall?.toolCallId }
      })
      expect(update.nestedCall?.summary).toBeUndefined()
    }
    expect(await readFile(join(cwd, 'out.txt'), 'utf8')).toBe('approved-content')
    expect(store.get('checkpoint')).toBe('written')
    expect(store.batches).toHaveLength(1)
  })

  it('user discovers store and namespaces when calling RunCode discovery APIs, then compact signatures return', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-discover-')
    const serverId = '77777777-7777-4777-8777-777777777777'
    const trackerTool: McpTool = {
      serverId,
      serverName: 'tracker',
      target: 'https://tracker.invalid/mcp',
      name: 'get_ticket',
      description: 'Fetch a ticket by ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      call: async () => '{}'
    }
    const [planTool, applyTool] = createEditPlanTools()
    const innerRegistry = new ToolRegistry(
      cwd,
      [
        registerTool(createReadTool()),
        registerTool(planTool),
        registerTool(applyTool),
        ...createMcpTools([trackerTool])
      ],
      { approvalMode: 'auto' }
    )
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry, [trackerTool]),
      store: createStore(),
      agents: createAgentPort(),
      hasMcpTools: true
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])

    const exec = await outerRegistry.execute(
      {
        toolCallId: 'rc-discover',
        toolName: 'RunCode',
        input: {
          code: `
            const storeByQuery = await searchTools('store');
            const storeByNs = await searchTools('', { namespace: 'store' });
            const storeObjFirst = await searchTools({ namespace: 'store', page: true });
            const agentHits = await searchTools({ namespace: 'agents' });
            const descStoreNs = await describe('store');
            const descStoreSet = await describe('store.set');
            const descAgentsList = await describe('agents.list');
            const descLoose = await describe('plan_edits');
            const descMcpNs = await describe('mcp.tracker');
            const descBatch = await describe(['tools.planEdits', 'tools.applyEditPlan', 'store']);
            const apiStore = await api('store');
            const apiPair = await api('plan_edits', 'applyEditPlan');
            const apiMcp = await api('mcp.tracker');
            const apiQuery = await api({ query: 'ticket', namespace: 'mcp', limit: 2 });
            return {
              storeByQueryPaths: storeByQuery.map((h) => h.path),
              storeByNsCount: storeByNs.length,
              storeSetSig: storeByNs.find((h) => h.path === 'store.set')?.signature,
              storeObjTotal: storeObjFirst.total,
              agentPaths: agentHits.map((h) => h.path),
              descStoreKind: descStoreNs?.kind,
              descStoreDts: descStoreNs?.dts,
              descStoreSetDts: descStoreSet?.dts,
              descAgentsListDts: descAgentsList?.dts,
              descLoosePath: descLoose?.path,
              descMcpPath: descMcpNs?.path,
              descBatchPaths: descBatch.map((entry) => entry?.path ?? null),
              apiStore,
              apiPair,
              apiMcp,
              apiQuery
            };
          `
        }
      },
      new AbortController().signal
    )

    expect(exec.result.isError).toBe(false)
    const parsed = JSON.parse(exec.result.output)
    expect(parsed.storeByQueryPaths).toEqual(
      expect.arrayContaining(['store.get', 'store.set', 'store.delete', 'store.keys'])
    )
    expect(parsed.storeByNsCount).toBe(4)
    expect(parsed.storeSetSig).toBe('store.set(key: string, value: JsonValue): Promise<void>')
    expect(parsed.storeObjTotal).toBe(4)
    expect(parsed.agentPaths).toContain('agents.list')
    expect(parsed.descStoreKind).toBe('namespace')
    expect(parsed.descStoreDts).toContain('declare namespace store {')
    expect(parsed.descStoreSetDts).toContain(
      'function set(key: string, value: JsonValue): Promise<void>;'
    )
    expect(parsed.descAgentsListDts).toContain('function list(')
    expect(parsed.descLoosePath).toBe('tools.planEdits')
    expect(parsed.descMcpPath).toBe('mcp.tracker')
    expect(parsed.descBatchPaths).toEqual(['tools.planEdits', 'tools.applyEditPlan', 'store'])
    expect(parsed.apiStore).toContain('declare namespace store {')
    expect(parsed.apiStore).not.toContain('declare namespace tools {')
    expect(parsed.apiPair).toContain('function planEdits(')
    expect(parsed.apiPair).toContain('function applyEditPlan(')
    expect(parsed.apiPair).not.toContain('function read(')
    expect(parsed.apiMcp).toContain('namespace tracker {')
    expect(parsed.apiQuery).toContain('function get_ticket(')
  })

  it('user hits validation errors or failures when running RunCode, then blocks stay accurate and receipts append', async () => {
    const cwd = await createTemporaryWorkspace('mico-run-code-ergonomics-')
    await writeFile(join(cwd, 'secret-check.txt'), 'TOP_SECRET_VALUE_999\n', 'utf8')

    let blockReads = false
    const innerRegistry = new ToolRegistry(
      cwd,
      [registerTool(createReadTool()), registerTool(createWriteTool())],
      {
        approvalMode: 'auto',
        interceptors: {
          beforeToolCall({ toolName }) {
            if (blockReads && toolName === 'Read') {
              return { action: 'block', reason: 'Policy blocked Read.' }
            }
            return { action: 'allow' }
          }
        }
      }
    )
    const pendingHints: string[] = []
    const runCodeTool = createRunCodeTool({
      runner: buildRunnerFromRegistry(innerRegistry),
      store: createStore(),
      drainCollectedHints: () => pendingHints.splice(0)
    })
    const outerRegistry = new ToolRegistry(cwd, [registerTool(runCodeTool)])
    const signal = new AbortController().signal

    // 1. Validation error does NOT increment blockedRpcCalls and appends Expected signature.
    const validationErr = await outerRegistry.execute(
      {
        toolCallId: 'rc-val-err',
        toolName: 'RunCode',
        input: { code: 'return await tools.read({ wrong_field: "secret-check.txt" });' }
      },
      signal
    )
    expect(validationErr.result.isError).toBe(true)
    expect(validationErr.trace.details).toMatchObject({ blockedRpcCalls: 0 })
    expect(validationErr.result.output).toContain('Expected signature: tools.read(')

    // 2. Policy block DOES increment blockedRpcCalls.
    blockReads = true
    const policyErr = await outerRegistry.execute(
      {
        toolCallId: 'rc-policy-err',
        toolName: 'RunCode',
        input: { code: 'return await tools.read({ file_path: "secret-check.txt" });' }
      },
      signal
    )
    expect(policyErr.result.isError).toBe(true)
    expect(policyErr.trace.details).toMatchObject({ blockedRpcCalls: 1 })
    blockReads = false

    // 3. Failure after live tool calls appends executed-call receipt (without raw args/results) and drains hints;
    //    rolled-back store.set does NOT appear in "(not undone)".
    pendingHints.push('[Verification warning: custom forwarded hint]')
    const receiptErr = await outerRegistry.execute(
      {
        toolCallId: 'rc-receipt',
        toolName: 'RunCode',
        input: {
          code: `
            await store.set('draft', 'rolled-back');
            await tools.read({ file_path: 'secret-check.txt' });
            await tools.read({ file_path: 'secret-check.txt' });
            await tools.write({ file_path: 'created.txt', content: 'persisted' });
            throw new Error('post-write-boom');
          `
        }
      },
      signal
    )
    expect(receiptErr.result.isError).toBe(true)
    expect(receiptErr.result.output).toContain(
      '[Executed calls before failure (not undone): tools.read x2 (ok), tools.write (ok)]'
    )
    expect(receiptErr.result.output).not.toContain('store.set')
    expect(receiptErr.result.output).not.toContain('TOP_SECRET_VALUE_999')
    expect(receiptErr.result.output).toContain('[Verification warning: custom forwarded hint]')

    // 4. [object Object] in output after structured inner call appends 1-line JSON hint.
    const objCoercion = await outerRegistry.execute(
      {
        toolCallId: 'rc-obj-str',
        toolName: 'RunCode',
        input: {
          code: `
            const doc = await tools.read({ file_path: 'secret-check.txt' });
            return 'File: ' + doc;
          `
        }
      },
      signal
    )
    expect(objCoercion.result.isError).toBe(false)
    expect(objCoercion.result.output).toContain('[object Object]')
    expect(objCoercion.result.output).toContain(
      'Use JSON.stringify(...) or return the object directly instead of string concatenation.'
    )
  })
})
