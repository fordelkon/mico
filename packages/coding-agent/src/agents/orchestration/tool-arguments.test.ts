import type { JsonObject } from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceTools } from '../../runtime/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { WorktreePool } from '../isolation/worktree-pool'
import { InMemorySubagentRunStore } from './memory-store'

afterEach(removeTemporaryPaths)

async function createRegistry() {
  const cwd = await createTemporaryWorkspace('mico-agent-arguments-')
  const store = new InMemorySubagentRunStore()
  const provider = createFauxChatProvider({
    responses: [fauxResponse('First report'), fauxResponse('Second report')]
  })
  const registry = createWorkspaceTools(cwd, { subagents: { provider, store } })
  const { signal } = new AbortController()
  function call(toolName: string, input: JsonObject) {
    return registry.execute({ toolName, input, toolCallId: toolName }, signal)
  }
  return { registry, store, call }
}

describe('Subagent tool arguments', () => {
  it('user delegates when the model quotes a batch, then its limits and report survive', async () => {
    const { registry, store, call } = await createRegistry()
    const premise = { kind: 'checked', source: 'index.ts', claim: 'The method is public.' }
    const input = {
      task: null,
      agents: JSON.stringify([
        { task: 'Inspect', title: null, maxSteps: '3', premises: JSON.stringify([premise]) }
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
  })

  it('user delegates when write paths are quoted, then approval covers the real scope', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-agent-scope-')
    const poolRootDir = await createTemporaryWorkspace('mico-agent-pool-')
    const registry = createWorkspaceTools(mainCwd, {
      subagents: {
        provider: createFauxChatProvider({ responses: [] }),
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
            { task: 'Edit', role: 'coder', ownedPaths: '["src/a.ts"]' }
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
    const { store, call } = await createRegistry()
    await call('SpawnAgent', { task: 'Inspect' })
    const [{ runId }] = store.listRuns()
    const waited = await call('WaitAgents', {
      runIds: JSON.stringify([runId]),
      mode: null,
      timeoutMs: '5000'
    })
    expect(waited.trace.details).toMatchObject({ completed: [{ runId, summary: 'First report' }] })
    const resumed = await call('SendAgent', {
      runId,
      message: 'Review',
      wait: 'true',
      timeoutMs: '5000'
    })
    expect(resumed.trace.details).toMatchObject({ runId, summary: 'Second report' })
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
})
