import type { JsonObject } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceTools } from '../../../src/runtime/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { WorktreePool } from '../../../src/assembled-bridges'
import type { SubagentCoordinator } from '@mico/plugin-subagents'
import { InMemorySubagentRunStore } from '@mico/plugin-subagents'

afterEach(removeTemporaryPaths)

async function createRegistry(managedDelegation = false, coordination = false) {
  const cwd = await createTemporaryWorkspace('mico-agent-arguments-')
  const store = new InMemorySubagentRunStore()
  const provider = createFauxChatProvider({
    responses: [fauxResponse('First report'), fauxResponse('Second report')]
  })
  const registry = createWorkspaceTools(cwd, {
    subagents: { provider, store, managedDelegation, coordination }
  })
  const { signal } = new AbortController()
  function call(toolName: string, input: JsonObject) {
    return registry.execute({ toolName, input, toolCallId: toolName }, signal)
  }
  return { registry, store, call }
}

describe('Subagent tool arguments', () => {
  it('user disables limits when the model caps two coders, then neither cap applies', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-managed-coders-')
    const poolRootDir = await createTemporaryWorkspace('mico-managed-pool-')
    const worktreePool = new WorktreePool({ mainCwd, poolRootDir })
    const store = new InMemorySubagentRunStore()
    let coordinator: SubagentCoordinator | undefined
    const registry = createWorkspaceTools(mainCwd, {
      requestApproval: async () => true,
      subagents: {
        managedDelegation: true,
        turnLimits: { unlimitedCoderSteps: true, unlimitedWorkerTime: true },
        provider: createFauxChatProvider({
          responses: [fauxResponse('First'), fauxResponse('Second')]
        }),
        onCoordinatorCreated: (value) => {
          coordinator = value
        },
        store,
        worktreePool
      }
    })
    const assignments = [
      {
        role: 'coder',
        task: 'Implement Lomuto',
        ownedPaths: ['src/sorts/lomuto.rs'],
        maxSteps: 28,
        timeoutMs: 540_000
      },
      {
        role: 'coder',
        task: 'Implement DNF',
        ownedPaths: ['src/sorts/three_way.rs'],
        maxSteps: 24,
        timeoutMs: 480_000
      }
    ]
    try {
      const result = await registry.execute(
        {
          toolCallId: 'sorts',
          toolName: 'SpawnAgent',
          input: {
            background: false,
            sandboxMode: 'workspace-write',
            approvalMode: 'auto',
            agents: assignments
          }
        },
        new AbortController().signal
      )
      expect(result.result.isError).toBe(false)
      expect(store.listRuns().map((run) => run.budget)).toMatchObject([
        { maxSteps: 0, timeoutMs: 0 },
        { maxSteps: 0, timeoutMs: 0 }
      ])
      const launch = registry.definitions.find(({ name }) => name === 'SpawnAgent')
      expect(launch?.inputSchema).toMatchObject({
        properties: {
          background: { type: 'boolean' },
          detached: { type: 'boolean' },
          agents: { type: 'array' }
        }
      })
      expect(JSON.stringify(launch?.inputSchema)).not.toMatch(/maxSteps|timeoutMs/)
    } finally {
      await coordinator?.drain()
      await worktreePool.cleanupAll()
    }
  })

  it('user sets limits when Code Mode sends old arguments, then settings apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-managed-code-')
    const store = new InMemorySubagentRunStore()
    const registry = createWorkspaceTools(cwd, {
      codeMode: { loadout: 'code-only' },
      subagents: {
        managedDelegation: true,
        store,
        turnLimits: { maxSteps: 5, timeoutMs: 30_000 },
        provider: createFauxChatProvider({
          responses: [fauxResponse('First'), fauxResponse('Second')]
        })
      }
    })
    const result = await registry.execute(
      {
        toolCallId: 'program',
        toolName: 'RunCode',
        input: {
          code: `
            const limits = { maxSteps: '2', timeoutMs: '5000' }
            await agents.spawn({ task: 'Inspect', ...limits })
            await agents.spawn({ agents: JSON.stringify([{ task: 'Verify', ...limits }]), ...limits })
            return (await api()).split('declare namespace agents {')[1].split('function send(')[0]
          `
        }
      },
      new AbortController().signal
    )
    expect(result.result.isError).toBe(false)
    expect(store.listRuns()).toMatchObject([
      { task: 'Inspect', budget: { maxSteps: 5, timeoutMs: 30_000 } },
      { task: 'Verify', budget: { maxSteps: 5, timeoutMs: 30_000 } }
    ])
    expect(result.result.output).toContain('background')
    expect(result.result.output).toContain('detached')
    expect(result.result.output).not.toMatch(/maxSteps|timeoutMs|runInBackground/)
  })

  it('user asks for an early reply when delegating, then work can finish later', async () => {
    const { call, store } = await createRegistry(true)
    const launched = await call('SpawnAgent', { task: 'Inspect', detached: true })
    expect(launched.trace.details).toMatchObject({ status: 'running_in_background' })
    const [{ runId }] = store.listRuns()
    const report = await call('WaitAgents', { runIds: [runId] })
    expect(report.trace.details).toMatchObject({ completed: [{ runId, summary: 'First report' }] })
  })

  it('user sets background:true in managed delegation when spawning, then background flag is preserved', async () => {
    const { call, store } = await createRegistry(true)
    const launched = await call('SpawnAgent', {
      agents: [{ task: 'Inspect' }],
      background: true
    })
    expect(launched.trace.details).toMatchObject({ status: 'running_in_background' })
    const [{ runId }] = store.listRuns()
    const report = await call('WaitAgents', { runIds: [runId] })
    expect(report.trace.details).toMatchObject({ completed: [{ runId, summary: 'First report' }] })
  })

  it('user delegates when the model quotes a batch, then its limits and report survive', async () => {
    const { registry, store, call } = await createRegistry()
    const premise = { kind: 'checked', source: 'index.ts', claim: 'The method is public.' }
    const input = {
      task: null,
      agents: JSON.stringify([
        {
          task: 'Inspect',
          title: null,
          taskNodeId: null,
          maxSteps: '3',
          premises: JSON.stringify([premise])
        }
      ]),
      background: 'false',
      timeoutMs: '20000'
    }
    const result = await call('SpawnAgent', input)
    expect(result.trace.details).toMatchObject({ status: 'settled', summary: 'First report' })
    expect(registry.isConcurrencySafe({ toolName: 'SpawnAgent', input })).toBe(true)
    expect(store.listRuns()).toMatchObject([
      { task: 'Inspect', budget: { maxSteps: 3, timeoutMs: 20_000 }, premises: [premise] }
    ])
    const spawn = registry.definitions.find((tool) => tool.name === 'SpawnAgent')
    expect(spawn?.inputSchema).toMatchObject({
      properties: { agents: { type: 'array' }, background: { type: 'boolean' } }
    })
    expect(JSON.stringify(spawn?.inputSchema)).not.toContain('"shareFrom"')
    const send = registry.definitions.find((tool) => tool.name === 'SendAgent')
    expect(JSON.stringify(send?.inputSchema)).not.toMatch(/"(intent|assignmentId|followUp)"/)
  })

  it('user subscribes when model arguments are quoted, then the right assignments are identified', async () => {
    const { call, registry, store } = await createRegistry(true, true)
    const spawn = registry.definitions.find((tool) => tool.name === 'SpawnAgent')
    expect(JSON.stringify(spawn?.inputSchema)).toContain('"shareFrom"')
    const send = registry.definitions.find((tool) => tool.name === 'SendAgent')
    expect(send?.inputSchema).toMatchObject({
      properties: {
        assignmentId: { type: 'string' },
        intent: { enum: ['inform', 'steer', 'ask', 'reply', 'resume'] },
        followUp: { type: 'boolean' }
      }
    })
    const launched = await call('SpawnAgent', {
      agents: JSON.stringify([
        { task: 'Inspect the contract', key: 'api', shareFrom: null },
        { task: 'Review clients', key: 'clients', shareFrom: '["api"]' }
      ])
    })
    const runs = store.listRuns()
    expect(runs).toHaveLength(2)
    const entries = runs.map(({ runId, assignmentId }) => ({ runId, assignmentId }))
    expect(entries[0].assignmentId).not.toBe(entries[1].assignmentId)
    expect(launched.trace.details).toMatchObject({
      runs: [
        { key: 'api', ...entries[0] },
        { key: 'clients', ...entries[1] }
      ]
    })
    const waited = await call('WaitAgents', { runIds: runs.map(({ runId }) => runId) })
    expect(waited.trace.details).toMatchObject({ completed: entries })
  })

  it('user delegates when write paths are quoted, then approval covers the real scope', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-agent-scope-')
    const poolRootDir = await createTemporaryWorkspace('mico-agent-pool-')
    const registry = createWorkspaceTools(mainCwd, {
      subagents: {
        provider: createFauxChatProvider({ responses: [] }),
        managedDelegation: true,
        worktreePool: new WorktreePool({ mainCwd, poolRootDir })
      }
    })
    const result = await registry.preflight(
      {
        toolCallId: 'write',
        toolName: 'SpawnAgent',
        input: {
          agents: JSON.stringify([
            { task: 'Review' },
            { task: 'Edit', role: 'coder', maxSteps: '2', ownedPaths: '["src/a.ts"]' }
          ])
        }
      },
      new AbortController().signal
    )
    expect(result).toMatchObject({
      status: 'needs_approval',
      operation: { kind: 'delegate-writable', role: 'coder', ownedPaths: ['src/a.ts'] }
    })
  })

  it('user follows up when controls contain quoted values, then both calls return reports', async () => {
    const { store, call } = await createRegistry(false, true)
    await call('SpawnAgent', { task: 'Inspect' })
    const [{ runId, assignmentId }] = store.listRuns()
    const waited = await call('WaitAgents', {
      runIds: JSON.stringify([runId]),
      mode: null,
      timeoutMs: '5000'
    })
    expect(waited.trace.details).toMatchObject({ completed: [{ runId, summary: 'First report' }] })
    const resumed = await call('SendAgent', {
      runId,
      message: 'Review',
      intent: 'resume',
      assignmentId: assignmentId ?? null,
      followUp: 'false',
      replyTo: null,
      wait: 'true',
      timeoutMs: '5000'
    })
    expect(resumed.trace.details).toMatchObject({
      runId,
      assignmentId: expect.any(String),
      summary: 'Second report'
    })
    expect(store.getRun(runId)?.assignmentId).not.toBe(assignmentId)
  })

  it.each<[string, JsonObject, string]>([
    ['SpawnAgent', { agents: '[bad]' }, 'agents'],
    ['SpawnAgent', { agents: '[{"task":null}]' }, 'agents.0.task'],
    ['SpawnAgent', { task: 'Inspect', agents: '[{"task":"Also"}]' }, 'not both'],
    ['SpawnAgent', { task: 'Inspect', unexpected: null }, 'unexpected'],
    ['SpawnAgent', { task: 'Inspect', background: 'yes' }, 'background'],
    ['SpawnAgent', { task: 'Inspect', detached: 'true' }, 'detached'],
    ['SpawnAgent', { task: 'Inspect', maxSteps: '1.5' }, 'maxSteps'],
    ['SpawnAgent', { task: 'Inspect', timeoutMs: '500' }, 'timeoutMs'],
    ['SpawnAgent', { task: 'Edit', role: 'coder', ownedPaths: '["../x"]' }, 'ownedPaths.0'],
    ['WaitAgents', { runIds: 'one,two' }, 'runIds'],
    ['StopAgent', { runId: 'one', discardWorktree: 'true' }, 'discardWorktree']
  ])('user calls %s when input is %j, then validation rejects %s', async (name, input, issue) => {
    const { store, call } = await createRegistry()
    const result = await call(name, input)
    expect(result.trace.errorKind).toBe('validation')
    expect(result.result.output).toContain(issue)
    expect(store.listRuns()).toHaveLength(0)
  })

  it('user builds workspace tools when worktreePool is omitted, then SpawnAgent advertises writable options only when editable', async () => {
    const cwd = await createTemporaryWorkspace('mico-writable-decl-')
    const provider = createFauxChatProvider({ responses: [] })

    const writableNoPool = createWorkspaceTools(cwd, {
      subagents: { provider }
    })
    const writableSchema = JSON.stringify(
      writableNoPool.definitions.find((tool) => tool.name === 'SpawnAgent')?.inputSchema
    )
    expect(writableSchema).toContain('"ownedPaths"')
    expect(writableSchema).toContain('"isolationMode"')
    expect(writableSchema).toContain('"mergePolicy"')

    const foregroundOnly = createWorkspaceTools(cwd, {
      subagents: { provider, foregroundOnly: true }
    })
    const foregroundSchema = JSON.stringify(
      foregroundOnly.definitions.find((tool) => tool.name === 'SpawnAgent')?.inputSchema
    )
    expect(foregroundSchema).not.toMatch(/"(ownedPaths|isolationMode|mergePolicy)"/)

    const readOnlyMode = createWorkspaceTools(cwd, {
      sandboxMode: 'read-only',
      subagents: { provider }
    })
    const readOnlySchema = JSON.stringify(
      readOnlyMode.definitions.find((tool) => tool.name === 'SpawnAgent')?.inputSchema
    )
    expect(readOnlySchema).not.toMatch(/"(ownedPaths|isolationMode|mergePolicy)"/)
  })
})
